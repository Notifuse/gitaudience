import { type Executor, schema } from '@gitaudience/db';
import { DEFAULT_MCP_SERVER_NAME } from '@gitaudience/shared';
import { asc } from 'drizzle-orm';
import { makeGithubRepo } from './catalog.js';

const at = new Date('2026-11-17T09:00:00.000Z');

export type ProjectInsert = typeof schema.projects.$inferInsert;
export type ProjectRow = typeof schema.projects.$inferSelect;

let projectSequence = 0;

export function resetProjectFactories(): void {
  projectSequence = 0;
}

/**
 * `projects` (v17, model §2.1, fiche 24): creates a `github_repos` row when
 * `githubRepoId` is omitted and inserts a project with deterministic unique
 * `slug`, `mcpServerName`, `repoOwnerGithubId` and `repoFullName`.
 */
export async function makeProject(
  db: Executor,
  overrides: Partial<ProjectInsert> & { repoGithubId?: number } = {},
): Promise<ProjectRow> {
  projectSequence += 1;
  const { repoGithubId, ...projectOverrides } = overrides;
  const fullName = projectOverrides.repoFullName ?? `acme/repo-${projectSequence}`;
  const ownerLogin = projectOverrides.repoOwnerLogin ?? (fullName.split('/')[0] || 'acme');
  const githubRepoId =
    projectOverrides.githubRepoId ??
    (
      await makeGithubRepo(db, {
        fullName,
        ...(repoGithubId === undefined ? {} : { githubId: repoGithubId }),
        stargazerCount: projectOverrides.stargazerCountApi ?? 10 * projectSequence,
      })
    ).id;
  const slug = projectOverrides.slug ?? `project-${projectSequence}`;
  const mcpServerName =
    projectOverrides.mcpServerName ??
    (projectSequence === 1 ? DEFAULT_MCP_SERVER_NAME : `gitaudience-${projectSequence}`);
  const [row] = await db
    .insert(schema.projects)
    .values({
      slug,
      githubRepoId,
      repoOwnerGithubId: projectOverrides.repoOwnerGithubId ?? 900_000 + projectSequence,
      repoOwnerLogin: ownerLogin,
      repoFullName: fullName,
      stargazerCountApi: projectOverrides.stargazerCountApi ?? null,
      onboardingStep: projectOverrides.onboardingStep ?? 2,
      aiGoals: projectOverrides.aiGoals ?? null,
      mcpServerName,
      highlightedReports: projectOverrides.highlightedReports ?? null,
      createdAt: projectOverrides.createdAt ?? at,
      ...projectOverrides,
    })
    .returning();
  if (row === undefined) throw new Error('insert into projects returned no row');
  return row;
}

/**
 * Returns the first project id in the database, creating a default project
 * when none exists yet (ergonomic default for single-project tests).
 */
export async function ensureDefaultProjectId(db: Executor): Promise<number> {
  const [existing] = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .orderBy(asc(schema.projects.id))
    .limit(1);
  if (existing !== undefined) return existing.id;
  return (await makeProject(db)).id;
}
