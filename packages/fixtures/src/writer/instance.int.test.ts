import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed } from '../seed.js';

const now = new Date('2026-11-18T00:00:00.000Z');

const databases: TestDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

describe('the part of fiche 21 in the writer (fiche 23, step 1)', () => {
  it.each(['day1', 'full'] as const)(
    'finishes the onboarding on every project (onboarding_step = 9, v17) and writes instance_settings.name at stage %s',
    async (stage) => {
      const db = await createTestDatabase();
      databases.push(db);
      await runSeed(createDb(db.pool('worker')), { scenario: 'dev', seed: 1, now, stage, reset: false });
      const sql = db.pool('superuser');
      const { rows } = await sql.query('SELECT slug, onboarding_step, ai_goals FROM projects ORDER BY id');
      expect(rows).toEqual([
        { slug: 'orbit', onboarding_step: 9, ai_goals: ['customers'] },
        { slug: 'beacon', onboarding_step: 9, ai_goals: ['customers'] },
      ]);
      const { rows: inst } = await sql.query('SELECT name FROM instance_settings');
      expect(inst).toEqual([{ name: 'GitAudience dev' }]);
    },
  );
});
