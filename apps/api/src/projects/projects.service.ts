import type { Executor } from '@gitaudience/db';
import { upsertRepoMetadata } from '@gitaudience/db/catalog/write';
import { hasProcessedCalibrationPerson } from '@gitaudience/db/enrichment/read';
import {
  readGithubAppsState,
  readInstallations,
  readReadyGithubAppIdByOwnerGithubId,
  repoOwner,
} from '@gitaudience/db/github/read';
import {
  type ProjectRow,
  type ProjectWithRepo,
  parseAgentClient,
  parseHighlightedReports,
  parseSubagentMode,
  readProjectById,
  readProjectByRepoFullName,
  readProjectByRepoGithubId,
  readProjectSlugsAndMcpNames,
  readVisibleProjects,
} from '@gitaudience/db/projects/read';
import {
  createProject,
  deleteProject,
  lockProject,
  type ProjectRepoMetaUpdate,
  recordProjectAiImport,
  setProjectAgentClient,
  setProjectHighlightedReports,
  setProjectMcpServerName,
  setProjectOnboardingStep,
  updateProjectRepoMeta,
} from '@gitaudience/db/projects/write';
import { readLastOwnRepoRun, type SyncRunRow } from '@gitaudience/db/sync/read';
import {
  type AgentClient,
  type AiGoal,
  aiGoals,
  DomainError,
  deriveMcpServerName,
  deriveProjectSlug,
  type EntitlementStatusView,
  enrichmentPhases,
  type GrantedRepo,
  type HighlightedReport,
  PROJECT_ONBOARDING_AI_IMPORT_STEP,
  PROJECT_ONBOARDING_CALIBRATION_DONE_STEP,
  PROJECT_ONBOARDING_DONE,
  PROJECT_ONBOARDING_PUBLISHED_STEP,
  type ProjectDeleteView,
  type ProjectListView,
  type ProjectView,
  projectDeleteViewSchema,
  projectListViewSchema,
  projectOwnRepoSingletonKey,
  projectViewSchema,
  readOwnRepoRunDetail,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { EntitlementService } from './entitlement.service.js';

function formatLastRun(run: SyncRunRow | null) {
  if (run === null) return null;
  const read = readOwnRepoRunDetail(run.detail).read ?? null;
  return {
    status: run.status,
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    read: run.status === 'incomplete' || run.status === 'running' ? read : null,
  };
}

function parseAiGoals(raw: readonly string[] | null) {
  if (raw === null) return null;
  return raw.filter((goal): goal is (typeof aiGoals)[number] => aiGoals.some((allowed) => allowed === goal));
}

function parseEnrichmentPhase(raw: string) {
  return enrichmentPhases.find((phase) => phase === raw) ?? 'calibration';
}

/**
 * ProjectsModule service (fiches 11, 22, 24): project CRUD, deterministic
 * `slug` and `mcp_server_name` derivation, visibility filtering for unfinished
 * projects, project deletion in `people → projects` lock order, and repo
 * metadata updates (`updateRepoMeta`).
 */
@Injectable()
export class ProjectsService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async list(role: 'owner' | 'member'): Promise<ProjectListView> {
    const rows = await readVisibleProjects(this.db, role);
    const blockedFlags = await Promise.all(rows.map((row) => this.entitlement.isBlocked(row.id)));
    return projectListViewSchema.parse({
      projects: rows.map((row, index) => ({
        id: row.id,
        slug: row.slug,
        repoGithubId: row.repoGithubId,
        repoOwnerGithubId: row.repoOwnerGithubId,
        repoOwnerLogin: row.repoOwnerLogin,
        repoFullName: row.repoFullName,
        onboardingStep: row.onboardingStep,
        mcpServerName: row.mcpServerName,
        agentClient: parseAgentClient(row.agentClient),
        blockedByLimit: blockedFlags[index] ?? false,
        createdAt: row.createdAt.toISOString(),
      })),
    });
  }

  async view(projectId: number): Promise<ProjectView> {
    const project = await readProjectById(this.db, projectId);
    if (project === null) throw new DomainError('not_found');
    const [appId, lastRun, limit] = await Promise.all([
      readReadyGithubAppIdByOwnerGithubId(this.db, project.repoOwnerGithubId),
      readLastOwnRepoRun(this.db, project.id),
      this.entitlement.statusView(project.id, 'lazy'),
    ]);
    return projectViewSchema.parse({
      id: project.id,
      slug: project.slug,
      repoGithubId: project.repoGithubId,
      repoOwnerGithubId: project.repoOwnerGithubId,
      repoOwnerLogin: project.repoOwnerLogin,
      repoFullName: project.repoFullName,
      stargazerCountApi: project.stargazerCountApi,
      onboardingStep: project.onboardingStep,
      aiGoals: parseAiGoals(project.aiGoals),
      enrichmentPhase: parseEnrichmentPhase(project.enrichmentPhase),
      mcpServerName: project.mcpServerName,
      agentClient: parseAgentClient(project.agentClient),
      mcpServerNameChangedAt: project.mcpServerNameChangedAt?.toISOString() ?? null,
      highlightedReports: parseHighlightedReports(project.highlightedReports),
      subagentToolsCheckedAt: project.subagentToolsCheckedAt?.toISOString() ?? null,
      subagentMode: parseSubagentMode(project.subagentMode),
      subagentToolsMissingAt: project.subagentToolsMissingAt?.toISOString() ?? null,
      githubAppConnected: appId !== null,
      lastRun: formatLastRun(lastRun),
      limit,
      createdAt: project.createdAt.toISOString(),
    });
  }

  async checkEntitlement(projectId: number, force: boolean): Promise<EntitlementStatusView> {
    return this.entitlement.statusView(projectId, force ? 'force' : 'lazy');
  }

  async create(fullName: string): Promise<ProjectView> {
    const now = this.clock.now();
    const projectId = await this.uow.run(async ({ tx, jobs }) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('projects_create', 0))`);
      const granted = await this.resolveGrantedPublicRepo(tx, fullName, now);
      if (granted.isPrivate) throw new DomainError('repo_private');
      if (
        (await readProjectByRepoGithubId(tx, granted.githubId)) !== null ||
        (await readProjectByRepoFullName(tx, granted.fullName)) !== null
      ) {
        throw new DomainError('repo_already_project');
      }
      if (granted.stargazerCount === 0) throw new DomainError('repo_no_stargazers');
      const githubRepoId = await upsertRepoMetadata(
        tx,
        {
          githubId: granted.githubId,
          fullName: granted.fullName,
          description: granted.description,
          stargazerCount: granted.stargazerCount,
          topics: [],
        },
        now,
      );
      const existing = await readProjectSlugsAndMcpNames(tx);
      const slug = deriveProjectSlug(granted.fullName, existing.slugs);
      const mcpServerName = deriveMcpServerName(slug, existing.mcpServerNames);
      const created = await createProject(
        tx,
        {
          slug,
          githubRepoId,
          repoOwnerGithubId: granted.ownerId,
          repoOwnerLogin: repoOwner(granted.fullName),
          repoFullName: granted.fullName,
          stargazerCountApi: granted.stargazerCount,
          mcpServerName,
        },
        now,
      );
      await jobs.send('github.repo_lookup', { kind: 'project', project_id: created.id });
      await jobs.send(
        'sync.own_repo',
        { project_id: created.id },
        { singletonKey: projectOwnRepoSingletonKey(created.id) },
      );
      return created.id;
    });
    return this.view(projectId);
  }

  private async resolveGrantedPublicRepo(tx: Executor, fullName: string, now: Date): Promise<GrantedRepo> {
    const readyAppIds = new Set(
      (await readGithubAppsState(tx, now)).filter((app) => app.status === 'ready').map((app) => app.id),
    );
    const installations = (await readInstallations(tx)).filter((inst) => readyAppIds.has(inst.githubAppId));
    const lowerFullName = fullName.toLowerCase();
    const ownerLower = repoOwner(fullName).toLowerCase();
    const selected = installations.filter((inst) => inst.repositorySelection === 'selected');
    for (const inst of selected) {
      const matched = inst.repositories.find((repo) => repo.fullName.toLowerCase() === lowerFullName);
      if (matched !== undefined) return matched;
    }
    if (selected.some((inst) => inst.accountLogin.toLowerCase() === ownerLower)) {
      throw new DomainError('validation', { path: 'full_name', reason: 'not_granted' });
    }
    throw new DomainError('installation_not_selected');
  }

  async updateRepoMeta(tx: Executor, projectId: number, meta: ProjectRepoMetaUpdate): Promise<boolean> {
    return updateProjectRepoMeta(tx, projectId, meta);
  }

  /** Locks `projects` `FOR UPDATE` inside an onboarding transaction; `not_found` when gone. */
  async lockForOnboarding(tx: Executor, projectId: number): Promise<ProjectRow> {
    const locked = await lockProject(tx, projectId);
    if (locked === null) throw new DomainError('not_found');
    return locked;
  }

  /** Records step 2 AI goals, highlighted reports and step 3 inside `OnboardingService.importInitial`'s transaction. */
  async recordAiImport(
    tx: Executor,
    projectId: number,
    input: { aiGoals: readonly AiGoal[]; highlightedReports: readonly HighlightedReport[]; onboardingStep: number },
  ): Promise<number> {
    const step = await recordProjectAiImport(tx, projectId, input);
    if (step === null) throw new DomainError('not_found');
    return step;
  }

  /** Advances `projects.onboarding_step` inside `OnboardingService.publishAndAdvance`'s transaction. */
  async advanceOnboarding(tx: Executor, projectId: number, onboardingStep: number): Promise<void> {
    const updated = await setProjectOnboardingStep(tx, projectId, onboardingStep);
    if (!updated) throw new DomainError('not_found');
  }

  /** Advances onboarding. Finishing directly after calibration uses the same check as the legacy step 8. */
  async changeOnboardingStep(projectId: number, step: number): Promise<ProjectView> {
    await this.uow.run(async ({ tx }) => {
      const locked = await this.lockForOnboarding(tx, projectId);
      const fromCalibration = locked.onboardingStep === PROJECT_ONBOARDING_PUBLISHED_STEP;
      const completingCalibration = fromCalibration && step === PROJECT_ONBOARDING_DONE;
      if (
        step === PROJECT_ONBOARDING_AI_IMPORT_STEP ||
        step === PROJECT_ONBOARDING_PUBLISHED_STEP ||
        (step > locked.onboardingStep + 1 && !completingCalibration)
      ) {
        throw new DomainError('validation', { check: 'onboarding_step' });
      }
      if (step <= locked.onboardingStep) return;
      if (
        fromCalibration &&
        (completingCalibration || step === PROJECT_ONBOARDING_CALIBRATION_DONE_STEP) &&
        !(await hasProcessedCalibrationPerson(tx, projectId))
      ) {
        throw new DomainError('validation', { check: 'calibration_processed' });
      }
      await setProjectOnboardingStep(tx, projectId, step);
    });
    return this.view(projectId);
  }

  async changeMcpServerName(projectId: number, name: string): Promise<ProjectView> {
    const now = this.clock.now();
    await this.uow.run(({ tx }) => setProjectMcpServerName(tx, projectId, name, now));
    return this.view(projectId);
  }

  /** Writes `projects.agent_client` inside `ProjectAgentClientService`'s transaction (model §2.6, #125). */
  async setAgentClient(tx: Executor, projectId: number, client: AgentClient): Promise<boolean> {
    return setProjectAgentClient(tx, projectId, client);
  }

  /**
   * Writes `projects.highlighted_reports` inside `ConfigPublicationService`'s
   * transaction (publication of an import in Consignes, fiche 16 and 22, #146),
   * before the configuration is published.
   */
  async setHighlightedReports(
    tx: Executor,
    projectId: number,
    reports: readonly HighlightedReport[],
  ): Promise<boolean> {
    return setProjectHighlightedReports(tx, projectId, reports);
  }

  async changeHighlightedReports(projectId: number, reports: readonly HighlightedReport[]): Promise<ProjectView> {
    await this.uow.run(({ tx }) => setProjectHighlightedReports(tx, projectId, reports));
    return this.view(projectId);
  }

  async remove(project: ProjectWithRepo, confirmation: string): Promise<ProjectDeleteView> {
    if (confirmation !== project.slug) throw new DomainError('validation', { path: 'confirmation' });
    const deleted = await this.uow.run(({ tx }) => deleteProject(tx, project.id));
    if (!deleted) throw new DomainError('not_found');
    this.entitlement.clearProject(project.id);
    return projectDeleteViewSchema.parse({ deleted: true });
  }
}
