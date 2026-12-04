import { jobQueueOptions, type QueueOptions } from '@gitaudience/shared';
import { PgBoss } from 'pg-boss';
import { profileConnectionString } from '../connections.js';
import type { MigrationLog } from './apply.js';

export const JOBS_SCHEMA = 'pgboss';

/** The pg-boss options of a queue of the registry, except its policy. */
export function bossQueueOptions(options: QueueOptions) {
  return {
    retryLimit: options.attempts - 1,
    retryDelay: options.retryDelaySeconds,
    retryBackoff: options.retryBackoff,
    expireInSeconds: options.expireInSeconds,
    deleteAfterSeconds: options.deleteAfterSeconds,
    retentionSeconds: options.retentionSeconds,
    ...(options.heartbeatSeconds === undefined ? {} : { heartbeatSeconds: options.heartbeatSeconds }),
  };
}

/** An existing queue has another policy than the registry: pg-boss 12 cannot change it. */
export class QueuePolicyMismatchError extends Error {
  constructor(
    readonly queue: string,
    readonly actual: string,
    readonly expected: string,
  ) {
    super(
      `gitaudience migrate: queue ${queue} has the policy "${actual}" but the job registry asks for "${expected}". ` +
        'pg-boss cannot change the policy of an existing queue: a migration must delete and recreate the queue ' +
        '(its waiting jobs are lost). Nothing was changed.',
    );
    this.name = 'QueuePolicyMismatchError';
  }
}

/**
 * Creates or updates the pg-boss schema and the queues of the registry, as
 * the owner role (model §8: the api and the worker start pg-boss without
 * migration). A new queue gets its policy and options; an existing one gets
 * its options set back, and migrate stops before any change if its policy
 * differs from the registry.
 */
export async function installJobsSchema(
  connectionString: string,
  log: MigrationLog,
  queues: Readonly<Record<string, QueueOptions>> = jobQueueOptions,
): Promise<void> {
  const boss = new PgBoss({
    connectionString: profileConnectionString(connectionString, 'migrate'),
    schema: JOBS_SCHEMA,
    application_name: 'gitaudience-migrate',
    max: 2,
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', (error: unknown) =>
    log.warn('pg-boss error during migrate', { error: error instanceof Error ? error.message : String(error) }),
  );
  await boss.start();
  try {
    const entries = Object.entries(queues);
    const existing = new Map<string, string>();
    for (const [name, options] of entries) {
      const queue = await boss.getQueue(name);
      if (queue === null) continue;
      const actual = queue.policy ?? 'standard';
      if (actual !== options.policy) throw new QueuePolicyMismatchError(name, actual, options.policy);
      existing.set(name, actual);
    }
    for (const [name, options] of entries) {
      if (existing.has(name)) await boss.updateQueue(name, bossQueueOptions(options));
      else await boss.createQueue(name, { policy: options.policy, ...bossQueueOptions(options) });
    }
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}
