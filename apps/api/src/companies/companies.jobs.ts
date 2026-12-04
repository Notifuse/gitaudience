import { recomputeCompanies } from '@gitaudience/db/companies/write';
import type { JobData } from '@gitaudience/shared';
import { Inject, Injectable, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK } from '../infra/tokens.js';

/**
 * `companies.recompute` (fiche 03, fiche 17, model §4.6), the job part of
 * CompaniesModule, loaded by the worker: the full recomputation of
 * `companies` in one transaction (`recomputeCompanies`), facts of the
 * companies and scores by target profile included (v16). Sent without data
 * by `applyPersonEvent`, by `config/write.ts` at each publication of a
 * target profile and by `recomputeEmployerKeys`; ten sends in a row make
 * one job, run 30 s after the first (T03.7); a send while it runs queues
 * the next one (`stately`): a write committed during a recomputation is
 * caught up by the job it sent (T17.6, T03.11). Replayed, it leaves the
 * same table.
 */
@Injectable()
export class CompaniesJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('Companies');

  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('companies.recompute', (job) => this.recompute(job));
  }

  async recompute(job: Job<JobData<'companies.recompute'>>): Promise<void> {
    const projectId = job.data.project_id;
    const result = await this.uow.run(({ tx }) => recomputeCompanies(tx, projectId, this.clock.now()));
    this.logger.log({ projectId, ...result }, 'companies recomputed');
  }
}

/** The job part of CompaniesModule (fiche 01: `companies.recompute` in CompaniesModule), worker only. */
@Module({ providers: [CompaniesJobs] })
export class CompaniesJobsModule {}
