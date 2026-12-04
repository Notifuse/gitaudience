import { recomputeCompareStarSlice } from '@gitaudience/db/lifecycle/write';
import type { JobData } from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';

/**
 * `sync.compare_star_recompute` (model §2.6, §4.6, fiche 03, T03.10), in
 * the worker: sent by GithubModule when a repository is added, removed or
 * changes mode, and by `github.repo_lookup` when it sets or corrects
 * `repos.github_repo_id` (`singletonKey` `compare_star`). It computes again
 * `person_facts.last_compare_starred_at` of every person from the state,
 * by slices of 1 000 people sorted by id, one transaction each, through
 * `lifecycle`. No cursor is kept: a replay, or a retry after an
 * interruption between two slices, starts again from the first slice and
 * gives the same state.
 */
@Injectable()
export class CompareStarJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('CompareStar');

  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(JobWorker) private readonly worker: JobWorker,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('sync.compare_star_recompute', async (job) => {
      await this.recompute(job);
    });
  }

  async recompute(job: Job<JobData<'sync.compare_star_recompute'>>): Promise<{ slices: number; changed: number }> {
    const projectId = job.data.project_id;
    let afterId: number | null = 0;
    let slices = 0;
    let changed = 0;
    while (afterId !== null) {
      const from: number = afterId;
      const slice = await this.uow.run(({ tx }) => recomputeCompareStarSlice(tx, { projectId, afterId: from }));
      slices += 1;
      changed += slice.changed;
      afterId = slice.lastId;
    }
    this.logger.log({ projectId, slices, changed }, 'latest stars on the alternatives computed again');
    return { slices, changed };
  }
}
