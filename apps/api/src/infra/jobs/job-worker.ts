import { waitForJobSenders } from '@gitaudience/db';
import { jobSendersLockKey, queueSendOptions } from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import type { Job, OffWorkOptions, PgBoss, ScheduleOptions, WorkOptions } from 'pg-boss';
import type { z } from 'zod';
import { DB_POOL, JOB_BOSS } from '../tokens.js';
import { type DefaultRegistry, JOB_REGISTRY, type JobRegistry, parseJobData, queueSchema } from './registry.js';

export type JobHandler<T> = (job: Job<T>) => Promise<void>;

/**
 * Worker side of the queues (worker process only, fiche 03): handlers and
 * schedules. The api never gets this provider, so it cannot declare a
 * schedule (T00.6).
 */
@Injectable()
export class JobWorker<R extends JobRegistry = DefaultRegistry> {
  constructor(
    @Inject(JOB_BOSS) private readonly boss: PgBoss,
    @Inject(JOB_REGISTRY) private readonly registry: R,
    @Inject(DB_POOL) private readonly pool: Pool,
  ) {}

  /**
   * Registers a handler; each job's data is parsed by its queue schema
   * before the handler runs. For a queue marked `afterSenders` (review of
   * step 6), the worker first waits for the transactions that hold the
   * shared lock of the queue when it starts to end (read in `pg_locks`,
   * never asking for the lock): the handler then takes its snapshot after
   * the writes whose send was merged into its job.
   */
  async work<Q extends keyof R & string>(
    name: Q,
    handler: JobHandler<z.infer<R[Q]>>,
    options: WorkOptions = {},
  ): Promise<string> {
    const schema = queueSchema(this.registry, name);
    return this.boss.work<object>(name, options, async (jobs) => {
      for (const job of jobs) {
        const parsed = parseJobData(schema, job.data);
        const lockKey = jobSendersLockKey(name, parsed);
        if (lockKey !== null) await waitForJobSenders(this.pool, lockKey);
        await handler({ ...job, data: parsed });
      }
    });
  }

  /**
   * A schedule of the worker. The throttling of its queue
   * (`singletonSeconds`, `enrichment.purge_dossiers`) applies to the jobs
   * the schedule sends, as to any other send (Provisional: the other send
   * defaults of a queue are left to its senders).
   */
  async schedule<Q extends keyof R & string>(
    name: Q,
    cron: string,
    data: z.input<R[Q]>,
    options: ScheduleOptions = {},
  ): Promise<void> {
    const parsed = parseJobData(queueSchema(this.registry, name), data);
    const { singletonSeconds } = queueSendOptions(name, parsed);
    await this.boss.schedule(name, cron, parsed, {
      ...(singletonSeconds === undefined ? {} : { singletonSeconds }),
      ...options,
    });
  }

  /** Stops claiming new jobs for a queue; idempotent (`wait: false` lets active handlers drain cleanly). */
  async offWork<Q extends keyof R & string>(name: Q, options?: OffWorkOptions): Promise<void> {
    await this.boss.offWork(name, options);
  }

  /** Removes the schedule of a queue, if any (a schedule is kept by pg-boss in the database). */
  async unschedule<Q extends keyof R & string>(name: Q): Promise<void> {
    await this.boss.unschedule(name);
  }
}
