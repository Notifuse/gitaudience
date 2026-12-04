import { purgeExpiredLogins } from '@gitaudience/db/auth/write';
import { authRules, type JobData } from '@gitaudience/shared';
import { Inject, Injectable, Logger, Module, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK } from '../infra/tokens.js';

/**
 * The job part of AuthModule (fiche 01, fiche 03, #83), the only one the
 * worker loads: `maintenance.purge`, without routes, guards or login signing services.
 */
@Injectable()
export class AuthMaintenance implements OnApplicationBootstrap {
  private readonly logger = new Logger('Auth');

  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JobWorker) private readonly worker: JobWorker,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('maintenance.purge', (job) => this.purge(job));
    await this.worker.schedule('maintenance.purge', authRules.purge.cron, {}, { tz: 'UTC' });
  }

  /**
   * Codes and links expired for more than 24 h, expired sessions, invitations
   * expired for more than 30 days, in one transaction (fiche 03). Run twice,
   * the second run deletes nothing (T10.12).
   */
  async purge(_job: Job<JobData<'maintenance.purge'>>): Promise<void> {
    const now = this.clock.now();
    const counts = await this.uow.run(({ tx }) => purgeExpiredLogins(tx, now, authRules.purge));
    this.logger.log(counts, 'logins purged');
  }
}

@Module({ providers: [AuthMaintenance] })
export class AuthMaintenanceModule {}
