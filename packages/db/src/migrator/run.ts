import pg from 'pg';
import { profileConnectionString } from '../connections.js';
import { adoptInitialMigration, assertCurrentInitialTag } from './adopt-init.js';
import { applyMigrations, ensureMigrationsTable, type MigrationLog, withMigrateLock } from './apply.js';
import { upgradeEmployerKeys } from './employer-keys.js';
import { readMigrations } from './files.js';
import { applyGrants } from './grants.js';
import { installJobsSchema } from './jobs-schema.js';
import { assertDatabaseOwner } from './roles.js';

export interface RunMigrateOptions {
  connectionString: string;
  /** Explicit, hash-checked conversion for existing pre-v1 installations. */
  adoptInitial?: boolean;
  migrationsDir: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: MigrationLog;
  /** Tries per migration (3 by default, model §8). */
  attempts?: number;
  /** `lock_timeout` of a `-- no-transaction` index file ('5min' by default, model §8). */
  indexLockTimeout?: string;
}

export interface RunMigrateResult {
  applied: string[];
}

/**
 * `gitaudience migrate` (model §8): checks database ownership, then, under an
 * advisory lock, applies the SQL migrations, creates or updates the pg-boss
 * schema and queues, closes PUBLIC access, and recomputes employer keys when
 * EMPLOYER_KEY_VERSION changed.
 */
export async function runMigrate(options: RunMigrateOptions): Promise<RunMigrateResult> {
  const migrations = await readMigrations(options.migrationsDir);
  const client = new pg.Client({
    connectionString: profileConnectionString(options.connectionString, 'migrate'),
    application_name: 'gitaudience-migrate',
  });
  await client.connect();
  try {
    await assertDatabaseOwner(client);
    return await withMigrateLock(
      client,
      async () => {
        if (options.adoptInitial) {
          const initial = migrations[0];
          if (initial === undefined) throw new Error('Missing init.sql');
          await adoptInitialMigration(client, initial);
        }
        await assertCurrentInitialTag(client);
        await ensureMigrationsTable(client);
        const applied = await applyMigrations(client, migrations, options);
        await installJobsSchema(options.connectionString, options.log);
        await applyGrants(client);
        // Last, under the same advisory lock (model §8, §4.6).
        await upgradeEmployerKeys(client, options.connectionString, options.now(), options.log);
        options.log.info('migrate finished', { applied: applied.length });
        return { applied };
      },
      options.sleep,
    );
  } finally {
    await client.end();
  }
}
