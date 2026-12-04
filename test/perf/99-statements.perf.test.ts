import { createDb } from '@gitaudience/db';
import { readDatabaseSize, readRelationSizes } from '@gitaudience/db/health/read';
import { afterAll, describe, expect, it } from 'vitest';
import { artefact, closePerfPools, perfPool, report } from './support.js';

/** T18.9: the 20 most expensive statements of the run (`pg_stat_statements`), kept as an artefact of the run. */

afterAll(closePerfPools);

describe('T18.9 the most expensive statements of the run', () => {
  it('T18.9 the 20 statements of pg_stat_statements with the most total time, written to .perf/pg_stat_statements.json', async () => {
    const superuser = perfPool('superuser');
    const { rows } = await superuser.query<{
      query: string;
      calls: string;
      total_ms: number;
      mean_ms: number;
      rows: string;
      shared_blks: string;
    }>(`
      SELECT left(query, 400) AS query, calls::text, round(total_exec_time::numeric, 1)::float8 AS total_ms,
             round(mean_exec_time::numeric, 2)::float8 AS mean_ms, rows::text,
             (shared_blks_hit + shared_blks_read)::text AS shared_blks
      FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY total_exec_time DESC
      LIMIT 20`);
    artefact('pg_stat_statements.json', rows);
    report({ test: 'T18.9', kind: 'statements', count: rows.length, topTotalMs: rows[0]?.total_ms });
    expect(rows.length).toBeGreaterThan(0);
  });

  it('T18.9 the size of the base and of each table and index (pg_total_relation_size, pg_relation_size), followed from one run to the next in the report', async () => {
    const db = createDb(perfPool('superuser'));
    report({ test: 'T18.9', kind: 'database', bytes: await readDatabaseSize(db) });
    // Every schema of the application (public, pgboss): a relation of another schema than public is named with it.
    const sizes = await readRelationSizes(db);
    for (const size of sizes) {
      const name = size.schema === 'public' ? size.name : `${size.schema}.${size.name}`;
      report({ test: 'T18.9', kind: size.kind, name, bytes: size.bytes });
    }
    expect(sizes.some((size) => size.name === 'audience_stars' && size.kind === 'table')).toBe(true);
    expect(sizes.some((size) => size.schema === 'pgboss' && size.kind === 'index')).toBe(true);
  });
});
