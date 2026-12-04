import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { findInvariantViolations } from './invariants.js';
import { runSeed, type SeedOptions } from './seed.js';
import { GENERATOR_VERSION } from './version.js';
import { worldPeople } from './world/build.js';
import { configTeamStep } from './writer/config.js';
import { onboardingStep } from './writer/instance.js';
import { type WriterStep, writerSteps } from './writer/writer.js';

const now = new Date('2026-11-18T00:00:00.000Z');
const options: SeedOptions = { scenario: 'dev', seed: 1, now, stage: 'full', reset: false };

const databases: TestDatabase[] = [];
async function database(): Promise<TestDatabase> {
  const db = await createTestDatabase();
  databases.push(db);
  return db;
}
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

/** The worker role: `gitaudience seed` runs with it, its rights unchanged (fiche 23). */
const worker = (db: TestDatabase) => createDb(db.pool('worker'));

async function markerOf(db: TestDatabase): Promise<unknown> {
  const { rows } = await db.pool('superuser').query('SELECT fixture FROM instance_settings');
  return rows[0]?.fixture ?? null;
}

async function jobStates(db: TestDatabase): Promise<string[]> {
  const { rows } = await db
    .pool('superuser')
    .query<{ state: string }>('SELECT state::text AS state FROM pgboss.job ORDER BY state::text');
  return rows.map((row) => row.state);
}

describe('seed --scenario dev on an empty base (T23.6)', () => {
  it('T23.6 creates orbit (250) and beacon (50), checkInvariants is green, marker is set, no pg-boss jobs nor github_apps, onboarding_step = 9 on both projects, no lock_dossiers', async () => {
    const db = await database();
    const { world } = await runSeed(worker(db), options);
    expect(await findInvariantViolations(worker(db), { kind: 'generated', world })).toEqual([]);
    expect(await markerOf(db)).toMatchObject({ scenario: 'dev', generator_version: GENERATOR_VERSION });
    expect(await jobStates(db)).toEqual([]);
    const sql = db.pool('superuser');
    const count = async (query: string) => (await sql.query<{ n: number }>(query)).rows[0]?.n;
    expect((await sql.query('SELECT slug, onboarding_step, mcp_server_name FROM projects ORDER BY id')).rows).toEqual([
      { slug: 'orbit', onboarding_step: 9, mcp_server_name: 'gitaudience-orbit' },
      { slug: 'beacon', onboarding_step: 9, mcp_server_name: 'gitaudience-beacon' },
    ]);
    expect(await count('SELECT count(*)::int AS n FROM github_apps')).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM lock_dossiers')).toBe(0);
    // person_emails.from_github: one row per public email of a profile (#109), kept by the sync through lifecycle.
    expect(await count('SELECT count(*)::int AS n FROM people WHERE email IS NOT NULL')).toBeGreaterThan(0);
    expect(await count('SELECT count(*)::int AS n FROM person_emails WHERE from_github')).toBe(
      await count('SELECT count(*)::int AS n FROM people WHERE email IS NOT NULL'),
    );
    // last_compare_starred_at: some complete lists star a comparison repository (model §4.6).
    expect(
      await count('SELECT count(*)::int AS n FROM person_facts WHERE last_compare_starred_at IS NOT NULL'),
    ).toBeGreaterThan(0);
  });

  it('T23.6 the jobs recorded are those the handlers send, the last pass of a repo is incomplete and its alert sync_incomplete is open (fiche 12; the marker of GET /api/instance: instance.int.test.ts)', async () => {
    const db = await database();
    const result = await runSeed(worker(db), options);
    const names = new Set(result.jobs.map((job) => job.name));
    for (const name of names) {
      expect([
        'companies.recompute',
        'mail.send',
        'sync.starred_plan',
        'enrichment.calibration_draw',
        'github.repo_lookup',
        'sync.starred_lot',
        'views.refresh_repo_counts',
        // The close of a pass of an "own" repository sends the reading of the organisations (#101) and of the
        // repositories (#144).
        'people.orgs',
        'people.repos',
        // The requalifications of the team (step 8, E11): the request sends people.bulk (fiche 14, #96).
        'people.bulk',
      ]).toContain(name);
    }
    expect(names.has('sync.starred_plan')).toBe(true);
    expect(names.has('enrichment.calibration_draw')).toBe(true);
    // Fiche 13: the lots of the starred_new passes and the refresh at their close.
    expect(names.has('sync.starred_lot')).toBe(true);
    expect(names.has('views.refresh_repo_counts')).toBe(true);
    const sql = db.pool('superuser');
    const { rows } = await sql.query<{ full_name: string; status: string }>(
      `SELECT DISTINCT ON (p.id) p.repo_full_name AS full_name, s.status FROM sync_runs s JOIN projects p ON p.id = s.project_id
        WHERE s.kind = 'own_repo' ORDER BY p.id, s.started_at DESC, s.id DESC`,
    );
    const incident = result.world.syncIncidents[0];
    const repo = result.world.repos.find((candidate) => candidate.key === incident?.repo);
    expect(rows.find((row) => row.full_name === repo?.fullName)?.status).toBe('incomplete');
    const alerts = await sql.query('SELECT kind, key FROM alerts WHERE resolved_at IS NULL AND key = $1', [
      repo?.fullName.toLowerCase(),
    ]);
    expect(alerts.rows).toEqual([{ kind: 'sync_incomplete', key: repo?.fullName.toLowerCase() }]);
  });

  it('T23.6 (v16) the jobs recorded hold one companies.recompute per publication of profiles: the first publication, then the configuration v2 (P3 reduced), P1 v2, P3 archived, P4 created', async () => {
    const db = await database();
    const deposits: Record<string, number> = {};
    const counted = (step: WriterStep): WriterStep => ({
      ...step,
      async run(ctx) {
        const before = ctx.jobs.sent.filter((job) => job.name === 'companies.recompute').length;
        await step.run(ctx);
        deposits[step.name] = ctx.jobs.sent.filter((job) => job.name === 'companies.recompute').length - before;
      },
    });
    const steps = writerSteps.map((step) =>
      step === onboardingStep || step === configTeamStep ? counted(step) : step,
    );
    await runSeed(worker(db), options, steps);
    // 2 projects published in onboardingStep (1 each) + 4 profile publications on orbit in configTeamStep.
    expect(deposits).toEqual({ [onboardingStep.name]: 2, [configTeamStep.name]: 4 });
  });

  it('T23.6 the starred lists of the world are read by the starred_new passes (fiche 13): hidden, capped and pending lists, gone accounts, the view refreshed', async () => {
    const db = await database();
    const result = await runSeed(worker(db), options);
    const sql = db.pool('superuser');
    const { rows: states } = await sql.query<{ state: string; n: number }>(
      `SELECT r.state, count(*)::int AS n FROM starred_reads r JOIN people p ON p.id = r.person_id
        WHERE p.in_audience AND NOT p.suspect_effective AND p.gone_at IS NULL GROUP BY r.state ORDER BY r.state`,
    );
    const byState = Object.fromEntries(states.map((row) => [row.state, row.n]));
    expect(byState.complete).toBeGreaterThan(200);
    for (const state of ['capped', 'hidden', 'pending']) expect(byState[state]).toBeGreaterThan(0);
    // Every list read holds the stars of the world: a person of the audience, list by list.
    const people = [...worldPeople(result.world)];
    const { rows: read } = await sql.query<{ login: string; state: string; stars: number; total_count: number }>(
      `SELECT p.login, r.state, r.total_count, (SELECT count(*)::int FROM audience_stars s WHERE s.person_id = p.id) AS stars
         FROM starred_reads r JOIN people p ON p.id = r.person_id WHERE r.state IN ('complete', 'capped')`,
    );
    for (const row of read) {
      const list = people.find((person) => person.login === row.login)?.starredList;
      expect({ login: row.login, state: row.state, stars: row.stars, total: row.total_count }).toEqual({
        login: row.login,
        state: list?.state,
        stars: list?.stars.length,
        total: list?.state === 'capped' ? null : list?.stars.length,
      });
    }
    // The gone accounts: E18 at the reading of their list, which stays pending.
    const { rows: gone } = await sql.query<{ state: string }>(
      'SELECT r.state FROM people p JOIN starred_reads r ON r.person_id = p.id WHERE p.gone_at IS NOT NULL',
    );
    expect(gone.length).toBeGreaterThan(0);
    expect(new Set(gone.map((row) => row.state))).toEqual(new Set(['pending']));
    const { rows: passes } = await sql.query<{ status: string }>(
      `SELECT DISTINCT status FROM sync_runs WHERE kind = 'starred_new' ORDER BY status`,
    );
    // A list the world says pending is never read: its lot fails, the pass is incomplete.
    expect(passes.map((row) => row.status)).toContain('incomplete');
    expect((await sql.query('SELECT count(*)::int AS n FROM audience_repo_counts')).rows[0].n).toBeGreaterThan(0);
  });
});
