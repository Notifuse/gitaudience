import {
  EMPLOYER_KEY_VERSION,
  type JobSink,
  jobDataSchemas,
  jobSendersLockKey,
  queueSendOptions,
} from '@gitaudience/shared';
import type pg from 'pg';
import { PgBoss } from 'pg-boss';
import { createDb } from '../client.js';
import { profileConnectionString } from '../connections.js';
import { readEmployerKeyVersion } from '../lifecycle/read.js';
import { type RecomputeEmployerKeysResult, recomputeEmployerKeys } from '../lifecycle/write.js';
import { JOB_SENDERS_SHARED_LOCK_SQL } from '../transaction.js';
import type { MigrationLog } from './apply.js';
import { JOBS_SCHEMA } from './jobs-schema.js';

/**
 * Last step of `gitaudience migrate` (model §8, §4.6), under its advisory
 * lock: when `instance_settings.employer_key_version` differs from
 * EMPLOYER_KEY_VERSION or is null, recomputes every
 * `person_facts.employer_key` (`recomputeEmployerKeys`). Its transactions
 * run on the client of migrate, and `companies.recompute` is sent on that
 * same connection, inside the last one, with the shared lock of its
 * senders (the barrier of the queue, precision 113). Returns null when nothing had to be
 * done.
 */
export async function upgradeEmployerKeys(
  client: pg.Client,
  connectionString: string,
  now: Date,
  log: MigrationLog,
): Promise<RecomputeEmployerKeysResult | null> {
  const db = createDb(client);
  const stored = await readEmployerKeyVersion(db);
  if (stored === EMPLOYER_KEY_VERSION) return null;

  const boss = new PgBoss({
    connectionString: profileConnectionString(connectionString, 'migrate'),
    schema: JOBS_SCHEMA,
    application_name: 'gitaudience-migrate',
    max: 1,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
  boss.on('error', (error: unknown) =>
    log.warn('pg-boss error during migrate', { error: error instanceof Error ? error.message : String(error) }),
  );
  await boss.start();
  try {
    // The transactions of a single client run on that client: sending on it sends inside the transaction.
    const onClient = { executeSql: (text: string, values?: unknown[]) => client.query(text, values) };
    const jobs: JobSink = {
      send: async (name, data) => {
        const parsed = jobDataSchemas[name].parse(data);
        const defaults = queueSendOptions(name, parsed);
        // The barrier of a queue recomputed from a snapshot (precision 113): the shared lock of its senders, held
        // until the commit of this transaction, as JobQueue takes it in the api and the worker.
        const lockKey = jobSendersLockKey(name, parsed);
        if (lockKey !== null) await client.query(JOB_SENDERS_SHARED_LOCK_SQL, [lockKey]);
        return boss.send(name, parsed, {
          ...(defaults.singletonKey === undefined ? {} : { singletonKey: defaults.singletonKey }),
          ...(defaults.startAfterSeconds === undefined ? {} : { startAfter: defaults.startAfterSeconds }),
          db: onClient,
        });
      },
    };
    const result = await recomputeEmployerKeys(db, () => jobs, { now });
    log.info('employer keys recomputed', { from: stored, to: EMPLOYER_KEY_VERSION, ...result });
    return result;
  } finally {
    await boss.stop({ graceful: false, close: true });
  }
}
