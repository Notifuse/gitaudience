import { createDb } from '@gitaudience/db';
import type { INestApplicationContext } from '@nestjs/common';
import { makeLock, makeLockDossier, makePerson } from '@test/factories/index.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuthMaintenance } from '../auth/maintenance.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { EnrichmentJobs, PURGE_DOSSIERS_CRON } from './enrichment.jobs.js';

/** `enrichment.purge_dossiers` (fiche 03, fiche 14, v16 #108): its handler, its deduplication by UTC day, its schedule. */

const T0 = new Date('2026-11-18T04:00:00.000Z');
const MINUTE = 60_000;
const clock = new TestClock(T0);

let db: TestDatabase;
let sql: pg.Pool;
let worker: INestApplicationContext;
let jobs: EnrichmentJobs;
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  worker = await bootstrapWorker({ source: workerSource(db), clock });
  jobs = worker.get(EnrichmentJobs);
  await stopLiveWork(worker, ['enrichment.purge_dossiers', 'maintenance.purge']);
});
afterAll(async () => {
  await worker.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query('TRUNCATE people RESTART IDENTITY CASCADE');
  await sql.query(`DELETE FROM pgboss.job WHERE name = 'enrichment.purge_dossiers'`);
  clock.set(T0);
});

const ago = (ms: number) => new Date(T0.getTime() - ms);

/** A person with a lock and its dossier: the lock of this status, expired `expiredFor` ago (or not expired). */
async function dossier(status: 'active' | 'saved' | 'skipped' | 'failed', expiredFor: number | null) {
  const person = await makePerson(writer());
  const expiresAt = expiredFor === null ? new Date(T0.getTime() + 10 * MINUTE) : ago(expiredFor);
  const lock = await makeLock(writer(), {
    personId: person.id,
    status,
    createdAt: new Date(expiresAt.getTime() - 30 * MINUTE),
    expiresAt,
  });
  await makeLockDossier(writer(), { personId: person.id, lockId: lock.lockId }, { now: T0 });
  return person.id;
}

async function dossiers(): Promise<number[]> {
  const { rows } = await sql.query<{ person_id: number }>('SELECT person_id FROM lock_dossiers ORDER BY person_id');
  return rows.map((row) => row.person_id);
}

async function lockCount(): Promise<number> {
  const { rows } = await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM locks');
  return rows[0]?.n ?? 0;
}

async function purgeJobs(): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'enrichment.purge_dossiers'`,
  );
  return rows[0]?.n ?? 0;
}

const send = () => worker.get(UnitOfWork).run(({ jobs: queue }) => queue.send('enrichment.purge_dossiers', {}));

describe('T03.12 enrichment.purge_dossiers (v16, #108)', () => {
  it('T03.12 deletes the dossiers whose lock is no longer active or expired more than an hour ago; keeps those of an active lock not expired and of a lock expired less than an hour ago; the lock rows stay; replayed, nothing more', async () => {
    const live = await dossier('active', null);
    const recent = await dossier('active', 30 * MINUTE);
    const old = await dossier('active', 61 * MINUTE);
    const saved = await dossier('saved', null);
    const skipped = await dossier('skipped', null);
    const failed = await dossier('failed', 5 * MINUTE);
    expect(await dossiers()).toEqual([live, recent, old, saved, skipped, failed]);
    await runJobTwice((job) => jobs.purge(job), makeJob('enrichment.purge_dossiers', {}));
    expect(await dossiers()).toEqual([live, recent]);
    expect(await lockCount()).toBe(6);
  });

  it('T03.12 on more than one slice of dossiers, every dossier aimed at goes', async () => {
    const kept = await dossier('active', null);
    for (let n = 0; n < 5; n += 1) await dossier('saved', null);
    expect(await jobs.purgeDossiers(2)).toBe(5);
    expect(await dossiers()).toEqual([kept]);
    expect(await jobs.purgeDossiers(2)).toBe(0);
  });

  it("T03.12 (revue de l'étape 4) a dossier skipped because it was locked during a slice is purged before the end: the purge waits for it in a last pass", async () => {
    const held = await dossier('saved', null);
    const other = await dossier('failed', null);
    const holder = await sql.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM lock_dossiers WHERE person_id = $1 FOR UPDATE', [held]);
      let done = false;
      const purging = jobs.purgeDossiers(10).then((deleted) => {
        done = true;
        return deleted;
      });
      await waitingOnALock();
      expect(done).toBe(false);
      expect(await dossiers()).toEqual([held]);
      await holder.query('COMMIT');
      expect(await purging).toBe(2);
    } finally {
      holder.release();
    }
    expect(await dossiers()).toEqual([]);
    expect(other).toBeGreaterThan(0);
  });

  it('T03.12 deduplicated by singletonSeconds 86400: two sends the same UTC day make one job; a send the same day after the end of the purge is refused; a send the next UTC day passes', async () => {
    expect(await send()).not.toBeNull();
    expect(await send()).toBeNull();
    expect(await purgeJobs()).toBe(1);
    // The slot is the UTC day: the start of a slot of 86,400 s counted from the epoch; no singletonKey.
    const { rows } = await sql.query<{ second_of_day: number; singleton_key: string | null }>(
      `SELECT (extract(epoch FROM singleton_on)::bigint % 86400)::int AS second_of_day, singleton_key
       FROM pgboss.job WHERE name = 'enrichment.purge_dossiers'`,
    );
    expect(rows).toEqual([{ second_of_day: 0, singleton_key: null }]);
    // The purge of the day is over: a send on the same day is refused still.
    await sql.query(
      `UPDATE pgboss.job SET state = 'completed', completed_on = now() WHERE name = 'enrichment.purge_dossiers'`,
    );
    expect(await send()).toBeNull();
    expect(await purgeJobs()).toBe(1);
    // The job of the day before: a send of the next UTC day passes.
    await sql.query(
      `UPDATE pgboss.job SET singleton_on = singleton_on - interval '1 day' WHERE name = 'enrichment.purge_dossiers'`,
    );
    expect(await send()).not.toBeNull();
    expect(await purgeJobs()).toBe(2);
  });

  it('T03.12 the schedule of the worker declares it at 0 4 * * * (UTC), with the throttling of its queue', async () => {
    const { rows } = await sql.query<{ cron: string; timezone: string | null; seconds: string | null }>(
      `SELECT cron, timezone, options->>'singletonSeconds' AS seconds FROM pgboss.schedule WHERE name = 'enrichment.purge_dossiers'`,
    );
    expect(rows).toEqual([{ cron: PURGE_DOSSIERS_CRON, timezone: 'UTC', seconds: '86400' }]);
    expect(PURGE_DOSSIERS_CRON).toBe('0 4 * * *');
  });

  it('T03.12 maintenance.purge touches no lock_dossiers', async () => {
    const saved = await dossier('saved', 3 * 24 * 60 * MINUTE);
    const handler = worker.get(AuthMaintenance);
    await runJobTwice((job) => handler.purge(job), makeJob('maintenance.purge', {}));
    expect(await dossiers()).toEqual([saved]);
  });
});

describe('T14.36 the purge of lock_dossiers (#108)', () => {
  it('T14.36 enrichment.purge_dossiers (by slices, replayed without effect) deletes the dossiers of the locks no longer active and of the locks expired more than an hour ago; keeps the active ones and those expired less than an hour ago; maintenance.purge does not touch them', async () => {
    const active = await dossier('active', null);
    const recent = await dossier('active', 59 * MINUTE);
    await dossier('active', 2 * 60 * MINUTE);
    await dossier('failed', null);
    await worker.get(AuthMaintenance).purge(makeJob('maintenance.purge', {}));
    expect(await dossiers()).toHaveLength(4);
    await runJobTwice((job) => jobs.purge(job), makeJob('enrichment.purge_dossiers', {}));
    expect(await dossiers()).toEqual([active, recent]);
  });
});

/** Waits until a backend of this database waits on a lock. */
async function waitingOnALock(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rows } = await sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) >= 1) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('no backend waits on a lock');
}
