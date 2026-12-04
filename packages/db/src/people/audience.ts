import { type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * The shared queries of model §2.4 (`audience`, `compare_stars`): no SQL
 * view, each is written here once and every reader of packages/db uses it
 * (packages/db/src/people/audience.test.ts).
 *
 * The audience predicate (model §2.4, P14), written once: in the audience,
 * not suspect, not gone. On `people` it reads `in_audience`,
 * `suspect_effective` and `gone_at`; on `person_facts`, `in_audience`,
 * `suspect_effective` and `gone`.
 */
export function inAudience(columns: {
  inAudience: AnyPgColumn;
  suspectEffective: AnyPgColumn;
  goneAt: AnyPgColumn;
}): SQL {
  return sql`${columns.inAudience} AND NOT ${columns.suspectEffective} AND ${columns.goneAt} IS NULL`;
}

export function factsInAudience(columns: {
  inAudience: AnyPgColumn;
  suspectEffective: AnyPgColumn;
  gone: AnyPgColumn;
}): SQL {
  return sql`${columns.inAudience} AND NOT ${columns.suspectEffective} AND NOT ${columns.gone}`;
}

/**
 * `compare_stars(project_id)` (model §2.4, v17): `audience_stars` joined to
 * `compare_repos` for the given project; columns `person_id`, `repo_id`
 * (`github_repos.id`) and `starred_at`. Read as `(${compareStars(projectId)}) AS c`.
 */
export function compareStars(projectId: number): SQL {
  return sql`SELECT s.person_id, s.repo_id, s.starred_at FROM audience_stars s
  JOIN compare_repos r ON r.project_id = ${projectId} AND r.github_repo_id = s.repo_id AND s.project_id = ${projectId}`;
}
