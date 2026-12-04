import type { Executor } from '@gitaudience/db';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { readBulkSlice, readRequalifySettings, readRequalifySlice } from '@gitaudience/db/people/read';
import { addPersonLabels } from '@gitaudience/db/people/write';
import { advanceRun, closeRun, lockBulkRun } from '@gitaudience/db/runs/write';
import type { JobData } from '@gitaudience/shared';
import { Inject, Injectable, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork, type UnitScope } from '../infra/db/unit-of-work.js';
import { ID_GENERATOR, type IdGenerator } from '../infra/ids.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK } from '../infra/tokens.js';
import { applyOrSkipMissing, BULK_SLICE, markSuspect, relaunchOne } from './people.service.js';

type BulkData = JobData<'people.bulk'>;
type SliceOutcome = 'more' | 'done';

@Injectable()
export class PeopleBulkJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('People');

  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('people.bulk', (job) => this.bulk(job));
  }

  async bulk(job: Job<BulkData>): Promise<void> {
    const { run_id: runId, action, project_id: projectId } = job.data;
    for (;;) {
      const outcome = await this.uow.run((scope) => this.slice(scope, job.data));
      if (outcome === 'done') break;
    }
    this.logger.log({ projectId, runId, action }, 'people.bulk finished');
  }

  private async slice({ tx, jobs }: UnitScope, data: BulkData): Promise<SliceOutcome> {
    const run = await lockBulkRun(tx, data.run_id);
    if (run === null || !run.running) return 'done';
    const projectId = run.projectId;
    const now = this.clock.now();
    const stop = async (reason: string): Promise<SliceOutcome> => {
      await closeRun(tx, data.run_id, 'incomplete', now, { stopped: reason });
      return 'done';
    };
    let ids: number[];
    if (data.action === 'requalify') {
      const settings = await readRequalifySettings(tx, projectId);
      if (settings.configVersion !== data.config_version || settings.profilesRevision !== data.profiles_revision) {
        return stop('outdated');
      }
      const { activeProfiles } = settings;
      const publishedVersion = settings.configVersion ?? 0;
      const selection = data.person_ids;
      ids =
        selection === undefined
          ? await readRequalifySlice(tx, projectId, { publishedVersion, activeProfiles }, run.cursor, BULK_SLICE)
          : [...selection]
              .sort((a, b) => a - b)
              .filter((id) => id > run.cursor)
              .slice(0, BULK_SLICE);
      for (const personId of ids) {
        await applyOrSkipMissing(async () => {
          await applyPersonEvent(tx, jobs, {
            projectId,
            personId,
            event: { type: 'requalified', publishedVersion: settings.configVersion, activeProfiles },
            now,
          });
        });
      }
    } else {
      if (data.where === undefined) throw new Error(`people.bulk ${data.action} without its condition`);
      ids = await readBulkSlice(tx, projectId, data.where, run.cursor, BULK_SLICE);
      await this.apply(tx, jobs, projectId, data, ids, now);
    }
    const last = ids.at(-1);
    if (last !== undefined) await advanceRun(tx, data.run_id, 1, 0, { cursor: last });
    if (ids.length < BULK_SLICE) {
      await closeRun(tx, data.run_id, 'complete', now);
      return 'done';
    }
    return 'more';
  }

  private async apply(
    tx: Executor,
    jobs: UnitScope['jobs'],
    projectId: number,
    data: BulkData,
    ids: readonly number[],
    now: Date,
  ): Promise<void> {
    if (ids.length === 0) return;
    if (data.action === 'label') {
      if (data.label === undefined) throw new Error('people.bulk label without a label');
      await addPersonLabels(tx, projectId, ids, data.label, this.ids.labelId());
      return;
    }
    const actor = data.actor;
    if (actor === undefined) throw new Error(`people.bulk ${data.action} without an actor`);
    for (const personId of ids) {
      await applyOrSkipMissing(() =>
        data.action === 'relaunch'
          ? relaunchOne(tx, jobs, projectId, personId, actor, now)
          : markSuspect(tx, jobs, projectId, personId, actor, now),
      );
    }
  }
}

@Module({ providers: [PeopleBulkJobs] })
export class PeopleJobsModule {}
