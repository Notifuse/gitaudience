import type { ClientBase } from 'pg';
import type { ConcurrentIndex, MigrationFile } from './files.js';

export interface MigrationLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface ApplyOptions {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: MigrationLog;
  /** Tries per migration (model §8: 3); an ordinary file is retried when `lock_timeout` is hit. */
  attempts?: number;
  /** `lock_timeout` of a `-- no-transaction` index file (model §8: 5min); reduced by the tests. */
  indexLockTimeout?: string;
}

export const DEFAULT_MIGRATION_ATTEMPTS = 3;
export const DEFAULT_INDEX_LOCK_TIMEOUT = '5min';

/** Key of the advisory lock held by migrate for its whole run. */
export const MIGRATE_LOCK_KEY = 72_416_001;

const LOCK_NOT_AVAILABLE = '55P03';

function sqlState(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/** A `-- no-transaction` index file that failed all its tries: an invalid index is dropped, nothing is recorded. */
export class InvalidIndexMigrationError extends Error {
  /**
   * `invalidLeft`: the invalid index could not be dropped after the last try either (the long transaction still
   * holds the table); the next run of migrate drops it before its first try (model §8).
   */
  constructor(tag: string, index: ConcurrentIndex, attempts: number, cause: unknown, invalidLeft = false) {
    super(
      `Migration ${tag}: index ${index.name} could not be ${index.action === 'create' ? 'created valid' : 'dropped'} ` +
        `after ${attempts} tries ` +
        `(last error: ${cause instanceof Error ? cause.message : 'the index is invalid'}). ` +
        (invalidLeft
          ? `The invalid index ${index.name} could not be dropped either; it will be dropped by the next run. `
          : 'The invalid index was dropped. ') +
        'The migration is not recorded: run migrate again once no long transaction holds the table.',
      { cause },
    );
    this.name = 'InvalidIndexMigrationError';
  }
}

export class ModifiedMigrationError extends Error {
  constructor(tag: string) {
    super(`Migration ${tag} was modified after it was applied. A merged migration is never modified.`);
    this.name = 'ModifiedMigrationError';
  }
}

/** Delay between two tries of the advisory lock of migrate. */
export const MIGRATE_LOCK_POLL_MS = 200;

/**
 * Runs `work` while holding the session advisory lock of migrate. A second
 * migrate waits by polling `pg_try_advisory_lock`, not by a blocking
 * `pg_advisory_lock`: a blocked statement keeps a transaction open, and a
 * `CREATE INDEX CONCURRENTLY` run by the first migrate would wait for it
 * while it waits for the first migrate (a deadlock).
 */
export async function withMigrateLock<T>(
  client: ClientBase,
  work: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1) AS locked', [
      MIGRATE_LOCK_KEY,
    ]);
    if (rows[0]?.locked === true) break;
    await sleep(MIGRATE_LOCK_POLL_MS);
  }
  try {
    return await work();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATE_LOCK_KEY]);
  }
}

export async function ensureMigrationsTable(client: ClientBase): Promise<void> {
  await client.query(`CREATE TABLE IF NOT EXISTS public.schema_migrations (
  tag text PRIMARY KEY,
  hash text NOT NULL,
  applied_at timestamptz NOT NULL
)`);
}

/**
 * Applies the migrations not yet recorded (model §8). An ordinary file runs in
 * one transaction that starts with `lock_timeout = 3s`, retried when the lock
 * is not available. A `-- no-transaction` file (a single CREATE or DROP INDEX
 * CONCURRENTLY) runs with `lock_timeout = 5min` and `statement_timeout = 0`,
 * set back afterwards; an invalid index is dropped before each try and the
 * index must be valid before the migration is recorded. Returns the applied
 * tags.
 */
export async function applyMigrations(
  client: ClientBase,
  migrations: readonly MigrationFile[],
  options: ApplyOptions,
): Promise<string[]> {
  const attempts = options.attempts ?? DEFAULT_MIGRATION_ATTEMPTS;
  const { rows } = await client.query<{ tag: string; hash: string }>('SELECT tag, hash FROM public.schema_migrations');
  const applied = new Map(rows.map((row) => [row.tag, row.hash]));
  const done: string[] = [];

  for (const migration of migrations) {
    const previousHash = applied.get(migration.tag);
    if (previousHash !== undefined) {
      if (previousHash !== migration.hash) throw new ModifiedMigrationError(migration.tag);
      continue;
    }
    if (migration.concurrentIndex !== undefined) {
      await applyConcurrentIndex(client, migration, migration.concurrentIndex, attempts, options);
    } else {
      await applyInTransaction(client, migration, attempts, options);
    }
    options.log.info('migration applied', { tag: migration.tag });
    done.push(migration.tag);
  }
  return done;
}

function recordMigration(client: ClientBase, migration: MigrationFile, appliedAt: Date): Promise<unknown> {
  return client.query('INSERT INTO public.schema_migrations (tag, hash, applied_at) VALUES ($1, $2, $3)', [
    migration.tag,
    migration.hash,
    appliedAt,
  ]);
}

async function applyInTransaction(
  client: ClientBase,
  migration: MigrationFile,
  attempts: number,
  options: ApplyOptions,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await client.query('BEGIN');
      try {
        await client.query("SET LOCAL lock_timeout = '3s'");
        for (const statement of migration.statements) await client.query(statement);
        await recordMigration(client, migration, options.now());
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      return;
    } catch (error) {
      if (sqlState(error) !== LOCK_NOT_AVAILABLE || attempt >= attempts) throw error;
      options.log.warn('migration waiting for a lock, retrying', { tag: migration.tag, attempt });
      await options.sleep(1000 * attempt);
    }
  }
}

/** Validity of an index (`pg_index.indisvalid`), or null when it does not exist. */
async function indexValidity(client: ClientBase, name: string): Promise<boolean | null> {
  const { rows } = await client.query<{ valid: boolean | null }>(
    'SELECT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)) AS valid',
    [name],
  );
  return rows[0]?.valid ?? null;
}

async function dropIfInvalid(client: ClientBase, name: string): Promise<void> {
  if ((await indexValidity(client, name)) === false) {
    // The name comes from the migration file, checked by parseMigrationFile (identifier syntax only).
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
  }
}

async function applyConcurrentIndex(
  client: ClientBase,
  migration: MigrationFile,
  index: ConcurrentIndex,
  attempts: number,
  options: ApplyOptions,
): Promise<void> {
  const { rows } = await client.query<{ lock: string; statement: string }>(
    "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement",
  );
  const before = rows[0];
  if (before === undefined) throw new Error('migrate: cannot read the session settings');
  await client.query("SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', '0', false)", [
    options.indexLockTimeout ?? DEFAULT_INDEX_LOCK_TIMEOUT,
  ]);
  try {
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        if (index.action === 'create') await dropIfInvalid(client, index.name);
        for (const statement of migration.statements) await client.query(statement);
        if (index.action === 'drop' || (await indexValidity(client, index.name)) === true) {
          await recordMigration(client, migration, options.now());
          return;
        }
        lastError = undefined;
      } catch (error) {
        lastError = error;
      }
      options.log.warn('index migration without a valid index', { tag: migration.tag, index: index.name, attempt });
      if (attempt < attempts) await options.sleep(1000 * attempt);
    }
    let invalidLeft = false;
    if (index.action === 'create') {
      // The cleanup waits for the same transactions as the index: still blocked, it must not hide the error that
      // names the index (model §8); the next run drops the invalid index before its first try.
      try {
        await dropIfInvalid(client, index.name);
      } catch (error) {
        if (sqlState(error) !== LOCK_NOT_AVAILABLE) throw error;
        invalidLeft = true;
        options.log.warn('invalid index left after the last try, dropped by the next run', {
          tag: migration.tag,
          index: index.name,
        });
      }
    }
    throw new InvalidIndexMigrationError(migration.tag, index, attempts, lastError, invalidLeft);
  } finally {
    await client.query("SELECT set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false)", [
      before.lock,
      before.statement,
    ]);
  }
}
