import { createHash } from 'node:crypto';
import { createDb } from '@gitaudience/db';
import { calibrationSince, enrichmentRules } from '@gitaudience/shared';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed } from '../seed.js';
import { buildWorld } from '../world/build.js';

const now = new Date('2026-11-18T00:00:00.000Z');

const databases: TestDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

describe('the part of fiche 14 in the writer (fiche 23, step 4)', () => {
  it('draws the calibration per project as enrichment.calibration_draw does: seed fixture-<scenario>-<seed>, up to 50 people by md5(seed || github_id), completed by the most recent', async () => {
    const db = await createTestDatabase();
    databases.push(db);
    await runSeed(createDb(db.pool('worker')), { scenario: 'dev', seed: 1, now, stage: 'day1', reset: false });
    const world = buildWorld({ scenario: 'dev', seed: 1, now, stage: 'day1' });
    const sql = db.pool('superuser');
    const { rows: projectRows } = await sql.query<{ id: number; slug: string; phase: string; seed: string | null }>(
      'SELECT id, slug, enrichment_phase AS phase, calibration_seed AS seed FROM projects ORDER BY id',
    );
    expect(projectRows.map(({ slug, phase, seed }) => ({ slug, phase, seed }))).toEqual([
      { slug: 'orbit', phase: 'calibration', seed: 'fixture-dev-1' },
      { slug: 'beacon', phase: 'calibration', seed: 'fixture-dev-1' },
    ]);
    const since = calibrationSince(world.timeline.calibrationDraw).getTime();
    const md5 = (text: string) => createHash('md5').update(text, 'utf8').digest('hex');

    for (const project of projectRows) {
      const { rows: people } = await sql.query<{
        id: number;
        github_id: string;
        first_starred_at: Date;
        calibration: boolean;
        eligible: boolean;
      }>(
        `SELECT id, github_id::text, first_starred_at, calibration,
           (in_audience AND NOT suspect_effective AND (gone_at IS NULL OR gone_at > $1) AND first_starred_at <= $1)
             AS eligible
         FROM people WHERE project_id = $2 ORDER BY id`,
        [world.timeline.calibrationDraw, project.id],
      );
      const candidates = people.filter((person) => person.eligible);
      const recent = candidates
        .filter((person) => person.first_starred_at.getTime() >= since)
        .sort((a, b) => {
          const left = md5(`fixture-dev-1${a.github_id}`);
          const right = md5(`fixture-dev-1${b.github_id}`);
          return left < right ? -1 : left > right ? 1 : 0;
        });
      const older = candidates
        .filter((person) => person.first_starred_at.getTime() < since)
        .sort((a, b) => b.first_starred_at.getTime() - a.first_starred_at.getTime() || a.id - b.id);
      const drawn = people.filter((person) => person.calibration).map((person) => person.id);
      expect(drawn, project.slug).toHaveLength(Math.min(enrichmentRules.calibrationSize, candidates.length));
      expect(drawn, project.slug).toEqual(
        [...recent, ...older]
          .slice(0, enrichmentRules.calibrationSize)
          .map((person) => person.id)
          .sort((a, b) => a - b),
      );
    }
  });
});
