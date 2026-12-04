import { type FixtureMarker, fixtureMarkerSchema } from '@gitaudience/shared';
import { and, asc, eq, inArray, is, isNull, sql } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import type { Executor } from '../client.js';
import { inAudience } from '../people/audience.js';
import * as schema from '../schema/index.js';
import {
  enrichments,
  excludedPeople,
  githubRepos,
  instanceSettings,
  lockDossiers,
  locks,
  members,
  people,
  personProfileScores,
  projects,
  stars,
} from '../schema/index.js';

/**
 * Reads of the guard of `gitaudience seed` and of the demo mode (fiche 23,
 * model §8 bis): is the base empty, is it marked, has a GitHub App been
 * installed on it?
 */

/**
 * The tables whose rows make a base "not empty" (v17, fiche 23, model §8 bis:
 * `people`, `members`, `projects`, `compare_repos`, `github_apps`).
 */
export const SEED_GUARD_TABLE_NAMES = ['people', 'members', 'projects', 'compare_repos', 'github_apps'] as const;

/** The tables of the guard that the schema declares, by name. */
export function seedGuardTables(): Map<string, PgTable> {
  const found = new Map<string, PgTable>();
  for (const value of Object.values(schema) as unknown[]) {
    if (!is(value, PgTable)) continue;
    const name = getTableConfig(value).name;
    if ((SEED_GUARD_TABLE_NAMES as readonly string[]).includes(name)) found.set(name, value);
  }
  return found;
}

export interface SeedGuardState {
  /** `instance_settings.fixture`, null on a real instance or an empty base. */
  fixture: FixtureMarker | null;
  /** Tables of the guard holding at least one row. */
  nonEmptyTables: string[];
  /** `github_apps` holds a row: a real App was installed. */
  githubApp: boolean;
}

export async function readSeedGuard(db: Executor): Promise<SeedGuardState> {
  const [settings] = await db.select({ fixture: instanceSettings.fixture }).from(instanceSettings);
  const fixture =
    settings?.fixture === null || settings === undefined ? null : fixtureMarkerSchema.parse(settings.fixture);
  const nonEmptyTables: string[] = [];
  let githubApp = false;
  for (const [name, table] of seedGuardTables()) {
    const rows = await db.select({ one: sql`1` }).from(table).limit(1);
    if (rows.length === 0) continue;
    if (name === 'github_apps') githubApp = true;
    else nonEmptyTables.push(name);
  }
  return { fixture, nonEmptyTables, githubApp };
}

/** `instance_settings.fixture` (null on a real instance or empty database). */
export async function readFixtureMarker(db: Executor): Promise<FixtureMarker | null> {
  const [settings] = await db.select({ fixture: instanceSettings.fixture }).from(instanceSettings);
  return settings?.fixture === null || settings === undefined ? null : fixtureMarkerSchema.parse(settings.fixture);
}

/** Exact fixture observations, using stable GitHub identities rather than sequence ids. */
export async function readFixtureActiveStars(db: Executor, projectId?: number) {
  const base = db
    .select({ repoGithubId: githubRepos.githubId, githubId: people.githubId, starredAt: stars.starredAt })
    .from(stars)
    .innerJoin(projects, eq(projects.id, stars.projectId))
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId))
    .innerJoin(people, eq(people.id, stars.personId));
  const condition =
    projectId === undefined ? isNull(stars.removedAt) : and(eq(stars.projectId, projectId), isNull(stars.removedAt));
  return base.where(condition).orderBy(githubRepos.githubId, people.githubId, stars.starredAt);
}

/** Author email is resolved internally and never included in invariant diagnostics. */
export async function readFixtureExclusions(db: Executor, projectId?: number) {
  const base = db
    .select({
      projectId: excludedPeople.projectId,
      githubId: excludedPeople.githubId,
      at: excludedPeople.excludedAt,
      authorEmail: members.email,
      counted: excludedPeople.counted,
      windowStarredAt: excludedPeople.windowStarredAt,
    })
    .from(excludedPeople)
    .innerJoin(members, eq(members.id, excludedPeople.excludedBy));
  const query = projectId === undefined ? base : base.where(eq(excludedPeople.projectId, projectId));
  return query.orderBy(excludedPeople.projectId, excludedPeople.githubId);
}

/** Every surviving person of a generated base (or one project); E20 is its only physical deletion. */
export async function readFixturePeople(db: Executor, projectId?: number): Promise<number[]> {
  const rows =
    projectId === undefined
      ? await db.select({ githubId: people.githubId }).from(people).orderBy(people.githubId)
      : await db
          .select({ githubId: people.githubId })
          .from(people)
          .where(eq(people.projectId, projectId))
          .orderBy(people.githubId);
  return rows.map((row) => row.githubId);
}

/**
 * The removals of addresses (E21, fiche 23 `checkInvariants`, #109) of some
 * people, and their events `email_removed`.
 */
export async function readEmailRemovals(db: Executor, personIds: readonly number[]) {
  if (personIds.length === 0) return { removals: [], events: [] };
  const ids = sql.param([...personIds]);
  const removals = await db.execute<{
    person_id: number;
    removed_by: number | null;
    removed_at: Date;
    email: string | null;
    role: string | null;
  }>(sql`
    SELECT e.person_id, e.removed_by, e.removed_at, m.email, m.role
    FROM person_emails e LEFT JOIN members m ON m.id = e.removed_by
    WHERE e.removed_at IS NOT NULL AND e.person_id = ANY(${ids}::int[])
    ORDER BY e.person_id, e.email_norm`);
  const events = await db.execute<{ person_id: number; actor: number | null; at: Date }>(sql`
    SELECT v.person_id, v.actor, v.at FROM person_events v
    WHERE v.kind = 'email_removed' AND v.person_id = ANY(${ids}::int[])
    ORDER BY v.person_id, v.id`);
  const date = (value: Date | string) => new Date(value);
  return {
    removals: removals.rows.map((row) => ({
      personId: row.person_id,
      by: row.removed_by,
      at: date(row.removed_at),
      authorEmail: row.email,
      authorRole: row.role,
    })),
    events: events.rows.map((row) => ({ personId: row.person_id, actor: row.actor, at: date(row.at) })),
  };
}

/** The GitHub id of some people, by person id (the generator finds the person of its world). */
export async function readGithubIdsOf(db: Executor, personIds: readonly number[]): Promise<Map<number, number>> {
  if (personIds.length === 0) return new Map();
  const { rows } = await db.execute<{ id: number; github_id: string | number }>(sql`
    SELECT id, github_id FROM ${people} WHERE id = ANY(${sql.param([...personIds])}::int[])`);
  return new Map(rows.map((row) => [row.id, Number(row.github_id)]));
}

/**
 * The people `next_people` may serve in a project at `now` (fiche 23, step 6):
 * `pending`, in the audience (not suspect, not gone), without an active lock.
 */
export async function countServable(db: Executor, projectId: number, now: Date): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM ${people}
    WHERE ${people.projectId} = ${projectId} AND ${people.enrichState} = 'pending' AND ${inAudience(people)}
      AND NOT EXISTS (SELECT 1 FROM locks l WHERE l.person_id = ${people.id} AND l.status = 'active' AND l.expires_at > ${now})`);
  return rows[0]?.n ?? 0;
}

/** A person the second service of the generator may serve again (fiche 23, #96). */
export interface SecondServiceCandidate {
  personId: number;
  githubId: number;
  pendingReason: 'profile_changed' | 'relaunch';
  /** The answers already played: its events `enriched`, `skipped` and `failed`. */
  played: number;
  /** The date of the last event of its reason (`profile_changed` or `relaunched`), null without one. */
  eventAt: Date | null;
}

/**
 * The people of the audience of a project made `pending` again with a reason
 * other than `new` (fiche 23, second service, #96), by id.
 */
export async function readSecondServiceCandidates(db: Executor, projectId: number): Promise<SecondServiceCandidate[]> {
  const { rows } = await db.execute<{
    id: number;
    github_id: string | number;
    pending_reason: string;
    played: number;
    event_at: string | null;
  }>(sql`
    SELECT ${people.id} AS id, ${people.githubId} AS github_id, ${people.pendingReason} AS pending_reason,
      (SELECT count(*)::int FROM person_events v WHERE v.person_id = ${people.id}
         AND v.kind IN ('enriched', 'skipped', 'failed')) AS played,
      (SELECT max(v.at)::text FROM person_events v WHERE v.person_id = ${people.id}
         AND v.kind = CASE ${people.pendingReason} WHEN 'relaunch' THEN 'relaunched' ELSE 'profile_changed' END) AS event_at
    FROM ${people}
    WHERE ${people.projectId} = ${projectId} AND ${people.enrichState} = 'pending'
      AND ${people.pendingReason} IN ('profile_changed', 'relaunch')
      AND ${inAudience(people)}
    ORDER BY ${people.id}`);
  return rows.map((row) => ({
    personId: row.id,
    githubId: Number(row.github_id),
    pendingReason: row.pending_reason === 'relaunch' ? 'relaunch' : 'profile_changed',
    played: row.played,
    eventAt: row.event_at === null ? null : new Date(row.event_at),
  }));
}

/**
 * The people of a project with an enrichment `to_review` (fiche 15, fiche 23 step 8), by id.
 */
export async function readToReviewPeople(
  db: Executor,
  projectId: number,
  personIds?: readonly number[],
): Promise<Array<{ personId: number; githubId: number; enrichmentId: number }>> {
  const only = personIds === undefined ? sql`` : sql`AND e.person_id = ANY(${sql.param([...personIds])}::int[])`;
  const { rows } = await db.execute<{ person_id: number; github_id: string | number; id: string | number }>(sql`
    SELECT e.person_id, p.github_id, e.id FROM enrichments e JOIN people p ON p.id = e.person_id
    WHERE e.project_id = ${projectId} AND e.review_state = 'to_review' ${only}
    ORDER BY e.person_id, e.id`);
  return rows.map((row) => ({
    personId: row.person_id,
    githubId: Number(row.github_id),
    enrichmentId: Number(row.id),
  }));
}

/** The `person_profile_scores` rows of some people, by person (fiche 23, `checkInvariants`). */
export async function readStoredProfileScores(db: Executor, personIds: readonly number[]) {
  const found = new Map<
    number,
    Array<{
      profileId: number;
      profileVersion: number;
      enrichmentId: number | null;
      level: string | null;
      effectiveLevel: string;
      effectiveSource: string;
      reason: string | null;
      scoredAt: Date | null;
    }>
  >();
  if (personIds.length === 0) return found;
  const rows = await db
    .select({
      personId: personProfileScores.personId,
      profileId: personProfileScores.profileId,
      profileVersion: personProfileScores.profileVersion,
      enrichmentId: personProfileScores.enrichmentId,
      level: personProfileScores.level,
      effectiveLevel: personProfileScores.effectiveLevel,
      effectiveSource: personProfileScores.effectiveSource,
      reason: personProfileScores.reason,
      scoredAt: personProfileScores.scoredAt,
    })
    .from(personProfileScores)
    .where(inArray(personProfileScores.personId, [...personIds]))
    .orderBy(asc(personProfileScores.personId), asc(personProfileScores.profileId));
  for (const { personId, ...row } of rows) {
    const list = found.get(personId) ?? [];
    list.push(row);
    found.set(personId, list);
  }
  return found;
}

/** The dossier and the configuration version of some enrichments, by id (fiche 23, `checkInvariants`). */
export async function readEnrichmentsOf(
  db: Executor,
  enrichmentIds: readonly number[],
): Promise<Map<number, { crawlDossier: unknown; configVersion: number }>> {
  if (enrichmentIds.length === 0) return new Map();
  const rows = await db
    .select({ id: enrichments.id, crawlDossier: enrichments.crawlDossier, configVersion: enrichments.configVersion })
    .from(enrichments)
    .where(inArray(enrichments.id, [...new Set(enrichmentIds)]));
  return new Map(rows.map((row) => [row.id, { crawlDossier: row.crawlDossier, configVersion: row.configVersion }]));
}

/** Enrichments after `afterId`, by id (fiche 23, `checkInvariants`). */
export async function readEnrichmentChecks(db: Executor, afterId: number, limit: number) {
  const { rows } = await db.execute<{
    id: string | number;
    project_id: number;
    person_id: number;
    lock_id: string;
    token_id: number | null;
    config_version: number;
    profile_versions: unknown;
    payload: unknown;
    crawl_dossier: unknown;
    agent_review: string | null;
    server_review: string | null;
    lock_profile_versions: unknown;
    lock_token_id: number | null;
    lock_found: boolean;
    event_review_state: string | null;
    created_at: Date | string;
    events: number;
    github_id: string;
  }>(sql`
    SELECT e.id, e.project_id, e.person_id, e.lock_id::text AS lock_id, e.token_id, e.config_version, e.profile_versions,
           e.payload, e.crawl_dossier, e.agent_review, e.server_review, l.profile_versions AS lock_profile_versions,
           l.token_id AS lock_token_id, l.lock_id IS NOT NULL AS lock_found,
           (SELECT v.detail->>'review_state' FROM person_events v WHERE v.person_id = e.person_id AND v.kind = 'enriched'
              AND v.detail->>'enrichment_id' = e.id::text ORDER BY v.id LIMIT 1) AS event_review_state,
           e.created_at,
           (SELECT count(*)::int FROM person_events v WHERE v.person_id = e.person_id AND v.kind = 'enriched'
              AND v.detail->>'enrichment_id' = e.id::text) AS events,
           (SELECT p.github_id::text FROM people p WHERE p.id = e.person_id) AS github_id
    FROM ${enrichments} e LEFT JOIN ${locks} l ON l.lock_id = e.lock_id
    WHERE e.id > ${afterId}
    ORDER BY e.id
    LIMIT ${limit}`);
  return rows.map((row) => ({
    id: Number(row.id),
    projectId: row.project_id,
    personId: row.person_id,
    lockId: row.lock_id,
    tokenId: row.token_id,
    configVersion: row.config_version,
    profileVersions: row.profile_versions,
    payload: row.payload,
    crawlDossier: row.crawl_dossier,
    agentReview: row.agent_review,
    serverReview: row.server_review,
    lock: row.lock_found ? { profileVersions: row.lock_profile_versions, tokenId: row.lock_token_id } : null,
    eventReviewState: row.event_review_state,
    createdAt: new Date(row.created_at),
    events: row.events,
    githubId: Number(row.github_id),
  }));
}

/** The people whose `lock_dossiers` row has no `active` lock of the same `lock_id` (fiche 23, `checkInvariants`). */
export async function readOrphanLockDossiers(db: Executor): Promise<number[]> {
  const rows = await db
    .select({ personId: lockDossiers.personId })
    .from(lockDossiers)
    .leftJoin(locks, and(eq(locks.lockId, lockDossiers.lockId), eq(locks.status, 'active')))
    .where(isNull(locks.lockId))
    .orderBy(asc(lockDossiers.personId));
  return rows.map((row) => row.personId);
}

/** Projects whose `repo_full_name` disagrees with their linked `github_repos.full_name` (fiche 23, T23.25). */
export async function readProjectRepoMismatches(
  db: Executor,
): Promise<Array<{ projectId: number; slug: string; projectFullName: string; catalogFullName: string }>> {
  const { rows } = await db.execute<{
    project_id: number;
    slug: string;
    project_full_name: string;
    catalog_full_name: string;
  }>(sql`
    SELECT p.id AS project_id, p.slug, p.repo_full_name AS project_full_name, r.full_name AS catalog_full_name
    FROM projects p
    JOIN github_repos r ON r.id = p.github_repo_id
    WHERE lower(p.repo_full_name) <> lower(r.full_name)
    ORDER BY p.id`);
  return rows.map((row) => ({
    projectId: row.project_id,
    slug: row.slug,
    projectFullName: row.project_full_name,
    catalogFullName: row.catalog_full_name,
  }));
}

/**
 * Cross-project references across every intra-project table (v17, fiche 23,
 * T23.25): any child row whose `project_id` differs from the `project_id` of
 * the person, token or target profile it references.
 */
export async function readCrossProjectMismatches(
  db: Executor,
): Promise<Array<{ table: string; projectId: number; parentProjectId: number; refId: number }>> {
  const { rows } = await db.execute<{
    table_name: string;
    project_id: number;
    parent_project_id: number;
    ref_id: number;
  }>(sql`
    SELECT 'stars' AS table_name, s.project_id, p.project_id AS parent_project_id, s.person_id AS ref_id
    FROM stars s JOIN people p ON p.id = s.person_id WHERE s.project_id <> p.project_id
    UNION ALL
    SELECT 'audience_stars', s.project_id, p.project_id, s.person_id
    FROM audience_stars s JOIN people p ON p.id = s.person_id WHERE s.project_id <> p.project_id
    UNION ALL
    SELECT 'starred_reads', r.project_id, p.project_id, r.person_id
    FROM starred_reads r JOIN people p ON p.id = r.person_id WHERE r.project_id <> p.project_id
    UNION ALL
    SELECT 'enrichments', e.project_id, p.project_id, e.person_id
    FROM enrichments e JOIN people p ON p.id = e.person_id WHERE e.project_id <> p.project_id
    UNION ALL
    SELECT 'enrichments', e.project_id, t.project_id, e.person_id
    FROM enrichments e JOIN api_tokens t ON t.id = e.token_id WHERE e.token_id IS NOT NULL AND e.project_id <> t.project_id
    UNION ALL
    SELECT 'locks', l.project_id, p.project_id, l.person_id
    FROM locks l JOIN people p ON p.id = l.person_id WHERE l.project_id <> p.project_id
    UNION ALL
    SELECT 'locks', l.project_id, t.project_id, l.person_id
    FROM locks l JOIN api_tokens t ON t.id = l.token_id WHERE l.project_id <> t.project_id
    UNION ALL
    SELECT 'person_facts', f.project_id, p.project_id, f.person_id
    FROM person_facts f JOIN people p ON p.id = f.person_id WHERE f.project_id <> p.project_id
    UNION ALL
    SELECT 'person_fact_values', v.project_id, p.project_id, v.person_id
    FROM person_fact_values v JOIN people p ON p.id = v.person_id WHERE v.project_id <> p.project_id
    UNION ALL
    SELECT 'person_profile_scores', s.project_id, p.project_id, s.person_id
    FROM person_profile_scores s JOIN people p ON p.id = s.person_id WHERE s.project_id <> p.project_id
    UNION ALL
    SELECT 'person_profile_scores', s.project_id, tp.project_id, s.person_id
    FROM person_profile_scores s JOIN target_profiles tp ON tp.id = s.profile_id WHERE s.project_id <> tp.project_id
    UNION ALL
    SELECT 'person_emails', e.project_id, p.project_id, e.person_id
    FROM person_emails e JOIN people p ON p.id = e.person_id WHERE e.project_id <> p.project_id
    UNION ALL
    SELECT 'person_labels', pl.project_id, p.project_id, pl.person_id
    FROM person_labels pl JOIN people p ON p.id = pl.person_id WHERE pl.project_id <> p.project_id
    ORDER BY 1, 2, 4`);
  return rows.map((row) => ({
    table: row.table_name,
    projectId: row.project_id,
    parentProjectId: row.parent_project_id,
    refId: row.ref_id,
  }));
}

/** Durable 500-limit counter coherence per person (v17, #118, fiche 23, T23.25). */
export async function readDurableCounterChecks(
  db: Executor,
  projectId: number,
  personIds: readonly number[],
): Promise<
  Array<{
    personId: number;
    login: string;
    enrichmentCounted: boolean;
    expectedEnrichmentCounted: boolean;
    processed: boolean;
    expectedProcessed: boolean;
    hasFacts: boolean;
    shown: boolean;
    expectedShown: boolean;
  }>
> {
  if (personIds.length === 0) return [];
  const ids = sql.param([...personIds]);
  const { rows } = await db.execute<{
    person_id: number;
    login: string;
    enrichment_counted: boolean;
    expected_enrichment_counted: boolean;
    processed: boolean;
    expected_processed: boolean;
    has_facts: boolean;
    shown: boolean;
    expected_shown: boolean;
  }>(sql`
    SELECT
      p.id AS person_id,
      p.login,
      p.enrichment_counted,
      (
        p.enrich_state <> 'pending'
        OR p.current_enrichment_id IS NOT NULL
        OR p.overrides <> '{}'::jsonb
        OR EXISTS (SELECT 1 FROM enrichments e WHERE e.person_id = p.id)
        OR EXISTS (
          SELECT 1 FROM person_events v
          WHERE v.person_id = p.id
            AND v.kind IN ('enriched', 'skipped', 'failed', 'overridden')
            AND v.id > COALESCE(
              (SELECT max(t.id) FROM person_events t WHERE t.person_id = p.id AND t.kind = 'enrichment_trimmed'),
              0
            )
        )
      ) AS expected_enrichment_counted,
      p.processed,
      (
        p.enrichment_counted
        OR p.enrich_state <> 'pending'
        OR p.current_enrichment_id IS NOT NULL
        OR p.overrides <> '{}'::jsonb
      ) AS expected_processed,
      (f.person_id IS NOT NULL) AS has_facts,
      COALESCE(f.shown, false) AS shown,
      COALESCE(
        f.enrich_state <> 'pending'
        OR f.enriched_at IS NOT NULL
        OR f.facts <> '{}'::jsonb
        OR f.employer_key IS NOT NULL,
        false
      ) AS expected_shown
    FROM people p
    LEFT JOIN person_facts f ON f.person_id = p.id
    WHERE p.project_id = ${projectId} AND p.id = ANY(${ids}::int[])
    ORDER BY p.id`);
  return rows.map((row) => ({
    personId: row.person_id,
    login: row.login,
    enrichmentCounted: row.enrichment_counted,
    expectedEnrichmentCounted: row.expected_enrichment_counted,
    processed: row.processed,
    expectedProcessed: row.expected_processed,
    hasFacts: row.has_facts,
    shown: row.shown,
    expectedShown: row.expected_shown,
  }));
}
