import type { ClientBase, Pool } from 'pg';

export interface WaitOptions {
  /** Tag of the last migration of this image. */
  expectedTag: string;
  sleep: (ms: number) => Promise<void>;
  intervalMs?: number;
  onWait?: (expectedTag: string) => void;
}

export async function isMigrationApplied(db: Pool | ClientBase, tag: string): Promise<boolean> {
  const table = await db.query<{ present: boolean }>(
    "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present",
  );
  if (table.rows[0]?.present !== true) return false;
  try {
    const { rows } = await db.query('SELECT 1 FROM public.schema_migrations WHERE tag = $1', [tag]);
    return rows.length > 0;
  } catch (error) {
    // During the very first migrate, the table exists before its rights are given.
    if (isPermissionDenied(error)) return false;
    throw error;
  }
}

function isPermissionDenied(error: unknown): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === '42501';
}

/**
 * Fiche 00, model §8: the api and the worker wait, at start-up, until the last
 * migration of their image is applied.
 */
export async function waitForMigration(db: Pool | ClientBase, options: WaitOptions): Promise<void> {
  const interval = options.intervalMs ?? 2000;
  while (!(await isMigrationApplied(db, options.expectedTag))) {
    options.onWait?.(options.expectedTag);
    await options.sleep(interval);
  }
}
