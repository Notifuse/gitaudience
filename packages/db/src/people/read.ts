import type {
  FactCondition,
  FollowedRepo,
  PeopleSearch,
  PeopleWhere,
  ProfileCondition,
  RepoCondition,
} from '@gitaudience/shared';
import { type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Executor } from '../client.js';
import { reviewFilterSql } from '../enrichment/read.js';
import {
  compareRepos,
  enrichments,
  labels,
  people,
  personEmails,
  personFacts,
  personFactValues,
  personLabels,
  personProfileScores,
  projects,
  savedFilters,
  starredReads,
  syncRuns,
  targetProfiles,
} from '../schema/index.js';
import { compareStars, factsInAudience } from './audience.js';
import {
  countryCondition,
  factCondition,
  labelCondition,
  likeLiteral,
  profileCondition,
  profileScoreRowCondition,
  recentAlternativeStarCondition,
  repoCondition,
  textArray,
} from './filter.js';

export * from './fiche-read.js';

/**
 * Reads of the list of the stargazers (fiche 19, model §6 bis, §7, v17):
 * every query is scoped by `project_id`.
 * `person_facts` is read under the alias `f`, `people` under `p`.
 */

const f = alias(personFacts, 'f');
const audience = factsInAudience(f);

function date(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

const iso = (value: Date) => value.toISOString();

const intArray = (values: readonly number[]) => sql`${sql.param([...values])}::int[]`;

// ---------------------------------------------------------------------------
// The condition of the filter and of the search
// ---------------------------------------------------------------------------

export type { FactCondition, FollowedRepo, PeopleSearch, PeopleWhere, ProfileCondition, RepoCondition };

function searchCondition(projectId: number, search: PeopleSearch): SQL | null {
  switch (search.kind) {
    case 'none':
      return null;
    case 'email':
      return sql`f.person_id = ANY(ARRAY(SELECT e.person_id FROM ${personEmails} AS e
        WHERE e.project_id = ${projectId} AND e.email_norm = ${search.email} AND e.removed_at IS NULL))`;
    case 'text': {
      const any: SQL[] = [];
      if (search.words.length > 0) {
        const query = search.words.map((word) => `${word}:*`).join(' & ');
        any.push(sql`p.search_tsv @@ to_tsquery('simple', ${query})`);
      }
      if (search.contains !== null) {
        any.push(sql`lower(p.login || ' ' || coalesce(p.name, '')) LIKE ${`%${likeLiteral(search.contains)}%`}`);
      }
      if (any.length === 0) return sql`false`;
      return sql`f.person_id = ANY(ARRAY(SELECT p.id FROM ${people} AS p
        WHERE p.project_id = ${projectId} AND (${sql.join(any, sql` OR `)})))`;
    }
  }
}

function peopleCondition(projectId: number, where: PeopleWhere): { from: SQL; condition: SQL } {
  const parts: SQL[] = [sql`f.project_id = ${projectId}`];
  if (where.population === 'audience') parts.push(audience);
  if (where.population === 'suspects') parts.push(sql`f.in_audience AND f.suspect_effective AND NOT f.gone`);
  if (where.review !== undefined) {
    // The queue « À revoir » (fiche 15): read once by its partial index `review_state = 'to_review'`, never per person.
    parts.push(sql`f.person_id = ANY(ARRAY(SELECT ${enrichments.personId} FROM ${enrichments}
      WHERE ${enrichments.projectId} = ${projectId} AND ${enrichments.reviewState} = 'to_review'
        AND ${reviewFilterSql(where.review)}))`);
  }
  if (where.repos !== undefined) parts.push(repoCondition(projectId, where.repos));
  const label = labelCondition(projectId, where.labels, where.labelIds);
  if (label !== null) parts.push(label);
  if (where.countries !== undefined) parts.push(countryCondition(where.countries));
  if (where.states !== undefined) parts.push(sql`f.enrich_state = ANY(${textArray(where.states)})`);
  if (where.recentAlternativeStar !== undefined) {
    parts.push(recentAlternativeStarCondition(where.recentAlternativeStar));
  }
  for (const fact of where.facts ?? []) parts.push(factCondition(projectId, fact));
  for (const profile of where.profiles ?? []) parts.push(profileCondition(projectId, profile));
  if (where.unscoredFor !== undefined) {
    parts.push(sql`NOT EXISTS (SELECT 1 FROM ${personProfileScores} AS s
      WHERE s.person_id = f.person_id AND s.profile_id = ${where.unscoredFor} OFFSET 0)`);
  }
  const search = searchCondition(projectId, where.search);
  if (search !== null) parts.push(search);
  return { from: sql`${personFacts} AS f`, condition: sql.join(parts, sql` AND `) };
}

// ---------------------------------------------------------------------------
// Pages, counts and keys
// ---------------------------------------------------------------------------

export async function countPeopleMany(
  db: Executor,
  projectId: number,
  wheres: readonly PeopleWhere[],
): Promise<number[]> {
  if (wheres.length === 0) return [];
  const counts = wheres.map(
    (where, index) =>
      sql`count(*) FILTER (WHERE ${peopleCondition(projectId, where).condition})::int AS ${sql.raw(`n${index}`)}`,
  );
  const { rows } = await db.execute<Record<string, number>>(sql`
    SELECT ${sql.join(counts, sql`, `)} FROM ${personFacts} AS f
    WHERE f.project_id = ${projectId} AND f.in_audience AND NOT f.gone`);
  const row = rows[0] ?? {};
  return wheres.map((_, index) => row[`n${index}`] ?? 0);
}

export function countPeopleSql(projectId: number, where: PeopleWhere): SQL {
  const { from, condition } = peopleCondition(projectId, where);
  return sql`SELECT count(*)::int AS n FROM ${from} WHERE ${condition}`;
}

export async function countPeople(db: Executor, projectId: number, where: PeopleWhere): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(countPeopleSql(projectId, where));
  return rows[0]?.n ?? 0;
}

export function starPageSql(projectId: number, where: PeopleWhere, page: { limit: number; offset: number }): SQL {
  const { from, condition } = peopleCondition(projectId, where);
  return sql`SELECT f.person_id FROM ${from} WHERE ${condition}
    ORDER BY f.first_starred_at DESC, f.person_id DESC LIMIT ${page.limit} OFFSET ${page.offset}`;
}

export async function readStarPage(
  db: Executor,
  projectId: number,
  where: PeopleWhere,
  page: { limit: number; offset: number },
): Promise<number[]> {
  const { rows } = await db.execute<{ person_id: number }>(starPageSql(projectId, where, page));
  return rows.map((row) => row.person_id);
}

const scoreOrder = sql`s.effective_level_rank DESC, s.scored_at DESC NULLS LAST, s.person_id DESC`;

/** Splits out profile predicates targeting `profileId` so they run directly on the outer `s` scan (#150). */
function splitProfileFilter(where: PeopleWhere, profileId: number): { onScore: SQL; restWhere: PeopleWhere } {
  const matching = (where.profiles ?? []).filter((profile) => profile.profileId === profileId);
  if (matching.length === 0) return { onScore: sql``, restWhere: where };
  const remaining = (where.profiles ?? []).filter((profile) => profile.profileId !== profileId);
  const scorePredicates = matching.map((profile) => profileScoreRowCondition(profile));
  return {
    onScore: sql` AND ${sql.join(scorePredicates, sql` AND `)}`,
    restWhere: remaining.length > 0 ? { ...where, profiles: remaining } : { ...where, profiles: undefined },
  };
}

function scoredFrom(projectId: number, where: PeopleWhere, profileId: number): { from: SQL; condition: SQL } {
  const { onScore, restWhere } = splitProfileFilter(where, profileId);
  const { from, condition } = peopleCondition(projectId, restWhere);
  return {
    from: sql`${personProfileScores} AS s JOIN ${from} ON f.person_id = s.person_id`,
    condition: sql`s.project_id = ${projectId} AND s.profile_id = ${profileId}${onScore} AND ${condition}`,
  };
}

export function countScoredSql(projectId: number, where: PeopleWhere, profileId: number): SQL {
  const { from, condition } = scoredFrom(projectId, where, profileId);
  return sql`SELECT count(*)::int AS n FROM ${from} WHERE ${condition}`;
}

export async function countScored(
  db: Executor,
  projectId: number,
  where: PeopleWhere,
  profileId: number,
): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(countScoredSql(projectId, where, profileId));
  return rows[0]?.n ?? 0;
}

function scoredInOrder(projectId: number, where: PeopleWhere, profileId: number, after: SQL): SQL {
  const { onScore, restWhere } = splitProfileFilter(where, profileId);
  const { from, condition } = peopleCondition(projectId, restWhere);
  return sql`${personProfileScores} AS s
    CROSS JOIN LATERAL (SELECT 1 FROM ${from} WHERE f.person_id = s.person_id AND ${condition} LIMIT 1) AS kept
    WHERE s.project_id = ${projectId} AND s.profile_id = ${profileId}${onScore}${after}`;
}

export function scoredPageSql(
  projectId: number,
  where: PeopleWhere,
  profileId: number,
  page: { limit: number; offset: number },
): SQL {
  return sql`SELECT s.person_id FROM ${scoredInOrder(projectId, where, profileId, sql``)}
    ORDER BY ${scoreOrder} LIMIT ${page.limit} OFFSET ${page.offset}`;
}

export async function readScoredPage(
  db: Executor,
  projectId: number,
  where: PeopleWhere,
  profileId: number,
  page: { limit: number; offset: number },
): Promise<number[]> {
  const { rows } = await db.execute<{ person_id: number }>(scoredPageSql(projectId, where, profileId, page));
  return rows.map((row) => row.person_id);
}

export interface StarKey {
  firstStarredAt: Date;
  personId: number;
}

export function starKeyPageSql(projectId: number, where: PeopleWhere, after: StarKey | null, limit: number): SQL {
  const { from, condition } = peopleCondition(projectId, where);
  const key =
    after === null
      ? sql``
      : sql` AND (f.first_starred_at, f.person_id) < (${iso(after.firstStarredAt)}::timestamptz, ${after.personId})`;
  return sql`SELECT f.person_id, f.first_starred_at FROM ${from} WHERE ${condition}${key}
    ORDER BY f.first_starred_at DESC, f.person_id DESC LIMIT ${limit}`;
}

export async function readStarKeyPage(
  db: Executor,
  projectId: number,
  where: PeopleWhere,
  after: StarKey | null,
  limit: number,
): Promise<StarKey[]> {
  const { rows } = await db.execute<{ person_id: number; first_starred_at: Date | string }>(
    starKeyPageSql(projectId, where, after, limit),
  );
  return rows.map((row) => ({ personId: row.person_id, firstStarredAt: date(row.first_starred_at) }));
}

export interface ScoreKey {
  rank: number;
  scoredAt: Date | null;
  personId: number;
}

function afterScore(after: ScoreKey): SQL {
  const sameRank =
    after.scoredAt === null
      ? sql`(s.scored_at IS NULL AND s.person_id < ${after.personId})`
      : sql`(s.scored_at < ${iso(after.scoredAt)}::timestamptz OR s.scored_at IS NULL
          OR (s.scored_at = ${iso(after.scoredAt)}::timestamptz AND s.person_id < ${after.personId}))`;
  return sql`(s.effective_level_rank < ${after.rank} OR (s.effective_level_rank = ${after.rank} AND ${sameRank}))`;
}

export async function readScoreKeyPage(
  db: Executor,
  projectId: number,
  where: PeopleWhere,
  profileId: number,
  after: ScoreKey | null,
  limit: number,
): Promise<ScoreKey[]> {
  const key = after === null ? sql`` : sql` AND ${afterScore(after)}`;
  const { rows } = await db.execute<{ person_id: number; rank: number; scored_at: Date | string | null }>(sql`
    SELECT s.person_id, s.effective_level_rank AS rank, s.scored_at
    FROM ${scoredInOrder(projectId, where, profileId, key)}
    ORDER BY ${scoreOrder} LIMIT ${limit}`);
  return rows.map((row) => ({
    personId: row.person_id,
    rank: row.rank,
    scoredAt: row.scored_at === null ? null : date(row.scored_at),
  }));
}

export async function readBulkSlice(
  db: Executor,
  projectId: number,
  where: PeopleWhere,
  afterId: number,
  limit: number,
): Promise<number[]> {
  const { from, condition } = peopleCondition(projectId, where);
  const { rows } = await db.execute<{ person_id: number }>(sql`
    SELECT f.person_id FROM ${from} WHERE ${condition} AND f.person_id > ${afterId}
    ORDER BY f.person_id LIMIT ${limit}`);
  return rows.map((row) => row.person_id);
}

// ---------------------------------------------------------------------------
// Hydration of the people of a page or of a batch (by primary key)
// ---------------------------------------------------------------------------

export interface ListPersonRow {
  personId: number;
  githubId: number;
  login: string;
  name: string | null;
  bio: string | null;
  company: string | null;
  blog: string | null;
  location: string | null;
  twitter: string | null;
  followers: number;
  publicRepos: number;
  countryCode: string | null;
  firstStarredAt: Date;
  enrichState: string;
  suspect: boolean;
  employerName: string | null;
  employerKey: string | null;
  lastCompareStarredAt: Date | null;
}

export async function readListPeople(db: Executor, ids: readonly number[]): Promise<ListPersonRow[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.execute<{
    person_id: number;
    github_id: string | number;
    login: string;
    name: string | null;
    bio: string | null;
    company: string | null;
    blog: string | null;
    location: string | null;
    twitter: string | null;
    followers: number;
    public_repos: number;
    country_code: string | null;
    first_starred_at: Date | string;
    enrich_state: string;
    suspect_effective: boolean;
    employer_name: string | null;
    employer_key: string | null;
    last_compare_starred_at: Date | string | null;
  }>(sql`
    SELECT f.person_id, p.github_id, p.login, p.name, p.bio, p.company, p.blog, p.location, p.twitter, p.followers,
           p.public_repos, f.country_code, f.first_starred_at, f.enrich_state, f.suspect_effective, f.employer_name,
           f.employer_key, f.last_compare_starred_at
    FROM ${personFacts} AS f JOIN ${people} AS p ON p.id = f.person_id
    WHERE f.person_id = ANY(${intArray(ids)})`);
  const byId = new Map(
    rows.map((row) => [
      row.person_id,
      {
        personId: row.person_id,
        githubId: Number(row.github_id),
        login: row.login,
        name: row.name,
        bio: row.bio,
        company: row.company,
        blog: row.blog,
        location: row.location,
        twitter: row.twitter,
        followers: row.followers,
        publicRepos: row.public_repos,
        countryCode: row.country_code,
        firstStarredAt: date(row.first_starred_at),
        enrichState: row.enrich_state,
        suspect: row.suspect_effective,
        employerName: row.employer_name,
        employerKey: row.employer_key,
        lastCompareStarredAt: row.last_compare_starred_at === null ? null : date(row.last_compare_starred_at),
      },
    ]),
  );
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row === undefined ? [] : [row];
  });
}

function grouped<T>(rows: readonly (T & { person_id: number })[], map: (row: T) => unknown) {
  const found = new Map<number, unknown[]>();
  for (const row of rows) {
    const list = found.get(row.person_id) ?? [];
    list.push(map(row));
    found.set(row.person_id, list);
  }
  return found;
}

export async function readShownEmails(db: Executor, ids: readonly number[]): Promise<Map<number, string[]>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.execute<{ person_id: number; email_norm: string }>(sql`
    SELECT e.person_id, e.email_norm FROM ${personEmails} AS e
    WHERE e.person_id = ANY(${intArray(ids)}) AND e.removed_at IS NULL
    ORDER BY e.person_id, e.from_github DESC, e.first_seen_at, e.email_norm`);
  return grouped(rows, (row) => row.email_norm) as Map<number, string[]>;
}

export async function readRemovedEmailsByPerson(
  db: Executor,
  ids: readonly number[],
): Promise<Map<number, Set<string>>> {
  const found = new Map<number, Set<string>>();
  if (ids.length === 0) return found;
  const { rows } = await db.execute<{ person_id: number; email_norm: string }>(sql`
    SELECT e.person_id, e.email_norm FROM ${personEmails} AS e
    WHERE e.person_id = ANY(${intArray(ids)}) AND e.removed_at IS NOT NULL`);
  for (const row of rows) {
    const set = found.get(row.person_id) ?? new Set<string>();
    set.add(row.email_norm);
    found.set(row.person_id, set);
  }
  return found;
}

export async function readPeopleLabels(db: Executor, ids: readonly number[]): Promise<Map<number, string[]>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.execute<{ person_id: number; label: string }>(sql`
    SELECT l.person_id, l.label FROM ${personLabels} AS l WHERE l.person_id = ANY(${intArray(ids)})
    ORDER BY l.person_id, l.label COLLATE "C"`);
  return grouped(rows, (row) => row.label) as Map<number, string[]>;
}

/**
 * The comparison repositories (`compare_repos.id`) each person of the project
 * starred in their read starred list, ordered by id.
 */
export async function readPeopleFollowedRepos(
  db: Executor,
  projectId: number,
  ids: readonly number[],
): Promise<Map<number, number[]>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.execute<{ person_id: number; repo_id: number }>(sql`
    SELECT cs.person_id, r.id AS repo_id
    FROM (${compareStars(projectId)}) AS cs
    JOIN ${compareRepos} AS r ON r.project_id = ${projectId} AND r.github_repo_id = cs.repo_id
    WHERE cs.person_id = ANY(${intArray(ids)}) AND EXISTS (SELECT 1 FROM ${starredReads} AS rd
      WHERE rd.person_id = cs.person_id AND rd.state IN ('complete', 'capped'))
    ORDER BY 1, 2`);
  return grouped(rows, (row) => row.repo_id) as Map<number, number[]>;
}

export interface ListFactValueRow {
  factKey: string;
  factType: string;
  scope: 'person' | 'company';
  valueNorm: string;
  valueDisplay: string;
  position: number;
  employerKey: string | null;
}

export async function readPeopleFactValues(
  db: Executor,
  ids: readonly number[],
): Promise<Map<number, Map<string, ListFactValueRow[]>>> {
  const found = new Map<number, Map<string, ListFactValueRow[]>>();
  if (ids.length === 0) return found;
  const { rows } = await db.execute<{
    person_id: number;
    fact_key: string;
    fact_type: string;
    scope: string;
    value_norm: string;
    value_display: string;
    position: number;
    employer_key: string | null;
  }>(sql`
    SELECT v.person_id, v.fact_key, v.fact_type, v.scope, v.value_norm, v.value_display, v.position, v.employer_key
    FROM ${personFactValues} AS v WHERE v.person_id = ANY(${intArray(ids)})
    ORDER BY v.person_id, v.fact_key, v.position, v.value_norm`);
  for (const row of rows) {
    const facts = found.get(row.person_id) ?? new Map<string, ListFactValueRow[]>();
    const list = facts.get(row.fact_key) ?? [];
    list.push({
      factKey: row.fact_key,
      factType: row.fact_type,
      scope: row.scope === 'company' ? 'company' : 'person',
      valueNorm: row.value_norm,
      valueDisplay: row.value_display,
      position: row.position,
      employerKey: row.employer_key,
    });
    facts.set(row.fact_key, list);
    found.set(row.person_id, facts);
  }
  return found;
}

export interface ListScoreRow {
  profileId: number;
  effectiveLevel: string;
  profileVersion: number;
  reason: string | null;
  effectiveSource: 'agent' | 'override';
}

export async function readPeopleScores(db: Executor, ids: readonly number[]): Promise<Map<number, ListScoreRow[]>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.execute<{
    person_id: number;
    profile_id: number;
    effective_level: string;
    profile_version: number;
    reason: string | null;
    effective_source: string;
  }>(sql`
    SELECT s.person_id, s.profile_id, s.effective_level, s.profile_version, s.reason, s.effective_source
    FROM ${personProfileScores} AS s
    WHERE s.person_id = ANY(${intArray(ids)}) ORDER BY s.person_id, s.profile_id`);
  return grouped(rows, (row) => ({
    profileId: row.profile_id,
    effectiveLevel: row.effective_level,
    profileVersion: row.profile_version,
    reason: row.reason,
    effectiveSource: row.effective_source === 'override' ? 'override' : 'agent',
  })) as Map<number, ListScoreRow[]>;
}

export async function readPeopleEmployers(
  db: Executor,
  ids: readonly number[],
): Promise<Map<number, { override: unknown; agent: unknown }>> {
  if (ids.length === 0) return new Map();
  const { rows } = await db.execute<{ person_id: number; override: unknown; agent: unknown }>(sql`
    SELECT p.id AS person_id, p.overrides -> 'employer' -> 'value' AS override, e.payload -> 'employer' AS agent
    FROM ${people} AS p LEFT JOIN ${enrichments} AS e ON e.id = p.current_enrichment_id
    WHERE p.id = ANY(${intArray(ids)})`);
  return new Map(rows.map((row) => [row.person_id, { override: row.override, agent: row.agent }]));
}

// ---------------------------------------------------------------------------
// Labels, saved filters, built-in segments, passes `bulk`
// ---------------------------------------------------------------------------

export async function readLabels(db: Executor, projectId: number): Promise<{ label: string; id: string }[]> {
  const { rows } = await db.execute<{ label: string; id: string }>(sql`
    SELECT lb.label, lb.id FROM ${labels} AS lb
    WHERE lb.project_id = ${projectId}
      AND EXISTS (SELECT 1 FROM ${personLabels} AS l WHERE l.project_id = ${projectId} AND l.label = lb.label)
    ORDER BY lb.label COLLATE "C"`);
  return rows;
}

export async function readSavedFilters(
  db: Executor,
  projectId: number,
): Promise<{ id: number; name: string; filter: unknown }[]> {
  const { rows } = await db.execute<{ id: number; name: string; filter: unknown }>(sql`
    SELECT sf.id, sf.name, sf.filter FROM ${savedFilters} AS sf
    WHERE sf.project_id = ${projectId}
    ORDER BY sf.id`);
  return rows;
}

export async function readBuiltInCounts(
  db: Executor,
  projectId: number,
): Promise<{ all: number; toReview: number; pending: number }> {
  const { rows } = await db.execute<{ all: number; to_review: number; pending: number }>(sql`
    SELECT count(*)::int AS all,
           count(*) FILTER (WHERE f.enrich_state = 'to_review')::int AS to_review,
           count(*) FILTER (WHERE f.enrich_state = 'pending')::int AS pending
    FROM ${personFacts} AS f WHERE f.project_id = ${projectId} AND ${audience}`);
  const row = rows[0];
  return { all: row?.all ?? 0, toReview: row?.to_review ?? 0, pending: row?.pending ?? 0 };
}

export async function readBulkRun(
  db: Executor,
  projectId: number,
  runId: number,
): Promise<{ status: string; expected: number | null; done: number } | null> {
  const { rows } = await db.execute<{ status: string; expected: number | null; done: number }>(sql`
    SELECT r.status, r.expected, r.done FROM ${syncRuns} AS r
    WHERE r.project_id = ${projectId} AND r.id = ${runId} AND r.kind = 'bulk'`);
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// The requalification (E11, fiche 14)
// ---------------------------------------------------------------------------

export interface RequalifyContext {
  publishedVersion: number;
  activeProfiles: readonly { id: number; currentVersion: number }[];
}

function requalifyTarget(context: RequalifyContext): SQL {
  const ids = context.activeProfiles.map((profile) => profile.id);
  const versions = context.activeProfiles.map((profile) => profile.currentVersion);
  const profiles =
    ids.length === 0
      ? sql``
      : sql` OR EXISTS (SELECT 1 FROM unnest(${intArray(ids)}, ${intArray(versions)}) AS a(id, version)
          WHERE NOT ((e.payload -> 'profile_scores') ? a.id::text)
             OR coalesce((e.profile_versions ->> a.id::text)::int, 0) < a.version)`;
  return sql`p.current_enrichment_id IS NOT NULL AND p.enrich_state IN ('done', 'to_review', 'error')
    AND EXISTS (SELECT 1 FROM ${enrichments} AS e WHERE e.id = p.current_enrichment_id
      AND (e.config_version < ${context.publishedVersion}${profiles}))`;
}

export async function countRequalifyTargets(
  db: Executor,
  projectId: number,
  context: RequalifyContext,
  personIds?: readonly number[],
): Promise<number> {
  const among = personIds === undefined ? sql`` : sql` AND p.id = ANY(${intArray(personIds)})`;
  const { rows } = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM ${people} AS p
    WHERE p.project_id = ${projectId} AND ${requalifyTarget(context)}${among}`);
  return rows[0]?.n ?? 0;
}

export interface RequalifyCauses {
  configOutdated: number;
  profileMissing: number;
  profileOutdated: number;
  total: number;
}

export async function countRequalifyCauses(
  db: Executor,
  projectId: number,
  context: RequalifyContext,
): Promise<RequalifyCauses> {
  const ids = context.activeProfiles.map((profile) => profile.id);
  const versions = context.activeProfiles.map((profile) => profile.currentVersion);
  const profiles = (condition: SQL) =>
    ids.length === 0
      ? sql`false`
      : sql`EXISTS (SELECT 1 FROM unnest(${intArray(ids)}, ${intArray(versions)}) AS a(id, version) WHERE ${condition})`;
  const scored = sql`((c.payload -> 'profile_scores') ? a.id::text)`;
  const { rows } = await db.execute<{
    config_outdated: number;
    profile_missing: number;
    profile_outdated: number;
    total: number;
  }>(sql`
    SELECT count(*) FILTER (WHERE c.config_version < ${context.publishedVersion})::int AS config_outdated,
           count(*) FILTER (WHERE ${profiles(sql`NOT ${scored}`)})::int AS profile_missing,
           count(*) FILTER (WHERE ${profiles(sql`${scored} AND coalesce((c.profile_versions ->> a.id::text)::int, 0) < a.version`)})::int AS profile_outdated,
           count(*)::int AS total
    FROM ${people} AS p JOIN ${enrichments} AS c ON c.id = p.current_enrichment_id
    WHERE p.project_id = ${projectId} AND ${requalifyTarget(context)}`);
  const row = rows[0];
  return {
    configOutdated: row?.config_outdated ?? 0,
    profileMissing: row?.profile_missing ?? 0,
    profileOutdated: row?.profile_outdated ?? 0,
    total: row?.total ?? 0,
  };
}

export interface RequalifySettings {
  configVersion: number | null;
  profilesRevision: number;
  activeProfiles: { id: number; currentVersion: number }[];
}

export async function readRequalifySettings(db: Executor, projectId: number): Promise<RequalifySettings> {
  const { rows } = await db.execute<{
    config_version: number | null;
    profiles_revision: number;
    profiles: { id: number; version: number }[] | null;
  }>(sql`
    SELECT s.config_version, s.profiles_revision,
           (SELECT json_agg(json_build_object('id', t.id, 'version', t.current_version) ORDER BY t.id)
            FROM ${targetProfiles} AS t WHERE t.project_id = ${projectId} AND t.archived_at IS NULL) AS profiles
    FROM ${projects} AS s WHERE s.id = ${projectId}`);
  const row = rows[0];
  return {
    configVersion: row?.config_version ?? null,
    profilesRevision: row?.profiles_revision ?? 0,
    activeProfiles: (row?.profiles ?? []).map((profile) => ({ id: profile.id, currentVersion: profile.version })),
  };
}

export async function readRequalifySlice(
  db: Executor,
  projectId: number,
  context: RequalifyContext,
  afterId: number,
  limit: number,
): Promise<number[]> {
  const { rows } = await db.execute<{ id: number }>(sql`
    SELECT p.id FROM ${people} AS p
    WHERE p.project_id = ${projectId} AND ${requalifyTarget(context)} AND p.id > ${afterId}
    ORDER BY p.id LIMIT ${limit}`);
  return rows.map((row) => row.id);
}

export async function readExistingPeople(db: Executor, projectId: number, ids: readonly number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const { rows } = await db.execute<{ id: number }>(sql`
    SELECT p.id FROM ${people} AS p
    WHERE p.project_id = ${projectId} AND p.id = ANY(${intArray(ids)}) ORDER BY p.id`);
  return rows.map((row) => row.id);
}

export async function readPersonIdsByGithubId(
  db: Executor,
  projectId: number,
  githubIds: readonly number[],
): Promise<Map<number, number>> {
  if (githubIds.length === 0) return new Map();
  const { rows } = await db.execute<{ id: number; github_id: string | number }>(sql`
    SELECT p.id, p.github_id FROM ${people} AS p
    WHERE p.project_id = ${projectId} AND p.github_id = ANY(${sql.param([...githubIds])}::bigint[])`);
  return new Map(rows.map((row) => [Number(row.github_id), row.id]));
}
