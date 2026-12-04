import {
  type AgentClient,
  type AiGoal,
  agentClientSchema,
  aiGoalsSchema,
  DEFAULT_AGENT_CLIENT,
  DomainError,
  type HighlightedReport,
  highlightedReportSchema,
  PROJECT_ONBOARDING_START,
  projectMcpServerNameSchema,
  projectSlugSchema,
} from '@gitaudience/shared';
import { and, eq, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { people, projects } from '../schema/index.js';
import type { ProjectRow } from './read.js';

function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const candidate =
    typeof error === 'object' &&
    error !== null &&
    'cause' in error &&
    typeof error.cause === 'object' &&
    error.cause !== null
      ? error.cause
      : error;
  if (typeof candidate !== 'object' || candidate === null || !('code' in candidate) || candidate.code !== '23505') {
    return false;
  }
  if (constraint === undefined) return true;
  return 'constraint' in candidate && candidate.constraint === constraint;
}

/**
 * Writes of ProjectsModule (model §2.1, §2.6, fiche 24): project creation and
 * deletion, repository metadata updates (`updateProjectRepoMeta`, also
 * granted to Sync), `onboarding_step`, `ai_goals`, `mcp_server_name` (and its
 * revision / proof resets), and the owner's `highlighted_reports`. Every
 * function takes the executor first and `now` as a parameter when it needs
 * time (model §1.10).
 */

export interface NewProjectInput {
  slug: string;
  githubRepoId: number;
  repoOwnerGithubId: number;
  repoOwnerLogin: string;
  repoFullName: string;
  stargazerCountApi: number | null;
  mcpServerName: string;
  agentClient?: AgentClient;
  onboardingStep?: number;
  aiGoals?: readonly AiGoal[] | null;
  highlightedReports?: readonly HighlightedReport[] | null;
}

const highlightedReportsSchema = z.array(highlightedReportSchema);

/** Creates a project row with its repository identity and derived identifiers. */
export async function createProject(tx: Executor, input: NewProjectInput, now: Date): Promise<ProjectRow> {
  const slug = projectSlugSchema.parse(input.slug);
  const mcpServerName = projectMcpServerNameSchema.parse(input.mcpServerName);
  const agentClient = agentClientSchema.parse(input.agentClient ?? DEFAULT_AGENT_CLIENT);
  const aiGoals = input.aiGoals === undefined || input.aiGoals === null ? null : aiGoalsSchema.parse(input.aiGoals);
  const highlightedReports =
    input.highlightedReports === undefined || input.highlightedReports === null
      ? null
      : highlightedReportsSchema.parse(input.highlightedReports);
  try {
    const [row] = await tx
      .insert(projects)
      .values({
        slug,
        githubRepoId: input.githubRepoId,
        repoOwnerGithubId: input.repoOwnerGithubId,
        repoOwnerLogin: input.repoOwnerLogin,
        repoFullName: input.repoFullName,
        stargazerCountApi: input.stargazerCountApi,
        onboardingStep: input.onboardingStep ?? PROJECT_ONBOARDING_START,
        aiGoals,
        mcpServerName,
        agentClient,
        highlightedReports,
        createdAt: now,
      })
      .returning();
    if (row === undefined) throw new Error('createProject: insert returned no row');
    return row;
  } catch (error) {
    if (isUniqueViolation(error, 'projects_github_repo_id_key')) throw new DomainError('repo_already_project');
    throw error;
  }
}

/** Locks a project row `FOR UPDATE` until the end of the caller's transaction; null when gone. */
export async function lockProject(tx: Executor, projectId: number): Promise<ProjectRow | null> {
  const [row] = await tx.select().from(projects).where(eq(projects.id, projectId)).for('update');
  return row ?? null;
}

export interface ProjectRepoMetaUpdate {
  repoFullName: string;
  repoOwnerLogin: string;
  repoOwnerGithubId: number;
  stargazerCountApi: number | null;
}

/**
 * Updates the GitHub repository metadata stored on a project (model §2.6,
 * fiche 01, T12.23): rename, transfer (`repo_owner_github_id` /
 * `repo_owner_login`), and public star count (`stargazer_count_api`). Granted
 * to Sync (and called by ProjectsService for `github.repo_lookup`). False
 * when the project no longer exists.
 */
export async function updateProjectRepoMeta(
  tx: Executor,
  projectId: number,
  meta: ProjectRepoMetaUpdate,
): Promise<boolean> {
  const rows = await tx
    .update(projects)
    .set({
      repoFullName: meta.repoFullName,
      repoOwnerLogin: meta.repoOwnerLogin,
      repoOwnerGithubId: meta.repoOwnerGithubId,
      stargazerCountApi: meta.stargazerCountApi,
    })
    .where(eq(projects.id, projectId))
    .returning({ id: projects.id });
  return rows.length > 0;
}

/**
 * Advances `projects.onboarding_step` (fiche 21, #123): 2 to 9 (`ONBOARDING_DONE
 * = 9`), monotonically forward only. False when the project no longer exists.
 */
export async function setProjectOnboardingStep(
  tx: Executor,
  projectId: number,
  onboardingStep: number,
): Promise<boolean> {
  const rows = await tx
    .update(projects)
    .set({ onboardingStep: sql`greatest(${projects.onboardingStep}, ${onboardingStep})` })
    .where(eq(projects.id, projectId))
    .returning({ id: projects.id });
  return rows.length > 0;
}

/**
 * Records the AI goals, combined highlighted reports and step 3 at the end of
 * onboarding step 2 (`OnboardingService.importInitial`, fiche 01 & 21).
 * Returns the resulting `onboarding_step`, or null when the project is gone.
 */
export async function recordProjectAiImport(
  tx: Executor,
  projectId: number,
  input: { aiGoals: readonly AiGoal[]; highlightedReports: readonly HighlightedReport[]; onboardingStep: number },
): Promise<number | null> {
  const aiGoals = aiGoalsSchema.parse(input.aiGoals);
  const highlightedReports = highlightedReportsSchema.parse(input.highlightedReports);
  const [row] = await tx
    .update(projects)
    .set({
      aiGoals,
      highlightedReports,
      onboardingStep: sql`greatest(${projects.onboardingStep}, ${input.onboardingStep})`,
    })
    .where(eq(projects.id, projectId))
    .returning({ onboardingStep: projects.onboardingStep });
  return row?.onboardingStep ?? null;
}

/**
 * Changes `projects.mcp_server_name` (fiche 22 & 24, #108, #117). A real
 * change resets `subagent_tools_checked_at`, `subagent_mode` and
 * `subagent_tools_missing_at` to null, sets `mcp_server_name_changed_at = now`
 * and increments `mcp_server_name_revision` in the same statement; writing the
 * same name changes nothing. Returns whether the name changed.
 */
export async function setProjectMcpServerName(
  tx: Executor,
  projectId: number,
  mcpServerName: string,
  now: Date,
): Promise<boolean> {
  const valid = projectMcpServerNameSchema.parse(mcpServerName);
  const [taken] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(sql`lower(${projects.mcpServerName}) = lower(${valid})`, ne(projects.id, projectId)))
    .limit(1);
  if (taken !== undefined) throw new DomainError('mcp_server_name_taken');
  try {
    const rows = await tx
      .update(projects)
      .set({
        mcpServerName: valid,
        mcpServerNameChangedAt: now,
        mcpServerNameRevision: sql`${projects.mcpServerNameRevision} + 1`,
        subagentToolsCheckedAt: null,
        subagentMode: null,
        subagentToolsMissingAt: null,
      })
      .where(and(eq(projects.id, projectId), ne(projects.mcpServerName, valid)))
      .returning({ id: projects.id });
    return rows.length > 0;
  } catch (error) {
    if (isUniqueViolation(error, 'projects_mcp_server_name_idx')) throw new DomainError('mcp_server_name_taken');
    throw error;
  }
}

/**
 * Sets `projects.agent_client` (`claude`, `codex`, `agy`, model §2.1, fiche 22, #125).
 * Returns whether the value changed. Does not touch `mcp_server_name` or subagent proof columns.
 */
export async function setProjectAgentClient(
  tx: Executor,
  projectId: number,
  agentClient: AgentClient,
): Promise<boolean> {
  const valid = agentClientSchema.parse(agentClient);
  const rows = await tx
    .update(projects)
    .set({ agentClient: valid })
    .where(and(eq(projects.id, projectId), ne(projects.agentClient, valid)))
    .returning({ id: projects.id });
  return rows.length > 0;
}

/**
 * Sets `projects.highlighted_reports` chosen by an owner (fiche 22, #111):
 * kept as given (`[]` included). Removal of absent fact entries on
 * publication belongs to `config/write.ts`.
 */
export async function setProjectHighlightedReports(
  tx: Executor,
  projectId: number,
  highlightedReports: readonly HighlightedReport[],
): Promise<boolean> {
  const valid = highlightedReportsSchema.parse(highlightedReports);
  const rows = await tx
    .update(projects)
    .set({ highlightedReports: valid })
    .where(eq(projects.id, projectId))
    .returning({ id: projects.id });
  return rows.length > 0;
}

/**
 * Deletes a project and all its intra-project data by `ON DELETE CASCADE`
 * (model §2.3, fiche 24): locks `people` of the project ordered by `id ASC`
 * (`FOR UPDATE`) first so concurrent workers touching those people never
 * deadlock with the cascade, then deletes the `projects` row. False when the
 * project was already deleted.
 */
export async function deleteProject(tx: Executor, projectId: number): Promise<boolean> {
  await tx.execute(sql`SELECT id FROM ${people} WHERE project_id = ${projectId} ORDER BY id FOR UPDATE`);
  const rows = await tx.delete(projects).where(eq(projects.id, projectId)).returning({ id: projects.id });
  return rows.length > 0;
}
