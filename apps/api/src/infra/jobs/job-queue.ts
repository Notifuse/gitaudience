import { JOB_SENDERS_SHARED_LOCK_SQL } from '@gitaudience/db';
import { jobSendersLockKey, queueSendOptions } from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Db as IDatabase, PgBoss, SendOptions } from 'pg-boss';
import type { z } from 'zod';
import { JOB_BOSS } from '../tokens.js';
import { type DefaultRegistry, JOB_REGISTRY, type JobRegistry, parseJobData, queueSchema } from './registry.js';

/** Options a caller may set on a job; the connection is chosen by the UnitOfWork. */
export type JobSendOptions = Omit<SendOptions, 'db'>;

/**
 * Sends jobs (api and worker). Data is validated by the queue's schema. Jobs
 * are sent through the UnitOfWork only, inside its transaction (option `db`
 * of pg-boss `send`): there is no send outside a transaction.
 */
@Injectable()
export class JobQueue<R extends JobRegistry = DefaultRegistry> {
  constructor(
    @Inject(JOB_BOSS) private readonly boss: PgBoss,
    @Inject(JOB_REGISTRY) private readonly registry: R,
  ) {}

  /** Validates the data of a job against its queue schema (zod at the frontier). */
  parse<Q extends keyof R & string>(name: Q, data: unknown): z.infer<R[Q]> {
    return parseJobData(queueSchema(this.registry, name), data);
  }

  /**
   * The queue bound to a transaction connection: the only way to send a job
   * (fiche 03: a derived job is sent inside the transaction of its write).
   * The send defaults of the queue (`singletonKey`, `singletonSeconds`, delay) apply first.
   */
  bind(db: IDatabase): TransactionJobs<R> {
    return {
      send: async (name, data, options = {}) => {
        const parsed = this.parse(name, data);
        const defaults = queueSendOptions(name, parsed);
        // A queue whose handler computes again from a snapshot: its worker waits for this transaction to end
        // before it takes its snapshot (`afterSenders`, review of step 6).
        const lockKey = jobSendersLockKey(name, parsed);
        if (lockKey !== null) await db.executeSql(JOB_SENDERS_SHARED_LOCK_SQL, [lockKey]);
        return this.boss.send(name, parsed, {
          ...(defaults.singletonKey === undefined ? {} : { singletonKey: defaults.singletonKey }),
          ...(defaults.singletonSeconds === undefined ? {} : { singletonSeconds: defaults.singletonSeconds }),
          ...(defaults.startAfterSeconds === undefined ? {} : { startAfter: defaults.startAfterSeconds }),
          ...options,
          db,
        });
      },
    };
  }
}

export interface TransactionJobs<R extends JobRegistry = DefaultRegistry> {
  send<Q extends keyof R & string>(name: Q, data: z.input<R[Q]>, options?: JobSendOptions): Promise<string | null>;
}
