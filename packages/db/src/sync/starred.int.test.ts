import { makeAudienceStar, makeGithubRepo, makePerson, makeProject, makeStarredRead } from '@test/factories/index.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { upsertListedRepos } from '../catalog/write.js';
import { createDb } from '../client.js';
import { refreshRepoCounts } from '../reports/write.js';
import { finishStarredLot, planStarredPass } from './write.js';

/** The passes of starred lists at the level of the queries (fiche 13): the end of the lots, the view. */

const NOW = new Date('2026-11-18T03:00:00.000Z');

let db: TestDatabase;
let sql: pg.Pool;
let pool: pg.Pool;
let projectId: number;
/** One pool of 5 connections: the transactions run at once take one connection each. */
const worker = () => createDb(pool);

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  pool = db.pool('worker');
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await sql.query('TRUNCATE projects, people, github_repos, sync_runs RESTART IDENTITY CASCADE');
  projectId = (await makeProject(worker())).id;
});

/** `count` people of the audience with a `pending` list. */
async function pendingAudience(count: number) {
  const ids: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const person = await makePerson(worker(), { projectId });
    await makeStarredRead(worker(), { projectId, personId: person.id });
    ids.push(person.id);
  }
  return ids;
}

async function runRow(runId: number) {
  const { rows } = await sql.query<{ status: string; done: number; expected: number; finished: boolean }>(
    'SELECT status, done, expected, finished_at IS NOT NULL AS finished FROM sync_runs WHERE id = $1',
    [runId],
  );
  return rows[0];
}

describe('end of the lots of a pass (fiche 13, model §3)', () => {
  it('T13.7 four lots that finish at the same time on four connections: done = expected = 4, the pass closed once, the refresh sent once', async () => {
    await pendingAudience(400);
    const plan = await worker().transaction((tx) =>
      planStarredPass(tx, new RecordingJobSink(), { projectId, kind: 'new' }, NOW),
    );
    if (plan.status !== 'planned') throw new Error(`no lots: ${plan.status}`);
    expect(plan.lots).toBe(4);
    const sinks = [0, 1, 2, 3].map(() => new RecordingJobSink());
    // Four transactions at once: four connections of the pool.
    const results = await Promise.all(
      [0, 1, 2, 3].map((lot) =>
        worker().transaction((tx) =>
          finishStarredLot(
            tx,
            sinks[lot] ?? new RecordingJobSink(),
            { runId: plan.runId, lot, failed: false, cost: 2 },
            NOW,
          ),
        ),
      ),
    );
    expect(results.filter((result) => result.counted)).toHaveLength(4);
    expect(results.filter((result) => result.closed)).toHaveLength(1);
    expect(sinks.flatMap((sink) => sink.names())).toEqual(['views.refresh_repo_counts']);
    expect(await runRow(plan.runId)).toEqual({ status: 'complete', done: 4, expected: 4, finished: true });
    expect((await sql.query('SELECT cost FROM sync_runs WHERE id = $1', [plan.runId])).rows).toEqual([{ cost: 8 }]);

    // Each lot finished again (a replay): nothing moves, nothing is sent.
    const again = new RecordingJobSink();
    for (const lot of [0, 1, 2, 3]) {
      const result = await worker().transaction((tx) =>
        finishStarredLot(tx, again, { runId: plan.runId, lot, failed: false, cost: 0 }, NOW),
      );
      expect(result).toEqual({ counted: false, closed: false });
    }
    expect(again.names()).toEqual([]);
    expect(await runRow(plan.runId)).toEqual({ status: 'complete', done: 4, expected: 4, finished: true });
  });

  it('T13.13 a lot finished failed closes the pass incomplete, also when another lot finishes last', async () => {
    await pendingAudience(150);
    const plan = await worker().transaction((tx) =>
      planStarredPass(tx, new RecordingJobSink(), { projectId, kind: 'new' }, NOW),
    );
    if (plan.status !== 'planned') throw new Error('no lots');
    await worker().transaction((tx) =>
      finishStarredLot(tx, new RecordingJobSink(), { runId: plan.runId, lot: 0, failed: true, cost: 0 }, NOW),
    );
    expect(await runRow(plan.runId)).toMatchObject({ status: 'running', done: 1 });
    await worker().transaction((tx) =>
      finishStarredLot(tx, new RecordingJobSink(), { runId: plan.runId, lot: 1, failed: false, cost: 0 }, NOW),
    );
    expect(await runRow(plan.runId)).toEqual({ status: 'incomplete', done: 2, expected: 2, finished: true });
  });
});

describe('audience_repo_counts (model §2.4, D4)', () => {
  it('T02.7 audience_repo_counts is refreshed CONCURRENTLY (its unique index exists): at least 3 people of the audience, hidden repositories and people out of the audience apart', async () => {
    const { rows: indexes } = await sql.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'audience_repo_counts' ORDER BY indexname`,
    );
    expect(indexes).toEqual([
      {
        indexname: 'audience_repo_counts_project_n',
        indexdef:
          'CREATE INDEX audience_repo_counts_project_n ON public.audience_repo_counts USING btree (project_id, n DESC)',
      },
      {
        indexname: 'audience_repo_counts_project_repo_id',
        indexdef:
          'CREATE UNIQUE INDEX audience_repo_counts_project_repo_id ON public.audience_repo_counts USING btree (project_id, repo_id)',
      },
    ]);
    const popular = await makeGithubRepo(worker());
    const rare = await makeGithubRepo(worker());
    const hidden = await makeGithubRepo(worker(), { isHidden: true });
    const people = [];
    for (let index = 0; index < 4; index += 1) people.push(await makePerson(worker(), { projectId }));
    const suspect = await makePerson(worker(), { projectId, suspectAuto: true });
    const outside = await makePerson(worker(), { projectId, inAudience: false });
    for (const person of [...people, suspect, outside]) {
      await makeAudienceStar(worker(), { projectId, personId: person.id, repoId: popular.id });
      await makeAudienceStar(worker(), { projectId, personId: person.id, repoId: hidden.id });
    }
    // rare: 2 people of the audience and the suspect: under 3.
    for (const person of [people[0], people[1], suspect]) {
      if (person !== undefined) await makeAudienceStar(worker(), { projectId, personId: person.id, repoId: rare.id });
    }

    // A reader during the refresh keeps the previous content (CONCURRENTLY); the worker refreshes it.
    const reader = await sql.connect();
    try {
      await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      expect((await reader.query('SELECT count(*)::int AS n FROM audience_repo_counts')).rows).toEqual([{ n: 0 }]);
      await worker().transaction((tx) => refreshRepoCounts(tx, NOW));
      expect((await reader.query('SELECT count(*)::int AS n FROM audience_repo_counts')).rows).toEqual([{ n: 0 }]);
      await reader.query('COMMIT');
    } finally {
      reader.release();
    }
    const { rows } = await sql.query('SELECT project_id, repo_id, n FROM audience_repo_counts ORDER BY n DESC');
    expect(rows).toEqual([{ project_id: projectId, repo_id: popular.id, n: 4 }]);
  });
});

describe('the metadata of a popular repository (fiche 13, revue L8)', () => {
  it('a transaction that rewrites the stale metadata of a repository does not hold the stars of other lots that reference it', async () => {
    const repo = await makeGithubRepo(worker(), { metaUpdatedAt: new Date(NOW.getTime() - 30 * 24 * 3_600_000) });
    const person = await makePerson(worker(), { projectId });
    const holder = await pool.connect();
    const other = await pool.connect();
    try {
      await holder.query('BEGIN');
      const { ids, metaUpdated } = await upsertListedRepos(
        createDb(holder),
        [{ githubId: repo.githubId, fullName: repo.fullName, description: null, stargazerCount: 7, topics: [] }],
        NOW,
      );
      expect(metaUpdated).toBe(1);
      expect(ids.get(repo.githubId)).toBe(repo.id);
      // Another lot inserts a star on the same repository meanwhile: its foreign key does not wait.
      await other.query(`SET lock_timeout = '500ms'`);
      await other.query(
        'INSERT INTO audience_stars (person_id, project_id, repo_id, starred_at) VALUES ($1, $2, $3, $4)',
        [person.id, projectId, repo.id, NOW],
      );
      await holder.query('COMMIT');
    } finally {
      holder.release();
      other.release();
    }
    const { rows } = await sql.query('SELECT stargazer_count FROM github_repos WHERE id = $1', [repo.id]);
    expect(rows).toEqual([{ stargazer_count: 7 }]);
  });
});
