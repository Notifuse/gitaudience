import { createDb } from '@gitaudience/db';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { expect, it } from 'vitest';
import { runDemoReset, runSeed } from './seed.js';

const now = new Date('2026-11-18T00:00:00.000Z');
const tables = ['people', 'person_facts', 'stars', 'starred_reads', 'audience_stars'] as const;

it.each(['seed', 'reset'] as const)(
  'T23.6 / T23.11 %s makes fresh fixture cardinalities available to the query planner immediately',
  async (kind) => {
    const db = await createTestDatabase();
    try {
      const admin = db.pool('superuser');
      // Automatic analysis must not make this regression depend on the autovacuum timer.
      for (const table of tables) await admin.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
      const executor = createDb(db.pool('worker'));
      await runSeed(executor, { scenario: 'demo', people: 100, seed: 1, now, stage: 'full', reset: false });
      if (kind === 'reset') await runDemoReset(executor, { people: 200, seed: 1, now });
      for (const table of [...tables, 'audience_repo_counts']) {
        const actual = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
        const planned = await admin.query<{ n: number }>(
          'SELECT reltuples::int AS n FROM pg_class WHERE oid=$1::regclass',
          [table],
        );
        expect(actual.rows[0]?.n, table).toBeGreaterThan(0);
        expect(planned.rows[0]?.n, `${kind}: ${table} planner cardinality`).toBe(actual.rows[0]?.n);
      }
    } finally {
      await db.drop();
    }
  },
);
