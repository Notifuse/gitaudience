import { type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * `col IN ('a', 'b')` for a CHECK on a closed set of values (model §2,
 * conventions: text with CHECK, never a Postgres enum). The values are
 * constants of the code, written as SQL literals.
 */
export function inList(column: AnyPgColumn, values: readonly string[]): SQL {
  for (const value of values) {
    if (!/^[A-Za-z0-9_+-]+$/.test(value)) throw new Error(`unexpected value in a CHECK list: ${value}`);
  }
  return sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(', '))})`;
}

/**
 * `col ~ 'pattern'` for a CHECK on the shape of a key (#86: the keys of the
 * lists of the configuration). The pattern is a constant of the code; it
 * holds no quote.
 */
export function matches(column: AnyPgColumn, pattern: RegExp): SQL {
  if (pattern.source.includes("'") || pattern.flags !== '')
    throw new Error(`unexpected pattern in a CHECK: ${pattern}`);
  return sql`${column} ~ ${sql.raw(`'${pattern.source}'`)}`;
}
