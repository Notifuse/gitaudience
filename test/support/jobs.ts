import {
  DEFAULT_DELETE_AFTER_SECONDS,
  DEFAULT_RETENTION_SECONDS,
  type JobSink,
  jobDataSchemas,
  jobQueues,
  type QueueName,
  type QueueOptions,
  type QueueSendDefaults,
  queueSendOptions,
} from '@gitaudience/shared';
import type { Job } from 'pg-boss';
import { PgBoss } from 'pg-boss';
import { expect } from 'vitest';
import type { z } from 'zod';
import { UnitOfWork, type UnitScope } from '../../apps/api/src/infra/db/unit-of-work.js';
import { JobWorker } from '../../apps/api/src/infra/jobs/job-worker.js';
import { JOB_BOSS } from '../../apps/api/src/infra/tokens.js';
import { bossQueueOptions } from '../../packages/db/src/migrator/jobs-schema.js';
import type { TestDatabase } from './postgres/database.js';

// The keys of the registry are exactly its queue names.
const queueNames = Object.keys(jobQueues) as QueueName[];

/** Options of the test queues (`test.ping`): a standard queue with the default retention. */
export const testQueueOptions: QueueOptions = {
  policy: 'standard',
  attempts: 3,
  retryDelaySeconds: 0,
  retryBackoff: false,
  expireInSeconds: 15 * 60,
  deleteAfterSeconds: DEFAULT_DELETE_AFTER_SECONDS,
  retentionSeconds: DEFAULT_RETENTION_SECONDS,
};

/** Creates queues as the owner role, as migrate does for the queues of the registry. */
export async function createQueues(
  db: TestDatabase,
  names: readonly string[],
  options: QueueOptions = testQueueOptions,
): Promise<void> {
  const boss = new PgBoss({
    connectionString: db.url('migrate'),
    schema: 'pgboss',
    max: 1,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', () => undefined);
  await boss.start();
  try {
    for (const name of names) await boss.createQueue(name, { policy: options.policy, ...bossQueueOptions(options) });
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}

/** Builds the job a handler receives from pg-boss. */
export function makeJob<T>(name: string, data: T, overrides: Partial<Job<T>> = {}): Job<T> {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name,
    data,
    expireInSeconds: 900,
    heartbeatSeconds: null,
    retryCount: 0,
    signal: new AbortController().signal,
    ...overrides,
  };
}

/**
 * Fiche 03: every handler is idempotent. Calls the handler twice with the
 * same job, as a retry would; the test then compares the state (T03.1).
 */
export async function runJobTwice<T>(handler: (job: Job<T>) => Promise<void>, job: Job<T>): Promise<void> {
  await handler(job);
  await handler({ ...job, retryCount: job.retryCount + 1 });
}

/** Polls until `check` is true; for waiting on a real queue only (T03.5). */
export async function eventually(check: () => Promise<boolean>, timeoutMs = 20_000, stepMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met before the timeout');
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

export interface RecordedJob {
  name: QueueName;
  data: unknown;
  options: QueueSendDefaults;
}

/**
 * A JobSink that records the jobs instead of sending them to pg-boss (tests,
 * and the same idea as the recording sender of the fictitious data, fiche
 * 23). Data is validated by the queue schema, as the UnitOfWork does.
 */
export class RecordingJobSink implements JobSink {
  readonly sent: RecordedJob[] = [];

  async send<Q extends QueueName>(name: Q, data: unknown): Promise<string> {
    const parsed: unknown = jobDataSchemas[name].parse(data);
    this.sent.push({ name, data: parsed, options: queueSendOptions(name, parsed) });
    return `recorded-${this.sent.length}`;
  }

  names(): QueueName[] {
    return this.sent.map((job) => job.name);
  }

  clear(): void {
    this.sent.length = 0;
  }
}

/**
 * Stops the live handlers of these queues in a worker of the tests, every
 * queue of the registry by default: the test calls the handlers directly,
 * and the jobs they send stay in `pgboss.job` for its assertions (no job
 * run behind its back). A handler at work is waited for, so that nothing
 * still writes when the next test truncates its tables (the deadlock of
 * `github.repo_lookup`, sent by the close of a pass, with the `TRUNCATE` of
 * the starred lists tests: revue V1 of step 15).
 */
export async function stopLiveWork(
  worker: { get(token: symbol): unknown },
  queues: readonly QueueName[] = queueNames,
): Promise<void> {
  // The worker of the tests provides its pg-boss under JOB_BOSS (apps/api/src/infra/tokens.ts).
  const boss = worker.get(JOB_BOSS) as PgBoss;
  for (const queue of queues) await boss.offWork(queue, { wait: true });
}

/** The queues that still have a live handler in a worker of the tests (none once `stopLiveWork` stopped them all). */
export function liveQueues(worker: { get(token: symbol): unknown }): string[] {
  // The worker of the tests provides its pg-boss under JOB_BOSS (apps/api/src/infra/tokens.ts).
  const boss = worker.get(JOB_BOSS) as PgBoss;
  return [...new Set(boss.getWipData().map((work) => work.name))].sort();
}

/** The queues of the starred lists (fiche 13), stopped in the tests that call their handlers directly. */
export const starredQueues: readonly QueueName[] = [
  'sync.starred_plan',
  'sync.starred_lot',
  'views.refresh_repo_counts',
];

/**
 * The queues of fiche 14 that a sync of an "own" repository sends to (the
 * draw of the calibration at the close of a first pass) or that a route
 * sends to (`people.bulk`): stopped in the tests that call the handlers of
 * the sync, so that the live worker does not draw nor write people while a
 * test truncates its tables (a deadlock seen in `make check`).
 */
export const enrichmentQueues: readonly QueueName[] = ['enrichment.calibration_draw', 'people.bulk'];

/** What `takenDuringWrite` needs of a worker of the tests. */
interface LiveWorker {
  get(token: unknown): unknown;
}

/**
 * The interleaving of a lost write (fiche 03, review of step 6), through
 * the real queue: a job of `queue` waits, due now; `write` runs in a
 * transaction of the UnitOfWork of the worker, sends to the queue (the send
 * is merged into the waiting job) and stays open; the live worker takes the
 * job meanwhile; only then does the write commit. Resolves once no job of
 * the queue is left waiting or running: the caller then checks that the
 * result holds the write.
 */
export async function takenDuringWrite<Q extends QueueName>(options: {
  worker: LiveWorker;
  superuser: { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> };
  queue: Q;
  data?: z.input<(typeof jobDataSchemas)[Q]>;
  handler: (job: Job<z.infer<(typeof jobDataSchemas)[Q]>>) => Promise<void>;
  write: (scope: UnitScope) => Promise<void>;
}): Promise<void> {
  const { worker, superuser, queue } = options;
  // The classes of the worker, read by their tokens (they are its providers).
  const uow = worker.get(UnitOfWork) as UnitOfWork;
  const jobWorker = worker.get(JobWorker) as JobWorker;
  const states = async () =>
    (
      (await superuser.query('SELECT state FROM pgboss.job WHERE name = $1', [queue])) as {
        rows: { state: string }[];
      }
    ).rows.map((row) => row.state);
  const initialData = (options.data ?? {}) as z.input<(typeof jobDataSchemas)[Q]>;
  await uow.run(({ jobs }) => jobs.send(queue, initialData));
  await superuser.query('UPDATE pgboss.job SET start_after = now() WHERE name = $1', [queue]);
  expect(await states()).toEqual(['created']);

  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let written: () => void = () => undefined;
  const sent = new Promise<void>((resolve) => {
    written = resolve;
  });
  const writing = uow.run(async (scope) => {
    await options.write(scope);
    written();
    await gate;
  });
  await sent;
  // The send was merged into the waiting job: still one job.
  expect(await states()).toEqual(['created']);
  await jobWorker.work(queue, options.handler, { pollingIntervalSeconds: 0.5 });
  try {
    await eventually(async () => !(await states()).includes('created'));
    // Time for a handler that would not wait for the write to finish its pass.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    release();
    await writing;
    await eventually(async () => (await states()).every((state) => state === 'completed'), 15_000);
  } finally {
    release();
    await stopLiveWork(worker, [queue]);
  }
}
