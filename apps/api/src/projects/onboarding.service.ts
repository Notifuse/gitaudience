import type { Executor } from '@gitaudience/db';
import type { MemberRow } from '@gitaudience/db/auth/read';
import { readCalibrationDraw } from '@gitaudience/db/enrichment/read';
import { type ProjectWithRepo, parseAgentClient, readProjectAudienceCounts } from '@gitaudience/db/projects/read';
import {
  readLastOwnRepoRun,
  readStarredBudget,
  readStarredCoverage,
  readStarredRuns,
  type SyncRunRow,
} from '@gitaudience/db/sync/read';
import {
  type AiGoal,
  aiGoalsSchema,
  checkImport,
  DomainError,
  defaultHighlightedReports,
  type OnboardingProgressView,
  type OnboardingPublishView,
  onboardingProgressViewSchema,
  onboardingPublishViewSchema,
  PROJECT_ONBOARDING_AI_IMPORT_STEP,
  PROJECT_ONBOARDING_PUBLISH_FROM_STEP,
  PROJECT_ONBOARDING_PUBLISHED_STEP,
  type ProjectOnboardingAiImportView,
  projectOnboardingAiImportViewSchema,
  readStarredRunDetail,
  starredEffectiveRatePerHour,
  syncRunStatuses,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService, localeOf } from '../config/config.service.js';
import { GithubService } from '../github/github.service.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { ProjectsService } from './projects.service.js';

function parseSyncRunStatus(raw: string) {
  return syncRunStatuses.find((status) => status === raw) ?? 'failed';
}

/**
 * Remaining time of the `starred_new` pass (fiche 21, #114), computed from
 * `sync_runs` only: `(cost / done) * (expected - done)` divided by
 * `starredEffectiveRatePerHour(github_points_per_hour)`.
 */
function estimatedSeconds(
  run: Pick<SyncRunRow, 'status' | 'done' | 'expected' | 'cost'>,
  pointsPerHour: number | null,
): number | null {
  if (run.status !== 'running' || run.done <= 0 || run.cost <= 0 || run.expected === null || run.done >= run.expected) {
    return null;
  }
  const requests = (run.cost / run.done) * (run.expected - run.done);
  const rate = starredEffectiveRatePerHour(pointsPerHour);
  return Math.round((requests / rate) * 3_600);
}

/**
 * Resume timestamp of a `starred_new` pass paused on the GitHub REST quota
 * (fiche 13 & 21), read from `sync_runs.detail.paused_until` (never pg-boss).
 * Null when the pass is not running or once `now` reaches `paused_until`.
 */
function starredPausedUntil(run: Pick<SyncRunRow, 'status' | 'detail'>, now: Date): string | null {
  if (run.status !== 'running') return null;
  const raw = readStarredRunDetail(run.detail).paused_until;
  if (raw === undefined || raw === null) return null;
  const resumeAt = new Date(raw);
  return resumeAt.getTime() > now.getTime() ? resumeAt.toISOString() : null;
}

/**
 * Per-project onboarding coordinator (fiche 01, fiche 16, fiche 21, T01.9, T01.10).
 * Imports no `write.ts`: coordinates `ConfigService`, `GithubService` and
 * `ProjectsService` inside a single `UnitOfWork` transaction.
 */
@Injectable()
export class OnboardingService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(GithubService) private readonly github: GithubService,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
  ) {}

  /**
   * Step 2 mandatory AI import (`POST /api/projects/:slug/onboarding/ai-import`,
   * fiche 16 & 21): validates `ai_goals` and `data` (`initialImportSchema`, #146),
   * then in one transaction writes the initial draft (`ConfigService.importDraft`:
   * the instructions and sub-agents of the JSON when it gives them), replaces
   * `compare_repos` (`GithubService.replaceCompareRepos`), and records
   * `ai_goals`, the highlighted reports (of the JSON, else combined) and step 3
   * (`ProjectsService.recordAiImport`).
   */
  async importInitial(
    projectId: number,
    member: MemberRow,
    input: { ai_goals: readonly AiGoal[]; data: unknown },
    acceptLanguage: string | undefined,
  ): Promise<ProjectOnboardingAiImportView> {
    const locale = localeOf(member, acceptLanguage);
    const checked = checkImport(input.data, locale, { initial: true });
    if (!checked.success) throw new DomainError('validation', { issues: checked.issues });
    const goals = aiGoalsSchema.parse(input.ai_goals);
    const now = this.clock.now();
    const { onboardingStep, draftRevision } = await this.uow.run(async ({ tx, jobs }) => {
      const locked = await this.projects.lockForOnboarding(tx, projectId);
      if (locked.configVersion !== null || locked.onboardingStep >= PROJECT_ONBOARDING_PUBLISHED_STEP) {
        throw new DomainError('validation', { check: 'onboarding_step' });
      }
      const draftInput = { data: checked.data, locale, goals, agentClient: parseAgentClient(locked.agentClient) };
      const revision = await this.config.importDraft(tx, projectId, draftInput, now);
      await this.github.replaceCompareRepos(tx, jobs, locked, checked.data.compare_repos, now);
      // The highlighted reports of the JSON, when it gives them, replace the default combination (#146).
      const highlightedReports =
        checked.data.highlighted_reports ??
        defaultHighlightedReports(
          goals,
          checked.data.facts.map((fact) => fact.key),
        );
      const step = await this.projects.recordAiImport(tx, projectId, {
        aiGoals: goals,
        highlightedReports,
        onboardingStep: PROJECT_ONBOARDING_AI_IMPORT_STEP,
      });
      return { onboardingStep: step, draftRevision: revision };
    });
    const compareRepos = (await this.github.compareRepos(projectId)).items;
    return projectOnboardingAiImportViewSchema.parse({ onboardingStep, draftRevision, compareRepos });
  }

  /**
   * Step 6 publication (`POST /api/projects/:slug/onboarding/publish`, fiche 21,
   * T01.9, T21.17): locks `projects FOR UPDATE`, replays idempotently (200) once
   * step >= 7, refuses step < 6, otherwise publishes v1 + profiles
   * (`ConfigService.publishInitial`) and advances to step 7
   * (`ProjectsService.advanceOnboarding`) in the same transaction (201).
   */
  async publishAndAdvance(
    projectId: number,
    member: MemberRow,
    draftRevision: number,
  ): Promise<{ view: OnboardingPublishView; created: boolean }> {
    const now = this.clock.now();
    return this.uow.run(async ({ tx, jobs }) => {
      const locked = await this.projects.lockForOnboarding(tx, projectId);
      if (locked.onboardingStep >= PROJECT_ONBOARDING_PUBLISHED_STEP) {
        if (locked.configVersion === null) {
          throw new Error(`project ${projectId} is at onboarding step ${locked.onboardingStep} without config_version`);
        }
        return {
          view: onboardingPublishViewSchema.parse({
            version: locked.configVersion,
            onboardingStep: locked.onboardingStep,
          }),
          created: false,
        };
      }
      if (locked.onboardingStep < PROJECT_ONBOARDING_PUBLISH_FROM_STEP) {
        throw new DomainError('validation', { check: 'onboarding_step' });
      }
      const { version } = await this.config.publishInitial(tx, jobs, projectId, member, draftRevision, now);
      await this.projects.advanceOnboarding(tx, projectId, PROJECT_ONBOARDING_PUBLISHED_STEP);
      return {
        view: onboardingPublishViewSchema.parse({
          version,
          onboardingStep: PROJECT_ONBOARDING_PUBLISHED_STEP,
        }),
        created: true,
      };
    });
  }

  /**
   * Step 7 progress (`GET /api/projects/:slug/onboarding/progress`, fiche 21,
   * T21.4, T21.23): reads `sync_runs`, `people`, `starred_reads` and
   * calibration counts for one project; never reads pg-boss tables.
   */
  async progress(project: ProjectWithRepo): Promise<OnboardingProgressView> {
    const now = this.clock.now();
    const [ownRun, starredRuns, budget, coverage, audienceCounts, calibration] = await Promise.all([
      readLastOwnRepoRun(this.db, project.id),
      readStarredRuns(this.db, project.id, 'starred_new'),
      readStarredBudget(this.db),
      readStarredCoverage(this.db, project.id),
      readProjectAudienceCounts(this.db, project.id),
      readCalibrationDraw(this.db, project.id),
    ]);
    const starredRun = starredRuns.at(-1) ?? null;
    return onboardingProgressViewSchema.parse({
      ownRepo: {
        projectId: project.id,
        fullName: project.repoFullName,
        run:
          ownRun === null
            ? null
            : {
                status: parseSyncRunStatus(ownRun.status),
                done: ownRun.done,
                expected: ownRun.expected,
              },
      },
      people: audienceCounts,
      starred:
        starredRun === null
          ? null
          : {
              status: parseSyncRunStatus(starredRun.status),
              lotsDone: starredRun.done,
              lotsExpected: starredRun.expected,
              cost: starredRun.cost,
              estimatedSeconds: estimatedSeconds(starredRun, budget.pointsPerHour),
              pausedUntil: starredPausedUntil(starredRun, now),
            },
      lists: { audience: coverage.audience, read: coverage.listsRead },
      calibrationDrawn: calibration.drawn,
      calibrationCount: calibration.count,
      calibrationProgress: {
        processed: calibration.processed,
        enriched: calibration.enriched,
        toReview: calibration.toReview,
        skipped: calibration.skipped,
        error: calibration.error,
      },
    });
  }
}
