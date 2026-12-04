import { readCompanyRecomputation, readCompanyRows } from '@gitaudience/db/companies/read';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import type { JobData, StoredPayload } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { ensureDefaultProjectId, makeEnrichment, makePayload, makePerson } from '@test/factories/index.js';
import { TestClock } from '@test/support/api.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, runJobTwice, stopLiveWork, takenDuringWrite } from '@test/support/jobs.js';
import { sql } from 'drizzle-orm';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CompaniesJobs } from './companies.jobs.js';

/**
 * `companies.recompute` through its handler (fiche 17, fiche 03, v16): the
 * replay (`runJobTwice`), the pass after the last write when a write (an
 * enrichment, a publication of a target profile) commits while a
 * recomputation runs (T17.6, T03.11), and the scores of the profiles after
 * a publication (T17.13). The recomputation itself is tested in
 * packages/db/src/companies/write.int.test.ts.
 */

const T0 = new Date('2026-11-17T09:00:00.000Z');
const clock = new TestClock(T0);

let t: EnrichmentTest;
let worker: INestApplicationContext;
let jobs: CompaniesJobs;
let boss: PgBoss;
let founders: number;
let agencies: number;

let projectId = 0;

const superuser = () => t.db.pool('superuser');
const job = () => makeJob<JobData<'companies.recompute'>>('companies.recompute', { project_id: projectId });

beforeAll(async () => {
  t = await startEnrichmentTest();
  worker = await bootstrapWorker({ source: workerSource(t.db), clock });
  jobs = worker.get(CompaniesJobs);
  // The test runs the handler itself: the live worker never takes a job behind its back.
  await stopLiveWork(worker);
  boss = new PgBoss({ connectionString: t.db.url('worker'), schema: 'pgboss', migrate: false, supervise: false });
  boss.on('error', () => undefined);
  await boss.start();
});
afterAll(async () => {
  await boss.stop({ graceful: false, close: true });
  await worker.close();
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  projectId = await ensureDefaultProjectId(t.writer);
  await superuser().query('TRUNCATE companies RESTART IDENTITY');
  const { rows } = await superuser().query<{ id: number; display_order: number }>(
    'SELECT id, display_order FROM target_profiles ORDER BY display_order',
  );
  founders = rows[0]?.id ?? 0;
  agencies = rows[1]?.id ?? 0;
  clock.set(T0);
});

/** A person of the audience in `done`, employed by `domain`, scored `high` by the Founders profile at version 1. */
async function employee(domain: string, level: 'high' | 'medium' = 'high') {
  const person = await makePerson(t.writer);
  const payload: StoredPayload = makePayload({
    employer: { name: domain.split('.')[0] ?? domain, domain, source: 's1' },
    profile_scores: { [founders]: { level } },
  });
  await makeEnrichment(t.writer, { personId: person.id, payload, profileVersions: { [founders]: 1 } });
  return person;
}

const rows = () => readCompanyRows(t.writer, projectId);
const recomputation = () => readCompanyRecomputation(t.writer, projectId);

async function ids(): Promise<Record<string, number>> {
  const { rows: found } = await superuser().query<{ key: string; id: string }>('SELECT key, id FROM companies');
  return Object.fromEntries(found.map((row) => [row.key, Number(row.id)]));
}

/** The jobs `companies.recompute` by state. */
async function queued(): Promise<Record<string, number>> {
  const { rows: found } = await superuser().query<{ state: string; n: number }>(
    `SELECT state, count(*)::int AS n FROM pgboss.job WHERE name = 'companies.recompute' GROUP BY state`,
  );
  return Object.fromEntries(found.map((row) => [row.state, row.n]));
}

/**
 * The job of a recomputation taken by the worker (`active`): the next send
 * creates a new job (`stately`, T03.7), as a write committed while it runs.
 */
async function takeAJob(): Promise<void> {
  await worker.get(UnitOfWork).run(({ jobs: sink }) => sink.send('companies.recompute', { project_id: projectId }));
  await superuser().query(`UPDATE pgboss.job SET start_after = now() WHERE name = 'companies.recompute'`);
  expect(await boss.fetch('companies.recompute')).toHaveLength(1);
  expect(await queued()).toEqual({ active: 1 });
}

/**
 * A recomputation whose statement has read the tables, held open while
 * `during` commits on other connections (the overlap imposed), then
 * committed.
 */
async function recomputeAround(during: () => Promise<void>): Promise<void> {
  await t.writer.transaction(async (tx) => {
    await recomputeCompanies(tx, projectId, clock.now());
    await during();
  });
}

const profileScoresOf = async (key: string) => (await rows()).find((row) => row.key === key)?.profileScores;

describe('T17.6 the handler of companies.recompute, replayed or overlapped', () => {
  it('T17.6 run twice (runJobTwice), on an empty table then on companies: the table equals its recomputation, key and id stable', async () => {
    await runJobTwice((received) => jobs.recompute(received), job());
    expect(await rows()).toEqual([]);

    await employee('acme.example');
    await employee('acme.example', 'medium');
    await employee('globex.example');
    await runJobTwice((received) => jobs.recompute(received), job());
    const first = await rows();
    const before = await ids();
    expect(first.map((row) => [row.key, row.personCount])).toEqual([
      ['acme.example', 2],
      ['globex.example', 1],
    ]);
    clock.set(new Date(T0.getTime() + 60_000));
    await runJobTwice((received) => jobs.recompute(received), job());
    expect(await rows()).toEqual(first);
    expect(await rows()).toEqual(await recomputation());
    expect(await ids()).toEqual(before);
  });

  it('T17.6 two handlers at once: one waits for the other; the same table', async () => {
    await employee('acme.example');
    await Promise.all([jobs.recompute(job()), jobs.recompute(job())]);
    expect(await rows()).toEqual(await recomputation());
    expect(Object.keys(await ids())).toEqual(['acme.example']);
  });

  it('T17.6 a write committed while a recomputation runs is caught up by the recomputation it sent: the table equals its recomputation', async () => {
    await employee('acme.example');
    await takeAJob();
    await recomputeAround(async () => {
      // A new employee of Globex, saved in the transaction of its write with its job (UnitOfWork, model §2.6).
      const person = await makePerson(t.writer);
      await worker.get(UnitOfWork).run(({ tx, jobs: sink }) =>
        makeEnrichment(
          tx,
          {
            personId: person.id,
            payload: makePayload({ employer: { name: 'Globex', domain: 'globex.example', source: 's1' } }),
          },
          { jobs: sink },
        ),
      );
    });
    // The recomputation that ran did not see it; the write sent a second job while the first was active.
    expect((await rows()).map((row) => row.key)).toEqual(['acme.example']);
    expect(await queued()).toEqual({ active: 1, created: 1 });
    await jobs.recompute(job());
    expect((await rows()).map((row) => row.key)).toEqual(['acme.example', 'globex.example']);
    expect(await rows()).toEqual(await recomputation());
  });
  it('T17.6 through the real queue: a write whose send was merged into a waiting job, not yet committed when the worker takes that job, is in the result', async () => {
    await employee('acme.example');
    const moving = await employee('acme.example');
    await jobs.recompute(job());
    await superuser().query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
    const { rows: owners } = await superuser().query<{ id: number }>("SELECT id FROM members WHERE role = 'owner'");
    const actor = owners[0]?.id ?? 0;
    await takenDuringWrite({
      worker,
      superuser: superuser(),
      queue: 'companies.recompute',
      data: { project_id: projectId },
      handler: (received) => jobs.recompute(received),
      // A correction of the employer as PeopleModule writes it (E15), in the one transaction of the UnitOfWork.
      write: async ({ tx, jobs: sink }) => {
        await lockPerson(tx, moving.id);
        const entry = { value: { name: 'Globex', domain: 'globex.example' }, by: actor, at: clock.now().toISOString() };
        await tx.execute(sql`UPDATE people SET overrides = jsonb_build_object('employer', ${JSON.stringify(entry)}::jsonb)
          WHERE id = ${moving.id}`);
        await applyPersonEvent(tx, sink, {
          projectId: moving.projectId,
          personId: moving.id,
          event: { type: 'override_set', actor, field: 'employer' },
          now: clock.now(),
        });
      },
    });
    expect((await rows()).map((row) => row.key)).toEqual(['acme.example', 'globex.example']);
    expect(await rows()).toEqual(await recomputation());
  });
});

describe('T03.11 a publication of a target profile committed while a recomputation runs', () => {
  it('T03.11 is followed by a second pass, whose result reflects the publication', async () => {
    await employee('acme.example');
    await jobs.recompute(job());
    expect(await profileScoresOf('acme.example')).toEqual({
      [founders]: { best_rank: 3, high_count: 1, medium_count: 0 },
    });
    await takeAJob();
    await recomputeAround(async () => {
      const answer = await t.api.request('PUT', `/api/projects/${t.slug}/config/profiles/${founders}`, {
        cookie: t.owner,
        body: { name: 'Founders v2', description: 'Founders, again.', focus: [{ fact_key: 'roles' }] },
      });
      expect(answer.status).toBe(200);
    });
    // The pass that ran still counted the version 1; the publication sent the next one.
    expect(await profileScoresOf('acme.example')).toEqual({
      [founders]: { best_rank: 3, high_count: 1, medium_count: 0 },
    });
    expect(await queued()).toEqual({ active: 1, created: 1 });
    await jobs.recompute(job());
    expect(await profileScoresOf('acme.example')).toEqual({});
  });
});

describe('T17.13 the scores of the companies after a publication of a target profile (#107)', () => {
  it('T17.13 a new version, an archiving and a reactivation send the recompute in their transaction; after it, the scores of an older version no longer count', async () => {
    await employee('acme.example');
    const person = await makePerson(t.writer);
    await makeEnrichment(t.writer, {
      personId: person.id,
      payload: makePayload({ profile_scores: { [agencies]: { level: 'medium' } } }),
      profileVersions: { [agencies]: 1 },
    });
    await jobs.recompute(job());
    expect(await profileScoresOf('acme.example')).toEqual({
      [founders]: { best_rank: 3, high_count: 1, medium_count: 0 },
      [agencies]: { best_rank: 2, high_count: 0, medium_count: 1 },
    });

    const publish = async (method: string, path: string, body?: unknown) => {
      await superuser().query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
      const answer = await t.api.request(method, path, { cookie: t.owner, ...(body === undefined ? {} : { body }) });
      expect(answer.status).toBe(200);
      expect(await queued()).toEqual({ created: 1 });
      await jobs.recompute(job());
      return profileScoresOf('acme.example');
    };
    // Archived: its scores no longer count.
    expect(await publish('POST', `/api/projects/${t.slug}/config/profiles/${agencies}/archive`)).toEqual({
      [founders]: { best_rank: 3, high_count: 1, medium_count: 0 },
    });
    // Reactivated at its version 1: they count again.
    expect(await publish('POST', `/api/projects/${t.slug}/config/profiles/${agencies}/reactivate`)).toEqual({
      [founders]: { best_rank: 3, high_count: 1, medium_count: 0 },
      [agencies]: { best_rank: 2, high_count: 0, medium_count: 1 },
    });
    // A new version: the scores of the version 1 are to recompute, they no longer count.
    const edit = { name: 'Agencies v2', description: 'Agencies, again.', focus: [{ fact_key: 'roles' }] };
    expect(await publish('PUT', `/api/projects/${t.slug}/config/profiles/${agencies}`, edit)).toEqual({
      [founders]: { best_rank: 3, high_count: 1, medium_count: 0 },
    });
  });
});
