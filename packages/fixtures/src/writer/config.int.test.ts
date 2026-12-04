import { createDb } from '@gitaudience/db';
import { focusIssues, labelForm, storedConfigSchema, storedFocusRefSchema } from '@gitaudience/shared';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runSeed } from '../seed.js';
import { GENERATOR_VERSION } from '../version.js';
import { worldConfigV1, worldConfigV2, worldProfiles } from '../world/config.js';
import { daysBefore } from '../world/time.js';

/** Fiche 23 (v17, #107): the target profiles of the world as the writer persists them per project. */

const now = new Date('2026-11-18T00:00:00.000Z');
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await runSeed(createDb(db.pool('worker')), { scenario: 'dev', seed: 1, now, stage: 'full', reset: false });
}, 240_000);
afterAll(async () => {
  await db.drop();
});

describe('T23.28 target profiles of the world (#107), persisted', () => {
  it('T23.28 primary project orbit publishes P1 to P4 with v2; secondary project beacon stays on v1 with P1 to P3; GENERATOR_VERSION is 34', async () => {
    const sql = db.pool('superuser');
    const { rows: projectRows } = await sql.query<{ id: number; slug: string }>(
      'SELECT id, slug FROM projects ORDER BY id',
    );
    const orbitId = projectRows.find((row) => row.slug === 'orbit')?.id;
    const beaconId = projectRows.find((row) => row.slug === 'beacon')?.id;
    expect(orbitId).toBeDefined();
    expect(beaconId).toBeDefined();

    const { rows: versions } = await sql.query<{ name: string; version: number; published_at: Date; focus: unknown }>(
      `SELECT p.current_name AS name, v.version, v.published_at, v.focus
       FROM target_profile_versions v JOIN target_profiles p ON p.id = v.profile_id
       WHERE p.project_id = $1 ORDER BY p.display_order, v.version`,
      [orbitId],
    );
    const { rows: install } = await sql.query<{ published_at: Date }>(
      'SELECT published_at FROM config_versions WHERE project_id = $1 AND version = 1',
      [orbitId],
    );
    const v1At = install[0]?.published_at;
    expect(v1At).toBeInstanceOf(Date);
    expect(versions.map((row) => [row.name, row.version, row.published_at])).toEqual([
      [worldProfiles.p1.name, 1, v1At],
      [worldProfiles.p1.name, 2, daysBefore(now, 18)],
      [worldProfiles.p2.name, 1, v1At],
      [worldProfiles.p3.name, 1, v1At],
      [worldProfiles.p3.name, 2, daysBefore(now, 20)],
      [worldProfiles.p4.name, 1, daysBefore(now, 12)],
    ]);
    // P3 v2 is the focus reduced by the configuration v2 (its fact has_public_api removed).
    expect(versions[4]?.focus).toEqual([
      { fact_key: 'roles', option_key: 'agency' },
      { fact_key: 'employment', option_key: 'freelance' },
    ]);

    const { rows: profiles } = await sql.query<{ name: string; archived_at: Date | null }>(
      'SELECT current_name AS name, archived_at FROM target_profiles WHERE project_id = $1 ORDER BY display_order',
      [orbitId],
    );
    expect(profiles.map((row) => [row.name, row.archived_at])).toEqual([
      [worldProfiles.p1.name, null],
      [worldProfiles.p2.name, null],
      [worldProfiles.p3.name, daysBefore(now, 15)],
      [worldProfiles.p4.name, null],
    ]);
    const active = profiles.filter((row) => row.archived_at === null);
    expect(active).toHaveLength(3);
    expect(new Set(active.map((row) => labelForm(row.name))).size).toBe(3);

    // Writes of profiles on orbit: initial publication, reduction by v2, P1 v2, P3 archived, P4 created.
    const { rows: settings } = await sql.query<{
      slug: string;
      config_version: number;
      profiles_revision: number;
      config: unknown;
    }>(
      `SELECT p.slug, p.config_version, p.profiles_revision, c.config
         FROM projects p JOIN config_versions c ON c.project_id = p.id AND c.version = p.config_version
         ORDER BY p.id`,
    );
    expect(
      settings.map(({ slug, config_version, profiles_revision }) => ({ slug, config_version, profiles_revision })),
    ).toEqual([
      { slug: 'orbit', config_version: 2, profiles_revision: 5 },
      { slug: 'beacon', config_version: 1, profiles_revision: 1 },
    ]);
    const published = storedConfigSchema.parse(settings[0]?.config);
    // #142: the configurations of the world carry the default models of the sub-agents, never a light model.
    expect(settings[0]?.config).toMatchObject({
      subagents: { crawl: { model: 'sonnet', effort: 'medium' }, decision: { model: 'opus', effort: 'medium' } },
    });
    for (const name of active.map((row) => row.name)) {
      const current = versions.filter((item) => item.name === name).at(-1);
      const focus = storedFocusRefSchema.array().parse(current?.focus);
      expect(focusIssues(focus, published.facts), name).toEqual([]);
    }
    const { rows: beaconProfiles } = await sql.query<{ name: string; archived_at: Date | null }>(
      'SELECT current_name AS name, archived_at FROM target_profiles WHERE project_id = $1 ORDER BY display_order',
      [beaconId],
    );
    expect(beaconProfiles).toEqual([
      { name: worldProfiles.p1.name, archived_at: null },
      { name: worldProfiles.p2.name, archived_at: null },
      { name: worldProfiles.p3.name, archived_at: null },
    ]);
    expect(GENERATOR_VERSION).toBe(34);
  });
});

describe('T23.28 target profiles of the world (#107), at each publication', () => {
  it('T23.28 at each publication every reference of an active profile exists in the published configuration, never more than 5 active', () => {
    const atV1 = [worldProfiles.p1, worldProfiles.p2, worldProfiles.p3];
    for (const profile of atV1) expect(focusIssues(profile.focus, worldConfigV1.facts)).toEqual([]);
    for (const profile of [worldProfiles.p1, worldProfiles.p2, worldProfiles.p4]) {
      expect(focusIssues(profile.focus, worldConfigV2.facts)).toEqual([]);
    }
    expect(atV1.length).toBeLessThanOrEqual(5);
  });
});
