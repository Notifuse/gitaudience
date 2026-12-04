import { drizzle, type NodePgDatabase, type NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import type { Client, Pool, PoolClient } from 'pg';
import * as schema from './schema/index.js';

export type Schema = typeof schema;

/**
 * Executor passed as first parameter to every function of packages/db
 * (`db | tx`): the pool-backed database, the database bound to the
 * connection of the UnitOfWork's transaction, or a Drizzle transaction.
 */
export type Executor = PgDatabase<NodePgQueryResultHKT, Schema>;

/** A pool, a connection of the pool, or a single client (migrate: its transactions run on that client). */
export function createDb(client: Pool | PoolClient | Client): NodePgDatabase<Schema> {
  return drizzle(client, { schema, casing: 'snake_case' });
}
