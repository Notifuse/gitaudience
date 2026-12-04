import type { Executor } from '@gitaudience/db';
import { readSeedGuard } from '@gitaudience/db/fixtures/read';
import { runDemoReset, type SeedResult } from '@gitaudience/fixtures';
import type { DemoWorkerEnv } from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB, ENV } from '../infra/tokens.js';

/** Truncates `date` to 00:00:00.000 UTC of its day (fiche 23: demo `now` = current UTC day). */
export function utcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

export interface DemoResetRunOptions {
  seed?: number;
  now?: Date;
  people?: number;
  beforeCommit?: () => Promise<void>;
}

/**
 * Worker-side handler and schedule of demo mode (`DEMO_MODE=true`, fiche 23):
 * registers ONLY `demo.reset`, schedules it on `DEMO_RESET_CRON` (UTC), and
 * enqueues an initial `demo.reset` on start-up when the database is empty.
 *
 * Imports no `write.ts` of `packages/db` (`writeOwnership.demo = []`): all
 * writes go through `runDemoReset` of `@gitaudience/fixtures`.
 */
@Injectable()
export class DemoJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('Demo');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Pick<DemoWorkerEnv, 'DEMO_SEED' | 'DEMO_RESET_CRON'>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('demo.reset', async () => {
      await this.reset();
    });
    await this.worker.schedule('demo.reset', this.env.DEMO_RESET_CRON, {}, { tz: 'UTC', singletonKey: 'demo.reset' });
    const guard = await readSeedGuard(this.db);
    if (guard.fixture === null && guard.nonEmptyTables.length === 0 && !guard.githubApp) {
      await this.uow.run(async ({ jobs }) => {
        await jobs.send('demo.reset', {});
      });
      this.logger.log({ seed: this.env.DEMO_SEED }, 'empty demo database: initial demo.reset enqueued');
    }
  }

  /** Executes `demo.reset`: single-transaction wipe, generate, checkInvariants, mark, commit, then CONCURRENTLY refresh. */
  async reset(options: DemoResetRunOptions = {}): Promise<SeedResult> {
    const seed = options.seed ?? this.env.DEMO_SEED;
    const now = options.now ?? utcDayStart(this.clock.now());
    this.logger.log({ seed, now: now.toISOString() }, 'demo.reset started');
    const result = await runDemoReset(this.db, {
      seed,
      now,
      ...(options.people === undefined ? {} : { people: options.people }),
      ...(options.beforeCommit === undefined ? {} : { beforeCommit: options.beforeCommit }),
    });
    this.logger.log({ seed, now: now.toISOString(), people: result.world.personCount }, 'demo.reset finished');
    return result;
  }
}
