import {
  type FactCondition,
  type FollowedRepo,
  type ProfileCondition,
  type RepoCondition,
  valueNorm,
} from '@gitaudience/shared';
import { type SQL, sql } from 'drizzle-orm';
import { labels, personFactValues, personLabels, personProfileScores, starredReads, stars } from '../schema/index.js';
import { compareStars } from './audience.js';

/**
 * Shared SQL filter predicates on `person_facts AS f` (fiches 18 & 19, #129),
 * imported by `packages/db/src/people/read.ts` and `packages/db/src/reports/read.ts`.
 * Every predicate filters strictly on `project_id`.
 */

export const textArray = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
export const intArray = (values: readonly number[]) => sql`${sql.param([...values])}::int[]`;

/** Escapes `\`, `%` and `_` for PostgreSQL `LIKE ... ESCAPE '\'`. */
export function likeLiteral(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

const listRead = sql`EXISTS (SELECT 1 FROM ${starredReads} AS rd
  WHERE rd.person_id = f.person_id AND rd.state IN ('complete', 'capped'))`;

function starOn(projectId: number, repo: FollowedRepo): SQL {
  if (repo.kind === 'own') {
    return sql`EXISTS (SELECT 1 FROM ${stars} AS st
      WHERE st.project_id = ${projectId} AND st.person_id = f.person_id AND st.removed_at IS NULL)`;
  }
  if (repo.githubRepoId === null) return sql`false`;
  return sql`(${listRead} AND EXISTS (SELECT 1 FROM (${compareStars(projectId)}) AS cs
    WHERE cs.repo_id = ${repo.githubRepoId} AND cs.person_id = f.person_id))`;
}

export function repoCondition(projectId: number, condition: RepoCondition): SQL {
  const has = condition.chosen.map((repo) => starOn(projectId, repo));
  const hasNot = (list: readonly FollowedRepo[]) => list.map((repo) => sql`NOT ${starOn(projectId, repo)}`);
  const parts: SQL[] = [];
  switch (condition.mode) {
    case 'any':
      parts.push(sql`(${sql.join(has, sql` OR `)})`);
      break;
    case 'all':
      parts.push(...has);
      break;
    case 'none':
      parts.push(...hasNot(condition.chosen));
      break;
    case 'exact':
      parts.push(...has, ...hasNot(condition.others));
      break;
  }
  if (condition.listRead) parts.push(listRead);
  return sql.join(parts, sql` AND `);
}

export function labelCondition(
  projectId: number,
  labelValues: readonly string[] | undefined,
  labelIds: readonly string[] | undefined,
): SQL | null {
  if (labelValues === undefined && labelIds === undefined) return null;
  const byId =
    (labelIds ?? []).length === 0
      ? sql``
      : sql` OR l.label IN (SELECT lb.label FROM ${labels} AS lb
          WHERE lb.project_id = ${projectId} AND lb.id = ANY(${textArray(labelIds ?? [])}))`;
  return sql`EXISTS (SELECT 1 FROM ${personLabels} AS l
    WHERE l.project_id = ${projectId} AND l.person_id = f.person_id
      AND (l.label = ANY(${textArray(labelValues ?? [])})${byId}))`;
}

export function countryCondition(countries: readonly string[]): SQL {
  const codes = countries.filter((code) => code !== 'unknown');
  const unknown = countries.includes('unknown');
  const any: SQL[] = [];
  if (codes.length > 0) any.push(sql`f.country_code = ANY(${textArray(codes)})`);
  if (unknown) any.push(sql`f.country_code IS NULL`);
  if (any.length === 0) return sql`false`;
  return sql`(${sql.join(any, sql` OR `)})`;
}

export function recentAlternativeStarCondition(recent: { value: boolean; since: string }): SQL {
  const since = sql`${recent.since}::timestamptz`;
  return recent.value
    ? sql`f.last_compare_starred_at >= ${since}`
    : sql`(f.last_compare_starred_at IS NULL OR f.last_compare_starred_at < ${since})`;
}

/**
 * Fact predicate on `person_facts AS f` (model §6, §6 bis, #106, #129):
 * - `known: true` subsumes `values` and `contains` in OR (short-circuited) and uses `EXISTS`
 *   to avoid materialising a large `int[]` with duplicates on frequent `multi` facts;
 * - `contains` (`fact_type = 'text'`) executes a direct `LIKE ... ESCAPE '\'` against
 *   `person_fact_values_text_trgm` (no correlated `NOT EXISTS` on `person_emails`);
 * - `company` facts enforce `v.employer_key = f.employer_key` (correlated `EXISTS` without
 *   `v.scope = 'company'` on `values` to preserve `T19.11` on rare values; InitPlan
 *   `= ANY(ARRAY(...))` on `(person_id::text || ':' || employer_key)` without `OFFSET 0`
 *   on `contains` so PostgreSQL scans `person_fact_values_text_trgm` once at `Actual Loops = 1`
 *   on both 100k and witness projects).
 */
export function factCondition(projectId: number, fact: FactCondition): SQL {
  const any: SQL[] = [];
  const known = fact.known === true;
  const contains = fact.contains ?? null;

  if (fact.scope === 'person') {
    if (known) {
      any.push(sql`EXISTS (SELECT 1 FROM ${personFactValues} AS v
        WHERE v.project_id = ${projectId} AND v.person_id = f.person_id
          AND v.fact_key = ${fact.fact} AND v.value_norm <> 'unknown')`);
      if (fact.unknown) {
        any.push(sql`EXISTS (SELECT 1 FROM ${personFactValues} AS v
          WHERE v.project_id = ${projectId} AND v.person_id = f.person_id
            AND v.fact_key = ${fact.fact} AND v.value_norm = 'unknown')`);
      }
    } else {
      const values = [...fact.values];
      if (fact.unknown) values.push('unknown');
      if (values.length > 0) {
        any.push(sql`f.person_id = ANY(ARRAY(SELECT v.person_id FROM ${personFactValues} AS v
          WHERE v.project_id = ${projectId} AND v.fact_key = ${fact.fact} AND v.value_norm = ANY(${textArray(values)})))`);
      }
      if (contains !== null) {
        const pattern = `%${likeLiteral(valueNorm(contains))}%`;
        any.push(sql`f.person_id = ANY(ARRAY(SELECT v.person_id FROM ${personFactValues} AS v
          WHERE v.project_id = ${projectId} AND v.fact_key = ${fact.fact}
            AND v.fact_type = 'text' AND v.value_norm <> 'unknown'
            AND v.value_norm LIKE ${pattern} ESCAPE '\\'))`);
      }
    }
    if (fact.notSearched) {
      any.push(sql`NOT EXISTS (SELECT 1 FROM ${personFactValues} AS v
        WHERE v.project_id = ${projectId} AND v.person_id = f.person_id AND v.fact_key = ${fact.fact})`);
    }
  } else {
    if (known) {
      any.push(sql`EXISTS (SELECT 1 FROM ${personFactValues} AS v
        WHERE v.project_id = ${projectId} AND v.scope = 'company'
          AND v.person_id = f.person_id AND v.fact_key = ${fact.fact}
          AND v.value_norm <> 'unknown' AND v.employer_key = f.employer_key)`);
    } else {
      if (fact.values.length > 0) {
        any.push(sql`EXISTS (SELECT 1 FROM ${personFactValues} AS v
          WHERE v.project_id = ${projectId} AND v.person_id = f.person_id
            AND v.fact_key = ${fact.fact}
            AND v.value_norm = ANY(${textArray(fact.values)})
            AND v.employer_key = f.employer_key)`);
      }
      if (contains !== null) {
        const pattern = `%${likeLiteral(valueNorm(contains))}%`;
        any.push(sql`(f.employer_key IS NOT NULL
          AND (f.person_id::text || ':' || f.employer_key) = ANY(ARRAY(
            SELECT v.person_id::text || ':' || v.employer_key FROM ${personFactValues} AS v
            WHERE v.project_id = ${projectId} AND v.scope = 'company'
              AND v.fact_key = ${fact.fact} AND v.fact_type = 'text'
              AND v.employer_key IS NOT NULL
              AND v.value_norm <> 'unknown' AND v.value_norm LIKE ${pattern} ESCAPE '\\')))`);
      }
    }
    if (fact.unknown) {
      any.push(sql`(EXISTS (SELECT 1 FROM ${personFactValues} AS v
          WHERE v.project_id = ${projectId} AND v.scope = 'company'
            AND v.person_id = f.person_id AND v.fact_key = ${fact.fact})
        AND NOT EXISTS (SELECT 1 FROM ${personFactValues} AS v
          WHERE v.project_id = ${projectId} AND v.scope = 'company'
            AND v.person_id = f.person_id AND v.fact_key = ${fact.fact}
            AND v.value_norm <> 'unknown' AND v.employer_key = f.employer_key))`);
    }
    if (fact.notSearched) {
      any.push(sql`NOT EXISTS (SELECT 1 FROM ${personFactValues} AS v
        WHERE v.project_id = ${projectId} AND v.scope = 'company'
          AND v.person_id = f.person_id AND v.fact_key = ${fact.fact})`);
    }
  }

  if (any.length === 0) return sql`false`;
  return any.length === 1 ? (any[0] ?? sql`false`) : sql`(${sql.join(any, sql` OR `)})`;
}

/**
 * Score-row predicates on `person_profile_scores AS s` (fiche 19, #107, #150).
 * Reused directly on the outer `s` scan in `readScoredPage` / `readCompanyPage`
 * to avoid a redundant self-join on `person_profile_scores`.
 */
export function profileScoreRowCondition(profile: ProfileCondition): SQL {
  const parts: SQL[] = [];
  const minRank = profile.minRank ?? null;
  const ranks = profile.ranks ?? null;
  const freshVersion = profile.freshVersion ?? null;
  const staleVersion = profile.staleVersion ?? null;
  if (minRank !== null) parts.push(sql`s.effective_level_rank >= ${minRank}`);
  if (ranks !== null) {
    parts.push(ranks.length === 0 ? sql`false` : sql`s.effective_level_rank = ANY(${intArray(ranks)})`);
  }
  if (freshVersion !== null) parts.push(sql`s.profile_version = ${freshVersion}`);
  if (staleVersion !== null) parts.push(sql`s.profile_version <> ${staleVersion}`);
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` AND `);
}

export function profileCondition(projectId: number, profile: ProfileCondition): SQL {
  return sql`EXISTS (SELECT 1 FROM ${personProfileScores} AS s WHERE s.project_id = ${projectId}
    AND s.person_id = f.person_id AND s.profile_id = ${profile.profileId}
    AND ${profileScoreRowCondition(profile)})`;
}

/** Resolved global dashboard filter consumed by `packages/db/src/reports/read.ts` (fiche 18, #129). */
export interface DashboardFilterSql {
  repos?: RepoCondition | undefined;
  labels?: readonly string[] | undefined;
  labelIds?: readonly string[] | undefined;
  countries?: readonly string[] | undefined;
  recentAlternativeStar?: { value: boolean; since: string } | undefined;
  facts?: readonly FactCondition[] | undefined;
  profiles?: readonly ProfileCondition[] | undefined;
}

/** Whether a resolved dashboard filter has at least one active criterion. */
export function hasDashboardFilter(filter: DashboardFilterSql | null | undefined): filter is DashboardFilterSql {
  if (filter === undefined || filter === null) return false;
  return (
    filter.repos !== undefined ||
    filter.labels !== undefined ||
    filter.labelIds !== undefined ||
    (filter.countries !== undefined && filter.countries.length > 0) ||
    filter.recentAlternativeStar !== undefined ||
    (filter.facts !== undefined && filter.facts.length > 0) ||
    (filter.profiles !== undefined && filter.profiles.length > 0)
  );
}

/**
 * Compiles a resolved `DashboardFilterSql` into a SQL predicate on `person_facts AS f`.
 * When `filter.facts` is non-empty and `enforceDoneOnFacts` is true (default), restricts the
 * population to `f.enrich_state = 'done'` (fiche 18, #129).
 */
export function dashboardFilterSql(
  projectId: number,
  filter: DashboardFilterSql,
  options: { enforceDoneOnFacts?: boolean } = {},
): SQL {
  const parts: SQL[] = [];
  if (options.enforceDoneOnFacts !== false && (filter.facts?.length ?? 0) > 0) {
    parts.push(sql`f.enrich_state = 'done'`);
  }
  if (filter.repos !== undefined) parts.push(repoCondition(projectId, filter.repos));
  const label = labelCondition(projectId, filter.labels, filter.labelIds);
  if (label !== null) parts.push(label);
  if (filter.countries !== undefined && filter.countries.length > 0) parts.push(countryCondition(filter.countries));
  if (filter.recentAlternativeStar !== undefined) {
    parts.push(recentAlternativeStarCondition(filter.recentAlternativeStar));
  }
  for (const fact of filter.facts ?? []) parts.push(factCondition(projectId, fact));
  for (const profile of filter.profiles ?? []) parts.push(profileCondition(projectId, profile));
  return parts.length === 0 ? sql`true` : sql.join(parts, sql` AND `);
}
