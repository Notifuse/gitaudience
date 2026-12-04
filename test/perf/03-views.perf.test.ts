import { createDb } from '@gitaudience/db';
import { refreshRepoCounts } from '@gitaudience/db/reports/write';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePerfPools, perfPool, report } from './support.js';

/**
 * The writes of the whole base by one job, on the CI set: the refresh of
 * `audience_repo_counts` (T18.8). Time, memory and age of the oldest
 * transaction are reported. It leaves the base as it was (same content).
 * (v16 step 6) The full recomputation of the companies (T17.7) and the
 * routes of the screen Entreprises (T17.11): 06-companies.perf.test.ts,
 * after the files that read the base as generated (it writes enrichments).
 */

let worker: pg.Pool;
let superuser: pg.Pool;

beforeAll(() => {
  worker = perfPool('worker');
  superuser = perfPool('superuser');
});
afterAll(closePerfPools);

/** Polls the age of the oldest open transaction of the database while `run` runs. */
async function watchingTransactions<T>(run: () => Promise<T>): Promise<{ result: T; oldestMs: number; ms: number }> {
  let oldestMs = 0;
  let done = false;
  const watch = (async () => {
    while (!done) {
      const { rows } = await superuser.query<{ ms: number | null }>(`
        SELECT (extract(epoch FROM max(clock_timestamp() - xact_start)) * 1000)::float8 AS ms
        FROM pg_stat_activity WHERE datname = current_database() AND xact_start IS NOT NULL AND pid <> pg_backend_pid()`);
      oldestMs = Math.max(oldestMs, rows[0]?.ms ?? 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  const start = performance.now();
  try {
    const result = await run();
    return { result, oldestMs: Math.round(oldestMs), ms: Math.round(performance.now() - start) };
  } finally {
    done = true;
    await watch;
  }
}

async function tempBytes(): Promise<number> {
  const { rows } = await superuser.query<{ bytes: string }>(
    'SELECT temp_bytes::text AS bytes FROM pg_stat_database WHERE datname = current_database()',
  );
  return Number(rows[0]?.bytes ?? 0);
}

describe('T18.8 refresh of audience_repo_counts on the CI set', () => {
  it('T18.8 REFRESH MATERIALIZED VIEW CONCURRENTLY: duration, memory (temporary files) and age of the oldest transaction during the refresh, reported', async () => {
    const db = createDb(worker);
    const before = await tempBytes();
    const measured = await watchingTransactions(() => db.transaction((tx) => refreshRepoCounts(tx, new Date())));
    const temp = (await tempBytes()) - before;
    const { rows } = await superuser.query<{ n: number; bytes: string }>(
      `SELECT count(*)::int AS n, pg_total_relation_size('audience_repo_counts')::text AS bytes FROM audience_repo_counts`,
    );
    report({
      test: 'T18.8',
      kind: 'refresh',
      ms: measured.ms,
      tempBytes: temp,
      oldestTransactionMs: measured.oldestMs,
      rows: rows[0]?.n,
      viewBytes: Number(rows[0]?.bytes),
    });
    expect(rows[0]?.n).toBeGreaterThan(0);
  });
});
