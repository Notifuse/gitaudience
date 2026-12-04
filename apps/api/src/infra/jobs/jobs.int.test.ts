import { migrationsDir } from '@gitaudience/db/migrations-dir';
import { runMigrate } from '@gitaudience/db/migrator';
import {
  type JobSink,
  jobDataSchemas,
  jobQueueOptions,
  type QueueOptions,
  secretFieldAllowList,
  secretLikeFields,
} from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { apiSource, workerSource } from '@test/support/env.js';
import { createQueues, eventually, testQueueOptions } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { fixedNow, realSleep, silentLog } from '@test/support/runtime.js';
import { PgBoss } from 'pg-boss';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bootstrapApi } from '../../entrypoints/api.js';
import { bootstrapWorker } from '../../entrypoints/worker.js';
import { UnitOfWork } from '../db/unit-of-work.js';
import { JobWorker } from './job-worker.js';

const testRegistry = { ...jobDataSchemas, 'test.ping': z.strictObject({ n: z.number().int() }) };
type TestRegistry = typeof testRegistry;

let db: TestDatabase;
const apps: INestApplicationContext[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  await createQueues(db, ['test.ping']);
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
afterAll(async () => {
  await db.drop();
});

const ONE_DAY = 24 * 60 * 60;

interface QueueRow {
  name: string;
  policy: string;
  retry_limit: number;
  retry_delay: number;
  retry_backoff: boolean;
  expire_seconds: number;
  deletion_seconds: number;
  retention_seconds: number;
}

/** The pgboss.queue row expected for a queue of the registry ("3 essais" = 1 run + 2 retries). */
function queueRow(name: string, options: QueueOptions): QueueRow {
  return {
    name,
    policy: options.policy,
    retry_limit: options.attempts - 1,
    retry_delay: options.retryDelaySeconds,
    retry_backoff: options.retryBackoff,
    expire_seconds: options.expireInSeconds,
    deletion_seconds: options.deleteAfterSeconds,
    retention_seconds: options.retentionSeconds,
  };
}

async function queueRows(names: readonly string[]): Promise<QueueRow[]> {
  const { rows } = await db.pool('superuser').query<QueueRow>(
    `SELECT name, policy, retry_limit, retry_delay, retry_backoff, expire_seconds, deletion_seconds,
            retention_seconds
         FROM pgboss.queue WHERE name = ANY($1)`,
    [names],
  );
  return byName(rows);
}

function byName<T extends { name: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function countJobs(name: string): Promise<number> {
  const { rows } = await db
    .pool('superuser')
    .query('SELECT count(*)::int AS n FROM pgboss.job WHERE name = $1', [name]);
  return rows[0].n;
}

describe('jobs infrastructure', () => {
  it('T01.7 a job sent in a rolled-back transaction does not exist; sent in a committed one, it exists', async () => {
    const app = await bootstrapApi({ source: apiSource(db), port: 0, jobRegistry: testRegistry });
    apps.push(app);
    const uow = app.get<UnitOfWork<TestRegistry>>(UnitOfWork);

    await db.pool('superuser').query("DELETE FROM pgboss.job WHERE name = 'test.ping'");
    await expect(
      uow.run(async ({ tx, jobs }) => {
        await tx.execute('SELECT 1');
        await jobs.send('test.ping', { n: 1 });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await countJobs('test.ping')).toBe(0);

    const id = await uow.run(async ({ jobs }) => jobs.send('test.ping', { n: 2 }));
    expect(id).not.toBeNull();
    const { rows } = await db.pool('superuser').query('SELECT data FROM pgboss.job WHERE id = $1', [id]);
    expect(rows).toEqual([{ data: { n: 2 } }]);
  });

  it('T03.7 companies.recompute sent ten times in a row makes one job, which starts only after the 30 s delay', async () => {
    const app = await bootstrapApi({ source: apiSource(db), port: 0 });
    apps.push(app);
    const uow = app.get<UnitOfWork>(UnitOfWork);
    const superuser = db.pool('superuser');
    await superuser.query("DELETE FROM pgboss.job WHERE name = 'companies.recompute'");

    // The UnitOfWork's jobs are the JobSink that packages/db receives (applyPersonEvent).
    const sendThrough = (sink: JobSink) => sink.send('companies.recompute', { project_id: 1 });
    for (let i = 0; i < 10; i += 1) await uow.run(({ jobs }) => sendThrough(jobs));

    const { rows } = await superuser.query<{ n: number; delay: number; key: string }>(
      `SELECT count(*)::int AS n, min(extract(epoch FROM start_after - created_on))::int AS delay,
              min(singleton_key) AS key
         FROM pgboss.job WHERE name = 'companies.recompute'`,
    );
    expect(rows).toEqual([{ n: 1, delay: 30, key: 'companies.recompute:1' }]);

    const boss = new PgBoss({ connectionString: db.url('worker'), schema: 'pgboss', migrate: false, supervise: false });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      expect(await boss.fetch('companies.recompute')).toEqual([]);
      // The delay has passed: the single job runs once.
      await superuser.query("UPDATE pgboss.job SET start_after = now() WHERE name = 'companies.recompute'");
      expect(await boss.fetch('companies.recompute', { batchSize: 10 })).toHaveLength(1);
      expect(await boss.fetch('companies.recompute', { batchSize: 10 })).toEqual([]);
      // Sent while it runs: one more job is queued, so no recompute is lost (stately).
      await uow.run(({ jobs }) => jobs.send('companies.recompute', { project_id: 1 }));
      await uow.run(({ jobs }) => jobs.send('companies.recompute', { project_id: 1 }));
      expect(await countJobs('companies.recompute')).toBe(2);
    } finally {
      await boss.stop({ graceful: false, close: true });
    }
  });

  it('refuses job data that does not match its queue schema (zod at the frontier)', async () => {
    const app = await bootstrapApi({ source: apiSource(db), port: 0, jobRegistry: testRegistry });
    apps.push(app);
    const uow = app.get<UnitOfWork<TestRegistry>>(UnitOfWork);
    await expect(
      // @ts-expect-error: the data does not match the queue schema
      uow.run(async ({ jobs }) => jobs.send('test.ping', { n: 'one' })),
    ).rejects.toBeInstanceOf(z.ZodError);
  });

  it('T03.5 a job goes through the real queue: sent by the api, taken and completed by the worker', async () => {
    const api = await bootstrapApi({ source: apiSource(db), port: 0, jobRegistry: testRegistry });
    const worker = await bootstrapWorker({ source: workerSource(db), jobRegistry: testRegistry });
    apps.push(api, worker);
    await db.pool('superuser').query("DELETE FROM pgboss.job WHERE name = 'test.ping'");

    const handled: number[] = [];
    await worker
      .get<JobWorker<TestRegistry>>(JobWorker)
      .work('test.ping', async (job) => void handled.push(job.data.n), { pollingIntervalSeconds: 0.5 });
    const id = await api.get<UnitOfWork<TestRegistry>>(UnitOfWork).run(({ jobs }) => jobs.send('test.ping', { n: 42 }));
    if (id === null) throw new Error('job not sent');

    await eventually(async () => {
      const { rows } = await db.pool('superuser').query('SELECT state FROM pgboss.job WHERE id = $1', [id]);
      return rows[0]?.state === 'completed';
    });
    expect(handled).toEqual([42]);
  });

  it('T03.6 no job data schema has a field named like a secret, except github.manifest_exchange.code', () => {
    const found = Object.entries(jobDataSchemas).flatMap(([queue, schema]) => secretLikeFields(queue, schema));
    expect(found.filter((path) => !secretFieldAllowList.includes(path))).toEqual([]);
    expect(secretFieldAllowList).toEqual(['github.manifest_exchange.code']);
  });

  it('T03.6 the secret detector finds secret-like names at any depth', () => {
    const schema = z.object({
      repo_id: z.number(),
      auth: z.object({ apiKey: z.string() }),
      items: z.array(z.object({ accessToken: z.string() })),
      maybe: z.object({ client_secret: z.string() }).optional(),
    });
    expect(secretLikeFields('q', schema).sort()).toEqual(
      ['q.auth', 'q.auth.apiKey', 'q.items.accessToken', 'q.maybe.client_secret'].sort(),
    );
  });

  it('T03.6 the retention of the registry is 1 day for github.manifest_exchange and 7 days for the other queues', () => {
    expect(jobQueueOptions['github.manifest_exchange'].deleteAfterSeconds).toBe(ONE_DAY);
    for (const [name, options] of Object.entries(jobQueueOptions)) {
      if (name !== 'github.manifest_exchange') expect(options.deleteAfterSeconds, name).toBe(7 * ONE_DAY);
    }
  });

  it('T03.6 the registry deletes waiting jobs after 1 day for github.manifest_exchange and 14 days for the other queues', () => {
    expect(jobQueueOptions['github.manifest_exchange'].retentionSeconds).toBe(ONE_DAY);
    for (const [name, options] of Object.entries(jobQueueOptions)) {
      if (name !== 'github.manifest_exchange') expect(options.retentionSeconds, name).toBe(14 * ONE_DAY);
    }
  });

  it('T03.6 after migrate, each queue of the registry exists in pg-boss and deletes its waiting jobs after 1 day (github.manifest_exchange) or 14 days', async () => {
    for (const row of await queueRows(Object.keys(jobQueueOptions))) {
      expect(row.retention_seconds, row.name).toBe(row.name === 'github.manifest_exchange' ? 86_400 : 1_209_600);
    }
  });

  it('T03.6 after migrate, each queue of the registry exists in pg-boss and deletes its finished jobs after 1 day (github.manifest_exchange) or 7 days', async () => {
    const rows = await queueRows(Object.keys(jobQueueOptions));
    expect(rows.map((row) => row.name)).toEqual(
      byName(Object.keys(jobQueueOptions).map((name) => ({ name }))).map((row) => row.name),
    );
    for (const row of rows) {
      expect(row.deletion_seconds, row.name).toBe(row.name === 'github.manifest_exchange' ? 86_400 : 604_800);
    }
  });

  it('T03.6 migrate sets the options of each queue of the registry, and sets them back when they drift', async () => {
    const expected = byName(Object.entries(jobQueueOptions).map(([name, options]) => queueRow(name, options)));
    expect(await queueRows(Object.keys(jobQueueOptions))).toEqual(expected);

    await db
      .pool('superuser')
      .query(
        'UPDATE pgboss.queue SET deletion_seconds = 1, retention_seconds = 1, retry_limit = 0, retry_delay = 99, retry_backoff = NOT retry_backoff, expire_seconds = 1',
      );
    await runMigrate({
      connectionString: db.url('migrate'),
      migrationsDir,
      now: fixedNow(),
      sleep: realSleep,
      log: silentLog,
    });
    expect(await queueRows(Object.keys(jobQueueOptions))).toEqual(expected);
  });

  it('T03.6 sync.own_repo has heartbeatSeconds = 60 and expireInSeconds = 14 400 (#90 (8)); the other queues no heartbeat', async () => {
    expect(jobQueueOptions['sync.own_repo']).toMatchObject({ heartbeatSeconds: 60, expireInSeconds: 14_400 });
    const { rows } = await db
      .pool('superuser')
      .query<{ name: string; heartbeat_seconds: number | null; expire_seconds: number }>(
        'SELECT name, heartbeat_seconds, expire_seconds FROM pgboss.queue WHERE name = ANY($1) ORDER BY name',
        [Object.keys(jobQueueOptions)],
      );
    for (const row of rows) {
      if (row.name === 'sync.own_repo') expect(row).toMatchObject({ heartbeat_seconds: 60, expire_seconds: 14_400 });
      else expect(row.heartbeat_seconds).toBeNull();
    }
  });

  it('T12.16 through the real queue, a handler that lasts longer than its heartbeat is not retried while it beats', async () => {
    await createQueues(db, ['test.beat'], { ...testQueueOptions, heartbeatSeconds: 10, expireInSeconds: 3600 });
    const boss = new PgBoss({
      connectionString: db.url('worker'),
      schema: 'pgboss',
      max: 2,
      migrate: false,
      createSchema: false,
      superviseIntervalSeconds: 1,
      schedule: false,
    });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      const runs: number[] = [];
      let finished = false;
      await boss.work('test.beat', { pollingIntervalSeconds: 0.5 }, async ([job]) => {
        runs.push(job?.retryCount ?? -1);
        // 25 s: two and a half heartbeats, the supervision checking every second.
        await new Promise((resolve) => setTimeout(resolve, 25_000));
        finished = true;
      });
      const id = await boss.send('test.beat', {});
      await eventually(async () => finished, 50_000, 200);
      await eventually(async () => {
        const { rows } = await db.pool('superuser').query('SELECT state FROM pgboss.job WHERE id = $1', [id]);
        return rows[0]?.state === 'completed';
      });
      expect(runs).toEqual([0]);
    } finally {
      await boss.stop({ graceful: false, close: true });
    }
  }, 90_000);
});

describe('pg-boss 12 with the data roles (findings for the model §9.5)', () => {
  it('a data role can create a non-partitioned queue (no DDL needed)', async () => {
    for (const role of ['api', 'worker'] as const) {
      const boss = new PgBoss({
        connectionString: db.url(role),
        schema: 'pgboss',
        max: 1,
        migrate: false,
        supervise: false,
        schedule: false,
      });
      boss.on('error', () => undefined);
      await boss.start();
      try {
        await boss.createQueue(`probe.${role}`);
        expect(await boss.getQueue(`probe.${role}`)).not.toBeNull();
      } finally {
        await boss.stop({ graceful: false, close: true });
      }
    }
  });

  it('T00.10 the shared application owner can create a partitioned queue; startup keeps DDL disabled', async () => {
    const boss = new PgBoss({
      connectionString: db.url('worker'),
      schema: 'pgboss',
      max: 1,
      migrate: false,
      supervise: false,
      schedule: false,
    });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      await boss.createQueue('probe.partitioned', { partition: true });
      expect(await boss.getQueue('probe.partitioned')).toMatchObject({ partition: true });
    } finally {
      await boss.stop({ graceful: false, close: true });
    }
  });

  it('the worker role can run the maintenance of the queues (supervise)', async () => {
    const errors: unknown[] = [];
    const boss = new PgBoss({
      connectionString: db.url('worker'),
      schema: 'pgboss',
      max: 2,
      migrate: false,
      supervise: false,
      schedule: false,
    });
    boss.on('error', (error) => errors.push(error));
    await boss.start();
    try {
      await boss.supervise();
    } finally {
      await boss.stop({ graceful: false, close: true });
    }
    expect(errors).toEqual([]);
  });

  it('the worker role can declare a schedule', async () => {
    const boss = new PgBoss({
      connectionString: db.url('worker'),
      schema: 'pgboss',
      max: 1,
      migrate: false,
      supervise: false,
      schedule: false,
    });
    boss.on('error', () => undefined);
    await boss.start();
    try {
      await boss.schedule('test.ping', '0 3 * * *', { n: 1 });
      expect(await boss.getSchedules('test.ping')).toHaveLength(1);
      await boss.unschedule('test.ping');
    } finally {
      await boss.stop({ graceful: false, close: true });
    }
  });

  // Model §9.5: re-sending with the same singletonKey while the current job
  // runs, for each policy of the frozen version (input for fiche 03 and T03.7):
  // accepted = a second job is created, refused = send returns null.
  it.each([
    { policy: 'standard', second: 'accepted', third: 'accepted' },
    { policy: 'short', second: 'accepted', third: 'refused' },
    { policy: 'singleton', second: 'accepted', third: 'accepted' },
    { policy: 'stately', second: 'accepted', third: 'refused' },
    { policy: 'exclusive', second: 'refused', third: 'refused' },
  ] as const)(
    'a $policy queue: with the first job active, a second send with the same singletonKey is $second, a third is $third',
    async ({ policy, second, third }) => {
      const queue = `probe.key.${policy}`;
      await createQueues(db, [queue], { ...testQueueOptions, policy });
      const boss = new PgBoss({
        connectionString: db.url('worker'),
        schema: 'pgboss',
        max: 2,
        migrate: false,
        supervise: false,
        schedule: false,
      });
      boss.on('error', () => undefined);
      await boss.start();
      const outcome = (id: string | null) => (id === null ? 'refused' : 'accepted');
      try {
        const first = await boss.send(queue, { n: 1 }, { singletonKey: 'run:1' });
        const [active] = await boss.fetch(queue);
        expect(active?.id).toBe(first);
        expect(outcome(await boss.send(queue, { n: 2 }, { singletonKey: 'run:1' }))).toBe(second);
        expect(outcome(await boss.send(queue, { n: 3 }, { singletonKey: 'run:1' }))).toBe(third);
      } finally {
        await boss.stop({ graceful: false, close: true });
      }
    },
  );
});
