import type { Executor } from '@gitaudience/db';
import { readExcessProcessedPeopleIds, readTrimRun } from '@gitaudience/db/enrichment/read';
import {
  purgeLockDossiers,
  resetExcludedCounted,
  shareProject,
  trimExcessSlice,
} from '@gitaudience/db/enrichment/write';
import { countProcessedCapped, lockProjectQuota, readProjectById } from '@gitaudience/db/projects/read';
import { advanceRun, closeRun } from '@gitaudience/db/runs/write';
import { enrichmentRules, FREE_TIER_LIMIT, type JobData } from '@gitaudience/shared';
import { Inject, Injectable, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { ID_GENERATOR, type IdGenerator } from '../infra/ids.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { EntitlementService } from '../projects/entitlement.service.js';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { runCalibrationDraw } from './calibration.js';

/** The schedule of `enrichment.purge_dossiers` (fiche 03): every day at 4 h UTC. */
export const PURGE_DOSSIERS_CRON = '0 4 * * *';

/** The slice of `enrichment.purge_dossiers`: one transaction per 1,000 dossiers (fiche 03). */
export const PURGE_DOSSIERS_SLICE = 1000;

/** The slice of `enrichment.trim_excess`: one transaction per 1,000 processed people (fiche 03, fiche 25). */
export const TRIM_EXCESS_SLICE = 1000;

/**
 * The job part of EnrichmentModule, loaded by the worker (fiche 01, fiche 03,
 * fiche 25): `enrichment.purge_dossiers`, `enrichment.calibration_draw` (using
 * `free_window` when `state !== 'unlimited'`), and `enrichment.trim_excess`
 * (E22 purge of excess enrichments beyond the 500 most recent).
 */
@Injectable()
export class EnrichmentJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('Enrichment');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('enrichment.purge_dossiers', (job) => this.purge(job));
    await this.worker.schedule('enrichment.purge_dossiers', PURGE_DOSSIERS_CRON, {}, { tz: 'UTC' });
    await this.worker.work('enrichment.calibration_draw', (job) => this.calibrationDraw(job));
    await this.worker.work('enrichment.trim_excess', (job) => this.trimExcess(job));
  }

  async calibrationDraw(job: Job<JobData<'enrichment.calibration_draw'>>): Promise<void> {
    const projectId = job.data.project_id;
    const project = await readProjectById(this.db, projectId);
    if (project === null) return;
    const entitlement = await this.entitlement.evaluate(projectId, 'lazy');
    const result = await runCalibrationDraw(this.uow, {
      projectId,
      mode: 'first',
      seed: () => this.ids.calibrationSeed(),
      now: this.clock.now(),
      restrictedToFreeWindow: entitlement.state !== 'unlimited',
    });
    if (result !== null) this.logger.log({ projectId, drawn: result.drawn }, 'calibration drawn');
  }

  /**
   * `enrichment.trim_excess` (model §4.2, fiche 25, T03.14, T03.15, T25.7–T25.9,
   * T25.14, T26.11):
   * - live check against `check.gitaudience.com` before starting and before every
   *   subsequent 1,000-row slice; stops immediately (`incomplete`) without deleting
   *   anything if state is `unlimited` or `unknown`;
   * - slice 0 resets `excluded_people.counted = false` (preserving rows and
   *   `window_starred_at`), completing immediately if `used <= 500`;
   * - trims excess processed people outside top 500 by `(first_starred_at DESC,
   *   github_id DESC)` in slices of `sliceSize` (1,000), idempotent on replay.
   */
  async trimExcess(job: Job<JobData<'enrichment.trim_excess'>>, sliceSize: number = TRIM_EXCESS_SLICE): Promise<void> {
    const { project_id: projectId, run_id: runId, actor } = job.data;

    const project = await readProjectById(this.db, projectId);
    if (project === null) return;
    const run = await readTrimRun(this.db, projectId, runId);
    if (run === null || run.status !== 'running') return;

    // Live strict entitlement check before deleting anything (T26.11).
    const initialCheck = await this.entitlement.evaluateLiveForTrim(projectId);
    if (initialCheck === null) return;
    if (initialCheck.state !== 'free') {
      const stopped = initialCheck.state === 'unknown' ? 'check_unavailable' : 'entitlement_changed';
      await this.uow.run(({ tx }) => closeRun(tx, runId, 'incomplete', this.clock.now(), { stopped }));
      this.logger.warn({ projectId, runId, stopped }, 'trim excess aborted before start');
      return;
    }

    // Slice 0: clear `excluded_people.counted = false` under `projects FOR SHARE -> project_quota` (T25.14).
    const slice0Outcome = await this.uow.run(async ({ tx }) => {
      const shared = await shareProject(tx, projectId, 'share');
      if (shared === null) return 'project_gone' as const;
      await lockProjectQuota(tx, projectId);
      const recheck = this.entitlement.recheckCachedFreeForTrim(project);
      if (!recheck.ok) {
        await closeRun(tx, runId, 'incomplete', this.clock.now(), { stopped: recheck.reason });
        return 'stopped' as const;
      }
      await resetExcludedCounted(tx, projectId);
      const usedAfterExcluded = await countProcessedCapped(tx, projectId, FREE_TIER_LIMIT + 1);
      if (usedAfterExcluded <= FREE_TIER_LIMIT) {
        await closeRun(tx, runId, 'complete', this.clock.now());
        return 'done' as const;
      }
      return 'continue' as const;
    });
    if (slice0Outcome !== 'continue') return;

    let totalTrimmed = 0;
    let sliceIndex = 0;
    for (;;) {
      const candidateIds = await readExcessProcessedPeopleIds(this.db, projectId, FREE_TIER_LIMIT, sliceSize);
      if (candidateIds.length === 0) {
        await this.uow.run(({ tx }) => closeRun(tx, runId, 'complete', this.clock.now()));
        this.logger.log({ projectId, runId, totalTrimmed }, 'trim excess complete');
        return;
      }

      if (sliceIndex > 0) {
        const live = await this.entitlement.evaluateLiveForTrim(projectId);
        if (live === null) return;
        if (live.state !== 'free') {
          const stopped = live.state === 'unknown' ? 'check_unavailable' : 'entitlement_changed';
          await this.uow.run(({ tx }) => closeRun(tx, runId, 'incomplete', this.clock.now(), { stopped }));
          this.logger.warn({ projectId, runId, totalTrimmed, stopped }, 'trim excess stopped between slices');
          return;
        }
      }

      const freshProject = await readProjectById(this.db, projectId);
      if (freshProject === null) return;

      const outcome = await this.uow.run(async ({ tx, jobs }) => {
        const result = await trimExcessSlice(tx, jobs, {
          projectId,
          candidateIds,
          actor,
          keep: FREE_TIER_LIMIT,
          now: this.clock.now(),
          recheckFree: () => this.entitlement.recheckCachedFreeForTrim(freshProject),
        });
        if (result.outcome === 'project_gone') return result;
        if (result.outcome === 'stopped') {
          await closeRun(tx, runId, 'incomplete', this.clock.now(), { stopped: result.reason });
          return result;
        }
        if (result.outcome === 'done') {
          await closeRun(tx, runId, 'complete', this.clock.now());
          return result;
        }
        if (result.trimmed > 0) {
          await advanceRun(tx, runId, result.trimmed, 0);
        }
        return result;
      });

      totalTrimmed += outcome.trimmed;
      if (outcome.outcome !== 'trimmed') return;
      sliceIndex += 1;
    }
  }

  async purge(_job: Job<JobData<'enrichment.purge_dossiers'>>): Promise<void> {
    const deleted = await this.purgeDossiers(PURGE_DOSSIERS_SLICE);
    this.logger.log({ deleted }, 'lock dossiers purged');
  }

  /**
   * Every slice until one is short, `SKIP LOCKED` (a dossier another
   * transaction holds does not stop the purge); then the passes that wait
   * for the rows skipped, until a short one (revue de l'étape 4: nothing
   * eligible is left until the next day). The number of dossiers deleted.
   */
  async purgeDossiers(slice: number): Promise<number> {
    const now = this.clock.now();
    let total = 0;
    for (const skipLocked of [true, false]) {
      for (;;) {
        const deleted = await this.uow.run(({ tx }) =>
          purgeLockDossiers(
            tx,
            { limit: slice, afterMinutes: enrichmentRules.dossierPurgeAfterMinutes, skipLocked },
            now,
          ),
        );
        total += deleted;
        if (deleted < slice) break;
      }
    }
    return total;
  }
}

/** The job part of EnrichmentModule (fiche 01), worker only. */
@Module({ imports: [ProjectsCoreModule], providers: [EnrichmentJobs] })
export class EnrichmentJobsModule {}
