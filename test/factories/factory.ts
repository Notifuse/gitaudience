import type { Executor } from '@gitaudience/db';
import type { PgTable } from 'drizzle-orm/pg-core';

/**
 * Factory tooling (AGENTS.md §7): one function per table, valid defaults,
 * override per field, deterministic values (a sequence number, never
 * randomness). Each table brings its own factory with the feature that
 * creates it; person states are built with applyPersonEvent, never with a
 * direct UPDATE.
 */
export interface Factory<T extends PgTable> {
  /** Inserts one row and returns it. */
  make(db: Executor, overrides?: Partial<T['$inferInsert']>): Promise<T['$inferSelect']>;
  /** Values of the next row, without inserting it. */
  build(overrides?: Partial<T['$inferInsert']>): T['$inferInsert'];
  /** Restarts the sequence (between test files). */
  reset(): void;
}

export function defineFactory<T extends PgTable>(
  table: T,
  defaults: (sequence: number) => T['$inferInsert'],
): Factory<T> {
  let sequence = 0;
  const build = (overrides: Partial<T['$inferInsert']> = {}): T['$inferInsert'] => {
    sequence += 1;
    return { ...defaults(sequence), ...overrides };
  };
  return {
    build,
    async make(db, overrides) {
      const rows = await db.insert(table).values(build(overrides)).returning();
      const [row] = rows as T['$inferSelect'][]; // returning() without a selection returns full rows
      if (row === undefined) throw new Error('insert returned no row');
      return row;
    },
    reset() {
      sequence = 0;
    },
  };
}
