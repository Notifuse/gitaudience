import { sql } from 'drizzle-orm';
import type { Executor } from '../client.js';

/** `SELECT 1`: the database of the process answers (route `GET /health`, fiche 00). */
export async function pingDatabase(db: Executor): Promise<void> {
  await db.execute(sql`SELECT 1`);
}

/** The size of a table (its indexes and TOAST included) or of an index, in a schema of the application. */
export interface RelationSize {
  schema: string;
  name: string;
  kind: 'table' | 'index';
  bytes: number;
}

/** The size of the base in bytes (T18.9, `make perf`). */
export async function readDatabaseSize(db: Executor): Promise<number> {
  const { rows } = await db.execute<{ bytes: string }>(sql`SELECT pg_database_size(current_database())::text AS bytes`);
  return Number(rows[0]?.bytes ?? 0);
}

/**
 * The size of every table, materialized view and index of every schema but
 * the catalogs (`public`, `pgboss`…; T18.9, fiche 18): a table by
 * `pg_total_relation_size` (indexes and TOAST included), an index by
 * `pg_total_relation_size` as well (fiche 18, T18.9); the tables first, the largest first.
 */
export async function readRelationSizes(db: Executor): Promise<RelationSize[]> {
  const { rows } = await db.execute<{ schema: string; name: string; kind: 'table' | 'index'; bytes: string }>(sql`
    SELECT r.schema, r.name, r.kind, r.size::text AS bytes
    FROM (
      SELECT n.nspname AS schema, c.relname AS name,
             CASE WHEN c.relkind IN ('i', 'I') THEN 'index' ELSE 'table' END AS kind,
             pg_total_relation_size(c.oid) AS size
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'm', 'i', 'I')
        AND n.nspname <> 'information_schema' AND left(n.nspname, 3) <> 'pg_'
    ) AS r
    ORDER BY r.kind DESC, r.size DESC, r.schema, r.name`);
  return rows.map((row) => ({ schema: row.schema, name: row.name, kind: row.kind, bytes: Number(row.bytes) }));
}
