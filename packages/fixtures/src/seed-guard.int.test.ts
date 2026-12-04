import { createDb } from '@gitaudience/db';
import { makeCompareRepo, makeGithubApp, makeMember, makePerson, makeProject } from '@test/factories/index.js';
import { snapshot } from '@test/support/db-diff.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { PgBoss } from 'pg-boss';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed, type SeedOptions, SeedRefusedError } from './seed.js';
import { GENERATOR_VERSION } from './version.js';
import { NowBeforeRecordError } from './world/build.js';
import type { WriterStep } from './writer/writer.js';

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

async function instanceRow(db: TestDatabase): Promise<{ employer_key_version: number | null } | undefined> {
  const { rows } = await db
    .pool('superuser')
    .query<{ employer_key_version: number | null }>('SELECT employer_key_version FROM instance_settings');
  return rows[0];
}

async function jobStates(db: TestDatabase): Promise<string[]> {
  const { rows } = await db
    .pool('superuser')
    .query<{ state: string }>('SELECT state::text AS state FROM pgboss.job ORDER BY state::text');
  return rows.map((row) => row.state);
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

describe('guard of gitaudience seed — empty and real bases (T23.10)', () => {
  it('T23.10 an empty base is written: the marker is set last, with the scenario, the seed, now, the stage and the version', async () => {
    const db = await database();
    const result = await runSeed(worker(db), options);
    expect(result.reset).toBe(false);
    expect(await markerOf(db)).toEqual({
      scenario: 'dev',
      seed: 1,
      now: now.toISOString(),
      stage: 'full',
      generator_version: GENERATOR_VERSION,
    });
    expect(await pendingJobs(db)).toBe(0);
  });

  it('T23.10 an empty base: the row of instance_settings set by migrate and a waiting job are deleted before the writing, an active job stays', async () => {
    const db = await database();
    expect(await instanceRow(db)).toEqual({ employer_key_version: 1 });
    // A running job (as a demo.reset in progress would be), then a waiting one (stately queue).
    await sendPendingJob(db);
    await db.pool('superuser').query("UPDATE pgboss.job SET state = 'active', started_on = now()");
    await sendPendingJob(db);
    expect(await jobStates(db)).toEqual(['active', 'created']);

    await runSeed(worker(db), options);
    expect(await instanceRow(db)).toEqual({ employer_key_version: null });
    expect(await jobStates(db)).toEqual(['active']);
    expect(await markerOf(db)).toMatchObject({ scenario: 'dev', seed: 1 });
  });

  it('T23.10 a --now before the record of the public figures is refused, and no row changes', async () => {
    const db = await database();
    await sendPendingJob(db);
    const before = await snapshot(db.pool('superuser'));
    const jobs = await jobStates(db);
    await expect(runSeed(worker(db), { ...options, now: new Date('2026-11-16T00:00:00.000Z') })).rejects.toThrow(
      NowBeforeRecordError,
    );
    expect(await snapshot(db.pool('superuser'))).toEqual(before);
    expect(await jobStates(db)).toEqual(jobs);
  });

  it('T23.10 a base neither empty nor marked (a real instance) is refused, even with --reset, and no row changes', async () => {
    const db = await database();
    await makeMember(createDb(db.pool('superuser')));
    const before = await snapshot(db.pool('superuser'));
    expect(await refusal(runSeed(worker(db), options))).toBe('real_instance');
    expect(await refusal(runSeed(worker(db), { ...options, reset: true }))).toBe('real_instance');
    expect(await snapshot(db.pool('superuser'))).toEqual(before);
  });

  it('T23.10 a person alone makes the base not empty too', async () => {
    const db = await database();
    await makePerson(createDb(db.pool('superuser')));
    expect(await refusal(runSeed(worker(db), { ...options, reset: true }))).toBe('real_instance');
  });

  it('T23.10 a project, compare_repo, or github_apps row alone makes the base not empty', async () => {
    const repoBase = await database();
    await makeProject(createDb(repoBase.pool('superuser')));
    expect(await refusal(runSeed(worker(repoBase), { ...options, reset: true }))).toBe('real_instance');
    const compareBase = await database();
    const project = await makeProject(createDb(compareBase.pool('superuser')));
    await makeCompareRepo(createDb(compareBase.pool('superuser')), { projectId: project.id });
    expect(await refusal(runSeed(worker(compareBase), { ...options, reset: true }))).toBe('real_instance');
    const appBase = await database();
    await makeGithubApp(createDb(appBase.pool('superuser')));
    expect(await refusal(runSeed(worker(appBase), { ...options, reset: true }))).toBe('real_instance');
  });

  it('T23.10 an interrupted seed leaves a base neither empty nor marked, that --reset refuses', async () => {
    const db = await database();
    const failing: WriterStep = {
      step: 1,
      fiche: 'test',
      name: 'members then a failure',
      run: async ({ db: executor }) => {
        await makeMember(executor);
        throw new Error('interrupted');
      },
    };
    await expect(runSeed(worker(db), options, [failing])).rejects.toThrow('interrupted');
    expect(await markerOf(db)).toBeNull();
    expect(await refusal(runSeed(worker(db), { ...options, reset: true }))).toBe('real_instance');
  });
});
