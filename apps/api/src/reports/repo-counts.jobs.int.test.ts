import { createDb } from '@gitaudience/db';
import { refreshRepoCounts } from '@gitaudience/db/reports/write';
import type { INestApplicationContext } from '@nestjs/common';
import { makeAudienceStar, makeGithubRepo, makePerson, makeSyncRun, makeSyncRunLot } from '@test/factories/index.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, runJobTwice, starredQueues, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sql as query } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { RepoCountsJobs } from './repo-counts.jobs.js';

/** `views.refresh_repo_counts` (fiche 03, fiche 13): at the close of a pass, and every hour during the first pass. */

const T0 = new Date('2026-11-18T03:00:00.000Z');
const clock = new TestClock(T0);

let db: TestDatabase;
let sql: pg.Pool;
let worker: INestApplicationContext;
let jobs: RepoCountsJobs;
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  worker = await bootstrapWorker({ source: workerSource(db), clock });
  jobs = worker.get(RepoCountsJobs);
  await stopLiveWork(worker, starredQueues);
});
afterAll(async () => {
  await worker.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query('TRUNCATE people, github_repos, sync_runs RESTART IDENTITY CASCADE');
  await sql.query('REFRESH MATERIALIZED VIEW audience_repo_counts');
  clock.set(T0);
});

/** A repository starred by 3 people of the audience: one row of the view once refreshed. */
async function starredByThree() {
  const repo = await makeGithubRepo(writer());
  for (let index = 0; index < 3; index += 1) {
    const person = await makePerson(writer());
    await makeAudienceStar(writer(), { personId: person.id, repoId: repo.id });
  }
  return repo;
}

const counts = async () => (await sql.query('SELECT repo_id, n FROM audience_repo_counts')).rows;

describe('views.refresh_repo_counts (fiche 03)', () => {
  it('sent by the close of a pass: the view is refreshed; replayed, the same view', async () => {
    const repo = await starredByThree();
    expect(await counts()).toEqual([]);
    await runJobTwice((job) => jobs.refresh(job), makeJob('views.refresh_repo_counts', {}));
    expect(await counts()).toEqual([{ repo_id: repo.id, n: 3 }]);
  });

  it('the hourly schedule refreshes only during the first pass of the starred lists', async () => {
    const repo = await starredByThree();
    const hourly = makeJob('views.refresh_repo_counts', { hourly: true });
    // No pass: nothing.
    await jobs.refresh(hourly);
    expect(await counts()).toEqual([]);
    // The first starred_new pass runs: refreshed.
    const first = await makeSyncRun(writer(), {
      kind: 'starred_new',
      status: 'running',
      finishedAt: null,
      expected: 2,
    });
    await jobs.refresh(hourly);
    expect(await counts()).toEqual([{ repo_id: repo.id, n: 3 }]);
    // After it (closed with a lot finished without failure), a new pass running is no longer the first.
    await makeSyncRunLot(writer(), { runId: first.id, lot: 0, firstPersonId: 1, lastPersonId: 3, finishedAt: T0 });
    await sql.query(`UPDATE sync_runs SET status = 'complete', finished_at = $2 WHERE id = $1`, [first.id, T0]);
    await makeSyncRun(writer(), { kind: 'starred_new', status: 'running', finishedAt: null, expected: 1 });
    await makeAudienceStar(writer(), { personId: (await makePerson(writer())).id, repoId: repo.id });
    await jobs.refresh(hourly);
    expect(await counts()).toEqual([{ repo_id: repo.id, n: 3 }]);
  });

  it('the first pass does not end on a pass closed whose lots all failed (#91 (5), R5)', async () => {
    const repo = await starredByThree();
    const hourly = makeJob('views.refresh_repo_counts', { hourly: true });
    const failed = await makeSyncRun(writer(), {
      kind: 'starred_new',
      status: 'incomplete',
      finishedAt: T0,
      expected: 1,
    });
    await makeSyncRunLot(writer(), {
      runId: failed.id,
      lot: 0,
      firstPersonId: 1,
      lastPersonId: 3,
      finishedAt: T0,
      failed: true,
    });
    await makeSyncRun(writer(), { kind: 'starred_new', status: 'running', finishedAt: null, expected: 1 });
    await jobs.refresh(hourly);
    expect(await counts()).toEqual([{ repo_id: repo.id, n: 3 }]);
  });

  it('T13.16 connected as gitaudience, the refresh lifts its limits in its transaction and writes repo_counts_refreshed_at = now; replayed later, the same view and the later date', async () => {
    const repo = await starredByThree();
    const settings = await writer().transaction(async (tx) => {
      await refreshRepoCounts(tx, T0);
      const { rows } = await tx.execute<{ timeout: string; memory: string }>(
        query`SELECT current_setting('statement_timeout') AS timeout, current_setting('work_mem') AS memory`,
      );
      return rows[0];
    });
    expect(settings).toEqual({ timeout: '0', memory: '256MB' });
    // Outside the transaction, the limits of the role.
    const role = await db.pool('worker').query(`SELECT current_setting('statement_timeout') AS timeout`);
    expect(role.rows).toEqual([{ timeout: '2min' }]);
    const refreshedAt = async () =>
      (await sql.query('SELECT repo_counts_refreshed_at FROM instance_settings')).rows[0]?.repo_counts_refreshed_at;
    expect((await refreshedAt())?.toISOString()).toBe(T0.toISOString());
    const later = new Date(T0.getTime() + 3_600_000);
    clock.set(later);
    await jobs.refresh(makeJob('views.refresh_repo_counts', {}));
    expect(await counts()).toEqual([{ repo_id: repo.id, n: 3 }]);
    expect((await refreshedAt())?.toISOString()).toBe(later.toISOString());
  });
});
