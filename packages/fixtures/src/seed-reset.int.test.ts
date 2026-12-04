import { createDb } from '@gitaudience/db';
import { makeExchangingApp, makeGithubApp, makePerson } from '@test/factories/index.js';
import { snapshot } from '@test/support/db-diff.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { PgBoss } from 'pg-boss';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed, type SeedOptions, SeedRefusedError } from './seed.js';

const now = new Date('2026-11-18T00:00:00.000Z');
const options: SeedOptions = { scenario: 'dev', seed: 1, now, stage: 'full', reset: false };

const databases: TestDatabase[] = [];
async function database(): Promise<TestDatabase> {
  const db = await createTestDatabase();
  databases.push(db);
  return db;
}
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

/** The worker role: `gitaudience seed` runs with it, its rights unchanged (fiche 23). */
const worker = (db: TestDatabase) => createDb(db.pool('worker'));

async function refusal(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof SeedRefusedError) return error.reason;
    throw error;
  }
  throw new Error('seed was not refused');
}

async function markerOf(db: TestDatabase): Promise<unknown> {
  const { rows } = await db.pool('superuser').query('SELECT fixture FROM instance_settings');
  return rows[0]?.fixture ?? null;
}

async function pendingJobs(db: TestDatabase): Promise<number> {
  const { rows } = await db
    .pool('superuser')
    .query<{ n: number }>("SELECT count(*)::int AS n FROM pgboss.job WHERE state IN ('created', 'retry')");
  return rows[0]?.n ?? 0;
}

async function sendPendingJob(db: TestDatabase): Promise<void> {
  const boss = new PgBoss({
    connectionString: db.url('worker'),
    schema: 'pgboss',
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
  });
  boss.on('error', () => undefined);
  await boss.start();
  try {
    await boss.send('companies.recompute', {}, { startAfter: 3600 });
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}

describe('guard of gitaudience seed — marked bases and --reset (T23.10)', () => {
  it('T23.10 a marked base is refused without --reset, and no row changes', async () => {
    const db = await database();
    await runSeed(worker(db), options);
    const before = await snapshot(db.pool('superuser'));
    expect(await refusal(runSeed(worker(db), { ...options, seed: 2 }))).toBe('marked_without_reset');
    expect(await snapshot(db.pool('superuser'))).toEqual(before);
  });

  it('T23.10 a marked base with a github_apps row is refused, even with --reset, and no row changes', async () => {
    const db = await database();
    await runSeed(worker(db), options);
    await makeGithubApp(createDb(db.pool('superuser')));
    const before = await snapshot(db.pool('superuser'));
    expect(await refusal(runSeed(worker(db), { ...options, reset: true }))).toBe('github_app');
    expect(await refusal(runSeed(worker(db), options))).toBe('github_app');
    expect(await snapshot(db.pool('superuser'))).toEqual(before);
  });

  it('T23.10 the guard counts the stored github_apps row: an exchange of more than an hour, read as "no App" by the api, still refuses', async () => {
    const db = await database();
    await runSeed(worker(db), options);
    await makeExchangingApp(createDb(db.pool('superuser')), new Date(now.getTime() - 3 * 3_600_000));
    expect(await refusal(runSeed(worker(db), { ...options, reset: true }))).toBe('github_app');
  });

  it('T23.10 a marked base with --reset is regenerated: its data and the waiting pg-boss jobs are deleted', async () => {
    const db = await database();
    await runSeed(worker(db), options);
    // Data left on the marked base (as a previous generation would), and a waiting job.
    const left = await makePerson(createDb(db.pool('superuser')));
    await sendPendingJob(db);
    expect(await pendingJobs(db)).toBe(1);

    const result = await runSeed(worker(db), { ...options, seed: 2, reset: true });
    expect(result.reset).toBe(true);
    // The person left is gone; the people are those of the new world (fiche 12 writes them).
    const { rows } = await db
      .pool('superuser')
      .query('SELECT count(*)::int AS n FROM people WHERE github_id = $1', [left.githubId]);
    expect(rows).toEqual([{ n: 0 }]);
    expect(await pendingJobs(db)).toBe(0);
    expect(await markerOf(db)).toMatchObject({ scenario: 'dev', seed: 2 });
    // Several full generations of the dev world (5 to 15 s each, more on a loaded machine): 60 s is for one.
  }, 180_000);
});
