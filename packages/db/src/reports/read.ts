import { type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Executor } from '../client.js';
import { factsInAudience, inAudience } from '../people/audience.js';
import { type DashboardFilterSql, dashboardFilterSql, hasDashboardFilter } from '../people/filter.js';
import {
  audienceRepoCounts,
  audienceStars,
  companies,
  githubRepos,
  instanceSettings,
  people,
  personEmails,
  personFacts,
  personFactValues,
  personProfileScores,
  projects,
  starredReads,
  stars,
  syncRuns,
  targetProfiles,
  targetProfileVersions,
} from '../schema/index.js';

export type { DashboardFilterSql };

/**
 * Reads of the reports (fiche 18, model §6, v17), all scoped by `project_id`.
 * `person_facts` is read under the alias `f` in every query of this file.
 */

const f = alias(personFacts, 'f');
const audience = factsInAudience(f);
const enrichedAudience = sql`${audience} AND f.enrich_state = 'done'`;

export interface ReportFact {
  key: string;
  scope: 'person' | 'company';
}

function eligibleFor(scope: ReportFact['scope']): SQL {
  return scope === 'company' ? sql`v.employer_key = f.employer_key` : sql`true`;
}

function factJoin(projectId: number, fact: ReportFact, display = false): SQL {
  const company = fact.scope === 'company' ? sql` AND pv.scope = 'company'` : sql``;
  const columns = sql.join(
    [
      sql`pv.person_id`,
      sql`pv.value_norm`,
      ...(fact.scope === 'company' ? [sql`pv.employer_key`] : []),
      ...(display ? [sql`pv.value_display`] : []),
    ],
    sql`, `,
  );
  return sql`JOIN (SELECT ${columns} FROM ${personFactValues} AS pv
      WHERE pv.project_id = ${projectId} AND pv.fact_key = ${fact.key}${company} OFFSET 0) AS v
    ON v.person_id = f.person_id`;
}

function factsFrom(projectId: number, scope: ReportScope, fenced = scope.kind !== 'all'): SQL {
  if (!fenced) return sql`${personFacts} AS f`;
  return sql`(SELECT pf.person_id, pf.project_id, pf.in_audience, pf.suspect_effective, pf.gone, pf.enrich_state,
      pf.employer_key, pf.employer_name, pf.country_code, pf.first_starred_at, pf.last_compare_starred_at
    FROM ${personFacts} AS pf WHERE pf.project_id = ${projectId} AND pf.in_audience AND NOT pf.gone OFFSET 0) AS f`;
}

/**
 * Fences `person_facts AS f` only when filtering by a `company` fact with `values`,
 * so PostgreSQL avoids per-row PK probes on `person_facts`; `contains` stays unfenced
 * so PostgreSQL can drive the semi-join from `person_fact_values_text_trgm` (fiche 19).
 */
function filteredFactsFrom(projectId: number, filter: DashboardFilterSql): SQL {
  const needsFence = (filter.facts ?? []).some(
    (fact) => fact.scope === 'company' && !fact.known && fact.values.length > 0,
  );
  return needsFence ? factsFrom(projectId, { kind: 'all' }, true) : sql`${personFacts} AS f`;
}

const listRead = sql`EXISTS (SELECT 1 FROM ${starredReads} AS rd
  WHERE rd.person_id = f.person_id AND rd.state IN ('complete', 'capped'))`;

export type ReportScope = { kind: 'all' } | { kind: 'own' } | { kind: 'compare'; githubRepoId: number | null };

function repoJoin(projectId: number, scope: ReportScope, dates = false): SQL {
  switch (scope.kind) {
    case 'all':
      return sql``;
    case 'own':
      return sql`JOIN (SELECT st.person_id, st.starred_at FROM ${stars} AS st
          WHERE st.project_id = ${projectId} AND st.removed_at IS NULL OFFSET 0) AS s ON s.person_id = f.person_id`;
    case 'compare': {
      if (scope.githubRepoId === null) {
        return sql`JOIN (SELECT NULL::int AS person_id, NULL::timestamptz AS starred_at WHERE false) AS a
          ON a.person_id = f.person_id`;
      }
      const at = dates ? sql`, x.starred_at` : sql``;
      return sql`JOIN (SELECT x.person_id${at} FROM ${audienceStars} AS x
          JOIN (SELECT r.person_id FROM ${starredReads} AS r
                WHERE r.project_id = ${projectId} AND r.state IN ('complete', 'capped') OFFSET 0) AS rd
            ON rd.person_id = x.person_id
          WHERE x.project_id = ${projectId} AND x.repo_id = ${scope.githubRepoId} OFFSET 0) AS a
        ON a.person_id = f.person_id`;
    }
  }
}

function scopeStarredAt(scope: ReportScope): SQL {
  return scope.kind === 'own'
    ? sql`s.starred_at`
    : scope.kind === 'compare'
      ? sql`a.starred_at`
      : sql`f.first_starred_at`;
}

function date(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function iso(value: Date): string {
  return value.toISOString();
}

// ---------------------------------------------------------------------------
// Counts
// ---------------------------------------------------------------------------

export interface AudienceCounts {
  stargazers: number;
  suspects: number;
  audience: number;
  enriched: number;
  pending: number;
  toReview: number;
  skipped: number;
  error: number;
  withEmployer: number;
  employers: number;
  declaredCompanies: number;
  newSince: number;
}

/** Unfiltered project check (#129): whether at least one audience person in the project is `done`. */
export async function readProjectHasEnriched(db: Executor, projectId: number): Promise<boolean> {
  const { rows } = await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${personFacts} AS f
      WHERE f.project_id = ${projectId} AND ${enrichedAudience}
    ) AS found`);
  return rows[0]?.found === true;
}

export async function readAudienceCounts(
  db: Executor,
  projectId: number,
  since: Date,
  filter?: DashboardFilterSql | null,
): Promise<AudienceCounts> {
  const query = hasDashboardFilter(filter)
    ? sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id, f.enrich_state, f.employer_key, f.first_starred_at
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      ),
      declared AS MATERIALIZED (
        SELECT pl.id, pl.company_key
        FROM ${people} AS pl
        WHERE pl.project_id = ${projectId} AND pl.company_key IS NOT NULL
      )
      SELECT count(*)::int AS stargazers,
             0::int AS suspects,
             count(*)::int AS audience,
             count(*) FILTER (WHERE fl.enrich_state = 'done')::int AS enriched,
             count(*) FILTER (WHERE fl.enrich_state = 'pending')::int AS pending,
             count(*) FILTER (WHERE fl.enrich_state = 'to_review')::int AS to_review,
             count(*) FILTER (WHERE fl.enrich_state = 'skipped')::int AS skipped,
             count(*) FILTER (WHERE fl.enrich_state = 'error')::int AS error,
             count(*) FILTER (WHERE fl.employer_key IS NOT NULL)::int AS with_employer,
             count(DISTINCT fl.employer_key)::int AS employers,
             count(*) FILTER (WHERE fl.first_starred_at >= ${iso(since)}::timestamptz)::int AS new_since,
             (SELECT count(DISTINCT p.company_key)::int
                FROM declared AS p
                JOIN filtered AS fl2 ON fl2.person_id = p.id) AS declared_companies
      FROM filtered AS fl`
    : sql`
      SELECT count(*)::int AS stargazers,
             count(*) FILTER (WHERE f.suspect_effective)::int AS suspects,
             count(*) FILTER (WHERE ${audience})::int AS audience,
             count(*) FILTER (WHERE ${audience} AND f.enrich_state = 'done')::int AS enriched,
             count(*) FILTER (WHERE ${audience} AND f.enrich_state = 'pending')::int AS pending,
             count(*) FILTER (WHERE ${audience} AND f.enrich_state = 'to_review')::int AS to_review,
             count(*) FILTER (WHERE ${audience} AND f.enrich_state = 'skipped')::int AS skipped,
             count(*) FILTER (WHERE ${audience} AND f.enrich_state = 'error')::int AS error,
             count(*) FILTER (WHERE ${audience} AND f.employer_key IS NOT NULL)::int AS with_employer,
             count(DISTINCT CASE WHEN ${audience} THEN f.employer_key END)::int AS employers,
             count(*) FILTER (WHERE ${audience} AND f.first_starred_at >= ${iso(since)}::timestamptz)::int AS new_since,
             (SELECT count(DISTINCT ${people.companyKey}) FROM ${people}
               WHERE ${people.projectId} = ${projectId} AND ${inAudience(people)}
                 AND ${people.companyKey} IS NOT NULL)::int AS declared_companies
      FROM ${personFacts} AS f
      WHERE f.project_id = ${projectId} AND f.in_audience AND NOT f.gone`;
  const { rows } = await db.execute<{
    stargazers: number;
    suspects: number;
    audience: number;
    enriched: number;
    pending: number;
    to_review: number;
    skipped: number;
    error: number;
    with_employer: number;
    employers: number;
    declared_companies: number;
    new_since: number;
  }>(query);
  const row = rows[0];
  return {
    stargazers: row?.stargazers ?? 0,
    suspects: row?.suspects ?? 0,
    audience: row?.audience ?? 0,
    enriched: row?.enriched ?? 0,
    pending: row?.pending ?? 0,
    toReview: row?.to_review ?? 0,
    skipped: row?.skipped ?? 0,
    error: row?.error ?? 0,
    withEmployer: row?.with_employer ?? 0,
    employers: row?.employers ?? 0,
    declaredCompanies: row?.declared_companies ?? 0,
    newSince: row?.new_since ?? 0,
  };
}

export interface ScopeCounts {
  stargazers: number;
  suspects: number;
  audience: number;
  enriched: number;
  withEmployer: number;
  newSince: number;
  first: Date | null;
}

export async function readScopeCounts(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  since: Date,
): Promise<ScopeCounts> {
  const { rows } = await db.execute<{
    stargazers: number;
    suspects: number;
    audience: number;
    enriched: number;
    with_employer: number;
    new_since: number;
    first: Date | string | null;
  }>(sql`
    SELECT count(*)::int AS stargazers,
           count(*) FILTER (WHERE f.suspect_effective)::int AS suspects,
           count(*) FILTER (WHERE ${audience})::int AS audience,
           count(*) FILTER (WHERE ${enrichedAudience})::int AS enriched,
           count(*) FILTER (WHERE ${audience} AND f.employer_key IS NOT NULL)::int AS with_employer,
           count(*) FILTER (WHERE ${audience} AND ${scopeStarredAt(scope)} >= ${iso(since)}::timestamptz)::int AS new_since,
           min(${scopeStarredAt(scope)}) FILTER (WHERE ${audience}) AS first
    FROM ${factsFrom(projectId, scope)}
    ${repoJoin(projectId, scope, true)}
    WHERE f.project_id = ${projectId} AND f.in_audience AND NOT f.gone`);
  const row = rows[0];
  return {
    stargazers: row?.stargazers ?? 0,
    suspects: row?.suspects ?? 0,
    audience: row?.audience ?? 0,
    enriched: row?.enriched ?? 0,
    withEmployer: row?.with_employer ?? 0,
    newSince: row?.new_since ?? 0,
    first: scope.kind === 'all' || row?.first === undefined || row.first === null ? null : date(row.first),
  };
}

export async function readEnrichedCount(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  filter?: DashboardFilterSql | null,
): Promise<number> {
  const query = hasDashboardFilter(filter)
    ? sql`
      SELECT count(*)::int AS n
      FROM ${filteredFactsFrom(projectId, filter)}
      ${repoJoin(projectId, scope)}
      WHERE f.project_id = ${projectId} AND ${enrichedAudience}
        AND ${dashboardFilterSql(projectId, filter, { enforceDoneOnFacts: false })}`
    : sql`
      SELECT count(*)::int AS n FROM ${factsFrom(projectId, scope)} ${repoJoin(projectId, scope)}
      WHERE f.project_id = ${projectId} AND ${enrichedAudience}`;
  const { rows } = await db.execute<{ n: number }>(query);
  return rows[0]?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Répartition : <fait>
// ---------------------------------------------------------------------------

function filteredEnrichedCte(projectId: number, filter: DashboardFilterSql): SQL {
  return sql`WITH filtered AS MATERIALIZED (
    SELECT f.person_id, f.employer_key
    FROM ${filteredFactsFrom(projectId, filter)}
    WHERE f.project_id = ${projectId} AND ${enrichedAudience}
      AND ${dashboardFilterSql(projectId, filter, { enforceDoneOnFacts: false })}
  )`;
}

export function factValueGroupsSql(
  projectId: number,
  scope: ReportScope,
  fact: ReportFact,
  filter?: DashboardFilterSql | null,
): SQL {
  if (hasDashboardFilter(filter)) {
    return sql`
      ${filteredEnrichedCte(projectId, filter)}
      SELECT v.value_norm AS k, count(*)::int AS n
      FROM filtered AS f
      ${repoJoin(projectId, scope)}
      ${factJoin(projectId, fact)}
      WHERE v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}
      GROUP BY v.value_norm`;
  }
  return sql`
    SELECT v.value_norm AS k, count(*)::int AS n
    FROM ${factsFrom(projectId, scope)}
    ${repoJoin(projectId, scope)}
    ${factJoin(projectId, fact)}
    WHERE f.project_id = ${projectId} AND ${enrichedAudience} AND v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}
    GROUP BY v.value_norm`;
}

export async function readFactValueGroups(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  fact: ReportFact,
  filter?: DashboardFilterSql | null,
): Promise<{ key: string; count: number }[]> {
  const { rows } = await db.execute<{ k: string; n: number }>(factValueGroupsSql(projectId, scope, fact, filter));
  return rows.map((row) => ({ key: row.k, count: row.n }));
}

export function factListValuesSql(
  projectId: number,
  scope: ReportScope,
  fact: ReportFact,
  limit: number,
  filter?: DashboardFilterSql | null,
): SQL {
  if (hasDashboardFilter(filter)) {
    return sql`
      ${filteredEnrichedCte(projectId, filter)}
      SELECT k, label, n, count(*) OVER ()::int AS distinct_values
      FROM (
        SELECT v.value_norm AS k, min(v.value_display COLLATE "C") AS label, count(*)::int AS n
        FROM filtered AS f
        ${repoJoin(projectId, scope)}
        ${factJoin(projectId, fact, true)}
        WHERE v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}
        GROUP BY v.value_norm
      ) AS g
      ORDER BY n DESC, k COLLATE "C"
      LIMIT ${limit}`;
  }
  return sql`
    SELECT k, label, n, count(*) OVER ()::int AS distinct_values
    FROM (
      SELECT v.value_norm AS k, min(v.value_display COLLATE "C") AS label, count(*)::int AS n
      FROM ${factsFrom(projectId, scope)}
      ${repoJoin(projectId, scope)}
      ${factJoin(projectId, fact, true)}
      WHERE f.project_id = ${projectId} AND ${enrichedAudience} AND v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}
      GROUP BY v.value_norm
    ) AS g
    ORDER BY n DESC, k COLLATE "C"
    LIMIT ${limit}`;
}

export interface FactListValues {
  values: { key: string; label: string; count: number }[];
  distinctValues: number;
}

export async function readFactListValues(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  fact: ReportFact,
  limit: number,
  filter?: DashboardFilterSql | null,
): Promise<FactListValues> {
  const { rows } = await db.execute<{ k: string; label: string; n: number; distinct_values: number }>(
    factListValuesSql(projectId, scope, fact, limit, filter),
  );
  return {
    values: rows.map((row) => ({ key: row.k, label: row.label, count: row.n })),
    distinctValues: rows[0]?.distinct_values ?? 0,
  };
}

export function factBaseCountsSql(
  projectId: number,
  scope: ReportScope,
  fact: ReportFact,
  optionKeys: readonly string[],
  filter?: DashboardFilterSql | null,
): SQL {
  if (hasDashboardFilter(filter)) {
    return sql`
      ${filteredEnrichedCte(projectId, filter)}
      SELECT count(*)::int AS base,
             count(*) FILTER (WHERE x.known)::int AS known,
             count(*) FILTER (WHERE x.removed)::int AS removed
      FROM (
        SELECT f.person_id,
               bool_or(v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}) AS known,
               bool_or(v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}
                       AND v.value_norm <> ALL (${sql.param([...optionKeys])}::text[])) AS removed
        FROM filtered AS f
        ${repoJoin(projectId, scope)}
        ${factJoin(projectId, fact)}
        GROUP BY f.person_id
      ) AS x`;
  }
  return sql`
    SELECT count(*)::int AS base,
           count(*) FILTER (WHERE x.known)::int AS known,
           count(*) FILTER (WHERE x.removed)::int AS removed
    FROM (
      SELECT f.person_id,
             bool_or(v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}) AS known,
             bool_or(v.value_norm <> 'unknown' AND ${eligibleFor(fact.scope)}
                     AND v.value_norm <> ALL (${sql.param([...optionKeys])}::text[])) AS removed
      FROM ${factsFrom(projectId, scope)}
      ${repoJoin(projectId, scope)}
      ${factJoin(projectId, fact)}
      WHERE f.project_id = ${projectId} AND ${enrichedAudience}
      GROUP BY f.person_id
    ) AS x`;
}

export async function readFactBaseCounts(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  fact: ReportFact,
  optionKeys: readonly string[],
  filter?: DashboardFilterSql | null,
): Promise<{ base: number; known: number; removed: number }> {
  const { rows } = await db.execute<{ base: number; known: number; removed: number }>(
    factBaseCountsSql(projectId, scope, fact, optionKeys, filter),
  );
  return { base: rows[0]?.base ?? 0, known: rows[0]?.known ?? 0, removed: rows[0]?.removed ?? 0 };
}

// ---------------------------------------------------------------------------
// Profils visés
// ---------------------------------------------------------------------------

export async function readAudienceSize(
  db: Executor,
  projectId: number,
  filter?: DashboardFilterSql | null,
): Promise<number> {
  const extra = hasDashboardFilter(filter) ? sql` AND ${dashboardFilterSql(projectId, filter)}` : sql``;
  const { rows } = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM ${personFacts} AS f WHERE f.project_id = ${projectId} AND ${audience}${extra}`);
  return rows[0]?.n ?? 0;
}

export function profileCountsSql(projectId: number, filter?: DashboardFilterSql | null): SQL {
  const level = (name: string) =>
    sql`count(s.person_id) FILTER (WHERE s.profile_version = p.current_version AND s.effective_level = ${name})::int`;
  if (hasDashboardFilter(filter)) {
    return sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      ),
      scores AS MATERIALIZED (
        SELECT s.profile_id, s.person_id, s.profile_version, s.effective_level
        FROM ${personProfileScores} AS s
        WHERE s.project_id = ${projectId}
          AND s.profile_id = ANY(ARRAY(
            SELECT tp.id FROM ${targetProfiles} AS tp
            WHERE tp.project_id = ${projectId} AND tp.archived_at IS NULL
          ))
      )
      SELECT p.id, p.current_name AS name,
             ${level('high')} AS high, ${level('medium')} AS medium,
             ${level('low')} AS low, ${level('unknown')} AS unknown,
             count(s.person_id) FILTER (WHERE s.profile_version <> p.current_version)::int AS stale,
             count(s.person_id)::int AS scored
      FROM ${targetProfiles} AS p
      LEFT JOIN (scores AS s JOIN filtered AS fl ON fl.person_id = s.person_id)
        ON s.profile_id = p.id
      WHERE p.project_id = ${projectId} AND p.archived_at IS NULL
      GROUP BY p.id, p.current_name, p.display_order
      ORDER BY p.display_order, p.id`;
  }
  return sql`
    SELECT p.id, p.current_name AS name,
           ${level('high')} AS high, ${level('medium')} AS medium,
           ${level('low')} AS low, ${level('unknown')} AS unknown,
           count(s.person_id) FILTER (WHERE s.profile_version <> p.current_version)::int AS stale,
           count(s.person_id)::int AS scored
    FROM ${targetProfiles} AS p
    LEFT JOIN (${personProfileScores} AS s JOIN ${personFacts} AS f ON f.person_id = s.person_id)
      ON s.profile_id = p.id AND f.project_id = ${projectId} AND ${audience}
    WHERE p.project_id = ${projectId} AND p.archived_at IS NULL
    GROUP BY p.id, p.current_name, p.display_order
    ORDER BY p.display_order, p.id`;
}

export interface ProfileCountRows {
  audience: number;
  rows: {
    profileId: number;
    name: string;
    high: number;
    medium: number;
    low: number;
    unknown: number;
    stale: number;
    scored: number;
  }[];
}

export async function readProfileCounts(
  db: Executor,
  projectId: number,
  filter?: DashboardFilterSql | null,
  audienceSize?: number,
): Promise<ProfileCountRows> {
  const size = audienceSize ?? (await readAudienceSize(db, projectId, filter));
  const { rows } = await db.execute<{
    id: number;
    name: string;
    high: number;
    medium: number;
    low: number;
    unknown: number;
    stale: number;
    scored: number;
  }>(profileCountsSql(projectId, filter));
  return {
    audience: size,
    rows: rows.map((row) => ({
      profileId: row.id,
      name: row.name,
      high: row.high,
      medium: row.medium,
      low: row.low,
      unknown: row.unknown,
      stale: row.stale,
      scored: row.scored,
    })),
  };
}

// ---------------------------------------------------------------------------
// Dedicated target profile detail (fiche 18, #150)
// ---------------------------------------------------------------------------

export interface ActiveProfileDetailRow {
  id: number;
  version: number;
  name: string;
  description: string;
  focus: unknown;
  displayOrder: number;
  publishedAt: Date;
}

/** Reads an active target profile and its current version within the current project; null if archived, missing or another project. */
export async function readActiveProfileDetail(
  db: Executor,
  projectId: number,
  profileId: number,
): Promise<ActiveProfileDetailRow | null> {
  const { rows } = await db.execute<{
    id: number;
    version: number;
    name: string;
    description: string;
    focus: unknown;
    display_order: number;
    published_at: Date | string;
  }>(sql`
    SELECT p.id, p.current_version AS version, p.current_name AS name, v.description, v.focus,
           p.display_order, v.published_at
    FROM ${targetProfiles} AS p
    JOIN ${targetProfileVersions} AS v
      ON v.profile_id = p.id AND v.version = p.current_version
    WHERE p.project_id = ${projectId} AND p.id = ${profileId} AND p.archived_at IS NULL`);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: row.id,
    version: row.version,
    name: row.name,
    description: row.description,
    focus: row.focus,
    displayOrder: row.display_order,
    publishedAt: date(row.published_at),
  };
}

export interface ProfileDetailCountsRow {
  audience: number;
  enriched: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  stale: number;
  scored: number;
  overrides: number;
}

export function profileDetailCountsSql(projectId: number, profileId: number, currentVersion: number): SQL {
  const upToDate = (level: string) =>
    sql`count(s.person_id) FILTER (WHERE s.profile_version = ${currentVersion} AND s.effective_level = ${level})::int`;
  return sql`
    WITH scores AS MATERIALIZED (
      SELECT s.person_id, s.effective_level, s.effective_source, s.profile_version
      FROM ${personProfileScores} AS s
      WHERE s.project_id = ${projectId} AND s.profile_id = ${profileId}
    )
    SELECT count(*)::int AS audience,
           count(*) FILTER (WHERE f.enrich_state = 'done')::int AS enriched,
           ${upToDate('high')} AS high,
           ${upToDate('medium')} AS medium,
           ${upToDate('low')} AS low,
           ${upToDate('unknown')} AS unknown,
           count(s.person_id) FILTER (WHERE s.profile_version <> ${currentVersion})::int AS stale,
           count(s.person_id)::int AS scored,
           count(s.person_id) FILTER (WHERE s.effective_source = 'override')::int AS overrides
    FROM ${personFacts} AS f
    LEFT JOIN scores AS s ON s.person_id = f.person_id
    WHERE f.project_id = ${projectId} AND ${audience}`;
}

export async function readProfileDetailCounts(
  db: Executor,
  projectId: number,
  profileId: number,
  currentVersion: number,
): Promise<ProfileDetailCountsRow> {
  const { rows } = await db.execute<{
    audience: number;
    enriched: number;
    high: number;
    medium: number;
    low: number;
    unknown: number;
    stale: number;
    scored: number;
    overrides: number;
  }>(profileDetailCountsSql(projectId, profileId, currentVersion));
  const row = rows[0];
  return {
    audience: row?.audience ?? 0,
    enriched: row?.enriched ?? 0,
    high: row?.high ?? 0,
    medium: row?.medium ?? 0,
    low: row?.low ?? 0,
    unknown: row?.unknown ?? 0,
    stale: row?.stale ?? 0,
    scored: row?.scored ?? 0,
    overrides: row?.overrides ?? 0,
  };
}

export interface ProfileTrendSqlRow {
  quarter: Date;
  enriched: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  stale: number;
}

export function profileTrendSql(projectId: number, profileId: number, currentVersion: number, from: Date): SQL {
  const upToDate = (level: string) =>
    sql`count(s.person_id) FILTER (WHERE s.profile_version = ${currentVersion} AND s.effective_level = ${level})::int`;
  return sql`
    WITH scores AS MATERIALIZED (
      SELECT s.person_id, s.effective_level, s.profile_version
      FROM ${personProfileScores} AS s
      WHERE s.project_id = ${projectId} AND s.profile_id = ${profileId}
    ),
    cohort AS MATERIALIZED (
      SELECT f.person_id, date_trunc('quarter', f.first_starred_at, 'UTC') AS q
      FROM ${personFacts} AS f
      WHERE f.project_id = ${projectId} AND ${enrichedAudience}
        AND f.first_starred_at >= ${iso(from)}::timestamptz
    )
    SELECT c.q,
           count(*)::int AS enriched,
           ${upToDate('high')} AS high,
           ${upToDate('medium')} AS medium,
           ${upToDate('low')} AS low,
           ${upToDate('unknown')} AS unknown,
           count(s.person_id) FILTER (WHERE s.profile_version <> ${currentVersion})::int AS stale
    FROM cohort AS c
    LEFT JOIN scores AS s ON s.person_id = c.person_id
    GROUP BY c.q
    ORDER BY c.q`;
}

export async function readProfileTrend(
  db: Executor,
  projectId: number,
  profileId: number,
  currentVersion: number,
  from: Date,
): Promise<ProfileTrendSqlRow[]> {
  const { rows } = await db.execute<{
    q: Date | string;
    enriched: number;
    high: number;
    medium: number;
    low: number;
    unknown: number;
    stale: number;
  }>(profileTrendSql(projectId, profileId, currentVersion, from));
  return rows.map((row) => ({
    quarter: date(row.q),
    enriched: row.enriched,
    high: row.high,
    medium: row.medium,
    low: row.low,
    unknown: row.unknown,
    stale: row.stale,
  }));
}

export interface ProfileFocusDiagnosticSpec {
  factKey: string;
  scope: 'person' | 'company';
  matchKind: 'options' | 'bool_true' | 'known';
  targetOptions: readonly string[];
}

export interface ProfileFocusDiagnosticCountsRow {
  factKey: string;
  searched: number;
  known: number;
  targetMatched: number;
  restMatched: number;
}

export interface ProfileFocusDiagnosticsResult {
  enriched: number;
  targetBase: number;
  restBase: number;
  byFact: Map<string, ProfileFocusDiagnosticCountsRow>;
}

export function profileFocusBasesSql(projectId: number, profileId: number, currentVersion: number): SQL {
  return sql`
    WITH scores AS MATERIALIZED (
      SELECT s.person_id, s.profile_version, s.effective_level_rank
      FROM ${personProfileScores} AS s
      WHERE s.project_id = ${projectId} AND s.profile_id = ${profileId}
    )
    SELECT count(*)::int AS enriched,
           count(*) FILTER (
             WHERE s.person_id IS NOT NULL AND s.profile_version = ${currentVersion} AND s.effective_level_rank >= 2
           )::int AS target_base
    FROM ${personFacts} AS f
    LEFT JOIN scores AS s ON s.person_id = f.person_id
    WHERE f.project_id = ${projectId} AND ${enrichedAudience}`;
}

export function profileFocusScopeDiagnosticsSql(
  projectId: number,
  profileId: number,
  currentVersion: number,
  scope: 'person' | 'company',
  specs: readonly ProfileFocusDiagnosticSpec[],
): SQL {
  const specsJson = JSON.stringify(
    specs.map((spec) => ({
      fact_key: spec.factKey,
      match_kind: spec.matchKind,
      target_options: [...spec.targetOptions],
    })),
  );
  const scopeFilter = scope === 'company' ? sql` AND pv.scope = 'company'` : sql``;
  const eligible =
    scope === 'company'
      ? sql`(b.employer_key IS NOT NULL AND pv.employer_key = b.employer_key AND pv.value_norm <> 'unknown')`
      : sql`(pv.value_norm <> 'unknown')`;
  const matched = sql`(
    CASE sp.match_kind
      WHEN 'options' THEN pv.value_norm = ANY(sp.target_options)
      WHEN 'bool_true' THEN pv.value_norm = 'true'
      ELSE pv.value_norm <> 'unknown'
    END
  )`;
  return sql`
    WITH scores AS MATERIALIZED (
      SELECT s.person_id, s.profile_version, s.effective_level_rank
      FROM ${personProfileScores} AS s
      WHERE s.project_id = ${projectId} AND s.profile_id = ${profileId}
    ),
    base AS MATERIALIZED (
      SELECT f.person_id, f.employer_key,
             (s.person_id IS NOT NULL AND s.profile_version = ${currentVersion} AND s.effective_level_rank >= 2) AS is_target
      FROM ${personFacts} AS f
      LEFT JOIN scores AS s ON s.person_id = f.person_id
      WHERE f.project_id = ${projectId} AND ${enrichedAudience}
    ),
    specs AS (
      SELECT fact_key, match_kind, target_options
      FROM jsonb_to_recordset(${specsJson}::jsonb) AS x(fact_key text, match_kind text, target_options text[])
    )
    SELECT sp.fact_key,
           agg.searched,
           agg.known,
           agg.target_matched,
           agg.rest_matched
    FROM specs AS sp
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS searched,
             count(*) FILTER (WHERE per.is_known)::int AS known,
             count(*) FILTER (WHERE per.is_target AND per.is_matched)::int AS target_matched,
             count(*) FILTER (WHERE NOT per.is_target AND per.is_matched)::int AS rest_matched
      FROM (
        SELECT b.person_id,
               b.is_target,
               bool_or(${eligible}) AS is_known,
               bool_or(${eligible} AND ${matched}) AS is_matched
        FROM ${personFactValues} AS pv
        JOIN base AS b ON b.person_id = pv.person_id
        WHERE pv.project_id = ${projectId}${scopeFilter} AND pv.fact_key = sp.fact_key
        GROUP BY b.person_id, b.is_target
      ) AS per
    ) AS agg`;
}

/**
 * Computes focus diagnostics in at most 3 SQL queries total (1 bases query + at most 1 person query + 1 company query)
 * to avoid saturating `REPORTS_AT_ONCE = 4` even at the maximum 20 focus entries (#150).
 */
export async function readProfileFocusDiagnostics(
  db: Executor,
  projectId: number,
  profileId: number,
  currentVersion: number,
  specs: readonly ProfileFocusDiagnosticSpec[],
): Promise<ProfileFocusDiagnosticsResult> {
  const { rows: baseRows } = await db.execute<{ enriched: number; target_base: number }>(
    profileFocusBasesSql(projectId, profileId, currentVersion),
  );
  const enriched = baseRows[0]?.enriched ?? 0;
  const targetBase = baseRows[0]?.target_base ?? 0;
  const restBase = Math.max(0, enriched - targetBase);
  const byFact = new Map<string, ProfileFocusDiagnosticCountsRow>();
  if (enriched === 0 || specs.length === 0) return { enriched, targetBase, restBase, byFact };

  const personSpecs = specs.filter((spec) => spec.scope === 'person');
  const companySpecs = specs.filter((spec) => spec.scope === 'company');
  for (const [scope, group] of [
    ['person', personSpecs],
    ['company', companySpecs],
  ] as const) {
    if (group.length === 0) continue;
    const { rows } = await db.execute<{
      fact_key: string;
      searched: number;
      known: number;
      target_matched: number;
      rest_matched: number;
    }>(profileFocusScopeDiagnosticsSql(projectId, profileId, currentVersion, scope, group));
    for (const row of rows) {
      byFact.set(row.fact_key, {
        factKey: row.fact_key,
        searched: row.searched,
        known: row.known,
        targetMatched: row.target_matched,
        restMatched: row.rest_matched,
      });
    }
  }
  return { enriched, targetBase, restBase, byFact };
}

// ---------------------------------------------------------------------------
// Geography, languages, cohorts
// ---------------------------------------------------------------------------

export async function readCountryCounts(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  filter?: DashboardFilterSql | null,
): Promise<{ code: string; count: number }[]> {
  const query = hasDashboardFilter(filter)
    ? sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id, f.country_code
        FROM ${filteredFactsFrom(projectId, filter)}
        ${repoJoin(projectId, scope)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      )
      SELECT f.country_code AS code, count(*)::int AS n
      FROM filtered AS f
      WHERE f.country_code IS NOT NULL
      GROUP BY f.country_code
      ORDER BY n DESC, f.country_code COLLATE "C"`
    : sql`
      SELECT f.country_code AS code, count(*)::int AS n
      FROM ${factsFrom(projectId, scope)}
      ${repoJoin(projectId, scope)}
      WHERE f.project_id = ${projectId} AND ${audience} AND f.country_code IS NOT NULL
      GROUP BY f.country_code
      ORDER BY n DESC, f.country_code COLLATE "C"`;
  const { rows } = await db.execute<{ code: string; n: number }>(query);
  return rows.map((row) => ({ code: row.code, count: row.n }));
}

export interface GeoGroup {
  code: string | null;
  city: string | null;
  count: number;
}

export async function readGeoGroups(
  db: Executor,
  projectId: number,
  filter?: DashboardFilterSql | null,
): Promise<GeoGroup[]> {
  const query = hasDashboardFilter(filter)
    ? sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id, f.country_code
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      ),
      people_rows AS MATERIALIZED (
        SELECT pl.id, pl.city
        FROM ${people} AS pl
        WHERE pl.project_id = ${projectId}
      )
      SELECT fl.country_code AS code, CASE WHEN fl.country_code IS NULL THEN NULL ELSE p.city END AS city,
             count(*)::int AS n
      FROM filtered AS fl
      JOIN people_rows AS p ON p.id = fl.person_id
      GROUP BY 1, 2`
    : sql`
      SELECT f.country_code AS code, CASE WHEN f.country_code IS NULL THEN NULL ELSE p.city END AS city,
             count(*)::int AS n
      FROM ${factsFrom(projectId, { kind: 'all' }, true)}
      JOIN (SELECT pl.id, pl.city FROM ${people} AS pl WHERE pl.project_id = ${projectId} OFFSET 0) AS p
        ON p.id = f.person_id
      WHERE f.project_id = ${projectId} AND ${audience}
      GROUP BY 1, 2`;
  const { rows } = await db.execute<{ code: string | null; city: string | null; n: number }>(query);
  return rows.map((row) => ({ code: row.code, city: row.city, count: row.n }));
}

export async function readLanguageCounts(
  db: Executor,
  projectId: number,
  scope: ReportScope,
): Promise<{ language: string | null; count: number }[]> {
  const { rows } = await db.execute<{ language: string | null; n: number }>(sql`
    SELECT p.language, count(*)::int AS n
    FROM ${factsFrom(projectId, scope)}
    JOIN (SELECT pl.id, pl.languages[1] AS language FROM ${people} AS pl WHERE pl.project_id = ${projectId} OFFSET 0) AS p
      ON p.id = f.person_id
    ${repoJoin(projectId, scope)}
    WHERE f.project_id = ${projectId} AND ${audience}
    GROUP BY 1
    ORDER BY n DESC, p.language COLLATE "C"`);
  return rows.map((row) => ({ language: row.language, count: row.n }));
}

export async function readCohorts(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  from: Date | null,
  rolesKey: string | null,
  filter?: DashboardFilterSql | null,
): Promise<{ quarters: { quarter: Date; count: number }[]; values: { quarter: Date; key: string; count: number }[] }> {
  const starredAt = scopeStarredAt(scope);
  const since = from === null ? sql`` : sql`AND ${starredAt} >= ${iso(from)}::timestamptz`;
  const quarter = sql`date_trunc('quarter', ${starredAt}, 'UTC')`;
  const byRole =
    rolesKey === null
      ? sql``
      : sql`
    UNION ALL
    SELECT f.q, v.value_norm AS k, count(*)::int AS n
    FROM cohort AS f
    ${factJoin(projectId, { key: rolesKey, scope: 'person' })}
    GROUP BY 1, 2`;
  const query = hasDashboardFilter(filter)
    ? sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id, f.first_starred_at
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${enrichedAudience}
          AND ${dashboardFilterSql(projectId, filter, { enforceDoneOnFacts: false })}
      ),
      cohort AS MATERIALIZED (
        SELECT f.person_id, ${quarter} AS q
        FROM filtered AS f
        ${repoJoin(projectId, scope, true)}
        WHERE true ${since}
      )
      SELECT f.q, NULL::text AS k, count(*)::int AS n FROM cohort AS f GROUP BY 1
      ${byRole}`
    : sql`
      WITH cohort AS MATERIALIZED (
        SELECT f.person_id, ${quarter} AS q
        FROM ${factsFrom(projectId, scope)}
        ${repoJoin(projectId, scope, true)}
        WHERE f.project_id = ${projectId} AND ${enrichedAudience} ${since}
      )
      SELECT f.q, NULL::text AS k, count(*)::int AS n FROM cohort AS f GROUP BY 1
      ${byRole}`;
  const { rows } = await db.execute<{ q: Date | string; k: string | null; n: number }>(query);
  return {
    quarters: rows.flatMap((row) => (row.k === null ? [{ quarter: date(row.q), count: row.n }] : [])),
    values: rows.flatMap((row) => (row.k === null ? [] : [{ quarter: date(row.q), key: row.k, count: row.n }])),
  };
}

// ---------------------------------------------------------------------------
// Curves
// ---------------------------------------------------------------------------

/** Active stars of a project's own repository (unfiltered: suspects and gone included; filtered: filtered audience, suspects excluded). */
export async function readOwnRepoStars(
  db: Executor,
  projectId: number,
  filter?: DashboardFilterSql | null,
): Promise<{ stars: number; first: Date | null }> {
  const query = hasDashboardFilter(filter)
    ? sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      ),
      active_stars AS MATERIALIZED (
        SELECT st.person_id, st.starred_at
        FROM ${stars} AS st
        WHERE st.project_id = ${projectId} AND st.removed_at IS NULL
      )
      SELECT count(s.person_id)::int AS n, min(s.starred_at) AS first
      FROM active_stars AS s
      JOIN filtered AS fl ON fl.person_id = s.person_id`
    : sql`
      SELECT count(s.id)::int AS n, min(s.starred_at) AS first
      FROM ${stars} AS s
      WHERE s.project_id = ${projectId} AND s.removed_at IS NULL`;
  const { rows } = await db.execute<{ n: number; first: Date | string | null }>(query);
  const row = rows[0];
  return {
    stars: row?.n ?? 0,
    first: row?.first === undefined || row.first === null ? null : date(row.first),
  };
}

export async function readStarBuckets(
  db: Executor,
  projectId: number,
  bounds: readonly Date[],
  filter?: DashboardFilterSql | null,
): Promise<number[]> {
  const counts = Array.from({ length: bounds.length + 1 }, () => 0);
  if (bounds.length === 0) return counts;
  const query = hasDashboardFilter(filter)
    ? sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      ),
      active_stars AS MATERIALIZED (
        SELECT st.person_id, st.starred_at
        FROM ${stars} AS st
        WHERE st.project_id = ${projectId} AND st.removed_at IS NULL
      )
      SELECT width_bucket(s.starred_at, ${sql.param(bounds.map(iso))}::timestamptz[]) AS b, count(*)::int AS n
      FROM active_stars AS s
      JOIN filtered AS fl ON fl.person_id = s.person_id
      GROUP BY 1`
    : sql`
      SELECT width_bucket(s.starred_at, ${sql.param(bounds.map(iso))}::timestamptz[]) AS b, count(*)::int AS n
      FROM ${stars} AS s
      WHERE s.project_id = ${projectId} AND s.removed_at IS NULL
      GROUP BY 1`;
  const { rows } = await db.execute<{ b: number; n: number }>(query);
  for (const row of rows) counts[row.b] = row.n;
  return counts;
}

export async function readScopeStarBuckets(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  bounds: readonly Date[],
): Promise<number[]> {
  const counts = Array.from({ length: bounds.length + 1 }, () => 0);
  if (bounds.length === 0 || scope.kind === 'all') return counts;
  const { rows } = await db.execute<{ b: number; n: number }>(sql`
    SELECT width_bucket(${scopeStarredAt(scope)}, ${sql.param(bounds.map(iso))}::timestamptz[]) AS b,
           count(*)::int AS n
    FROM ${factsFrom(projectId, scope)}
    ${repoJoin(projectId, scope, true)}
    WHERE f.project_id = ${projectId} AND ${audience}
    GROUP BY 1`);
  for (const row of rows) counts[row.b] = row.n;
  return counts;
}

// ---------------------------------------------------------------------------
// People of a report
// ---------------------------------------------------------------------------

export interface ReportPersonRow {
  personId: number;
  githubId: number;
  login: string;
  name: string | null;
  employerName: string | null;
  countryCode: string | null;
  enrichState: string;
  firstStarredAt: Date;
}

interface PersonSqlRow extends Record<string, unknown> {
  person_id: number;
  github_id: string | number;
  login: string;
  name: string | null;
  employer_name: string | null;
  country_code: string | null;
  enrich_state: string;
  first_starred_at: Date | string;
}

const personColumns = sql`f.person_id, p.github_id, p.login, p.name, f.employer_name, f.country_code, f.enrich_state,
  f.first_starred_at`;

function personRow(row: PersonSqlRow): ReportPersonRow {
  return {
    personId: row.person_id,
    githubId: Number(row.github_id),
    login: row.login,
    name: row.name,
    employerName: row.employer_name,
    countryCode: row.country_code,
    enrichState: row.enrich_state,
    firstStarredAt: date(row.first_starred_at),
  };
}

export async function readRecentPeople(
  db: Executor,
  projectId: number,
  limit: number,
  filter?: DashboardFilterSql | null,
): Promise<ReportPersonRow[]> {
  if (hasDashboardFilter(filter)) {
    const { rows } = await db.execute<PersonSqlRow>(sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id, f.employer_name, f.country_code, f.enrich_state, f.first_starred_at
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      ),
      first AS (
        SELECT f.person_id, f.employer_name, f.country_code, f.enrich_state, f.first_starred_at
        FROM filtered AS f
        ORDER BY f.first_starred_at DESC, f.person_id DESC
        LIMIT ${limit}
      )
      SELECT ${personColumns}
      FROM first AS f
      JOIN ${people} AS p ON p.id = f.person_id AND p.project_id = ${projectId}
      ORDER BY f.first_starred_at DESC, f.person_id DESC`);
    return rows.map(personRow);
  }
  const { rows } = await db.execute<PersonSqlRow>(sql`
    WITH first AS (
      SELECT f.person_id, f.employer_name, f.country_code, f.enrich_state, f.first_starred_at
      FROM ${personFacts} AS f
      WHERE f.project_id = ${projectId} AND ${audience}
      ORDER BY f.first_starred_at DESC, f.person_id DESC
      LIMIT ${limit}
    )
    SELECT ${personColumns}
    FROM first AS f
    JOIN ${people} AS p ON p.id = f.person_id AND p.project_id = ${projectId}
    ORDER BY f.first_starred_at DESC, f.person_id DESC`);
  return rows.map(personRow);
}

export async function readScopePeople(
  db: Executor,
  projectId: number,
  scope: ReportScope,
  limit: number,
): Promise<ReportPersonRow[]> {
  const { rows } = await db.execute<PersonSqlRow>(sql`
    WITH first AS (
      SELECT f.person_id, f.employer_name, f.country_code, f.enrich_state, f.first_starred_at
      FROM ${factsFrom(projectId, scope)}
      ${repoJoin(projectId, scope)}
      WHERE f.project_id = ${projectId} AND ${audience}
      ORDER BY f.first_starred_at DESC, f.person_id DESC
      LIMIT ${limit}
    )
    SELECT ${personColumns}
    FROM first AS f
    JOIN ${people} AS p ON p.id = f.person_id
    ORDER BY f.first_starred_at DESC, f.person_id DESC`);
  return rows.map(personRow);
}

// ---------------------------------------------------------------------------
// Dashboard: companies, sync, sample
// ---------------------------------------------------------------------------

export async function readTopCompanies(
  db: Executor,
  projectId: number,
  limit: number,
  filter?: DashboardFilterSql | null,
): Promise<{ total: number; people: number; top: { key: string; name: string; count: number; hasPage: boolean }[] }> {
  if (hasDashboardFilter(filter)) {
    const { rows } = await db.execute<{
      key: string;
      name: string;
      n: number;
      has_page: boolean;
      total: number;
      people: number;
    }>(sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.employer_key, f.employer_name
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience}
          AND ${dashboardFilterSql(projectId, filter)}
      ),
      shown AS MATERIALIZED (
        SELECT f.employer_key AS key,
               count(*)::int AS n,
               min(f.employer_name COLLATE "C") AS fallback_name
        FROM filtered AS f
        WHERE f.employer_key IS NOT NULL
        GROUP BY f.employer_key
      ),
      co AS MATERIALIZED (
        SELECT c.key, c.name
        FROM ${companies} AS c
        WHERE c.project_id = ${projectId}
          AND c.key = ANY(ARRAY(SELECT s.key FROM shown AS s))
      )
      SELECT s.key,
             coalesce(c.name, s.fallback_name, s.key) AS name,
             s.n,
             (c.key IS NOT NULL) AS has_page,
             count(*) OVER ()::int AS total,
             sum(s.n) OVER ()::int AS people
      FROM shown AS s
      LEFT JOIN co AS c ON c.key = s.key
      ORDER BY s.n DESC, coalesce(c.name, s.fallback_name, s.key) COLLATE "C", s.key COLLATE "C"
      LIMIT ${limit}`);
    return {
      total: rows[0]?.total ?? 0,
      people: rows[0]?.people ?? 0,
      top: rows.map((row) => ({ key: row.key, name: row.name, count: row.n, hasPage: row.has_page })),
    };
  }
  const totals = await db.execute<{ total: number; people: number }>(sql`
    SELECT count(*)::int AS total, coalesce(sum(c.person_count), 0)::int AS people
    FROM ${companies} AS c WHERE c.project_id = ${projectId}`);
  const { rows } = await db.execute<{ key: string; name: string; n: number }>(sql`
    SELECT c.key, c.name, c.person_count AS n
    FROM ${companies} AS c
    WHERE c.project_id = ${projectId}
    ORDER BY c.person_count DESC, c.name COLLATE "C", c.key COLLATE "C"
    LIMIT ${limit}`);
  return {
    total: totals.rows[0]?.total ?? 0,
    people: totals.rows[0]?.people ?? 0,
    top: rows.map((row) => ({ key: row.key, name: row.name, count: row.n, hasPage: true })),
  };
}

export async function readRemovedEmailsIn(
  db: Executor,
  projectId: number,
  texts: readonly string[],
): Promise<Set<string>> {
  if (texts.length === 0) return new Set();
  const shown = texts.join('\n').toLowerCase();
  const { rows } = await db.execute<{ email: string }>(sql`
    SELECT DISTINCT e.email_norm AS email
    FROM ${personEmails} AS e
    WHERE e.project_id = ${projectId} AND e.removed_at IS NOT NULL
      AND (strpos(${shown}::text, e.email_norm) > 0 OR strpos(${shown}::text, replace(e.email_norm, '@', '%40')) > 0)`);
  return new Set(rows.map((row) => row.email));
}

export async function readLastSyncAt(db: Executor, projectId: number): Promise<Date | null> {
  const { rows } = await db.execute<{ at: Date | string | null }>(sql`
    SELECT max(r.finished_at) AS at FROM ${syncRuns} AS r
    WHERE r.project_id = ${projectId} AND r.kind = 'own_repo' AND r.finished_at IS NOT NULL`);
  const at = rows[0]?.at ?? null;
  return at === null ? null : date(at);
}

export async function readSample(db: Executor): Promise<{ size: number; total: number } | null> {
  const { rows } = await db.execute<{ size: number | null; total: number | null }>(sql`
    SELECT (i.fixture -> 'sample' ->> 'size')::int AS size, (i.fixture -> 'sample' ->> 'total')::int AS total
    FROM ${instanceSettings} AS i`);
  const row = rows[0];
  if (row === undefined || row.size === null || row.total === null || row.size <= 0) return null;
  return { size: row.size, total: row.total };
}

// ---------------------------------------------------------------------------
// Starred lists: coverage, comparison repositories
// ---------------------------------------------------------------------------

export interface CoverageCounts {
  complete: number;
  capped: number;
  hidden: number;
  pending: number;
}

export async function readCoverage(db: Executor, projectId: number): Promise<CoverageCounts> {
  const { rows } = await db.execute<{ state: string; n: number }>(sql`
    SELECT rd.state, count(*)::int AS n
    FROM ${personFacts} AS f
    JOIN ${starredReads} AS rd ON rd.person_id = f.person_id
    WHERE f.project_id = ${projectId} AND ${audience}
    GROUP BY rd.state`);
  const of = (state: string) => rows.find((row) => row.state === state)?.n ?? 0;
  return { complete: of('complete'), capped: of('capped'), hidden: of('hidden'), pending: of('pending') };
}

export async function readListsRead(
  db: Executor,
  projectId: number,
  filter?: DashboardFilterSql | null,
): Promise<number> {
  const query = hasDashboardFilter(filter)
    ? sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} AND ${dashboardFilterSql(projectId, filter)}
      ),
      rd AS MATERIALIZED (
        SELECT r.person_id
        FROM ${starredReads} AS r
        WHERE r.project_id = ${projectId} AND r.state IN ('complete', 'capped')
      )
      SELECT count(*)::int AS n
      FROM rd
      JOIN filtered AS fl ON fl.person_id = rd.person_id`
    : sql`
      SELECT count(*)::int AS n
      FROM ${personFacts} AS f
      JOIN ${starredReads} AS rd ON rd.person_id = f.person_id AND rd.state IN ('complete', 'capped')
      WHERE f.project_id = ${projectId} AND ${audience}`;
  const { rows } = await db.execute<{ n: number }>(query);
  return rows[0]?.n ?? 0;
}

export async function readCompareCounts(
  db: Executor,
  projectId: number,
  githubRepoIds: readonly number[],
  requireOwnStar = false,
  filter?: DashboardFilterSql | null,
): Promise<Map<number, number>> {
  if (githubRepoIds.length === 0) return new Map();
  const sortedIds = [...githubRepoIds].sort((x, y) => x - y);
  if (hasDashboardFilter(filter)) {
    const own = requireOwnStar
      ? sql`AND EXISTS (SELECT 1 FROM ${stars} AS s WHERE s.project_id = ${projectId} AND s.person_id = f.person_id AND s.removed_at IS NULL)`
      : sql``;
    const { rows } = await db.execute<{ repo_id: number; n: number }>(sql`
      WITH filtered AS MATERIALIZED (
        SELECT f.person_id
        FROM ${filteredFactsFrom(projectId, filter)}
        WHERE f.project_id = ${projectId} AND ${audience} ${own}
          AND ${dashboardFilterSql(projectId, filter)}
      ),
      rd AS MATERIALIZED (
        SELECT r.person_id
        FROM ${starredReads} AS r
        WHERE r.project_id = ${projectId} AND r.state IN ('complete', 'capped')
      ),
      read_people AS MATERIALIZED (
        SELECT rd.person_id
        FROM rd
        JOIN filtered AS fl ON fl.person_id = rd.person_id
      ),
      compare_stars AS MATERIALIZED (
        SELECT x.repo_id, x.person_id
        FROM ${audienceStars} AS x
        WHERE x.project_id = ${projectId} AND x.repo_id = ANY(${sql.param(sortedIds)}::int[])
      )
      SELECT a.repo_id, count(*)::int AS n
      FROM compare_stars AS a
      JOIN read_people AS rp ON rp.person_id = a.person_id
      GROUP BY a.repo_id`);
    return new Map(rows.map((row) => [row.repo_id, row.n]));
  }
  const own = requireOwnStar
    ? sql`JOIN ${stars} AS s ON s.project_id = ${projectId} AND s.person_id = f.person_id AND s.removed_at IS NULL`
    : sql``;
  const { rows } = await db.execute<{ repo_id: number; n: number }>(sql`
    SELECT a.repo_id, count(*)::int AS n
    FROM ${audienceStars} AS a
    JOIN ${personFacts} AS f ON f.person_id = a.person_id AND f.project_id = ${projectId}
    ${own}
    WHERE a.project_id = ${projectId}
      AND a.repo_id = ANY(${sql.param(sortedIds)}::int[])
      AND ${audience} AND ${listRead}
    GROUP BY a.repo_id`);
  return new Map(rows.map((row) => [row.repo_id, row.n]));
}

export async function readStarredBefore(
  db: Executor,
  projectId: number,
  githubRepoId: number,
): Promise<{ before: number; both: number }> {
  const scope: ReportScope = { kind: 'compare', githubRepoId };
  const { rows } = await db.execute<{ before: number; both: number }>(sql`
    SELECT count(*) FILTER (WHERE a.starred_at < o.starred_at)::int AS before, count(*)::int AS both
    FROM ${factsFrom(projectId, scope)}
    ${repoJoin(projectId, scope, true)}
    JOIN (SELECT st.person_id, st.starred_at FROM ${stars} AS st
      WHERE st.project_id = ${projectId} AND st.removed_at IS NULL OFFSET 0) AS o ON o.person_id = f.person_id
    WHERE f.project_id = ${projectId} AND ${audience}`);
  return { before: rows[0]?.before ?? 0, both: rows[0]?.both ?? 0 };
}

export async function readDistinguish(
  db: Executor,
  projectId: number,
  githubRepoId: number,
  rolesKey: string,
): Promise<{ withBase: number; withoutBase: number; values: { key: string; with: number; without: number }[] }> {
  const scope: ReportScope = { kind: 'own' };
  const withX = sql`LEFT JOIN (
      SELECT x.person_id FROM ${audienceStars} AS x
      JOIN (SELECT r.person_id FROM ${starredReads} AS r
            WHERE r.project_id = ${projectId} AND r.state IN ('complete', 'capped') OFFSET 0) AS xr
        ON xr.person_id = x.person_id
      WHERE x.project_id = ${projectId} AND x.repo_id = ${githubRepoId} OFFSET 0
    ) AS w ON w.person_id = f.person_id`;
  const { rows } = await db.execute<{ k: string | null; with_n: number; without_n: number }>(sql`
    WITH members AS MATERIALIZED (
      SELECT f.person_id, w.person_id IS NOT NULL AS with_x
      FROM ${factsFrom(projectId, scope)}
      ${repoJoin(projectId, scope)}
      ${withX}
      WHERE f.project_id = ${projectId} AND ${enrichedAudience}
    )
    SELECT NULL::text AS k, count(*) FILTER (WHERE f.with_x)::int AS with_n,
           count(*) FILTER (WHERE NOT f.with_x)::int AS without_n
    FROM members AS f
    UNION ALL
    SELECT v.value_norm AS k, count(*) FILTER (WHERE f.with_x)::int AS with_n,
           count(*) FILTER (WHERE NOT f.with_x)::int AS without_n
    FROM members AS f
    ${factJoin(projectId, { key: rolesKey, scope: 'person' })}
    WHERE v.value_norm <> 'unknown'
    GROUP BY v.value_norm`);
  const bases = rows.find((row) => row.k === null);
  return {
    withBase: bases?.with_n ?? 0,
    withoutBase: bases?.without_n ?? 0,
    values: rows.flatMap((row) => (row.k === null ? [] : [{ key: row.k, with: row.with_n, without: row.without_n }])),
  };
}

// ---------------------------------------------------------------------------
// Overlap (fiche 18)
// ---------------------------------------------------------------------------

export type OverlapRepo = { kind: 'own' } | { kind: 'compare'; githubRepoId: number | null };

function overlapMembers(projectId: number, chosen: readonly OverlapRepo[], pivotDates = false): SQL {
  const parts = chosen.flatMap((repo, index) => {
    const bit = 2 ** index;
    const at = pivotDates ? (index === 0 ? sql`, s.starred_at` : sql`, NULL::timestamptz AS starred_at`) : sql``;
    if (repo.kind === 'own') {
      return [
        sql`SELECT s.person_id, ${bit}::int AS bit${at} FROM ${stars} AS s
            WHERE s.project_id = ${projectId} AND s.removed_at IS NULL`,
      ];
    }
    if (repo.githubRepoId === null) return [];
    const compareAt = pivotDates ? sql`, NULL::timestamptz AS starred_at` : sql``;
    return [
      sql`SELECT a.person_id, ${bit}::int AS bit${compareAt} FROM ${audienceStars} AS a
          WHERE a.project_id = ${projectId} AND a.repo_id = ${repo.githubRepoId}`,
    ];
  });
  const none = pivotDates
    ? sql`SELECT NULL::int AS person_id, 0 AS bit, NULL::timestamptz AS starred_at WHERE false`
    : sql`SELECT NULL::int AS person_id, 0 AS bit WHERE false`;
  return parts.length === 0 ? none : sql.join(parts, sql` UNION ALL `);
}

function overlapBase(projectId: number, listsOnly: boolean): SQL {
  const scoped = sql`f.project_id = ${projectId} AND ${audience}`;
  return listsOnly ? sql`${scoped} AND ${listRead}` : scoped;
}

function overlapMasks(projectId: number, chosen: readonly OverlapRepo[], listsOnly: boolean): SQL {
  return sql`
    SELECT f.person_id, f.enrich_state = 'done' AS done, bit_or(m.bit) AS mask
    FROM (${overlapMembers(projectId, chosen)}) AS m
    JOIN ${personFacts} AS f ON f.person_id = m.person_id
    WHERE ${overlapBase(projectId, listsOnly)}
    GROUP BY f.person_id`;
}

export function overlapMasksSql(projectId: number, chosen: readonly OverlapRepo[], listsOnly: boolean): SQL {
  return sql`SELECT x.mask, count(*)::int AS n, count(*) FILTER (WHERE x.done)::int AS enriched
    FROM (${overlapMasks(projectId, chosen, listsOnly)}) AS x GROUP BY x.mask`;
}

export async function readOverlapMasks(
  db: Executor,
  projectId: number,
  chosen: readonly OverlapRepo[],
  listsOnly: boolean,
): Promise<Map<number, { count: number; enriched: number }>> {
  const { rows } = await db.execute<{ mask: number; n: number; enriched: number }>(
    overlapMasksSql(projectId, chosen, listsOnly),
  );
  return new Map(rows.map((row) => [row.mask, { count: row.n, enriched: row.enriched }]));
}

function overlapDates(projectId: number, repo: OverlapRepo): SQL {
  if (repo.kind === 'own') {
    return sql`SELECT s.person_id, s.starred_at FROM ${stars} AS s
      WHERE s.project_id = ${projectId} AND s.removed_at IS NULL`;
  }
  if (repo.githubRepoId === null)
    return sql`SELECT NULL::int AS person_id, NULL::timestamptz AS starred_at WHERE false`;
  return sql`SELECT a.person_id, a.starred_at FROM ${audienceStars} AS a
    WHERE a.project_id = ${projectId} AND a.repo_id = ${repo.githubRepoId}`;
}

export type PairOrderKind = 'same_week' | 'other_first' | 'pivot_first';
export type AllOrderKind = 'all_same_week' | 'pivot_same_week' | 'pivot_first' | 'pivot_last' | 'pivot_middle';

const pairOrderKinds: readonly PairOrderKind[] = ['same_week', 'other_first', 'pivot_first'];
const allOrderKinds: readonly AllOrderKind[] = [
  'all_same_week',
  'pivot_same_week',
  'pivot_first',
  'pivot_last',
  'pivot_middle',
];

export function starOrdersSql(
  projectId: number,
  pivot: OverlapRepo,
  others: readonly OverlapRepo[],
  listsOnly: boolean,
  sameWeekSeconds: number,
): SQL {
  const parts = others.map(
    (repo, index) =>
      sql`SELECT ${index}::int AS idx, o.person_id, o.starred_at FROM (${overlapDates(projectId, repo)}) AS o`,
  );
  const all =
    others.length < 2
      ? sql``
      : sql`
    UNION ALL
    SELECT 'all' AS family, NULL::int AS idx,
           CASE
             WHEN extract(epoch FROM greatest(y.p, y.omax) - least(y.p, y.omin)) < ${sameWeekSeconds} THEN 'all_same_week'
             WHEN y.near THEN 'pivot_same_week'
             WHEN y.p < y.omin THEN 'pivot_first'
             WHEN y.p > y.omax THEN 'pivot_last'
             ELSE 'pivot_middle' END AS kind,
           count(*)::int AS n
    FROM (
      SELECT j.person_id, j.p_at AS p, min(j.o_at) AS omin, max(j.o_at) AS omax,
             bool_or(abs(extract(epoch FROM j.o_at - j.p_at)) < ${sameWeekSeconds}) AS near
      FROM joined AS j
      GROUP BY j.person_id, j.p_at
      HAVING count(DISTINCT j.idx) = ${others.length}
    ) AS y
    GROUP BY 3`;
  return sql`
    WITH pivot AS (
      SELECT d.person_id, d.starred_at
      FROM (${overlapDates(projectId, pivot)}) AS d
      JOIN ${personFacts} AS f ON f.person_id = d.person_id
      WHERE ${overlapBase(projectId, listsOnly)}
    ),
    joined AS MATERIALIZED (
      SELECT o.idx, o.person_id, o.starred_at AS o_at, p.starred_at AS p_at
      FROM pivot AS p
      JOIN (${sql.join(parts, sql` UNION ALL `)}) AS o ON o.person_id = p.person_id
    )
    SELECT 'pair' AS family, j.idx,
           CASE WHEN abs(extract(epoch FROM j.o_at - j.p_at)) < ${sameWeekSeconds} THEN 'same_week'
                WHEN j.o_at < j.p_at THEN 'other_first'
                ELSE 'pivot_first' END AS kind,
           count(*)::int AS n
    FROM joined AS j
    GROUP BY 2, 3
    ${all}`;
}

export async function readStarOrders(
  db: Executor,
  projectId: number,
  pivot: OverlapRepo,
  others: readonly OverlapRepo[],
  listsOnly: boolean,
  sameWeekSeconds: number,
): Promise<{
  pairs: { other: number; kind: PairOrderKind; count: number }[];
  all: { kind: AllOrderKind; count: number }[];
}> {
  if (others.length === 0) return { pairs: [], all: [] };
  const { rows } = await db.execute<{ family: string; idx: number | null; kind: string; n: number }>(
    starOrdersSql(projectId, pivot, others, listsOnly, sameWeekSeconds),
  );
  const pairs: { other: number; kind: PairOrderKind; count: number }[] = [];
  const all: { kind: AllOrderKind; count: number }[] = [];
  for (const row of rows) {
    const pair = pairOrderKinds.find((kind) => kind === row.kind);
    const every = allOrderKinds.find((kind) => kind === row.kind);
    if (row.family === 'pair' && pair !== undefined) pairs.push({ other: row.idx ?? 0, kind: pair, count: row.n });
    if (row.family === 'all' && every !== undefined) all.push({ kind: every, count: row.n });
  }
  return { pairs, all };
}

export async function readSelectionRoles(
  db: Executor,
  projectId: number,
  chosen: readonly OverlapRepo[],
  listsOnly: boolean,
  pivotBit: number,
  required: number,
  rolesKey: string,
  optionKeys: readonly string[],
): Promise<
  Record<
    'selected' | 'rest',
    { groups: { key: string; count: number }[]; counts: { base: number; known: number; removed: number } }
  >
> {
  const sides = sql`
    SELECT x.person_id, (x.mask & ${required}) = ${required} AS selected
    FROM (${overlapMasks(projectId, chosen, listsOnly)}) AS x
    WHERE (x.mask & ${pivotBit}) <> 0 AND x.done`;
  const { rows } = await db.execute<{
    part: 'group' | 'count';
    selected: boolean;
    k: string | null;
    n: number;
    known: number;
    removed: number;
  }>(sql`
    WITH y AS MATERIALIZED (
      SELECT s.person_id, s.selected, v.value_norm
      FROM (${sides}) AS s
      JOIN ${personFactValues} AS v ON v.project_id = ${projectId} AND v.person_id = s.person_id
        AND v.fact_key = ${rolesKey}
    )
    SELECT 'group' AS part, y.selected, y.value_norm AS k, count(*)::int AS n, 0 AS known, 0 AS removed
    FROM y
    WHERE y.value_norm <> 'unknown'
    GROUP BY 2, 3
    UNION ALL
    SELECT 'count' AS part, z.selected, NULL::text AS k, count(*)::int AS n,
           count(*) FILTER (WHERE z.known)::int AS known, count(*) FILTER (WHERE z.removed)::int AS removed
    FROM (
      SELECT y.person_id, y.selected,
             bool_or(y.value_norm <> 'unknown') AS known,
             bool_or(y.value_norm <> 'unknown'
                     AND y.value_norm <> ALL (${sql.param([...optionKeys])}::text[])) AS removed
      FROM y
      GROUP BY y.person_id, y.selected
    ) AS z
    GROUP BY 2`);
  const side = (selected: boolean) => {
    const row = rows.find((candidate) => candidate.part === 'count' && candidate.selected === selected);
    return {
      groups: rows.flatMap((group) =>
        group.part === 'group' && group.selected === selected && group.k !== null
          ? [{ key: group.k, count: group.n }]
          : [],
      ),
      counts: { base: row?.n ?? 0, known: row?.known ?? 0, removed: row?.removed ?? 0 },
    };
  };
  return { selected: side(true), rest: side(false) };
}

export async function readSelectionPeople(
  db: Executor,
  projectId: number,
  chosen: readonly OverlapRepo[],
  listsOnly: boolean,
  required: number,
  limit: number,
): Promise<ReportPersonRow[]> {
  const { rows } = await db.execute<PersonSqlRow>(sql`
    WITH first AS (
      SELECT f.person_id, max(m.starred_at) AS pivot_at
      FROM (${overlapMembers(projectId, chosen, true)}) AS m
      JOIN ${personFacts} AS f ON f.person_id = m.person_id
      WHERE ${overlapBase(projectId, listsOnly)}
      GROUP BY f.person_id
      HAVING (bit_or(m.bit) & ${required}) = ${required}
      ORDER BY pivot_at DESC, f.person_id DESC
      LIMIT ${limit}
    )
    SELECT ${personColumns}
    FROM first AS t
    JOIN ${personFacts} AS f ON f.person_id = t.person_id
    JOIN ${people} AS p ON p.id = f.person_id
    ORDER BY t.pivot_at DESC, f.person_id DESC`);
  return rows.map(personRow);
}

export async function readStarDates(
  db: Executor,
  projectId: number,
  list: readonly OverlapRepo[],
  personIds: readonly number[],
): Promise<Map<number, Map<number, Date>>> {
  const result = new Map<number, Map<number, Date>>();
  if (personIds.length === 0 || list.length === 0) return result;
  const ids = sql.param([...personIds].sort((a, b) => a - b));
  const parts = list.map(
    (repo, index) => sql`SELECT ${index}::int AS idx, d.person_id, d.starred_at
      FROM (${overlapDates(projectId, repo)}) AS d WHERE d.person_id = ANY(${ids}::int[])`,
  );
  const { rows } = await db.execute<{ idx: number; person_id: number; starred_at: Date | string }>(
    sql.join(parts, sql` UNION ALL `),
  );
  for (const row of rows) {
    const byPerson = result.get(row.idx) ?? new Map<number, Date>();
    byPerson.set(row.person_id, date(row.starred_at));
    result.set(row.idx, byPerson);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Top of the repositories (`audience_repo_counts`)
// ---------------------------------------------------------------------------

export interface TopRepoRow {
  githubRepoId: number;
  githubId: number;
  fullName: string;
  topics: string[];
  count: number;
}

export async function readTopRepos(db: Executor, projectId: number, limit: number): Promise<TopRepoRow[]> {
  const { rows } = await db.execute<{
    repo_id: number;
    github_id: number | string;
    full_name: string;
    topics: string[];
    n: number;
  }>(sql`
    SELECT c.repo_id, g.github_id, g.full_name, g.topics, c.n
    FROM ${audienceRepoCounts} AS c
    JOIN ${githubRepos} AS g ON g.id = c.repo_id
    WHERE c.project_id = ${projectId}
      AND NOT EXISTS (SELECT 1 FROM ${projects} AS pr WHERE pr.id = ${projectId} AND pr.github_repo_id = c.repo_id)
    ORDER BY c.n DESC, g.full_name COLLATE "C"
    LIMIT ${limit}`);
  return rows.map((row) => ({
    githubRepoId: row.repo_id,
    githubId: Number(row.github_id),
    fullName: row.full_name,
    topics: row.topics,
    count: row.n,
  }));
}

export async function readRepoCountsRefreshedAt(db: Executor): Promise<Date | null> {
  const { rows } = await db.execute<{ at: Date | string | null }>(
    sql`SELECT i.repo_counts_refreshed_at AS at FROM ${instanceSettings} AS i`,
  );
  const at = rows[0]?.at ?? null;
  return at === null ? null : date(at);
}
