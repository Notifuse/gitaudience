import type { Executor } from '@gitaudience/db';
import { refreshRepoCounts } from '@gitaudience/db/reports/write';
import { readFirstStarredPassRunning } from '@gitaudience/db/sync/read';
import { type JobData, starredRules } from '@gitaudience/shared';
import { Inject, Injectable, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB } from '../infra/tokens.js';

/**
 * `views.refresh_repo_counts` (fiche 03, model §2.4), the job part of
 * ReportsModule, loaded by the worker: `REFRESH MATERIALIZED VIEW
 * CONCURRENTLY audience_repo_counts`. Sent by the close of a pass of
 * starred lists; the hourly schedule refreshes only during the first pass
 * (fiche 13: the top of the repositories grows while the lists are read).
 */
@Injectable()
export class RepoCountsJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('Reports');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('views.refresh_repo_counts', (job) => this.refresh(job));
    await this.worker.schedule(
      'views.refresh_repo_counts',
      starredRules.hourlyRefreshCron,
      { hourly: true },
      { tz: 'UTC', key: 'hourly' },
    );
  }

  async refresh(job: Job<JobData<'views.refresh_repo_counts'>>): Promise<void> {
    if (job.data.hourly === true && !(await readFirstStarredPassRunning(this.db))) return;
    await this.uow.run(({ tx }) => refreshRepoCounts(tx, this.clock.now()));
    this.logger.log({ hourly: job.data.hourly === true }, 'audience_repo_counts refreshed');
  }
}

/** The job part of ReportsModule (fiche 01: `views.refresh_repo_counts` in ReportsModule), worker only. */
@Module({ providers: [RepoCountsJobs] })
export class ReportsJobsModule {}
