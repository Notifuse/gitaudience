import { schema } from '@gitaudience/db';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { bulkActionViewSchema, bulkRunViewSchema, type JobData, jobDataSchemas } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeEnrichment, makePerson, makeProject } from '@test/factories/index.js';
import { logIn } from '@test/support/api.js';
import { publishV1, putDraft, testConfig } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, RecordingJobSink, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { PeopleBulkJobs } from './bulk.jobs.js';

/**
 * The actions in bulk of the list (fiche 19, model §2.6): on a page in one
 * transaction, on every result by a pass `bulk` and `people.bulk`
 * (PeopleModule's handler in the worker, slices of 1,000, one event per
 * person), and the rights (a member labels, never relaunches nor marks
 * suspect).
 */

const MEMBER_EMAIL = 'colleague@example.test';

let t: EnrichmentTest;
let worker: INestApplicationContext;
let handler: PeopleBulkJobs;
let member: string;
let owner: number;

const superuser = () => t.db.pool('superuser');
const now = () => t.api.clock.now();

beforeAll(async () => {
  t = await startEnrichmentTest();
  worker = await bootstrapWorker({ source: workerSource(t.db), clock: t.api.clock });
  handler = worker.get(PeopleBulkJobs);
  await stopLiveWork(worker);
  await superuser().query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(t.api, MEMBER_EMAIL);
  const { rows } = await superuser().query<{ id: number }>(
    `SELECT id FROM members WHERE role = 'owner' ORDER BY id LIMIT 1`,
  );
  owner = rows[0]?.id ?? 0;
});
afterAll(async () => {
  await worker.close();
  await t.close();
});
beforeEach(async () => {
  await t.reset({ publish: false });
  await superuser().query(`DELETE FROM pgboss.job WHERE name = 'people.bulk'`);
  await superuser().query(`DELETE FROM sync_runs WHERE kind = 'bulk'`);
  await publishV1(t.api, t.owner, superuser());
});

/** `count` people of the audience in one transaction (the rows of the sync, then E1 each), FR for the even ones. */
async function crowd(count: number): Promise<number[]> {
  const first = now().getTime() - 400 * 24 * 3_600_000;
  const { rows: proj } = await superuser().query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
  const projectId = proj[0]?.id ?? 0;
  return t.writer.transaction(async (tx) => {
    const rows = await tx
      .insert(schema.people)
      .values(
        Array.from({ length: count }, (_, n) => {
          const firstStarredAt = new Date(first + n * 60_000);
          return {
            projectId,
            githubId: 9_000_000 + n,
            login: `crowd${n}`,
            inAudience: true,
            countryCode: n % 2 === 0 ? 'FR' : null,
            firstStarredAt,
            queueAt: firstStarredAt,
          };
        }),
      )
      .returning({ id: schema.people.id });
    const jobs = new RecordingJobSink();
    for (const row of rows) {
      await applyPersonEvent(tx, jobs, { projectId, personId: row.id, event: { type: 'person_created' }, now: now() });
    }
    return rows.map((row) => row.id);
  });
}

const P = '/api/projects/project-1';

async function post(path: string, body: unknown, cookie = t.owner) {
  const url = path.startsWith('/api/projects/') ? path : path.replace(/^\/api\//, `${P}/`);
  const response = await t.api.request('POST', url, { cookie, body });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown), text };
}

async function sentJobs(): Promise<JobData<'people.bulk'>[]> {
  const { rows } = await superuser().query<{ data: unknown }>(
    `SELECT data FROM pgboss.job WHERE name = 'people.bulk' ORDER BY created_on`,
  );
  return rows.map((row) => jobDataSchemas['people.bulk'].parse(row.data));
}

async function events(kind: string): Promise<number> {
  const { rows } = await superuser().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM person_events WHERE kind = $1',
    [kind],
  );
  return rows[0]?.n ?? 0;
}

async function run(runId: number) {
  const response = await t.api.request('GET', `${P}/people/bulk/${runId}`, { cookie: member });
  expect(response.status).toBe(200);
  return bulkRunViewSchema.parse(await response.json());
}

describe('T19.7 an action in bulk on 2,500 results', () => {
  it('T19.7 relaunch on every result: 202 and a pass of 3 slices, then people.bulk (replayed: runJobTwice): one event per person, the pass complete', async () => {
    await crowd(2500);
    const answer = await post('/api/people/bulk/relaunch', { target: { all: true } });
    expect(answer.status, answer.text).toBe(202);
    const view = bulkActionViewSchema.parse(answer.body);
    if (view.mode !== 'all') throw new Error('a pass');
    expect(view.expected).toBe(3);
    expect(await events('relaunched')).toBe(0);
    expect(await run(view.runId)).toEqual({ runId: view.runId, status: 'running', expected: 3, done: 0 });
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    expect(job).toMatchObject({ run_id: view.runId, action: 'relaunch', where: { population: 'audience' } });
    await runJobTwice((received) => handler.bulk(received), makeJob('people.bulk', job));
    expect(await events('relaunched')).toBe(2500);
    expect(await run(view.runId)).toEqual({ runId: view.runId, status: 'complete', expected: 3, done: 3 });

    // 2,500 people and two runs of the handler: longer than the default delay on a loaded machine.
  }, 300_000);

  it('T19.7 a label and suspect on every result of a filter: one label and one E16 per person of the filter, nobody else', async () => {
    const ids = await crowd(2500);
    const label = await post(
      '/api/people/bulk/label',
      { target: { all: true, filter: { countries: ['FR'] } }, label: 'France' },
      member,
    );
    expect(label.status, label.text).toBe(202);
    const suspect = await post('/api/people/bulk/suspect', { target: { all: true, filter: { countries: ['FR'] } } });
    expect(suspect.status, suspect.text).toBe(202);
    const sent = await sentJobs();
    expect(sent.map((job) => job.action)).toEqual(['label', 'suspect']);
    for (const job of sent) await runJobTwice((received) => handler.bulk(received), makeJob('people.bulk', job));
    const { rows } = await superuser().query<{ labels: number; suspects: number }>(
      `SELECT (SELECT count(*)::int FROM person_labels WHERE label = 'France') AS labels,
              (SELECT count(*)::int FROM people WHERE suspect_effective) AS suspects`,
    );
    expect(rows[0]).toEqual({ labels: 1250, suspects: 1250 });
    expect(await events('suspect_marked')).toBe(1250);
    expect(ids).toHaveLength(2500);

    // 2,500 people and two runs of the handler: longer than the default delay on a loaded machine.
  }, 300_000);

  it('T19.7 a member can neither relaunch nor mark suspect (forbidden_role), on a page or on every result, and nothing is written', async () => {
    const ids = await crowd(3);
    for (const path of ['/api/people/bulk/relaunch', '/api/people/bulk/suspect']) {
      for (const target of [{ person_ids: ids }, { all: true }]) {
        const answer = await post(path, { target }, member);
        expect([path, answer.status, (answer.body as { code?: string }).code]).toEqual([path, 403, 'forbidden_role']);
      }
    }
    expect(await events('relaunched')).toBe(0);
    expect(await events('suspect_marked')).toBe(0);
    expect(await sentJobs()).toEqual([]);
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sync_runs WHERE kind = 'bulk'`,
    );
    expect(rows[0]?.n).toBe(0);
  });
});

describe('T03.8 people.bulk by slices (fiche 03)', () => {
  it('T03.8 people.bulk on 2,500 people makes 3 transactions and moves sync_runs.done', async () => {
    await crowd(2500);
    const answer = await post('/api/people/bulk/label', { target: { all: true }, label: 'all' });
    const view = bulkActionViewSchema.parse(answer.body);
    if (view.mode !== 'all') throw new Error('a pass');
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    const uow = worker.get(UnitOfWork);
    const slices = vi.spyOn(uow, 'run');
    await handler.bulk(makeJob('people.bulk', job));
    expect(slices).toHaveBeenCalledTimes(3);
    slices.mockRestore();
    // Three transactions committed, told by the transaction that wrote each label (`xmin`): 1,000, 1,000 and 500.
    const { rows: written } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM person_labels WHERE label = 'all' GROUP BY xmin::text ORDER BY 1 DESC`,
    );
    expect(written.map((row) => row.n)).toEqual([1000, 1000, 500]);
    expect(await run(view.runId)).toEqual({ runId: view.runId, status: 'complete', expected: 3, done: 3 });
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM person_labels WHERE label = 'all'`,
    );
    expect(rows[0]?.n).toBe(2500);
  }, 300_000);

  it('T03.8 people.bulk is scoped to project_id and leaves people of another project untouched', async () => {
    const other = await makeProject(t.writer, {
      slug: 'other-project',
      repoFullName: 'other/repo',
      repoGithubId: 777_002,
      repoOwnerGithubId: 777_000,
    });
    const p1 = await makePerson(t.writer, { login: 'in-p1' }, { now: now() });
    const p2 = await makePerson(t.writer, { projectId: other.id, login: 'in-p2' }, { now: now() });
    const answer = await post('/api/people/bulk/label', { target: { all: true }, label: 'scoped' });
    expect(answer.status, answer.text).toBe(202);
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    expect(job.project_id).toBe(p1.projectId);
    await handler.bulk(makeJob('people.bulk', job));
    const { rows } = await superuser().query<{ person_id: number }>(
      `SELECT person_id FROM person_labels WHERE label = 'scoped' ORDER BY person_id`,
    );
    expect(rows.map((row) => row.person_id)).toEqual([p1.id]);
    expect(p2.projectId).toBe(other.id);
  });
});

describe('a pass of the list against a publication (fiche 03)', () => {
  it('label, relaunch and suspect keep the condition resolved when sent: a publication that removes the fact of the filter does not stop them, and a replay goes on after its cursor', async () => {
    const ids = await crowd(1500);
    // The first 1,200 people answer « roles: cto » (a correction), the others do not.
    const { rows: proj } = await superuser().query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
    const projectId = proj[0]?.id ?? 0;
    await t.writer.transaction(async (tx) => {
      for (const personId of ids.slice(0, 1200)) {
        await tx.execute(
          sql`UPDATE people SET overrides = ${JSON.stringify({
            'facts.roles': { value: ['cto'], by: owner, at: now().toISOString() },
          })}::jsonb WHERE id = ${personId}`,
        );
        await applyPersonEvent(tx, new RecordingJobSink(), {
          projectId,
          personId,
          event: { type: 'override_set', actor: owner, field: 'facts.roles' },
          now: now(),
        });
      }
    });
    const answer = await post('/api/people/bulk/label', {
      target: { all: true, filter: { facts: { roles: { values: ['cto'] } } } },
      label: 'cto',
    });
    const view = bulkActionViewSchema.parse(answer.body);
    if (view.mode !== 'all') throw new Error('a pass');
    expect(view.expected).toBe(2);
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    // A first slice written, then a publication that removes the fact `roles`.
    await superuser().query(`UPDATE sync_runs SET done = 1, detail = detail || $2::jsonb WHERE id = $1`, [
      view.runId,
      JSON.stringify({ cursor: ids[999] }),
    ]);
    const config = testConfig();
    const draftRevision = await putDraft(t.api, t.owner, {
      ...config,
      facts: config.facts.filter((fact) => fact.key !== 'roles'),
      draft_profiles: [],
    });
    const published = await t.api.request('POST', `${P}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: draftRevision },
    });
    expect(published.status).toBe(201);
    await runJobTwice((received) => handler.bulk(received), makeJob('people.bulk', job));
    expect(await run(view.runId)).toMatchObject({ status: 'complete', done: 2 });
    // The people of the second slice only (the first was written before the resumption).
    const { rows } = await superuser().query<{ id: number }>(
      `SELECT person_id AS id FROM person_labels WHERE label = 'cto' ORDER BY person_id`,
    );
    expect(rows.map((row) => row.id)).toEqual(ids.slice(1000, 1200));
  }, 300_000);
});

describe('the actions on a page (fiche 19)', () => {
  it('a page: one transaction, 200 {mode: page, updated}; a person deleted meanwhile is left out', async () => {
    const people = await Promise.all([0, 1, 2].map(() => makePerson(t.writer, {}, { now: now() })));
    const ids = people.map((person) => person.id);
    const relaunch = await post('/api/people/bulk/relaunch', { target: { person_ids: [...ids, 2_000_000] } });
    expect([relaunch.status, relaunch.body]).toEqual([200, { mode: 'page', updated: 3 }]);
    expect(await events('relaunched')).toBe(3);
    const suspect = await post('/api/people/bulk/suspect', { target: { person_ids: ids.slice(0, 2) } });
    expect([suspect.status, suspect.body]).toEqual([200, { mode: 'page', updated: 2 }]);
    const { rows } = await superuser().query<{ n: number }>(
      'SELECT count(*)::int AS n FROM people WHERE suspect_override AND suspect_effective',
    );
    expect(rows[0]?.n).toBe(2);
    for (const target of [
      { person_ids: [] },
      { person_ids: [1, 1] },
      { person_ids: Array.from({ length: 51 }, (_, n) => n + 1) },
    ]) {
      expect((await post('/api/people/bulk/relaunch', { target })).status).toBe(400);
    }
  });

  it('nobody in the filter: the pass is created closed, no job; GET of an unknown pass → not_found', async () => {
    await crowd(2);
    const answer = await post('/api/people/bulk/label', {
      target: { all: true, filter: { countries: ['JP'] } },
      label: 'x',
    });
    expect(answer.status).toBe(202);
    const view = bulkActionViewSchema.parse(answer.body);
    if (view.mode !== 'all') throw new Error('a pass');
    expect(await run(view.runId)).toEqual({ runId: view.runId, status: 'complete', expected: 0, done: 0 });
    expect(await sentJobs()).toEqual([]);
    const unknown = await t.api.request('GET', `${P}/people/bulk/999999`, { cookie: member });
    expect([unknown.status, ((await unknown.json()) as { code: string }).code]).toEqual([404, 'not_found']);
  });
});

describe('T15.23 relaunch the queue « À revoir » (fiche 15)', () => {
  /** A case `to_review` (E7) of a person of the factories, with its reasons. */
  async function toReview(reasons: { agentReview?: string | null; serverReview?: string | null }, person = {}) {
    const made = await makePerson(t.writer, person, { now: now() });
    const enrichment = await makeEnrichment(
      t.writer,
      { personId: made.id, projectId: made.projectId, reviewState: 'to_review', ...reasons },
      { now: now() },
    );
    return { personId: made.id, enrichmentId: enrichment.id };
  }

  async function reviewStates(): Promise<Record<number, string>> {
    const { rows } = await superuser().query<{ id: number; review_state: string }>(
      'SELECT id::int AS id, review_state FROM enrichments ORDER BY id',
    );
    return Object.fromEntries(rows.map((row) => [row.id, row.review_state]));
  }

  async function queue(filter: string): Promise<{ all: number; agent: number; server: number; sampled: number }> {
    const response = await t.api.request('GET', `${P}/review?filter=${filter}`, { cookie: member });
    expect(response.status).toBe(200);
    return ((await response.json()) as { counts: { all: number; agent: number; server: number; sampled: number } })
      .counts;
  }

  it('T15.23 « Relancer tout » of a filter: a pass people.bulk over the cases of the queue of this filter only (suspects, gone and out of the audience included), each relaunched (E14), its case hidden; the others and another project untouched', async () => {
    const agent = await toReview({ agentReview: 'low_confidence', serverReview: null });
    const agentSuspect = await toReview({ agentReview: 'flag:odd', serverReview: 'sampled' }, { suspectAuto: true });
    const agentOut = await toReview({ agentReview: 'low_confidence', serverReview: null }, { inAudience: false });
    const sampled = await toReview({ agentReview: null, serverReview: 'sampled' });
    const done = await makePerson(t.writer, {}, { now: now() });
    await makeEnrichment(t.writer, { personId: done.id, reviewState: 'ok' }, { now: now() });
    const other = await makeProject(t.writer, {
      slug: 'other-review',
      repoFullName: 'other/review',
      repoGithubId: 777_102,
      repoOwnerGithubId: 777_100,
    });
    const elsewhere = await toReview({ agentReview: 'low_confidence', serverReview: null }, { projectId: other.id });
    expect(await queue('agent')).toEqual({ all: 4, agent: 3, server: 0, sampled: 2 });

    const answer = await post('/api/people/bulk/relaunch', { target: { review: 'agent' } });
    expect(answer.status, answer.text).toBe(202);
    const view = bulkActionViewSchema.parse(answer.body);
    if (view.mode !== 'all') throw new Error('a pass');
    expect(view.expected).toBe(1);
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    expect(job).toMatchObject({ action: 'relaunch', where: { population: 'anyone', review: 'agent' } });
    await runJobTwice((received) => handler.bulk(received), makeJob('people.bulk', job));
    expect(await run(view.runId)).toEqual({ runId: view.runId, status: 'complete', expected: 1, done: 1 });

    expect(await events('relaunched')).toBe(3);
    const states = await reviewStates();
    for (const relaunched of [agent, agentSuspect, agentOut]) expect(states[relaunched.enrichmentId]).toBe('hidden');
    expect(states[sampled.enrichmentId]).toBe('to_review');
    expect(states[elsewhere.enrichmentId]).toBe('to_review');
    const { rows } = await superuser().query<{ id: number; enrich_state: string; pending_reason: string | null }>(
      'SELECT id, enrich_state, pending_reason FROM people WHERE id = ANY($1::int[]) ORDER BY id',
      [[agent.personId, agentSuspect.personId, agentOut.personId, done.id]],
    );
    expect(rows.map((row) => [row.enrich_state, row.pending_reason])).toEqual([
      ['pending', 'relaunch'],
      ['pending', 'relaunch'],
      ['pending', 'relaunch'],
      ['done', null],
    ]);
    expect(await queue('all')).toEqual({ all: 1, agent: 0, server: 0, sampled: 1 });

    // « Relancer tout » without a filter: the rest of the queue of this project.
    const all = await post('/api/people/bulk/relaunch', { target: { review: 'all' } });
    const allView = bulkActionViewSchema.parse(all.body);
    if (allView.mode !== 'all') throw new Error('a pass');
    const jobs = await sentJobs();
    const last = jobs.at(-1);
    if (last === undefined || jobs.length !== 2) throw new Error('a second people.bulk');
    await handler.bulk(makeJob('people.bulk', last));
    expect(await queue('all')).toEqual({ all: 0, agent: 0, server: 0, sampled: 0 });
    expect((await reviewStates())[elsewhere.enrichmentId]).toBe('to_review');
  });

  it('T15.23 an empty queue: the pass is created closed, no job; a member cannot relaunch the queue (forbidden_role); the queue is no target of a label nor of suspect (validation)', async () => {
    await toReview({ agentReview: null, serverReview: 'sampled' });
    const empty = await post('/api/people/bulk/relaunch', { target: { review: 'agent' } });
    const view = bulkActionViewSchema.parse(empty.body);
    if (view.mode !== 'all') throw new Error('a pass');
    expect(await run(view.runId)).toEqual({ runId: view.runId, status: 'complete', expected: 0, done: 0 });
    expect(await sentJobs()).toEqual([]);

    const refused = await post('/api/people/bulk/relaunch', { target: { review: 'all' } }, member);
    expect([refused.status, (refused.body as { code?: string }).code]).toEqual([403, 'forbidden_role']);
    expect((await post('/api/people/bulk/suspect', { target: { review: 'all' } })).status).toBe(400);
    expect((await post('/api/people/bulk/label', { target: { review: 'all' }, label: 'x' })).status).toBe(400);
    expect((await post('/api/people/bulk/relaunch', { target: { review: 'other' } })).status).toBe(400);
    expect(await sentJobs()).toEqual([]);
    expect(await events('relaunched')).toBe(0);
  });
});
