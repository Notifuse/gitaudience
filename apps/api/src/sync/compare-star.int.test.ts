import { createDb } from '@gitaudience/db';
import { recomputeCompareStarSlice } from '@gitaudience/db/lifecycle/write';
import { openRun } from '@gitaudience/db/runs/write';
import { type Stargazer, writeOwnRepoLot } from '@gitaudience/db/sync/write';
import { PROJECT_ONBOARDING_DONE } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeAudienceStar, makeCompareRepo, makeGithubRepo, makeProject } from '@test/factories/index.js';
import { logIn, startTestApi, TEST_ROOT_EMAIL, type TestApi, TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, RecordingJobSink, runJobTwice, stopLiveWork, takenDuringWrite } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sql as query } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CompareStarJobs } from './compare-star.jobs.js';

/** `sync.compare_star_recompute` (model §2.6, §4.6, fiche 03, T03.10): its deposits and its handler. */

const T0 = new Date('2026-11-18T09:00:00.000Z');
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(T0.getTime() - days * DAY);

let db: TestDatabase;
let sql: pg.Pool;
let api: TestApi;
let worker: INestApplicationContext;
let handler: CompareStarJobs;
let owner: string;
const clock = new TestClock(T0);
const writer = () => createDb(db.pool('worker'));
const job = (projectId: number) => makeJob('sync.compare_star_recompute', { project_id: projectId });

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  api = await startTestApi(db, { clock });
  worker = await bootstrapWorker({ source: workerSource(db), clock });
  handler = worker.get(CompareStarJobs);
  // The handler is called by the tests: the live worker would otherwise take the jobs the routes send.
  await stopLiveWork(worker);
  owner = await logIn(api, TEST_ROOT_EMAIL);
});
afterAll(async () => {
  await worker.close();
  await api.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    'TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, alerts, people, sync_runs RESTART IDENTITY CASCADE',
  );
  await sql.query('DELETE FROM pgboss.job');
});

async function compareJobs() {
  const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null; state: string }>(
    `SELECT data, singleton_key, state FROM pgboss.job WHERE name = 'sync.compare_star_recompute' ORDER BY created_on`,
  );
  return rows;
}

describe('sync.compare_star_recompute: the deposits (T03.10)', () => {
  it('T03.10 adding and removing a comparison repository deposit sync.compare_star_recompute in their transaction with singletonKey compare_star:<project_id>; two deposits while one waits make one', async () => {
    const project = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 11,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const waiting = [
      { data: { project_id: project.id }, singleton_key: `compare_star:${project.id}`, state: 'created' },
    ];
    const added = await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'knadh/listmonk' },
    });
    expect(added.status).toBe(201);
    expect(await compareJobs()).toEqual(waiting);
    // A second addition while the first job waits: still one job.
    await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'mautic/mautic' },
    });
    expect(await compareJobs()).toEqual(waiting);

    await sql.query('DELETE FROM pgboss.job');
    const { rows } = await sql.query<{ id: number }>("SELECT id FROM compare_repos WHERE full_name = 'knadh/listmonk'");
    expect(
      (await api.request('DELETE', `/api/projects/orbit/compare-repos/${rows[0]?.id}`, { cookie: owner })).status,
    ).toBe(204);
    expect(await compareJobs()).toEqual(waiting);
  });

  it('T03.10 a transaction annulled deposits nothing (the job goes with the write, option db of send)', async () => {
    const uow = api.app.get(UnitOfWork);
    await expect(
      uow.run(async ({ jobs }) => {
        await jobs.send('sync.compare_star_recompute', { project_id: 1 });
        throw new Error('annulled');
      }),
    ).rejects.toThrow('annulled');
    expect(await compareJobs()).toEqual([]);
  });
});

/** People as the sync of an "own" repository writes them (E1 through lifecycle), by lots of 500. */
async function stargazers(count: number): Promise<number> {
  const own = await makeProject(writer(), { repoFullName: 'acme/app', repoGithubId: 11 });
  const run = await writer().transaction((tx) => openRun(tx, { kind: 'own_repo', projectId: own.id }, T0));
  for (let from = 0; from < count; from += 500) {
    const lot: Stargazer[] = Array.from({ length: Math.min(500, count - from) }, (_, k) => ({
      githubId: 100_000 + from + k,
      login: `person${from + k}`,
      name: null,
      bio: null,
      company: null,
      blog: null,
      location: null,
      twitter: null,
      email: null,
      followers: 1,
      publicRepos: 1,
      githubCreatedAt: daysAgo(900),
      starredAt: daysAgo(10),
    }));
    await writer().transaction((tx) =>
      writeOwnRepoLot(
        tx,
        new RecordingJobSink(),
        { runId: run.id, projectId: own.id, stargazers: lot, pages: 5, cost: 1 },
        T0,
      ),
    );
  }
  // The lists read (fiche 13): complete for everybody unless a test says otherwise.
  await sql.query(`UPDATE starred_reads SET state = 'complete'`);
  return own.id;
}

async function personId(login: string): Promise<number> {
  const { rows } = await sql.query<{ id: number }>('SELECT id FROM people WHERE login = $1', [login]);
  const [row] = rows;
  if (row === undefined) throw new Error(`no person ${login}`);
  return row.id;
}

async function lastCompare(): Promise<Record<string, string | null>> {
  const { rows } = await sql.query<{ login: string; at: Date | null }>(
    `SELECT p.login, f.last_compare_starred_at AS at FROM people p JOIN person_facts f ON f.person_id = p.id
     WHERE f.last_compare_starred_at IS NOT NULL OR p.login IN ('person0', 'person1', 'person2', 'person3', 'person4')
     ORDER BY p.id`,
  );
  return Object.fromEntries(rows.map((row) => [row.login, row.at?.toISOString() ?? null]));
}

/** The state columns of every person and the count of their events: the job never changes them. */
async function stateSnapshot() {
  const people = await sql.query('SELECT id, enrich_state, pending_reason, queue_at FROM people ORDER BY id');
  const events = await sql.query('SELECT count(*)::int AS n FROM person_events');
  return { people: people.rows, events: events.rows };
}

describe('sync.compare_star_recompute: the handler (T03.10)', () => {
  it('T03.10 on 2,500 people, 3 slices sorted by id; the latest star on a comparison repository of a complete list, null otherwise; the state of the people untouched; replayed or resumed, the same state', async () => {
    const projectId = await stargazers(2500);
    const alt1 = await makeGithubRepo(writer(), { fullName: 'knadh/listmonk' });
    const alt2 = await makeGithubRepo(writer(), { fullName: 'mautic/mautic' });
    const other = await makeGithubRepo(writer(), { fullName: 'vuejs/vue' });
    await makeCompareRepo(writer(), { projectId, fullName: alt1.fullName, githubRepoId: alt1.id });
    await makeCompareRepo(writer(), { projectId, fullName: alt2.fullName, githubRepoId: alt2.id });
    const [p0, p1, p2, p3, p4] = await Promise.all(
      ['person0', 'person1', 'person2', 'person3', 'person4'].map((login) => personId(login)),
    );
    if (p0 === undefined || p1 === undefined || p2 === undefined || p3 === undefined || p4 === undefined)
      throw new Error('no person');
    // person0: two alternatives and another repository: the latest on an alternative.
    await makeAudienceStar(writer(), { projectId, personId: p0, repoId: alt1.id, starredAt: daysAgo(40) });
    await makeAudienceStar(writer(), { projectId, personId: p0, repoId: alt2.id, starredAt: daysAgo(12) });
    await makeAudienceStar(writer(), { projectId, personId: p0, repoId: other.id, starredAt: daysAgo(2) });
    // person1 hidden, person2 capped, person3 pending: null whatever their stars; person4: no star on an alternative.
    for (const id of [p1, p2, p3])
      await makeAudienceStar(writer(), { projectId, personId: id, repoId: alt1.id, starredAt: daysAgo(5) });
    await makeAudienceStar(writer(), { projectId, personId: p4, repoId: other.id, starredAt: daysAgo(5) });
    await sql.query(`UPDATE starred_reads SET state = 'hidden' WHERE person_id = $1`, [p1]);
    await sql.query(`UPDATE starred_reads SET state = 'capped' WHERE person_id = $1`, [p2]);
    await sql.query(`UPDATE starred_reads SET state = 'pending' WHERE person_id = $1`, [p3]);
    const before = await stateSnapshot();

    const result = await handler.recompute(job(projectId));
    expect(result).toEqual({ slices: 3, changed: 1 });
    const expected = {
      person0: daysAgo(12).toISOString(),
      person1: null,
      person2: null,
      person3: null,
      person4: null,
    };
    expect(await lastCompare()).toEqual(expected);
    expect(await stateSnapshot()).toEqual(before);

    // Replayed (runJobTwice): the same state.
    await runJobTwice(async (replayed) => {
      await handler.recompute(replayed);
    }, job(projectId));
    expect(await lastCompare()).toEqual(expected);

    // Interrupted after its first slice (values wrong beyond it), then resumed from the start: the same state.
    await sql.query(`UPDATE person_facts SET last_compare_starred_at = $1 WHERE person_id > 1000`, [daysAgo(1)]);
    await sql.query(`UPDATE person_facts SET last_compare_starred_at = NULL WHERE person_id = $1`, [p0]);
    await writer().transaction((tx) => recomputeCompareStarSlice(tx, { projectId, afterId: 0 }));
    expect((await lastCompare()).person0).toBe(expected.person0);
    await handler.recompute(job(projectId));
    expect(await lastCompare()).toEqual(expected);
    expect(await stateSnapshot()).toEqual(before);

    // After the removal of the comparison repositories, every value is null.
    await sql.query('DELETE FROM compare_repos');
    await handler.recompute(job(projectId));
    expect(Object.values(await lastCompare()).every((value) => value === null)).toBe(true);
  });

  it('T03.10 through the real queue: a write whose send was merged into a waiting job, not yet committed when the worker takes that job, is in the result', async () => {
    const projectId = await stargazers(3);
    const alternative = await makeGithubRepo(writer(), { fullName: 'knadh/listmonk' });
    const p0 = await personId('person0');
    await makeAudienceStar(writer(), { projectId, personId: p0, repoId: alternative.id, starredAt: daysAgo(3) });
    await takenDuringWrite({
      worker,
      superuser: sql,
      queue: 'sync.compare_star_recompute',
      data: { project_id: projectId },
      handler: async (received) => {
        await handler.recompute(received);
      },
      write: async ({ tx, jobs }) => {
        await tx.execute(
          query`INSERT INTO compare_repos (project_id, full_name, github_repo_id) VALUES (${projectId}, 'knadh/listmonk', ${alternative.id})`,
        );
        await jobs.send('sync.compare_star_recompute', { project_id: projectId });
      },
    });
    expect((await lastCompare()).person0).toBe(daysAgo(3).toISOString());
  });
});
