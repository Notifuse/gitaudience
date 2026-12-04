import { createDb } from '@gitaudience/db';
import type { FixtureStage } from '@gitaudience/shared';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../invariants.js';
import { demoForbiddenNames } from '../scenarios/demo.js';
import { runSeed, type SeedResult } from '../seed.js';
import { worldPeople } from '../world/build.js';
import { worldProfiles } from '../world/config.js';
import { PROFILE_REFS, type ProfileRef, worldSnapshotAt } from '../world/snapshots.js';
import type { World, WorldPerson } from '../world/types.js';

const now = new Date('2026-11-18T00:00:00.000Z');

/** One dev base per stage, generated once for the tests of this file. */
const bases = new Map<FixtureStage, { db: TestDatabase; result: SeedResult }>();

async function base(stage: FixtureStage) {
  const found = bases.get(stage);
  if (found !== undefined) return found;
  const db = await createTestDatabase();
  const result = await runSeed(createDb(db.pool('worker')), { scenario: 'dev', seed: 1, now, stage, reset: false });
  const made = { db, result };
  bases.set(stage, made);
  return made;
}

beforeAll(async () => {
  await base('full');
}, 240_000);
afterAll(async () => {
  await Promise.all([...bases.values()].map(({ db }) => db.drop()));
});

const peopleOf = new WeakMap<World, WorldPerson[]>();

function people(world: World): WorldPerson[] {
  const known = peopleOf.get(world);
  if (known !== undefined) return known;
  const built = [...worldPeople(world)];
  peopleOf.set(world, built);
  return built;
}

function special(world: World, name: string): WorldPerson {
  const person = people(world).find((candidate) => candidate.intent.special === name);
  if (person === undefined) throw new Error(`no special case ${name}`);
  return person;
}

async function projectsBySlug(sql: pg.Pool): Promise<Map<string, number>> {
  const { rows } = await sql.query<{ id: number; slug: string }>('SELECT id, slug FROM projects ORDER BY id');
  return new Map(rows.map((row) => [row.slug, row.id]));
}

async function profileIdsByProject(sql: pg.Pool): Promise<Map<number, Partial<Record<ProfileRef, number>>>> {
  const { rows } = await sql.query<{ project_id: number; id: number; name: string }>(
    'SELECT project_id, id, current_name AS name FROM target_profiles',
  );
  const byProject = new Map<number, Partial<Record<ProfileRef, number>>>();
  for (const row of rows) {
    const ref = PROFILE_REFS.find((candidate) => worldProfiles[candidate].name === row.name);
    if (ref === undefined) continue;
    const entry = byProject.get(row.project_id) ?? {};
    entry[ref] = row.id;
    byProject.set(row.project_id, entry);
  }
  return byProject;
}

interface EnrichmentRow {
  id: number;
  project_id: number;
  project_slug: string;
  person_id: number;
  github_id: string;
  lock_id: string;
  created_at: Date;
  config_version: number;
  profile_versions: Record<string, number>;
  scores: string[];
  token_id: number | null;
  has_dossier: boolean;
  review_state: string;
}

async function enrichmentsOf(sql: pg.Pool): Promise<EnrichmentRow[]> {
  const { rows } = await sql.query<EnrichmentRow>(`
    SELECT e.id::int AS id, e.project_id, pr.slug AS project_slug, e.person_id, p.github_id::text, e.lock_id::text,
           e.created_at, e.config_version, e.profile_versions,
           ARRAY(SELECT jsonb_object_keys(e.payload->'profile_scores')) AS scores, e.token_id,
           e.crawl_dossier IS NOT NULL AS has_dossier, e.review_state
    FROM enrichments e
    JOIN people p ON p.id = e.person_id
    JOIN projects pr ON pr.id = e.project_id
    ORDER BY e.person_id, e.created_at, e.id`);
  return rows;
}

describe('the enrichments of the generator through the chain of the write.ts (T23.27)', () => {
  it('T23.27 every enrichment has a crawl_dossier and a token_id; the one whose lock_id is still in locks has the profile_versions of its lock, the older ones those published at their created_at', async () => {
    const { db, result } = await base('full');
    const sql = db.pool('superuser');
    const rows = await enrichmentsOf(sql);
    expect(rows.length).toBeGreaterThan(150);
    expect(rows.filter((row) => !row.has_dossier || row.token_id === null)).toEqual([]);
    const { rows: locks } = await sql.query<{
      lock_id: string;
      profile_versions: Record<string, number>;
      token_id: number;
    }>('SELECT lock_id::text, profile_versions, token_id FROM locks');
    const byLock = new Map(locks.map((lock) => [lock.lock_id, lock]));
    const byProject = await profileIdsByProject(sql);
    const primarySlugs = new Set(result.world.projects.filter((p) => p.primary).map((p) => p.slug));
    const wrong: string[] = [];
    for (const row of rows) {
      const lock = byLock.get(row.lock_id);
      if (lock !== undefined) {
        if (
          JSON.stringify(lock.profile_versions) !== JSON.stringify(row.profile_versions) ||
          lock.token_id !== row.token_id
        )
          wrong.push(`enrichment ${row.id}: not the snapshot of its lock`);
        continue;
      }
      const ids = byProject.get(row.project_id) ?? {};
      const snapshot = worldSnapshotAt(result.world, row.created_at, primarySlugs.has(row.project_slug));
      const expected = Object.fromEntries(
        snapshot?.profiles.map(({ ref, version }) => [String(ids[ref]), version]) ?? [],
      );
      if (
        JSON.stringify(Object.entries(expected).sort()) !== JSON.stringify(Object.entries(row.profile_versions).sort())
      )
        wrong.push(`enrichment ${row.id}: profile_versions not those published at its created_at`);
    }
    expect(wrong).toEqual([]);
  });

  it('T23.27 every lock saved has tools_seen = 7; the proof of the tools is written once per project, by its first save, never a date for the fallback; every lock has the current revision of its project MCP server name; highlighted reports on each project', async () => {
    const { db } = await base('full');
    const sql = db.pool('superuser');
    const { rows: saved } = await sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM locks WHERE status = 'saved' AND tools_seen <> 7`,
    );
    expect(saved).toEqual([{ n: 0 }]);
    const { rows: settings } = await sql.query<{
      id: number;
      slug: string;
      checked: Date | null;
      mode: string | null;
      missing: Date | null;
      revision: number;
      highlighted: string[];
    }>(
      `SELECT id, slug, subagent_tools_checked_at AS checked, subagent_mode AS mode, subagent_tools_missing_at AS missing,
              mcp_server_name_revision AS revision, highlighted_reports AS highlighted FROM projects ORDER BY id`,
    );
    expect(settings).toHaveLength(2);
    for (const proj of settings) {
      const first = (
        await sql.query<{ at: Date }>('SELECT min(created_at) AS at FROM enrichments WHERE project_id = $1', [proj.id])
      ).rows[0]?.at;
      expect(proj.mode, proj.slug).toBe('tools');
      expect(proj.checked?.toISOString(), proj.slug).toBe(first?.toISOString());
      expect(proj.missing, proj.slug).toBeNull();
      expect(proj.highlighted, proj.slug).toEqual(['fact:roles', 'overlap', 'companies']);
      const { rows: revisions } = await sql.query<{ revision: number }>(
        'SELECT DISTINCT mcp_server_name_revision AS revision FROM locks WHERE project_id = $1',
        [proj.id],
      );
      expect(revisions, proj.slug).toEqual([{ revision: proj.revision }]);
    }
  });

  it('T23.27 no lock_dossiers row is left, at each stage (day1, calibration, full)', async () => {
    for (const stage of ['day1', 'calibration', 'full'] as const) {
      const { db } = await base(stage);
      const { rows } = await db.pool('superuser').query<{ n: number }>('SELECT count(*)::int AS n FROM lock_dossiers');
      expect(rows, stage).toEqual([{ n: 0 }]);
    }
  }, 480_000);
});

describe('the second service (T23.24)', () => {
  it('T23.24 checkInvariants is green; the cases served again, those left pending, and the removed address never created again', async () => {
    const { db, result } = await base('full');
    const { world } = result;
    expect(await findInvariantViolations(createDb(db.pool('worker')), { kind: 'generated', world })).toEqual([]);
    const sql = db.pool('superuser');
    const rows = await enrichmentsOf(sql);
    const of = (name: string) => rows.filter((row) => Number(row.github_id) === special(world, name).githubId);
    const stateOf = async (name: string) =>
      (
        await sql.query<{ enrich_state: string; pending_reason: string | null; current: number | null }>(
          'SELECT enrich_state, pending_reason, current_enrichment_id::int AS current FROM people WHERE github_id = $1',
          [special(world, name).githubId],
        )
      ).rows[0];

    const reenriched = of('profile_changed_reenriched');
    expect(reenriched).toHaveLength(2);
    expect((await stateOf('profile_changed_reenriched'))?.current).toBe(reenriched[1]?.id);

    const hidden = of('review_hidden_with_current');
    expect(hidden.map((row) => row.review_state)).toEqual(['ok', 'hidden']);
    expect(await stateOf('review_hidden_with_current')).toMatchObject({ enrich_state: 'done', current: hidden[0]?.id });

    for (const [name, reason] of [
      ['profile_changed_pending', 'profile_changed'],
      ['review_relaunched', 'relaunch'],
      ['requalified', 'requalify'],
    ] as const) {
      expect(await stateOf(name), name).toMatchObject({ enrich_state: 'pending', pending_reason: reason });
      expect(of(name), name).toHaveLength(1);
    }
    const orbitId = (await projectsBySlug(sql)).get('orbit') ?? 0;
    const ids = (await profileIdsByProject(sql)).get(orbitId);
    for (const level of ['high', 'medium', 'low', 'unknown'] as const) {
      const { rows: scores } = await sql.query<{ level: string }>(
        `SELECT s.level FROM person_profile_scores s JOIN people p ON p.id = s.person_id
          WHERE p.github_id = $1 AND s.profile_id = $2`,
        [special(world, `p4_${level}`).githubId, ids?.p4],
      );
      expect(scores, level).toEqual([{ level }]);
    }
  });

  it('T23.24 no person has more enrichments than save answers of the world; each one has the version and the profiles published at its created_at, a score for each of them and for them only', async () => {
    const { db, result } = await base('full');
    const { world } = result;
    const sql = db.pool('superuser');
    const rows = await enrichmentsOf(sql);
    const byProject = await profileIdsByProject(sql);
    const primarySlugs = new Set(world.projects.filter((p) => p.primary).map((p) => p.slug));
    const byGithubId = new Map(people(world).map((person) => [person.githubId, person]));
    const counts = new Map<number, number>();
    const wrong: string[] = [];
    for (const row of rows) {
      const githubId = Number(row.github_id);
      counts.set(githubId, (counts.get(githubId) ?? 0) + 1);
      const ids = byProject.get(row.project_id) ?? {};
      const snapshot = worldSnapshotAt(world, row.created_at, primarySlugs.has(row.project_slug));
      if (snapshot?.configVersion !== row.config_version)
        wrong.push(`enrichment ${row.id}: config ${row.config_version}`);
      const expected = (snapshot?.profiles ?? []).map(({ ref }) => String(ids[ref])).sort();
      if (JSON.stringify(Object.keys(row.profile_versions).sort()) !== JSON.stringify(expected))
        wrong.push(`enrichment ${row.id}: profiles of its snapshot`);
      if (JSON.stringify([...row.scores].sort()) !== JSON.stringify(expected))
        wrong.push(`enrichment ${row.id}: scores of its snapshot`);
    }
    for (const [githubId, count] of counts) {
      const saves = byGithubId.get(githubId)?.agent.filter((answer) => answer.kind === 'save').length ?? 0;
      if (count > saves) wrong.push(`person ${githubId}: ${count} enrichments for ${saves} answers`);
    }
    expect(wrong).toEqual([]);
  });

  it('T23.24 each enrichment of the second service follows the previous one and the event that made the person pending again', async () => {
    const { db } = await base('full');
    const sql = db.pool('superuser');
    const { rows } = await sql.query<{ id: number; created_at: Date; previous: Date; event: Date | null }>(`
      SELECT e.id::int AS id, e.created_at,
        (SELECT max(o.created_at) FROM enrichments o WHERE o.person_id = e.person_id AND o.id < e.id) AS previous,
        (SELECT max(v.at) FROM person_events v WHERE v.person_id = e.person_id
           AND v.kind IN ('profile_changed', 'relaunched') AND v.at < e.created_at) AS event
      FROM enrichments e
      WHERE EXISTS (SELECT 1 FROM enrichments o WHERE o.person_id = e.person_id AND o.id < e.id)`);
    expect(rows.length).toBeGreaterThanOrEqual(6);
    const wrong = rows.filter(
      (row) =>
        !(row.created_at.getTime() > row.previous.getTime()) ||
        row.event === null ||
        !(row.event.getTime() > row.previous.getTime()),
    );
    expect(wrong).toEqual([]);
  });

  it('T23.24 an address removed by an owner (E21) is not created again by the second service (#109)', async () => {
    const { db, result } = await base('full');
    const person = special(result.world, 'email_removed');
    const sql = db.pool('superuser');
    const { rows } = await sql.query<{ removed: boolean; enrichments: number; in_last: boolean }>(
      `SELECT e.removed_at IS NOT NULL AS removed,
              (SELECT count(*)::int FROM enrichments x WHERE x.person_id = p.id) AS enrichments,
              (SELECT n.crawl_dossier::text LIKE '%' || e.email_norm || '%' FROM enrichments n
                WHERE n.id = p.current_enrichment_id) AS in_last
       FROM people p JOIN person_emails e ON e.person_id = p.id WHERE p.github_id = $1`,
      [person.githubId],
    );
    expect(rows).toEqual([{ removed: true, enrichments: 2, in_last: true }]);
  });
});

describe('the imposed cases whatever the seed (T23.24)', () => {
  it('T23.24 seed 9: the lock_id of an imposed case is never drawn for review (sampled): each level of P4, the answers without motive ok', async () => {
    const db = await createTestDatabase();
    try {
      const { world } = await runSeed(createDb(db.pool('worker')), {
        scenario: 'dev',
        seed: 9,
        now,
        stage: 'full',
        reset: false,
      });
      const sql = db.pool('superuser');
      const orbitId = (await projectsBySlug(sql)).get('orbit') ?? 0;
      const ids = (await profileIdsByProject(sql)).get(orbitId);
      for (const level of ['high', 'medium', 'low', 'unknown'] as const) {
        const { rows } = await sql.query<{ level: string }>(
          `SELECT s.level FROM person_profile_scores s JOIN people p ON p.id = s.person_id
            WHERE p.github_id = $1 AND s.profile_id = $2`,
          [special(world, `p4_${level}`).githubId, ids?.p4],
        );
        expect(rows, level).toEqual([{ level }]);
      }
      const specials = people(world).filter((person) => person.intent.special !== null);
      const { rows: sampled } = await sql.query<{ github_id: string }>(
        `SELECT p.github_id::text FROM enrichments e JOIN people p ON p.id = e.person_id
          WHERE e.server_review LIKE '%sampled%' AND p.github_id = ANY($1::bigint[])`,
        [specials.map((person) => person.githubId)],
      );
      expect(sampled).toEqual([]);
    } finally {
      await db.drop();
    }
  }, 240_000);
});

describe('the rules of the fictitious data in the base (T23.3)', () => {
  it('T23.3 every address written in the base is under @example.com (people, members, person_emails, the dossiers of the enrichments), and no text of the team (notes, labels, filters, corrections) names an address outside it, a real repository of the demo, nor a URL outside .example', async () => {
    const { db } = await base('full');
    const sql = db.pool('superuser');
    const { rows: addresses } = await sql.query<{ address: string }>(`
      SELECT email AS address FROM people WHERE email IS NOT NULL
      UNION ALL SELECT email FROM members
      UNION ALL SELECT email_norm FROM person_emails
      UNION ALL SELECT d->>'email' FROM enrichments e, jsonb_array_elements(e.crawl_dossier->'emails') d`);
    expect(addresses.length).toBeGreaterThan(50);
    expect(addresses.filter((row) => !row.address.toLowerCase().endsWith('@example.com'))).toEqual([]);
    const { rows: texts } = await sql.query<{ text: string }>(`
      SELECT body AS text FROM person_notes
      UNION ALL SELECT label FROM labels
      UNION ALL SELECT name FROM saved_filters
      UNION ALL SELECT filter::text FROM saved_filters
      UNION ALL SELECT overrides::text FROM people WHERE overrides <> '{}'`);
    expect(texts.length).toBeGreaterThan(10);
    const wrong = texts.filter(({ text }) => {
      const emails = text.match(/[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+/g) ?? [];
      const urls = text.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
      return (
        emails.some((email) => !email.toLowerCase().endsWith('@example.com')) ||
        urls.some((url) => !new URL(url).hostname.endsWith('.example')) ||
        demoForbiddenNames().some((name) => text.toLowerCase().includes(name))
      );
    });
    expect(wrong).toEqual([]);
  });
});

describe('the stages (T23.18)', () => {
  it('T23.18 --stage day1: starred_new pass running, no enrichment, config published, draw made; --stage calibration: phase calibration, 30 of the 50 drawn on orbit treated; checkInvariants green in both', async () => {
    const day1 = await base('day1');
    const sql1 = day1.db.pool('superuser');
    const one = async (sql: pg.Pool, query: string, params: unknown[] = []) => (await sql.query(query, params)).rows[0];
    expect((await sql1.query(`SELECT status FROM sync_runs WHERE kind = 'starred_new' ORDER BY id`)).rows).toEqual([
      { status: 'running' },
      { status: 'running' },
    ]);
    expect(await one(sql1, 'SELECT count(*)::int AS n FROM enrichments')).toEqual({ n: 0 });
    expect((await sql1.query('SELECT slug, config_version, calibration_seed FROM projects ORDER BY id')).rows).toEqual([
      { slug: 'orbit', config_version: 1, calibration_seed: 'fixture-dev-1' },
      { slug: 'beacon', config_version: 1, calibration_seed: 'fixture-dev-1' },
    ]);
    expect(
      await findInvariantViolations(createDb(day1.db.pool('worker')), { kind: 'generated', world: day1.result.world }),
    ).toEqual([]);

    const calibration = await base('calibration');
    const sql2 = calibration.db.pool('superuser');
    const orbitId = (await projectsBySlug(sql2)).get('orbit') ?? 0;
    expect((await sql2.query('SELECT slug, enrichment_phase FROM projects ORDER BY id')).rows).toEqual([
      { slug: 'orbit', enrichment_phase: 'calibration' },
      { slug: 'beacon', enrichment_phase: 'calibration' },
    ]);
    expect(
      await one(
        sql2,
        `SELECT count(*)::int AS drawn, count(*) FILTER (WHERE enrich_state <> 'pending')::int AS treated
           FROM people WHERE project_id = $1 AND calibration`,
        [orbitId],
      ),
    ).toEqual({ drawn: 50, treated: 30 });

    const calibrationWorld = calibration.result.world;
    const { rows: drawn } = await sql2.query<{
      id: number;
      github_id: string;
      enrich_state: string;
      skip_reason: string | null;
      enrichments: number;
      servable: boolean;
    }>(
      `SELECT p.id, p.github_id::text, p.enrich_state, p.skip_reason,
          (SELECT count(*)::int FROM enrichments e WHERE e.person_id = p.id) AS enrichments,
          p.in_audience AND NOT p.suspect_effective AND p.gone_at IS NULL AS servable
         FROM people p WHERE p.project_id = $1 AND p.calibration`,
      [orbitId],
    );
    const firstStar = (githubId: number) => {
      const person = people(calibrationWorld).find((candidate) => candidate.githubId === githubId);
      if (person === undefined) throw new Error(`${githubId} is not in the world`);
      const pass = calibrationWorld.timeline.firstPass.getTime();
      const star = person.ownStars.find(
        (candidate) =>
          candidate.starredAt.getTime() <= pass &&
          (candidate.removedAt === null || candidate.removedAt.getTime() > pass),
      );
      if (star !== undefined) return star.starredAt.getTime();
      throw new Error(`${githubId} has no star at the first pass`);
    };
    const ordered = drawn
      .filter((row) => row.servable)
      .sort((a, b) => firstStar(Number(b.github_id)) - firstStar(Number(a.github_id)) || a.id - b.id);
    const expected = ordered.slice(0, 30).map((row) => {
      const answer = people(calibrationWorld).find((candidate) => candidate.githubId === Number(row.github_id))
        ?.agent[0];
      return {
        githubId: row.github_id,
        outcome: answer?.kind === 'save' ? 'enriched' : answer?.kind === 'skip' ? `skipped ${answer.reason}` : 'error',
      };
    });
    const outcomeOf = (row: (typeof drawn)[number]) =>
      row.enrich_state === 'skipped'
        ? `skipped ${row.skip_reason}`
        : row.enrich_state === 'error'
          ? 'error'
          : row.enrichments === 1 && (row.enrich_state === 'done' || row.enrich_state === 'to_review')
            ? 'enriched'
            : row.enrich_state;
    const treated = drawn
      .filter((row) => row.enrich_state !== 'pending')
      .map((row) => ({ githubId: row.github_id, outcome: outcomeOf(row) }));
    const byId = (a: { githubId: string }, b: { githubId: string }) => Number(a.githubId) - Number(b.githubId);
    expect(treated.sort(byId)).toEqual(expected.sort(byId));
    expect(
      await findInvariantViolations(createDb(calibration.db.pool('worker')), {
        kind: 'generated',
        world: calibration.result.world,
      }),
    ).toEqual([]);
  }, 480_000);
});
