import { readRequalifySettings } from '@gitaudience/db/people/read';
import { closeRun } from '@gitaudience/db/runs/write';
import { type JobData, jobDataSchemas, requalifyViewSchema, type StoredPayload } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import {
  failPerson,
  makeEnrichment,
  makePayload,
  makePerson,
  makePersonInState,
  makeTargetProfileVersion,
  type PersonRow,
  setOverride,
} from '@test/factories/index.js';
import { logIn, TEST_ROOT_EMAIL } from '@test/support/api.js';
import { publishV1, putDraft, testConfig } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { PeopleBulkJobs } from '../people/bulk.jobs.js';

/**
 * The requalification (fiche 14, model §4.2, §4.3 E11, v16 #107): `POST
 * /api/enrichment/requalify` (EnrichmentModule) creates the pass `bulk`
 * and sends `people.bulk`, handled by PeopleModule in the worker, by
 * slices; the targets of E11; the stop when the configuration or the
 * profiles moved on; the rights.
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
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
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

async function requalify(body: unknown, cookie = t.owner) {
  const response = await t.api.request('POST', `/api/projects/${t.slug}/enrichment/requalify`, { cookie, body });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown), text };
}

async function sentJobs(): Promise<JobData<'people.bulk'>[]> {
  const { rows } = await superuser().query<{ data: unknown }>(
    `SELECT data FROM pgboss.job WHERE name = 'people.bulk' ORDER BY created_on`,
  );
  return rows.map((row) => jobDataSchemas['people.bulk'].parse(row.data));
}

async function pass(runId: number) {
  const { rows } = await superuser().query<{ status: string; expected: number | null; done: number; detail: unknown }>(
    'SELECT status, expected, done, detail FROM sync_runs WHERE id = $1',
    [runId],
  );
  return rows[0];
}

async function states(people: readonly PersonRow[]): Promise<string[]> {
  const { rows } = await superuser().query<{ id: number; state: string }>(
    `SELECT id, enrich_state || coalesce('/' || pending_reason, '') AS state FROM people WHERE id = ANY($1::int[])`,
    [people.map((person) => person.id)],
  );
  const byId = new Map(rows.map((row) => [row.id, row.state]));
  return people.map((person) => byId.get(person.id) ?? 'gone');
}

/** A published version of the configuration, the facts unchanged but a label (no profile reduced). */
async function publishNext(): Promise<void> {
  const config = testConfig();
  const draftRevision = await putDraft(t.api, t.owner, {
    ...config,
    facts: config.facts.map((fact) =>
      fact.key === 'seniority' ? { ...fact, label: `Seniority ${Date.now()}` } : fact,
    ),
    draft_profiles: [],
  });
  const response = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
    cookie: t.owner,
    body: { draft_revision: draftRevision },
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

async function profiles(): Promise<[number, number]> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
  return [rows[0]?.id ?? 0, rows[1]?.id ?? 0];
}

async function enrich(person: PersonRow, configVersion: number, scores: Record<number, number>): Promise<void> {
  const profileScores: StoredPayload['profile_scores'] = {};
  for (const id of Object.keys(scores)) profileScores[id] = { level: 'high' };
  await makeEnrichment(
    t.writer,
    {
      personId: person.id,
      configVersion,
      payload: makePayload({ profile_scores: profileScores }),
      profileVersions: Object.fromEntries(Object.entries(scores).map(([id, version]) => [id, version])),
    },
    { now: now() },
  );
}

/** The world of T14.37: three targets (p1 to p3), four people that are not. */
async function targets() {
  const [f, a] = await profiles();
  await makeTargetProfileVersion(t.writer, a, { publishedBy: owner });
  // p3: an earlier configuration version, its scores up to date.
  const p3 = await makePerson(t.writer, {}, { now: now() });
  await enrich(p3, 1, { [f]: 1, [a]: 2 });
  await publishNext();
  // p1: no agent score for the active profile a.
  const p1 = await makePerson(t.writer, {}, { now: now() });
  await enrich(p1, 2, { [f]: 1 });
  // p2: an outdated agent score for a.
  const p2 = await makePerson(t.writer, {}, { now: now() });
  await enrich(p2, 2, { [f]: 1, [a]: 1 });
  // p4: up to date.
  const p4 = await makePerson(t.writer, {}, { now: now() });
  await enrich(p4, 2, { [f]: 1, [a]: 2 });
  // p5: up to date, but its correction of a is of an earlier version (never read).
  const p5 = await makePerson(t.writer, {}, { now: now() });
  await enrich(p5, 2, { [f]: 1, [a]: 2 });
  await setOverride(
    t.writer,
    {
      personId: p5.id,
      field: `profiles.${a}`,
      entry: { level: 'low', reason: null, profile_version: 1 },
      actor: owner,
    },
    { now: now() },
  );
  // p6 error and p7 to_review, without a current enrichment.
  const p6 = await makePerson(t.writer, {}, { now: now() });
  await failPerson(t.writer, p6.id, { now: now() });
  const p7 = await makePersonInState(t.writer, 'to_review', {}, { now: now() });
  return { f, a, p1, p2, p3, p4, p5, p6, p7 };
}

describe('T14.17 the requalification touches the target people only, by slices', () => {
  it('T14.17 every target: 202 {runId, expected}, people.bulk with the version and the revision fixed; the handler (replayed) applies E11 to the targets only and moves done; nobody else', async () => {
    const w = await targets();
    const answer = await requalify({ all: true });
    expect(answer.status, answer.text).toBe(202);
    const view = requalifyViewSchema.parse(answer.body);
    expect(view.expected).toBe(1);
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    expect(job).toEqual({
      project_id: t.projectId,
      run_id: view.runId,
      action: 'requalify',
      config_version: 2,
      profiles_revision: expect.any(Number),
    });
    await runJobTwice((received) => handler.bulk(received), makeJob('people.bulk', job));
    expect(await states([w.p1, w.p2, w.p3])).toEqual(['pending/requalify', 'pending/requalify', 'pending/requalify']);
    expect(await states([w.p4, w.p5, w.p6, w.p7])).toEqual(['done', 'done', 'error', 'to_review']);
    expect(await pass(view.runId)).toMatchObject({ status: 'complete', expected: 1, done: 1 });
  });

  it('T14.17 nobody aimed at, every target or a selection of 10,000 ids without a target: the pass is created closed and no job is sent; ids twice → validation', async () => {
    const none = requalifyViewSchema.parse((await requalify({ all: true })).body);
    expect(none.expected).toBe(0);
    expect(await pass(none.runId)).toMatchObject({ status: 'complete', expected: 0, done: 0 });
    // People, but no target of E11 among the 10,000 ids.
    const pending = await makePerson(t.writer, {}, { now: now() });
    const ids = Array.from({ length: 10_000 }, (_, n) => n + 1);
    expect(ids).toContain(pending.id);
    const selection = await requalify({ person_ids: ids });
    expect(selection.status, selection.text).toBe(202);
    const view = requalifyViewSchema.parse(selection.body);
    expect(view.expected).toBe(0);
    expect(await pass(view.runId)).toMatchObject({ status: 'complete', expected: 0, done: 0 });
    expect(await sentJobs()).toEqual([]);

    expect((await requalify({ person_ids: [1, 1] })).status).toBe(400);
    expect((await requalify({ person_ids: [] })).status).toBe(400);
    expect((await requalify({ all: false })).status).toBe(400);
  });

  it('T14.17 a selection of 10,000 ids with targets: 202, expected = 10, handled by slices of 1,000; E11 on its targets only', async () => {
    const w = await targets();
    const ids = Array.from({ length: 10_000 }, (_, n) => n + 1);
    expect(ids).toEqual(expect.arrayContaining([w.p1.id, w.p4.id]));
    // p2 and p3 left out of the selection: never requalified.
    const selected = ids.filter((id) => id !== w.p2.id && id !== w.p3.id);
    const selection = await requalify({ person_ids: selected });
    expect(selection.status, selection.text).toBe(202);
    const view = requalifyViewSchema.parse(selection.body);
    expect(view.expected).toBe(10);
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    expect(job.person_ids).toHaveLength(9_998);
    await runJobTwice((received) => handler.bulk(received), makeJob('people.bulk', job));
    expect(await pass(view.runId)).toMatchObject({ status: 'complete', expected: 10, done: 10 });
    expect(await states([w.p1, w.p2, w.p3, w.p4])).toEqual(['pending/requalify', 'done', 'done', 'done']);
  });
});

describe('T14.17 two requests to requalify every target (revue du lot 4, point 10)', () => {
  async function bulkRuns() {
    const { rows } = await superuser().query<{ id: number; status: string }>(
      `SELECT id, status FROM sync_runs WHERE kind = 'bulk' ORDER BY id`,
    );
    return rows;
  }

  it('T14.17 while a requalification of every target runs, a second one gets the same pass and keeps its expected even if no target remains', async () => {
    const w = await targets();
    const first = await requalify({ all: true });
    expect(first.status, first.text).toBe(202);
    const firstView = requalifyViewSchema.parse(first.body);
    expect(firstView.expected).toBe(1);
    const second = await requalify({ all: true });
    expect(second.status, second.text).toBe(202);
    expect(requalifyViewSchema.parse(second.body)).toEqual(firstView);
    expect(await bulkRuns()).toHaveLength(1);
    expect(await sentJobs()).toHaveLength(1);
    // Process every target through a separate selection while the global pass stays `running`: 0 targets remain, yet
    // a new `{all: true}` still reuses the running global pass with its initial `expected`.
    const sel = await requalify({ person_ids: [w.p1.id, w.p2.id, w.p3.id] });
    expect(sel.status, sel.text).toBe(202);
    const jobs = await sentJobs();
    const selJob = jobs.find((job) => job.run_id === requalifyViewSchema.parse(sel.body).runId);
    if (selJob === undefined) throw new Error('selection job sent');
    await handler.bulk(makeJob('people.bulk', selJob));
    expect(await states([w.p1, w.p2, w.p3])).toEqual(['pending/requalify', 'pending/requalify', 'pending/requalify']);
    const third = await requalify({ all: true });
    expect(third.status, third.text).toBe(202);
    expect(requalifyViewSchema.parse(third.body)).toEqual(firstView);
    expect(await bulkRuns()).toHaveLength(2);
    expect(await sentJobs()).toHaveLength(2);
  });

  it('T14.17 two overlapping transactions on requalify_all serialize on the advisory lock (visible in pg_locks) and reuse the committed pass', async () => {
    await targets();
    const holder = await superuser().connect();
    try {
      const lockKey = `requalify_all:${t.projectId}`;
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
      const waiting = requalify({ all: true });
      // Wait until the API transaction is visibly blocked on this exact advisory lock in this database.
      let blocked = false;
      for (let i = 0; i < 100; i += 1) {
        const { rows } = await superuser().query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks
           WHERE locktype = 'advisory'
             AND objsubid = 1
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
             AND classid = ((hashtextextended($1, 0) >> 32) & x'ffffffff'::bigint)::oid
             AND objid = (hashtextextended($1, 0) & x'ffffffff'::bigint)::oid
             AND NOT granted`,
          [lockKey],
        );
        if ((rows[0]?.n ?? 0) > 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(blocked).toBe(true);
      // Commit a running global pass before releasing the lock: the waiting request sees it and reuses it.
      const { rows: inserted } = await holder.query<{ id: number }>(
        `INSERT INTO sync_runs (project_id, kind, started_at, status, expected, detail)
         VALUES ($1, 'bulk', $2, 'running', 4, '{"action":"requalify","all":true}'::jsonb)
         RETURNING id`,
        [t.projectId, now()],
      );
      const committedId = inserted[0]?.id ?? 0;
      await holder.query('COMMIT');
      const answer = await waiting;
      expect(answer.status, answer.text).toBe(202);
      expect(requalifyViewSchema.parse(answer.body)).toEqual({ runId: committedId, expected: 4 });
      expect(await bulkRuns()).toHaveLength(1);
      expect(await sentJobs()).toEqual([]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
  });

  it('T14.17 two requests sent at the same time from two tabs (two connections) open one pass and send one job', async () => {
    await targets();
    const [a, b] = await Promise.all([requalify({ all: true }), requalify({ all: true })]);
    expect([a.status, b.status], `${a.text} ${b.text}`).toEqual([202, 202]);
    expect(requalifyViewSchema.parse(a.body).runId).toBe(requalifyViewSchema.parse(b.body).runId);
    expect(await bulkRuns()).toHaveLength(1);
    expect(await sentJobs()).toHaveLength(1);
  });

  it('T14.17 a selection is never merged, and a closed global pass (complete, incomplete or failed) lets a new one open', async () => {
    const w = await targets();
    const all = requalifyViewSchema.parse((await requalify({ all: true })).body);
    const selection = requalifyViewSchema.parse((await requalify({ person_ids: [w.p1.id] })).body);
    expect(selection.runId).not.toBe(all.runId);
    expect(await sentJobs()).toHaveLength(2);
    let previousId = all.runId;
    for (const closedStatus of ['complete', 'incomplete', 'failed'] as const) {
      await closeRun(t.writer, previousId, closedStatus, now());
      const next = await requalify({ all: true });
      expect(next.status, next.text).toBe(202);
      const nextView = requalifyViewSchema.parse(next.body);
      expect(nextView.runId).not.toBe(previousId);
      previousId = nextView.runId;
    }
  });
});

describe('the context of a slice of E11 (review of step 8)', () => {
  it('the published version, the revision and the active profiles with their version are read in one statement', async () => {
    const [f, a] = await profiles();
    await makeTargetProfileVersion(t.writer, a, { publishedBy: owner });
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [f, now()]);
    const { rows } = await superuser().query<{ id: number; config_version: number; profiles_revision: number }>(
      'SELECT id, config_version, profiles_revision FROM projects ORDER BY id LIMIT 1',
    );
    expect(await readRequalifySettings(t.writer, rows[0]?.id ?? 0)).toEqual({
      configVersion: rows[0]?.config_version,
      profilesRevision: rows[0]?.profiles_revision,
      activeProfiles: [{ id: a, currentVersion: 2 }],
    });
  });
});

describe('T14.18 the rights of the requalification', () => {
  it('T14.18 a member cannot requalify (forbidden_role), and nothing is written', async () => {
    await targets();
    const answer = await requalify({ all: true }, member);
    expect([answer.status, (answer.body as { code?: string }).code]).toEqual([403, 'forbidden_role']);
    expect(await sentJobs()).toEqual([]);
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM sync_runs WHERE kind = 'bulk'`,
    );
    expect(rows[0]?.n).toBe(0);
    const { rows: pending } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM people WHERE pending_reason = 'requalify'`,
    );
    expect(pending[0]?.n).toBe(0);
  });
});

describe('T14.37 the target of E11 (v16, #107)', () => {
  it('T14.37 a missing agent score, an outdated one, an earlier configuration; never a correction of an earlier version, nor error or to_review without a current enrichment; after a new enrichment, a second requalification aims at nobody', async () => {
    const w = await targets();
    const first = requalifyViewSchema.parse((await requalify({ all: true })).body);
    const [job] = await sentJobs();
    if (job === undefined) throw new Error('people.bulk sent');
    await handler.bulk(makeJob('people.bulk', job));
    expect(await states([w.p1, w.p2, w.p3, w.p4, w.p5, w.p6, w.p7])).toEqual([
      'pending/requalify',
      'pending/requalify',
      'pending/requalify',
      'done',
      'done',
      'error',
      'to_review',
    ]);
    expect(await pass(first.runId)).toMatchObject({ status: 'complete' });
    for (const person of [w.p1, w.p2, w.p3]) await enrich(person, 2, { [w.f]: 1, [w.a]: 2 });
    const second = requalifyViewSchema.parse((await requalify({ all: true })).body);
    expect(second.expected).toBe(0);
    expect(await pass(second.runId)).toMatchObject({ status: 'complete', expected: 0 });
    expect(await sentJobs()).toHaveLength(1);
  });

  it('T14.37 a pass whose configuration version, or revision of the profiles, moved on between two slices stops (« à relancer ») without applying E11 to the remaining slices', async () => {
    for (const move of ['config', 'profiles'] as const) {
      await superuser().query(`DELETE FROM pgboss.job WHERE name = 'people.bulk'`);
      const w = await targets();
      const view = requalifyViewSchema.parse((await requalify({ all: true })).body);
      const [job] = await sentJobs();
      if (job === undefined) throw new Error('people.bulk sent');
      // A first slice written (its cursor), then the configuration or the profiles move on.
      await superuser().query(`UPDATE sync_runs SET done = 1, detail = detail || '{"cursor": 0}' WHERE id = $1`, [
        view.runId,
      ]);
      if (move === 'config') await publishNext();
      else {
        const created = await t.api.request('POST', `/api/projects/${t.slug}/config/profiles`, {
          cookie: t.owner,
          body: { name: `Third ${move}`, description: 'A third profile.', focus: [{ fact_key: 'roles' }] },
        });
        expect(created.status).toBe(201);
      }
      await runJobTwice((received) => handler.bulk(received), makeJob('people.bulk', job));
      expect(await pass(view.runId)).toMatchObject({ status: 'incomplete', done: 1, detail: { stopped: 'outdated' } });
      expect(await states([w.p1, w.p2, w.p3])).toEqual(['done', 'done', 'done']);
      await t.reset({ publish: false });
      await publishV1(t.api, t.owner, superuser());
    }
  });
});
