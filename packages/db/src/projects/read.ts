import {
  type AgentClient,
  agentClientSchema,
  DomainError,
  FREE_TIER_LIMIT,
  type HighlightedReport,
  highlightedReportSchema,
  PROJECT_ONBOARDING_DONE,
} from '@gitaudience/shared';
import { and, asc, eq, ne, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { alerts, excludedPeople, githubRepos, people, personFacts, projects, syncRuns } from '../schema/index.js';

/**
 * Reads of ProjectsModule (fiche 24, model §2.1): projects, slugs, MCP server
 * names, repository identity via `github_repos`. Readable by every module
 * (model §2.6).
 */

export type ProjectRow = typeof projects.$inferSelect;

/** A project joined with the numeric GitHub id of its own repository (`github_repos.github_id`). */
export interface ProjectWithRepo extends ProjectRow {
  repoGithubId: number;
}

const retiredHighlightedReports = new Set<string>(['evolution', 'geo']);
const highlightedReportsStoredSchema = z
  .array(z.union([highlightedReportSchema, z.enum(['evolution', 'geo'])]))
  .nullable();
const subagentModeSchema = z.enum(['tools', 'fallback']).nullable();

function projectSelection() {
  return {
    project: projects,
    repoGithubId: githubRepos.githubId,
  };
}

function toProjectWithRepo(row: { project: ProjectRow; repoGithubId: number }): ProjectWithRepo {
  return {
    ...row.project,
    repoGithubId: row.repoGithubId,
  };
}

/**
 * Parses `projects.highlighted_reports` as stored (null stays null).
 * Silently ignores retired v17 values `'evolution'` and `'geo'` (#128) while
 * writes keep strict validation.
 */
export function parseHighlightedReports(value: unknown): HighlightedReport[] | null {
  const parsed = highlightedReportsStoredSchema.parse(value);
  if (parsed === null) return null;
  return parsed.filter((item): item is HighlightedReport => !retiredHighlightedReports.has(item));
}

/** Parses `projects.subagent_mode` as stored (null stays null). */
export function parseSubagentMode(value: unknown): 'tools' | 'fallback' | null {
  return subagentModeSchema.parse(value);
}

/** Parses `projects.agent_client` as stored (`claude` | `codex` | `agy`, #125). */
export function parseAgentClient(value: unknown): AgentClient {
  return agentClientSchema.parse(value);
}

/** All projects, in creation order (`created_at ASC, id ASC`, fiche 24). */
export async function readProjects(db: Executor): Promise<ProjectWithRepo[]> {
  const rows = await db
    .select(projectSelection())
    .from(projects)
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId))
    .orderBy(asc(projects.createdAt), asc(projects.id));
  return rows.map(toProjectWithRepo);
}

/** Projects visible to a member role (fiche 24): all for `owner`, completed (`onboarding_step = 9`) for `member`. */
export async function readVisibleProjects(db: Executor, role: 'owner' | 'member'): Promise<ProjectWithRepo[]> {
  const base = db
    .select(projectSelection())
    .from(projects)
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId));
  const rows =
    role === 'owner'
      ? await base.orderBy(asc(projects.createdAt), asc(projects.id))
      : await base
          .where(eq(projects.onboardingStep, PROJECT_ONBOARDING_DONE))
          .orderBy(asc(projects.createdAt), asc(projects.id));
  return rows.map(toProjectWithRepo);
}

/** One project by the numeric GitHub id of its repository, or null. */
export async function readProjectByRepoGithubId(db: Executor, githubId: number): Promise<ProjectWithRepo | null> {
  const [row] = await db
    .select(projectSelection())
    .from(projects)
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId))
    .where(eq(githubRepos.githubId, githubId));
  return row === undefined ? null : toProjectWithRepo(row);
}

/** One project by its repository `owner/name` (case-insensitive), or null. */
export async function readProjectByRepoFullName(db: Executor, fullName: string): Promise<ProjectWithRepo | null> {
  const [row] = await db
    .select(projectSelection())
    .from(projects)
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId))
    .where(sql`lower(${projects.repoFullName}) = lower(${fullName})`);
  return row === undefined ? null : toProjectWithRepo(row);
}

/** Internal ids of completed projects (`onboarding_step = 9`), sorted by id (fan-out for `sync.starred_plan`). */
export async function readCompletedProjectIds(db: Executor): Promise<number[]> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.onboardingStep, PROJECT_ONBOARDING_DONE))
    .orderBy(asc(projects.id));
  return rows.map((row) => row.id);
}

/** True when another project already uses `mcpServerName` (case-insensitive). */
export async function readProjectMcpServerNameTaken(
  db: Executor,
  mcpServerName: string,
  excludeProjectId: number,
): Promise<boolean> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(sql`lower(${projects.mcpServerName}) = lower(${mcpServerName})`, ne(projects.id, excludeProjectId)))
    .limit(1);
  return rows.length > 0;
}

/** One project by its internal id, or null. */
export async function readProjectById(db: Executor, projectId: number): Promise<ProjectWithRepo | null> {
  const [row] = await db
    .select(projectSelection())
    .from(projects)
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId))
    .where(eq(projects.id, projectId));
  return row === undefined ? null : toProjectWithRepo(row);
}

/** One project by its URL slug, or null. */
export async function readProjectBySlug(db: Executor, slug: string): Promise<ProjectWithRepo | null> {
  const [row] = await db
    .select(projectSelection())
    .from(projects)
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId))
    .where(eq(projects.slug, slug));
  return row === undefined ? null : toProjectWithRepo(row);
}

/**
 * First project in creation order, or null when the instance has no project.
 * Used as the temporary single-tenant resolver during Step 2 until Step 3
 * routes all project endpoints through `/api/projects/:slug/*`.
 */
export async function readDefaultProject(db: Executor): Promise<ProjectWithRepo | null> {
  const [row] = await db
    .select(projectSelection())
    .from(projects)
    .innerJoin(githubRepos, eq(githubRepos.id, projects.githubRepoId))
    .orderBy(asc(projects.id))
    .limit(1);
  return row === undefined ? null : toProjectWithRepo(row);
}

/** Internal id of the first project, or `not_found` when the instance has none. */
export async function requireDefaultProjectId(db: Executor): Promise<number> {
  const [row] = await db.select({ id: projects.id }).from(projects).orderBy(asc(projects.id)).limit(1);
  if (row === undefined) throw new DomainError('not_found');
  return row.id;
}

/** Internal ids of every project, sorted by id (fan-out crons, `recomputeEmployerKeys`). */
export async function readAllProjectIds(db: Executor): Promise<number[]> {
  const rows = await db.select({ id: projects.id }).from(projects).orderBy(asc(projects.id));
  return rows.map((row) => row.id);
}

/** Existing slugs and MCP server names across all projects (deterministic derivation on creation). */
export async function readProjectSlugsAndMcpNames(
  db: Executor,
): Promise<{ slugs: string[]; mcpServerNames: string[] }> {
  const rows = await db
    .select({ slug: projects.slug, mcpServerName: projects.mcpServerName })
    .from(projects)
    .orderBy(asc(projects.id));
  return {
    slugs: rows.map((row) => row.slug),
    mcpServerNames: rows.map((row) => row.mcpServerName),
  };
}

// ---------------------------------------------------------------------------
// Free-tier quota (500), stargazer band and repo_private check (model §3 bis, §4.1, fiches 25 & 26).

/**
 * Transaction-level advisory lock serializing quota checks and writes for one
 * project (model §2.3, §4.1). Must always be acquired AFTER `people FOR UPDATE`
 * and `projects FOR SHARE / FOR NO KEY UPDATE`.
 */
export async function lockProjectQuota(tx: Executor, projectId: number): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`gitaudience.project_quota:${projectId}`}, 0))`);
}

/**
 * Bounded query counting processed people of a project up to `cap` (default
 * `FREE_TIER_LIMIT + 1 = 501`, model §4.1, fiche 25, T25.16): exact from 0 to
 * 500, returns 501 when over limit, using Index Only Scans on `people_counted`,
 * `person_facts_shown` and `excluded_people_counted`.
 */
export function countProcessedCappedSql(projectId: number, cap: number = FREE_TIER_LIMIT + 1): SQL {
  return sql`
    SELECT LEAST(${cap},
      (SELECT count(*)::int FROM (
        (SELECT id FROM ${people} WHERE project_id = ${projectId} AND processed LIMIT ${cap})
        UNION
        (SELECT person_id AS id FROM ${personFacts} WHERE project_id = ${projectId} AND shown LIMIT ${cap})
        LIMIT ${cap}
      ) p)
      + (SELECT count(*)::int FROM (
        SELECT 1 FROM ${excludedPeople} WHERE project_id = ${projectId} AND counted LIMIT ${cap}
      ) e)
    )::int AS used
  `;
}

export async function countProcessedCapped(
  db: Executor,
  projectId: number,
  cap: number = FREE_TIER_LIMIT + 1,
): Promise<number> {
  const { rows } = await db.execute<{ used: number }>(countProcessedCappedSql(projectId, cap));
  return rows[0]?.used ?? 0;
}

/** Exact total of processed people + counted excluded people (for `GET /api/projects/:slug` and trim opening). */
export async function countProcessedExact(db: Executor, projectId: number): Promise<number> {
  const { rows } = await db.execute<{ used: number }>(sql`
    SELECT (
      (SELECT count(*)::int FROM (
        (SELECT id FROM ${people} WHERE project_id = ${projectId} AND processed)
        UNION
        (SELECT person_id AS id FROM ${personFacts} WHERE project_id = ${projectId} AND shown)
      ) p)
      + (SELECT count(*)::int FROM ${excludedPeople} WHERE project_id = ${projectId} AND counted)
    )::int AS used
  `);
  return rows[0]?.used ?? 0;
}

/** Exact total of currently living `people` counted as processed (`people.processed OR person_facts.shown`). */
export async function countProcessedPeopleExact(db: Executor, projectId: number): Promise<number> {
  const { rows } = await db.execute<{ used: number }>(sql`
    SELECT count(*)::int AS used FROM (
      (SELECT id FROM ${people} WHERE project_id = ${projectId} AND processed)
      UNION
      (SELECT person_id AS id FROM ${personFacts} WHERE project_id = ${projectId} AND shown)
    ) p
  `);
  return rows[0]?.used ?? 0;
}

/** True when a specific person is already counted (`people.processed OR person_facts.shown`, model §4.1). */
export async function isPersonCounted(db: Executor, projectId: number, personId: number): Promise<boolean> {
  const { rows } = await db.execute<{ counted: boolean }>(sql`
    SELECT (
      EXISTS (SELECT 1 FROM ${people} WHERE project_id = ${projectId} AND id = ${personId} AND processed)
      OR EXISTS (SELECT 1 FROM ${personFacts} WHERE project_id = ${projectId} AND person_id = ${personId} AND shown)
    ) AS counted
  `);
  return rows[0]?.counted === true;
}

/** Local star count and pass status for `stargazer_count` band verification (model §3 bis, fiche 26, T26.13). */
export async function readStargazerBandContext(
  db: Executor,
  projectId: number,
): Promise<{ hasCompleteOwnRepoPass: boolean; localStarCount: number }> {
  const { rows } = await db.execute<{ has_complete: boolean; local_stars: number }>(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM ${syncRuns}
        WHERE project_id = ${projectId} AND kind = 'own_repo' AND status = 'complete'
      ) AS has_complete,
      (
        (SELECT count(*)::int FROM ${people}
         WHERE project_id = ${projectId} AND in_audience AND gone_at IS NULL)
        + (SELECT count(*)::int FROM ${excludedPeople} WHERE project_id = ${projectId})
      )::int AS local_stars
  `);
  return {
    hasCompleteOwnRepoPass: rows[0]?.has_complete === true,
    localStarCount: rows[0]?.local_stars ?? 0,
  };
}

/** True when the project currently has an open `repo_private` alert (fiche 04 T04.27: never send private repo to check). */
export async function hasOpenRepoPrivateAlert(db: Executor, projectId: number): Promise<boolean> {
  const { rows } = await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${alerts}
      WHERE project_id = ${projectId} AND kind = 'repo_private' AND resolved_at IS NULL
    ) AS found
  `);
  return rows[0]?.found === true;
}

/** Audience headcount of one project for onboarding step 7 progress (fiche 21, T21.4). */
export async function readProjectAudienceCounts(
  db: Executor,
  projectId: number,
): Promise<{ unique: number; suspects: number }> {
  const { rows } = await db.execute<{ unique: number; suspects: number }>(sql`
    SELECT count(*)::int AS unique,
           count(*) FILTER (WHERE ${people.suspectEffective})::int AS suspects
    FROM ${people}
    WHERE ${people.projectId} = ${projectId} AND ${people.inAudience} AND ${people.goneAt} IS NULL
  `);
  return { unique: rows[0]?.unique ?? 0, suspects: rows[0]?.suspects ?? 0 };
}
