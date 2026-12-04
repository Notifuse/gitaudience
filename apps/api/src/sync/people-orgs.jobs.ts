import type { Executor } from '@gitaudience/db';
import { readProjectById } from '@gitaudience/db/projects/read';
import {
  type OrgsTarget,
  readOrgsTargets,
  readOwnProjectIdsWithReadyApp,
  readStarredBudget,
} from '@gitaudience/db/sync/read';
import { type PersonOrgs, writePeopleOrgs } from '@gitaudience/db/sync/write';
import { type JobData, projectOrgsSingletonKey, restBudgetExhausted, syncRules } from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import { GithubAppAccess } from '../github-client/app-access.js';
import { GithubClient, type RateLimit } from '../github-client/github-client.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { GithubBudget } from './budget.js';

/** Why a run of `people.orgs` stopped before the end of the people to read (logged, never an error). */
type StopReason = 'refused' | 'reserve' | 'server_errors' | 'time' | 'cancelled';

/**
 * `people.orgs` (fiche 12, model §3, #101), run by the worker only: the
 * public organisations of the stargazers of one project, read by REST on the
 * project's owner App and sharing the installation's REST budget with
 * `sync.starred_lot` (T03.3).
 */
@Injectable()
export class PeopleOrgsJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('PeopleOrgs');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(GithubClient) private readonly client: GithubClient,
    @Inject(GithubAppAccess) private readonly access: GithubAppAccess,
    @Inject(GithubBudget) private readonly budget: GithubBudget,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('people.orgs', (job) => this.run(job));
    await this.worker.schedule(
      'people.orgs',
      syncRules.orgsCron,
      {},
      { tz: 'UTC', singletonKey: projectOrgsSingletonKey() },
    );
  }

  async run(job: Job<JobData<'people.orgs'>>): Promise<void> {
    const projectId = job.data.project_id;
    if (projectId === undefined) {
      const ids = await readOwnProjectIdsWithReadyApp(this.db);
      await this.uow.run(async ({ jobs }) => {
        for (const id of ids) {
          await jobs.send('people.orgs', { project_id: id }, { singletonKey: projectOrgsSingletonKey(id) });
        }
      });
      this.logger.log({ projects: ids.length }, 'organisations fan-out planned');
      return;
    }
    const project = await readProjectById(this.db, projectId);
    if (project === null) {
      this.logger.log({ projectId }, 'organisations skipped: project no longer exists');
      return;
    }
    const started = this.clock.now().getTime();
    let access = await this.access.projectMetadataToken(project);
    if (access === null) {
      this.logger.log({ projectId }, 'organisations not read: no ready App or usable installation');
      return;
    }
    const { pointsPerHour } = await readStarredBudget(this.db);
    const hitRestLimit = (remaining: number | null, limit: number | null): boolean =>
      remaining !== null &&
      restBudgetExhausted({ remaining, limit }, { reserve: syncRules.orgsRestReserve, hourlyCap: pointsPerHour });
    const cachedRest = this.budget.currentRest(access.installationId, this.clock.now());
    if (cachedRest !== null && hitRestLimit(cachedRest.remaining, cachedRest.limit ?? null)) {
      this.logger.log({ projectId, read: 0, stop: 'reserve' }, 'organisations paused by shared REST reserve');
      return;
    }
    const skipped: number[] = [];
    let serverErrors = 0;
    let renewed = false;
    let read = 0;
    let stop: StopReason | null = null;

    while (stop === null) {
      const targets = await readOrgsTargets(this.db, projectId, this.clock.now(), syncRules.orgsLot, skipped);
      if (targets.length === 0) break;
      const lot: PersonOrgs[] = [];
      for (const target of targets) {
        if (job.signal?.aborted === true) {
          stop = 'cancelled';
          break;
        }
        if (this.clock.now().getTime() - started >= syncRules.orgsMaxRunMs) {
          stop = 'time';
          break;
        }
        const cached = this.budget.currentRest(access.installationId, this.clock.now());
        if (cached !== null && hitRestLimit(cached.remaining, cached.limit ?? null)) {
          stop = 'reserve';
          break;
        }
        const outcome = await this.readOne(access.token, target);
        if (outcome.kind !== 'error') this.budget.observeRest(access.installationId, outcome.rateLimit);
        if (outcome.kind === 'refused' && outcome.status === 401 && !renewed) {
          renewed = true;
          const fresh = await this.access.projectMetadataToken(project);
          if (fresh === null) {
            stop = 'refused';
            break;
          }
          access = fresh;
          const again = await this.readOne(access.token, target);
          if (again.kind !== 'error') this.budget.observeRest(access.installationId, again.rateLimit);
          if (again.kind === 'refused' || again.kind === 'error') {
            stop = 'refused';
            break;
          }
          lot.push({ personId: target.id, orgs: again.orgs });
          serverErrors = 0;
          if (hitRestLimit(again.remaining, again.limit)) stop = 'reserve';
          if (stop !== null) break;
          continue;
        }
        if (outcome.kind === 'refused') {
          stop = 'refused';
          break;
        }
        if (outcome.kind === 'error') {
          skipped.push(target.id);
          serverErrors += 1;
          if (serverErrors >= syncRules.orgsMaxServerErrors) {
            stop = 'server_errors';
            break;
          }
          continue;
        }
        serverErrors = 0;
        lot.push({ personId: target.id, orgs: outcome.orgs });
        if (hitRestLimit(outcome.remaining, outcome.limit)) {
          stop = 'reserve';
          break;
        }
      }
      if (lot.length > 0) {
        const now = this.clock.now();
        await this.uow.run(({ tx }) => writePeopleOrgs(tx, projectId, lot, now));
        read += lot.length;
      }
    }
    this.logger.log({ projectId, read, stop: stop ?? 'done' }, 'organisations read');
  }

  /** One person: its organisations (empty for a gone account), a refusal, or an error to skip it. */
  private async readOne(
    token: string,
    target: OrgsTarget,
  ): Promise<
    | { kind: 'orgs'; orgs: string[]; remaining: number | null; limit: number | null; rateLimit: RateLimit | null }
    | { kind: 'refused'; status: number; rateLimit: RateLimit | null }
    | { kind: 'error' }
  > {
    try {
      const answer = await this.client.userOrgs(token, target.login);
      if (answer.kind === 'refused') return { kind: 'refused', status: answer.status, rateLimit: answer.rateLimit };
      if (answer.kind === 'not_found') {
        return {
          kind: 'orgs',
          orgs: [],
          remaining: answer.remaining,
          limit: answer.limit,
          rateLimit: answer.rateLimit,
        };
      }
      return {
        kind: 'orgs',
        orgs: answer.logins,
        remaining: answer.remaining,
        limit: answer.limit,
        rateLimit: answer.rateLimit,
      };
    } catch (error) {
      this.logger.warn(
        { personId: target.id, error: error instanceof Error ? error.message : 'unknown' },
        'organisations not read for a person',
      );
      return { kind: 'error' };
    }
  }
}
