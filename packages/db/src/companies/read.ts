import { type ProfileCondition, type StoredFact, storedFactSchema } from '@gitaudience/shared';
import { type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { compareStars, factsInAudience } from '../people/audience.js';
import {
  type DashboardFilterSql,
  dashboardFilterSql,
  hasDashboardFilter,
  profileScoreRowCondition,
} from '../people/filter.js';
import {
  audienceStars,
  companies,
  compareRepos,
  configVersions,
  people,
  personFacts,
  personFactValues,
  personProfileScores,
  starredReads,
  stars,
  targetProfiles,
} from '../schema/index.js';

/**
 * Reads of the companies (fiche 17, model §4.6, v17), all scoped by `project_id`.
 */

// ---------------------------------------------------------------------------
// The recomputation (model §4.6)
// ---------------------------------------------------------------------------

export interface CompanyRecomputedRow {
  key: string;
  domain: string | null;
  nameKey: string | null;
  name: string;
  facts: Record<string, unknown>;
  profileScores: Record<string, unknown>;
  personCount: number;
  enrichedCount: number;
}

const upToDateScore = sql`t.id = s.profile_id AND t.archived_at IS NULL AND t.current_version = s.profile_version`;

export function companyRecomputation(projectId: number): SQL {
  const audience = factsInAudience(personFacts);
  const latestFirst = sql`enriched_at DESC NULLS LAST, position, value_display COLLATE "C", person_id DESC`;
  return sql`
    WITH members AS MATERIALIZED (
      SELECT person_id, employer_key, employer_name, enrich_state = 'done' AS done, enriched_at
      FROM ${personFacts}
      WHERE project_id = ${projectId} AND ${audience} AND employer_key IS NOT NULL
    ),
    counted AS (
      SELECT employer_key, count(*)::int AS person_count, (count(*) FILTER (WHERE done))::int AS enriched_count
      FROM members
      GROUP BY employer_key
    ),
    names AS (
      SELECT DISTINCT ON (employer_key) employer_key, employer_name AS name
      FROM (
        SELECT employer_key, employer_name, count(*) AS n, max(enriched_at) AS latest
        FROM members
        WHERE employer_name IS NOT NULL
        GROUP BY employer_key, employer_name
      ) AS v
      ORDER BY employer_key, n DESC, latest DESC NULLS LAST, employer_name COLLATE "C"
    ),
    company_keys AS (
      SELECT k.fact_key FROM (
        WITH RECURSIVE found AS (
          (SELECT fact_key FROM ${personFactValues}
           WHERE project_id = ${projectId} AND scope = 'company' ORDER BY fact_key LIMIT 1)
          UNION ALL
          SELECT (SELECT v.fact_key FROM ${personFactValues} AS v
                  WHERE v.project_id = ${projectId} AND v.scope = 'company' AND v.fact_key > found.fact_key
                  ORDER BY v.fact_key LIMIT 1)
          FROM found WHERE found.fact_key IS NOT NULL
        )
        SELECT fact_key FROM found
      ) AS k
      WHERE k.fact_key IS NOT NULL
    ),
    company_values AS (
      SELECT v.person_id, v.fact_key, v.fact_type, v.value_norm, v.value_display, v.position, v.employer_key
      FROM company_keys AS k
      CROSS JOIN LATERAL (
        SELECT * FROM ${personFactValues} AS pv
        WHERE pv.project_id = ${projectId} AND pv.scope = 'company' AND pv.fact_key = k.fact_key
          AND pv.value_norm <> 'unknown'
        OFFSET 0
      ) AS v
    ),
    observations AS (
      SELECT m.employer_key, m.person_id, m.enriched_at, v.fact_key, v.fact_type, v.value_norm, v.value_display,
             v.position,
             row_number() OVER (PARTITION BY m.employer_key, v.fact_key, m.person_id ORDER BY v.value_norm) = 1 AS first
      FROM members AS m
      JOIN company_values AS v ON v.person_id = m.person_id
      WHERE m.done AND v.employer_key = m.employer_key
    ),
    votes AS (
      SELECT employer_key, fact_key, value_norm, min(fact_type COLLATE "C") AS fact_type, count(*)::int AS n,
             (count(*) FILTER (WHERE first))::int AS firsts, max(enriched_at) AS latest,
             (array_agg(value_display ORDER BY ${latestFirst}))[1] AS display,
             (array_agg(position ORDER BY ${latestFirst}))[1] AS position
      FROM observations
      GROUP BY employer_key, fact_key, value_norm
    ),
    ranked AS (
      SELECT employer_key, fact_key, value_norm, n, display,
             min(fact_type COLLATE "C") OVER (PARTITION BY employer_key, fact_key) AS fact_type,
             sum(firsts) OVER (PARTITION BY employer_key, fact_key) AS known,
             row_number() OVER (
               PARTITION BY employer_key, fact_key
               ORDER BY n DESC, latest DESC NULLS LAST, position, value_norm COLLATE "C"
             ) AS rank
      FROM votes
    ),
    kept AS (
      SELECT employer_key, fact_key, fact_type, known::int AS known,
             jsonb_agg(
               CASE WHEN fact_type = 'list'
                 THEN jsonb_build_object('value', display, 'norm', value_norm, 'count', n)
                 ELSE jsonb_build_object('value', value_norm, 'count', n)
               END ORDER BY rank) AS top,
             (array_agg(display ORDER BY rank))[1] AS first_display,
             (array_agg(value_norm ORDER BY rank))[1] AS first_norm
      FROM ranked
      WHERE rank <= 5
      GROUP BY employer_key, fact_key, fact_type, known
    ),
    voted AS (
      SELECT employer_key,
             jsonb_object_agg(fact_key, CASE
               WHEN fact_type IN ('multi', 'list') THEN jsonb_build_object('type', fact_type, 'values', top, 'known', known)
               WHEN fact_type = 'text'
                 THEN jsonb_build_object('type', fact_type, 'value', first_display, 'norm', first_norm, 'known', known)
               ELSE jsonb_build_object('type', fact_type, 'value', first_norm, 'known', known)
             END) AS facts
      FROM kept
      GROUP BY employer_key
    ),
    scores AS (
      SELECT m.employer_key, s.profile_id,
             max(s.effective_level_rank)::int AS best_rank,
             (count(*) FILTER (WHERE s.effective_level = 'high'))::int AS high_count,
             (count(*) FILTER (WHERE s.effective_level = 'medium'))::int AS medium_count
      FROM members AS m
      JOIN ${personProfileScores} AS s ON s.person_id = m.person_id AND s.project_id = ${projectId}
      JOIN ${targetProfiles} AS t ON ${upToDateScore} AND t.project_id = ${projectId}
      WHERE m.done
      GROUP BY m.employer_key, s.profile_id
    ),
    scored AS (
      SELECT employer_key,
             jsonb_object_agg(profile_id::text, jsonb_build_object(
               'best_rank', best_rank, 'high_count', high_count, 'medium_count', medium_count)) AS profile_scores
      FROM scores
      GROUP BY employer_key
    ),
    parts AS (
      SELECT employer_key, person_count, enriched_count, NULL::text AS name, NULL::jsonb AS facts,
             NULL::jsonb AS profile_scores
      FROM counted
      UNION ALL SELECT employer_key, NULL, NULL, name, NULL, NULL FROM names
      UNION ALL SELECT employer_key, NULL, NULL, NULL, facts, NULL FROM voted
      UNION ALL SELECT employer_key, NULL, NULL, NULL, NULL, profile_scores FROM scored
    ),
    assembled AS (
      SELECT employer_key, max(person_count) AS person_count, max(enriched_count) AS enriched_count,
             max(name) AS name,
             (array_agg(facts) FILTER (WHERE facts IS NOT NULL))[1] AS facts,
             (array_agg(profile_scores) FILTER (WHERE profile_scores IS NOT NULL))[1] AS profile_scores
      FROM parts
      GROUP BY employer_key
    )
    SELECT CASE WHEN a.employer_key LIKE 'name:%' THEN NULL ELSE a.employer_key END AS domain,
           CASE WHEN a.employer_key LIKE 'name:%' THEN substr(a.employer_key, 6) END AS name_key,
           a.employer_key AS key,
           coalesce(a.name, a.employer_key) AS name,
           coalesce((SELECT jsonb_object_agg(e.key, e.value || jsonb_build_object('voters', a.enriched_count))
                     FROM jsonb_each(a.facts) AS e), '{}'::jsonb) AS facts,
           coalesce(a.profile_scores, '{}'::jsonb) AS profile_scores,
           a.person_count,
           a.enriched_count
    FROM assembled AS a
    ORDER BY a.employer_key COLLATE "C"`;
}

interface RecomputedSqlRow extends Record<string, unknown> {
  key: string;
  domain: string | null;
  name_key: string | null;
  name: string;
  facts: Record<string, unknown>;
  profile_scores: Record<string, unknown>;
  person_count: number;
  enriched_count: number;
}

function recomputedRow(row: RecomputedSqlRow): CompanyRecomputedRow {
  return {
    key: row.key,
    domain: row.domain,
    nameKey: row.name_key,
    name: row.name,
    facts: row.facts,
    profileScores: row.profile_scores,
    personCount: row.person_count,
    enrichedCount: row.enriched_count,
  };
}

export async function readCompanyRecomputation(db: Executor, projectId: number): Promise<CompanyRecomputedRow[]> {
  const { rows } = await db.execute<RecomputedSqlRow>(companyRecomputation(projectId));
  return rows.map(recomputedRow);
}

export async function readCompanyRows(db: Executor, projectId: number): Promise<CompanyRecomputedRow[]> {
  const { rows } = await db.execute<RecomputedSqlRow>(sql`
    SELECT key, domain, name_key, name, facts, profile_scores, person_count, enriched_count
    FROM ${companies}
    WHERE project_id = ${projectId}
    ORDER BY key COLLATE "C"`);
  return rows.map(recomputedRow);
}

// ---------------------------------------------------------------------------
// The audience shown and the filters (fiche 17)
// ---------------------------------------------------------------------------

export type CompanyAudience = { kind: 'all' } | { kind: 'own' } | { kind: 'compare'; githubRepoId: number | null };

function listRead(personId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM ${starredReads} AS rd
    WHERE rd.person_id = ${personId} AND rd.state IN ('complete', 'capped'))`;
}

function inShownAudience(projectId: number, audience: CompanyAudience): SQL {
  const base = sql`${personFacts.projectId} = ${projectId} AND ${factsInAudience(personFacts)}`;
  switch (audience.kind) {
    case 'all':
      return base;
    case 'own':
      return sql`${base} AND EXISTS (
        SELECT 1 FROM ${stars} AS st
        WHERE st.project_id = ${projectId} AND st.person_id = ${personFacts.personId} AND st.removed_at IS NULL)`;
    case 'compare':
      if (audience.githubRepoId === null) return sql`false`;
      return sql`${base} AND EXISTS (
          SELECT 1 FROM ${audienceStars} AS a
          WHERE a.project_id = ${projectId} AND a.repo_id = ${audience.githubRepoId}
            AND a.person_id = ${personFacts.personId})
        AND ${listRead(sql`${personFacts.personId}`)}`;
  }
}

export type CompanyFactCondition =
  | { key: string; type: string; match: 'unknown' }
  | { key: string; type: 'choice' | 'bool' | 'multi' | 'text' | 'list'; match: 'value'; value: string };

function containing(key: string, fact: SQL): SQL {
  return sql`c.facts @> jsonb_build_object(${key}::text, ${fact})`;
}

function factCondition(condition: CompanyFactCondition): SQL {
  const type = sql`${condition.type}::text`;
  if (condition.match === 'unknown')
    return sql`NOT ${containing(condition.key, sql`jsonb_build_object('type', ${type})`)}`;
  const value = sql`${condition.value}::text`;
  switch (condition.type) {
    case 'choice':
    case 'bool':
      return containing(condition.key, sql`jsonb_build_object('type', ${type}, 'value', ${value})`);
    case 'text':
      return containing(condition.key, sql`jsonb_build_object('type', ${type}, 'norm', ${value})`);
    case 'multi':
      return containing(
        condition.key,
        sql`jsonb_build_object('type', ${type}, 'values', jsonb_build_array(jsonb_build_object('value', ${value})))`,
      );
    case 'list':
      return containing(
        condition.key,
        sql`jsonb_build_object('type', ${type}, 'values', jsonb_build_array(jsonb_build_object('norm', ${value})))`,
      );
  }
}

const f = alias(personFacts, 'f');

function inShownAudienceF(projectId: number, audience: CompanyAudience): SQL {
  const base = sql`f.project_id = ${projectId} AND ${factsInAudience(f)}`;
  switch (audience.kind) {
    case 'all':
      return base;
    case 'own':
      return sql`${base} AND EXISTS (
        SELECT 1 FROM ${stars} AS st
        WHERE st.project_id = ${projectId} AND st.person_id = f.person_id AND st.removed_at IS NULL)`;
    case 'compare':
      if (audience.githubRepoId === null) return sql`false`;
      return sql`${base} AND EXISTS (
          SELECT 1 FROM ${audienceStars} AS a
          WHERE a.project_id = ${projectId} AND a.repo_id = ${audience.githubRepoId}
            AND a.person_id = f.person_id)
        AND ${listRead(sql`f.person_id`)}`;
  }
}

export interface CompanyProfileFilter {
  condition: ProfileCondition;
  currentVersion: number;
}

export interface CompanyFilter {
  search: string;
  audience: CompanyAudience;
  facts: readonly CompanyFactCondition[];
  min: number;
  profile?: CompanyProfileFilter | undefined;
  peopleFilter?: DashboardFilterSql | null | undefined;
}

function companyFiltersOnC(projectId: number, filter: CompanyFilter): SQL {
  const conditions: SQL[] = [sql`c.project_id = ${projectId}`];
  if (filter.search !== '') {
    const search = sql`lower(${filter.search}::text)`;
    conditions.push(
      sql`(strpos(lower(c.name), ${search}) > 0 OR strpos(lower(coalesce(c.domain, '')), ${search}) > 0)`,
    );
  }
  for (const condition of filter.facts) conditions.push(factCondition(condition));
  return sql.join(conditions, sql` AND `);
}

function companyConditions(projectId: number, filter: CompanyFilter): SQL {
  return sql`${companyFiltersOnC(projectId, filter)} AND shown.n >= ${filter.min}`;
}

function shownCompanies(projectId: number, filter: CompanyFilter): SQL {
  return sql`
    WITH shown AS (
      SELECT ${personFacts.employerKey} AS key, count(*)::int AS n
      FROM ${personFacts}
      WHERE ${inShownAudience(projectId, filter.audience)} AND ${personFacts.employerKey} IS NOT NULL
      GROUP BY ${personFacts.employerKey}
    )
    SELECT c.key, c.domain, c.name, c.facts, shown.n
    FROM ${companies} AS c
    JOIN shown ON shown.key = c.key
    WHERE ${companyConditions(projectId, filter)}`;
}

/**
 * Filtered companies query when `profile` and/or `peopleFilter` is active (#150):
 * - `matched` counts the filtered person group (`matching >= min`) and up-to-date `high`/`medium` within that group;
 * - `stargazers` (`n`) stays computed live on `filter.audience` (never lagging `c.person_count`).
 */
function filteredProfileCompanies(projectId: number, filter: CompanyFilter): SQL {
  const profile = filter.profile;
  const peopleExtra = hasDashboardFilter(filter.peopleFilter)
    ? sql` AND ${dashboardFilterSql(projectId, filter.peopleFilter)}`
    : sql``;
  const scoresCte =
    profile === undefined
      ? sql``
      : sql`,
    scores AS MATERIALIZED (
      SELECT s.person_id, s.profile_version, s.effective_level
      FROM ${personProfileScores} AS s
      WHERE s.project_id = ${projectId}
        AND s.profile_id = ${profile.condition.profileId}
        AND ${profileScoreRowCondition(profile.condition)}
    )`;
  const scoreJoin = profile === undefined ? sql`` : sql`JOIN scores AS s ON s.person_id = f.person_id`;
  const highExpr =
    profile === undefined
      ? sql`0::int`
      : sql`count(*) FILTER (WHERE s.profile_version = ${profile.currentVersion} AND s.effective_level = 'high')::int`;
  const mediumExpr =
    profile === undefined
      ? sql`0::int`
      : sql`count(*) FILTER (WHERE s.profile_version = ${profile.currentVersion} AND s.effective_level = 'medium')::int`;
  return sql`
    WITH eligible_people AS MATERIALIZED (
      SELECT f.person_id, f.employer_key
      FROM ${personFacts} AS f
      WHERE ${inShownAudienceF(projectId, filter.audience)}
        AND f.employer_key IS NOT NULL${peopleExtra}
    )${scoresCte},
    matched AS MATERIALIZED (
      SELECT f.employer_key AS key,
             count(*)::int AS matching,
             ${highExpr} AS high,
             ${mediumExpr} AS medium
      FROM eligible_people AS f
      ${scoreJoin}
      GROUP BY f.employer_key
      HAVING count(*) >= ${filter.min}
    ),
    project_companies AS MATERIALIZED (
      SELECT c.key, c.domain, c.name, c.facts
      FROM ${companies} AS c
      WHERE ${companyFiltersOnC(projectId, filter)}
    )
    SELECT c.key, c.domain, c.name, c.facts, m.matching, m.high, m.medium
    FROM matched AS m
    JOIN project_companies AS c ON c.key = m.key`;
}

export interface CompanyListRow {
  key: string;
  domain: string | null;
  name: string;
  facts: Record<string, unknown>;
  stargazers: number;
  profileCounts?: { high: number; medium: number; matching: number } | undefined;
}

interface CompanySqlRow extends Record<string, unknown> {
  key: string;
  domain: string | null;
  name: string;
  facts: Record<string, unknown>;
  n: number;
  matching?: number;
  high?: number;
  medium?: number;
}

function listRow(row: CompanySqlRow, withProfileCounts = false): CompanyListRow {
  return {
    key: row.key,
    domain: row.domain,
    name: row.name,
    facts: row.facts,
    stargazers: row.n,
    ...(withProfileCounts
      ? { profileCounts: { high: row.high ?? 0, medium: row.medium ?? 0, matching: row.matching ?? 0 } }
      : {}),
  };
}

export function companyPageSql(projectId: number, filter: CompanyFilter, page: { limit: number; offset: number }): SQL {
  const hasProfile = filter.profile !== undefined;
  const hasPeopleFilter = hasDashboardFilter(filter.peopleFilter);
  if (!hasProfile && !hasPeopleFilter) {
    return sql`
      SELECT r.*, (count(*) OVER ())::int AS total FROM (${shownCompanies(projectId, filter)}) AS r
      ORDER BY r.n DESC, r.name COLLATE "C", r.key COLLATE "C"
      LIMIT ${page.limit} OFFSET ${page.offset}`;
  }
  const order = hasProfile
    ? sql`r.high DESC, r.medium DESC, r.matching DESC, r.name COLLATE "C", r.key COLLATE "C"`
    : sql`r.matching DESC, r.name COLLATE "C", r.key COLLATE "C"`;
  return sql`
    WITH page_rows AS MATERIALIZED (
      SELECT r.*, (count(*) OVER ())::int AS total
      FROM (${filteredProfileCompanies(projectId, filter)}) AS r
      ORDER BY ${order}
      LIMIT ${page.limit} OFFSET ${page.offset}
    )
    SELECT p.key, p.domain, p.name, p.facts,
           (SELECT count(*)::int FROM ${personFacts}
            WHERE ${inShownAudience(projectId, filter.audience)} AND ${personFacts.employerKey} = p.key) AS n,
           p.matching, p.high, p.medium, p.total
    FROM page_rows AS p
    ORDER BY ${hasProfile ? sql`p.high DESC, p.medium DESC, p.matching DESC, p.name COLLATE "C", p.key COLLATE "C"` : sql`p.matching DESC, p.name COLLATE "C", p.key COLLATE "C"`}`;
}

export async function readCompanyPage(
  db: Executor,
  projectId: number,
  filter: CompanyFilter,
  page: { limit: number; offset: number },
): Promise<{ rows: CompanyListRow[]; total: number }> {
  const hasProfile = filter.profile !== undefined;
  const hasPeopleFilter = hasDashboardFilter(filter.peopleFilter);
  const list = await db.execute<CompanySqlRow & { total: number }>(companyPageSql(projectId, filter, page));
  const first = list.rows[0];
  if (first !== undefined || page.offset === 0) {
    return { rows: list.rows.map((row) => listRow(row, hasProfile)), total: first?.total ?? 0 };
  }
  const baseQuery =
    !hasProfile && !hasPeopleFilter ? shownCompanies(projectId, filter) : filteredProfileCompanies(projectId, filter);
  const total = await db.execute<{ total: number }>(sql`SELECT count(*)::int AS total FROM (${baseQuery}) AS r`);
  return { rows: [], total: total.rows[0]?.total ?? 0 };
}

export interface CompanyRow extends CompanyListRow {
  profileScores: Record<string, unknown>;
  enrichedCount: number;
  computedAt: Date;
}

export async function readCompany(
  db: Executor,
  projectId: number,
  key: string,
  audience: CompanyAudience,
): Promise<CompanyRow | null> {
  const { rows } = await db.execute<
    CompanySqlRow & { profile_scores: Record<string, unknown>; enriched_count: number; computed_at: Date | string }
  >(sql`
    SELECT c.key, c.domain, c.name, c.facts, c.profile_scores, c.enriched_count, c.computed_at,
           (SELECT count(*)::int FROM ${personFacts}
            WHERE ${inShownAudience(projectId, audience)} AND ${personFacts.employerKey} = c.key) AS n
    FROM ${companies} AS c
    WHERE c.project_id = ${projectId} AND c.key = ${key}`);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    ...listRow(row),
    profileScores: row.profile_scores,
    enrichedCount: row.enriched_count,
    computedAt: new Date(row.computed_at),
  };
}

// ---------------------------------------------------------------------------
// Best stargazer and people of the panel
// ---------------------------------------------------------------------------

export interface CompanyPersonRow {
  employerKey: string;
  personId: number;
  login: string;
  name: string | null;
  done: boolean;
  bestRank: number | null;
}

const bestScore = sql`LEFT JOIN LATERAL (
    SELECT s.effective_level_rank AS rank, count(*)::int AS at_rank
    FROM ${personProfileScores} AS s
    JOIN ${targetProfiles} AS t ON ${upToDateScore}
    WHERE s.person_id = ${personFacts.personId} AND ${personFacts.enrichState} = 'done'
    GROUP BY s.effective_level_rank
    ORDER BY s.effective_level_rank DESC
    LIMIT 1
  ) AS b ON true`;

const bestFirst = sql`b.rank DESC NULLS LAST, b.at_rank DESC NULLS LAST, ${personFacts.firstStarredAt} DESC,
  ${personFacts.personId} DESC`;

interface PersonSqlRow extends Record<string, unknown> {
  employer_key: string;
  person_id: number;
  login: string;
  name: string | null;
  done: boolean;
  rank: number | null;
}

function personRow(row: PersonSqlRow): CompanyPersonRow {
  return {
    employerKey: row.employer_key,
    personId: row.person_id,
    login: row.login,
    name: row.name,
    done: row.done,
    bestRank: row.rank,
  };
}

const personColumns = sql`${personFacts.employerKey} AS employer_key, ${personFacts.personId} AS person_id, p.login,
  p.name, ${personFacts.enrichState} = 'done' AS done, b.rank`;

export async function readBestStargazers(
  db: Executor,
  projectId: number,
  keys: readonly string[],
  audience: CompanyAudience,
): Promise<Map<string, CompanyPersonRow>> {
  if (keys.length === 0) return new Map();
  const { rows } = await db.execute<PersonSqlRow>(sql`
    SELECT DISTINCT ON (${personFacts.employerKey}) ${personColumns}
    FROM ${personFacts}
    ${bestScore}
    JOIN ${people} AS p ON p.id = ${personFacts.personId}
    WHERE ${inShownAudience(projectId, audience)} AND ${personFacts.enrichState} = 'done'
      AND ${personFacts.employerKey} = ANY(${sql.param([...new Set(keys)])}::text[])
    ORDER BY ${personFacts.employerKey}, ${bestFirst}`);
  return new Map(rows.map((row) => [row.employer_key, personRow(row)]));
}

export interface ProfileBestStargazerRow {
  employerKey: string;
  personId: number;
  login: string;
  name: string | null;
  done: boolean;
  level: string;
  stale: boolean;
}

/**
 * Picks the best stargazer for each company on the page within the EXACT same filtered profile group (#150):
 * ordered by `effective_level_rank DESC, first_starred_at DESC, person_id DESC`.
 */
export async function readBestStargazersForProfile(
  db: Executor,
  projectId: number,
  keys: readonly string[],
  filter: {
    audience: CompanyAudience;
    profile: CompanyProfileFilter;
    peopleFilter?: DashboardFilterSql | null | undefined;
  },
): Promise<Map<string, ProfileBestStargazerRow>> {
  if (keys.length === 0) return new Map();
  const peopleExtra = hasDashboardFilter(filter.peopleFilter)
    ? sql` AND ${dashboardFilterSql(projectId, filter.peopleFilter)}`
    : sql``;
  const { rows } = await db.execute<{
    employer_key: string;
    person_id: number;
    login: string;
    name: string | null;
    done: boolean;
    level: string;
    stale: boolean;
  }>(sql`
    SELECT DISTINCT ON (f.employer_key)
           f.employer_key,
           f.person_id,
           p.login,
           p.name,
           f.enrich_state = 'done' AS done,
           s.effective_level AS level,
           (s.profile_version <> ${filter.profile.currentVersion}) AS stale
    FROM ${personFacts} AS f
    JOIN ${personProfileScores} AS s
      ON s.project_id = ${projectId}
     AND s.profile_id = ${filter.profile.condition.profileId}
     AND s.person_id = f.person_id
     AND ${profileScoreRowCondition(filter.profile.condition)}
    JOIN ${people} AS p ON p.id = f.person_id
    WHERE ${inShownAudienceF(projectId, filter.audience)}
      AND f.employer_key = ANY(${sql.param([...new Set(keys)])}::text[])${peopleExtra}
    ORDER BY f.employer_key, s.effective_level_rank DESC, f.first_starred_at DESC, f.person_id DESC`);
  return new Map(
    rows.map((row) => [
      row.employer_key,
      {
        employerKey: row.employer_key,
        personId: row.person_id,
        login: row.login,
        name: row.name,
        done: row.done,
        level: row.level,
        stale: row.stale,
      },
    ]),
  );
}

export async function readCompanyPeople(
  db: Executor,
  projectId: number,
  key: string,
  audience: CompanyAudience,
  limit: number,
): Promise<CompanyPersonRow[]> {
  const { rows } = await db.execute<PersonSqlRow>(sql`
    SELECT ${personColumns}
    FROM ${personFacts}
    ${bestScore}
    JOIN ${people} AS p ON p.id = ${personFacts.personId}
    WHERE ${inShownAudience(projectId, audience)} AND ${personFacts.employerKey} = ${key}
    ORDER BY ${personFacts.enrichState} = 'done' DESC, ${bestFirst}
    LIMIT ${limit}`);
  return rows.map(personRow);
}

export interface UpToDateScoreRow {
  personId: number;
  profileId: number;
  level: string;
}

export async function readUpToDateScores(
  db: Executor,
  projectId: number,
  personIds: readonly number[],
): Promise<UpToDateScoreRow[]> {
  if (personIds.length === 0) return [];
  const { rows } = await db.execute<{ person_id: number; profile_id: number; level: string }>(sql`
    SELECT s.person_id, s.profile_id, s.effective_level AS level
    FROM ${personProfileScores} AS s
    JOIN ${targetProfiles} AS t ON ${upToDateScore} AND t.project_id = ${projectId}
    WHERE s.project_id = ${projectId} AND s.person_id = ANY(${sql.param([...new Set(personIds)])}::int[])
    ORDER BY s.person_id, s.profile_id`);
  return rows.map((row) => ({ personId: row.person_id, profileId: row.profile_id, level: row.level }));
}

// ---------------------------------------------------------------------------
// Comparison repositories of a company or of a person
// ---------------------------------------------------------------------------

async function starredCompareRepos(
  db: Executor,
  projectId: number,
  owners: SQL,
  matches: SQL,
): Promise<Map<string, number[]>> {
  const audience = factsInAudience(personFacts);
  const { rows } = await db.execute<{ owner: string; repo_id: number }>(sql`
    WITH members AS MATERIALIZED (
      SELECT o.owner, ${personFacts.personId} AS person_id
      FROM ${owners} AS o(owner)
      JOIN ${personFacts} ON ${personFacts.projectId} = ${projectId} AND ${matches} AND ${audience}
    )
    SELECT DISTINCT m.owner, r.id AS repo_id
    FROM members AS m
    JOIN ${compareRepos} AS r ON r.project_id = ${projectId} AND r.github_repo_id IS NOT NULL
    JOIN (${compareStars(projectId)}) AS a ON a.repo_id = r.github_repo_id AND a.person_id = m.person_id
    WHERE ${listRead(sql`m.person_id`)}
    ORDER BY 1, 2`);
  const found = new Map<string, number[]>();
  for (const row of rows) {
    const list = found.get(row.owner) ?? [];
    list.push(row.repo_id);
    found.set(row.owner, list);
  }
  return found;
}

export async function readCompanyRepos(
  db: Executor,
  projectId: number,
  keys: readonly string[],
): Promise<Map<string, number[]>> {
  if (keys.length === 0) return new Map();
  return starredCompareRepos(
    db,
    projectId,
    sql`unnest(${sql.param([...new Set(keys)])}::text[])`,
    sql`${personFacts.employerKey} = o.owner`,
  );
}

/** Distinct ISO country codes of the stargazers of each company in the audience shown, most frequent first. */
export async function readCompanyCountries(
  db: Executor,
  projectId: number,
  keys: readonly string[],
  audience: CompanyAudience,
): Promise<Map<string, string[]>> {
  if (keys.length === 0) return new Map();
  const { rows } = await db.execute<{ employer_key: string; country_code: string }>(sql`
    SELECT ${personFacts.employerKey} AS employer_key, ${personFacts.countryCode} AS country_code
    FROM ${personFacts}
    WHERE ${inShownAudience(projectId, audience)}
      AND ${personFacts.employerKey} = ANY(${sql.param([...new Set(keys)])}::text[])
      AND ${personFacts.countryCode} IS NOT NULL
    GROUP BY ${personFacts.employerKey}, ${personFacts.countryCode}
    ORDER BY ${personFacts.employerKey}, count(*) DESC, ${personFacts.countryCode} COLLATE "C"`);
  const found = new Map<string, string[]>();
  for (const row of rows) {
    const list = found.get(row.employer_key) ?? [];
    list.push(row.country_code);
    found.set(row.employer_key, list);
  }
  return found;
}

export async function readPeopleRepos(
  db: Executor,
  projectId: number,
  personIds: readonly number[],
): Promise<Map<number, number[]>> {
  if (personIds.length === 0) return new Map();
  const found = await starredCompareRepos(
    db,
    projectId,
    sql`unnest(${sql.param([...new Set(personIds)].map(String))}::text[])`,
    sql`${personFacts.personId} = o.owner::int`,
  );
  return new Map([...found].map(([id, list]) => [Number(id), list]));
}

// ---------------------------------------------------------------------------
// Summary of the screen
// ---------------------------------------------------------------------------

export interface CompaniesTotals {
  companies: number;
  people: number;
  computedAt: Date | null;
}

export async function readCompaniesTotals(db: Executor, projectId: number): Promise<CompaniesTotals> {
  const { rows } = await db.execute<{ companies: number; people: number; computed_at: Date | string | null }>(sql`
    SELECT count(*)::int AS companies, coalesce(sum(person_count), 0)::int AS people, max(computed_at) AS computed_at
    FROM ${companies}
    WHERE project_id = ${projectId}`);
  const row = rows[0];
  const computedAt = row?.computed_at ?? null;
  return {
    companies: row?.companies ?? 0,
    people: row?.people ?? 0,
    computedAt: computedAt === null ? null : new Date(computedAt),
  };
}

export async function readCompanyChoiceCounts(
  db: Executor,
  projectId: number,
  keys: readonly string[],
): Promise<Map<string, Array<{ value: string; count: number }>>> {
  const found = new Map<string, Array<{ value: string; count: number }>>();
  if (keys.length === 0) return found;
  const { rows } = await db.execute<{ key: string; value: string; count: number }>(sql`
    SELECT e.key, e.fact ->> 'value' AS value, count(*)::int AS count
    FROM ${companies} AS c
    CROSS JOIN LATERAL jsonb_each(c.facts) AS e(key, fact)
    WHERE c.project_id = ${projectId} AND e.key = ANY(${sql.param([...new Set(keys)])}::text[])
      AND e.fact ->> 'type' = 'choice' AND e.fact ->> 'value' IS NOT NULL
    GROUP BY e.key, e.fact ->> 'value'
    ORDER BY e.key, count(*) DESC, (e.fact ->> 'value') COLLATE "C"`);
  for (const row of rows) found.set(row.key, [...(found.get(row.key) ?? []), { value: row.value, count: row.count }]);
  return found;
}

export async function readCompanyTopValues(
  db: Executor,
  projectId: number,
  facts: readonly { key: string; type: 'text' | 'list' }[],
  limit: number,
): Promise<Map<string, Array<{ value: string; label: string; count: number }>>> {
  const found = new Map<string, Array<{ value: string; label: string; count: number }>>();
  if (facts.length === 0) return found;
  const { rows } = await db.execute<{ key: string; norm: string; label: string; count: number }>(sql`
    SELECT key, norm, label, count FROM (
      SELECT e.key, x.norm, mode() WITHIN GROUP (ORDER BY x.shown COLLATE "C") AS label, count(*)::int AS count,
             row_number() OVER (PARTITION BY e.key ORDER BY count(*) DESC, x.norm COLLATE "C") AS rank
      FROM ${companies} AS c
      CROSS JOIN LATERAL jsonb_each(c.facts) AS e(key, fact)
      JOIN unnest(${sql.param(facts.map((fact) => fact.key))}::text[], ${sql.param(facts.map((fact) => fact.type))}::text[])
        AS f(key, type) ON f.key = e.key AND f.type = e.fact ->> 'type'
      CROSS JOIN LATERAL (
        SELECT e.fact ->> 'norm' AS norm, e.fact ->> 'value' AS shown WHERE f.type = 'text'
        UNION ALL
        SELECT item ->> 'norm', item ->> 'value'
        FROM jsonb_array_elements(CASE WHEN f.type = 'list' THEN e.fact -> 'values' ELSE '[]'::jsonb END) AS item
      ) AS x
      WHERE c.project_id = ${projectId} AND x.norm IS NOT NULL
      GROUP BY e.key, x.norm
    ) AS ranked
    WHERE rank <= ${limit}
    ORDER BY key, rank`);
  for (const row of rows) {
    found.set(row.key, [...(found.get(row.key) ?? []), { value: row.label, label: row.label, count: row.count }]);
  }
  return found;
}

// ---------------------------------------------------------------------------
// Labels of the options (model §6)
// ---------------------------------------------------------------------------

export interface ConfigFactsOfVersion {
  version: number;
  facts: StoredFact[];
}

const storedFactsSchema = z.array(storedFactSchema);

export async function readConfigFactsOfVersions(db: Executor, projectId: number): Promise<ConfigFactsOfVersion[]> {
  const { rows } = await db.execute<{ version: number; facts: unknown }>(sql`
    SELECT ${configVersions.version} AS version, ${configVersions.config} -> 'facts' AS facts
    FROM ${configVersions}
    WHERE ${configVersions.projectId} = ${projectId}
    ORDER BY ${configVersions.version} DESC`);
  return rows.map((row) => ({ version: row.version, facts: storedFactsSchema.parse(row.facts) }));
}
