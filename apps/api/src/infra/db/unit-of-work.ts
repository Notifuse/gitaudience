import { createDb, type Executor, withTransaction } from '@gitaudience/db';
import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { JobQueue, type TransactionJobs } from '../jobs/job-queue.js';
import type { DefaultRegistry, JobRegistry } from '../jobs/registry.js';
import { DB_POOL } from '../tokens.js';

export interface UnitScope<R extends JobRegistry = DefaultRegistry> {
  /** Executor bound to the transaction: pass it to the functions of packages/db. */
  tx: Executor;
  /** Jobs sent here are written in the same transaction (fiche 01, P10, D17). */
  jobs: TransactionJobs<R>;
}

/**
 * Opens a transaction, hands it to the functions of packages/db and sends the
 * derived jobs inside it: they exist only if the transaction commits (T01.7).
 */
@Injectable()
export class UnitOfWork<R extends JobRegistry = DefaultRegistry> {
  constructor(
    @Inject(DB_POOL) private readonly pool: Pool,
    @Inject(JobQueue) private readonly jobs: JobQueue<R>,
  ) {}

  async run<T>(work: (scope: UnitScope<R>) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, (client) =>
      work({
        tx: createDb(client),
        jobs: this.jobs.bind({ executeSql: (text: string, values?: unknown[]) => client.query(text, values) }),
      }),
    );
  }
}
