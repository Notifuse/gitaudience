import type { ClientBase } from 'pg';
import type { MigrationFile } from './files.js';

export class InitialMigrationHistoryError extends Error {
  constructor(reason: string) {
    super(
      `Initial migration history ${reason}. Stop api/worker, back up the database, then use migrate --adopt-init only for the unchanged initial SQL.`,
    );
    this.name = 'InitialMigrationHistoryError';
  }
}

/** Explicit operator action only; the caller holds the migration advisory lock. */
export async function adoptInitialMigration(client: ClientBase, initial: MigrationFile): Promise<boolean> {
  if (initial.tag !== 'init') throw new InitialMigrationHistoryError('does not match init.sql');
  await client.query('BEGIN');
  try {
    const { rows } = await client.query<{ tag: string; hash: string }>(
      "SELECT tag, hash FROM public.schema_migrations WHERE tag IN ('0000_init','init') FOR UPDATE",
    );
    if (rows.length !== 1) throw new InitialMigrationHistoryError('is missing or ambiguous');
    const row = rows[0];
    if (row === undefined || row.hash !== initial.hash)
      throw new InitialMigrationHistoryError('hash differs from init.sql');
    const changed = row.tag === '0000_init';
    if (changed)
      await client.query("UPDATE public.schema_migrations SET tag='init' WHERE tag='0000_init' AND hash=$1", [
        initial.hash,
      ]);
    await client.query('COMMIT');
    return changed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** An old tag must never make the initial DDL run a second time. */
export async function assertCurrentInitialTag(client: ClientBase): Promise<void> {
  const { rows } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present",
  );
  if (rows[0]?.present) {
    const old = await client.query("SELECT 1 FROM public.schema_migrations WHERE tag='0000_init'");
    if (old.rowCount !== 0) throw new InitialMigrationHistoryError('still uses the legacy tag 0000_init');
  }
}
