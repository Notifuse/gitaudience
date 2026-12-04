import type { Executor } from '@gitaudience/db';
import { readProjectById } from '@gitaudience/db/projects/read';
import {
  type ReposTarget,
  readOwnerStargazerCounts,
  readOwnProjectIdsWithReadyApp,
  readReposTargets,
  readStarredBudget,
} from '@gitaudience/db/sync/read';
import { type PersonRepos, writePeopleRepos } from '@gitaudience/db/sync/write';
import {
  type GithubRepoSummary,
  type JobData,
  ownRepoReserve,
  projectReposSingletonKey,
  reposGraphqlBudgetExhausted,
  selectOwnRepos,
  syncRules,
} from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import { GithubAppAccess } from '../github-client/app-access.js';
import { GithubClient, type RateLimit } from '../github-client/github-client.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { GithubBudget } from './budget.js';

/** Why a run of `people.repos` stopped before the end of the people to read (logged, never an error). */
type StopReason = 'refused' | 'reserve' | 'server_errors' | 'time' | 'cancelled' | 'project_gone';

/** One person read: its repositories, another account behind the login, a refusal, or an error to skip it. */
type Outcome =
  | { kind: 'repos'; repos: GithubRepoSummary[]; rateLimit: RateLimit | null }
  | { kind: 'other_owner'; rateLimit: RateLimit | null }
  | {
      kind: 'refused';
      reason: 'unauthorized' | 'quota';
      exhausted: boolean;
      resetAt: Date | null;
      rateLimit: RateLimit | null;
    }
  | { kind: 'error' };

/** How long a `RATE_LIMITED` answer without any rate limit nor reset marks the GraphQL quota spent (#148, R3). */
const SPENT_WITHOUT_RESET_MS = 60 * 60 * 1000;

/**
 * `people.repos` (fiche 12, model §3, #144, #148), run by the worker only:
 * the public repositories the stargazers of one project own, read by one
 * GraphQL query per person on the project's owner App, on the GraphQL quota
 * of its installation, which `sync.own_repo` shares (T03.3): it stops at
 * `500 + ownRepoReserve` points left (the projects of the installation) or
 * at `max(1, floor(0.8 × github_points_per_hour))` points used in the hour.
 * Each lot is written in one transaction, `people` locked by `id ASC`; the
 * project is checked at the start and before each lot (T03.15).
 */
@Injectable()
export class PeopleReposJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('PeopleRepos');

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
    await this.worker.work('people.repos', (job) => this.run(job));
    await this.worker.schedule(
      'people.repos',
      syncRules.reposCron,
      {},
      { tz: 'UTC', singletonKey: projectReposSingletonKey() },
    );
  }

  async run(job: Job<JobData<'people.repos'>>): Promise<void> {
    const projectId = job.data.project_id;
    if (projectId === undefined) {
      const ids = await readOwnProjectIdsWithReadyApp(this.db);
      await this.uow.run(async ({ jobs }) => {
        for (const id of ids) {
          await jobs.send('people.repos', { project_id: id }, { singletonKey: projectReposSingletonKey(id) });
        }
      });
      this.logger.log({ projects: ids.length }, 'repositories fan-out planned');
      return;
    }
    const project = await readProjectById(this.db, projectId);
    if (project === null) {
      this.logger.log({ projectId }, 'repositories skipped: project no longer exists');
      return;
    }
    const started = this.clock.now().getTime();
    let access = await this.access.projectMetadataToken(project);
    if (access === null) {
      this.logger.log({ projectId }, 'repositories not read: no ready App or usable installation');
      return;
    }
    const { pointsPerHour } = await readStarredBudget(this.db);
    const reserve =
      syncRules.reposGraphqlReserve +
      ownRepoReserve(await readOwnerStargazerCounts(this.db, project.repoOwnerGithubId));
    const hitLimit = (rate: RateLimit | null): boolean =>
      rate !== null && reposGraphqlBudgetExhausted(rate, { reserve, pointsPerHour });
    const installationId = access.installationId;
    /** The rate limit of an answer, or, for `RATE_LIMITED` without any, the quota marked spent until its reset (R3). */
    const observe = (outcome: Outcome): void => {
      if (outcome.kind === 'error') return;
      if (outcome.rateLimit !== null) {
        this.budget.observeGraphql(installationId, outcome.rateLimit);
      } else if (outcome.kind === 'refused' && outcome.exhausted) {
        const now = this.clock.now();
        this.budget.observeGraphql(installationId, {
          cost: 1,
          remaining: 0,
          resetAt: outcome.resetAt ?? new Date(now.getTime() + SPENT_WITHOUT_RESET_MS),
          limit: null,
        });
      }
    };
    if (hitLimit(this.budget.currentGraphql(installationId, this.clock.now()))) {
      this.logger.log({ projectId, read: 0, stop: 'reserve' }, 'repositories paused by the GraphQL reserve');
      return;
    }
    const skipped: number[] = [];
    let serverErrors = 0;
    let renewed = false;
    let read = 0;
    let stop: StopReason | null = null;

    while (stop === null) {
      if ((await readProjectById(this.db, projectId)) === null) {
        stop = 'project_gone';
        break;
      }
      const targets = await readReposTargets(this.db, projectId, this.clock.now(), syncRules.reposLot, skipped);
      if (targets.length === 0) break;
      const lot: PersonRepos[] = [];
      for (const target of targets) {
        if (job.signal?.aborted === true) {
          stop = 'cancelled';
          break;
        }
        if (this.clock.now().getTime() - started >= syncRules.reposMaxRunMs) {
          stop = 'time';
          break;
        }
        if (hitLimit(this.budget.currentGraphql(installationId, this.clock.now()))) {
          stop = 'reserve';
          break;
        }
        let outcome = await this.readOne(access.token, target, job.signal);
        observe(outcome);
        if (outcome.kind === 'refused' && outcome.reason === 'unauthorized' && !renewed) {
          renewed = true;
          const fresh = await this.access.projectMetadataToken(project);
          if (fresh === null) {
            stop = 'refused';
            break;
          }
          access = fresh;
          outcome = await this.readOne(access.token, target, job.signal);
          observe(outcome);
          if (outcome.kind === 'error') {
            stop = 'refused';
            break;
          }
        }
        if (outcome.kind === 'refused') {
          stop = 'refused';
          break;
        }
        if (outcome.kind === 'error') {
          skipped.push(target.id);
          serverErrors += 1;
          if (serverErrors >= syncRules.reposMaxServerErrors) {
            stop = 'server_errors';
            break;
          }
          continue;
        }
        serverErrors = 0;
        if (outcome.kind === 'other_owner') {
          // The login belongs to another account now: nothing written, read again once the sync has the new login.
          skipped.push(target.id);
          continue;
        }
        lot.push({ personId: target.id, repos: outcome.repos });
        if (hitLimit(outcome.rateLimit)) {
          stop = 'reserve';
          break;
        }
      }
      if (lot.length > 0) {
        const now = this.clock.now();
        await this.uow.run(({ tx }) => writePeopleRepos(tx, projectId, lot, now));
        read += lot.length;
      }
    }
    this.logger.log({ projectId, read, stop: stop ?? 'done' }, 'repositories read');
  }

  /**
   * One person: its repositories (empty for a gone account), another owner (`user.databaseId` checked before the
   * selection, #148 R2: even an account without any repository), a refusal, or an error to skip it.
   */
  private async readOne(token: string, target: ReposTarget, signal: AbortSignal | undefined): Promise<Outcome> {
    try {
      const answer = await this.client.userRepos(token, target.login, signal);
      if (answer.kind === 'refused') return answer;
      if (answer.kind === 'not_found') return { kind: 'repos', repos: [], rateLimit: answer.rateLimit };
      if (answer.userDatabaseId !== target.githubId) return { kind: 'other_owner', rateLimit: answer.rateLimit };
      const repos = selectOwnRepos(answer.repos, { login: target.login, githubId: target.githubId });
      if (repos === null) return { kind: 'other_owner', rateLimit: answer.rateLimit };
      return { kind: 'repos', repos, rateLimit: answer.rateLimit };
    } catch (error) {
      this.logger.warn(
        { personId: target.id, error: error instanceof Error ? error.message : 'unknown' },
        'repositories not read for a person',
      );
      return { kind: 'error' };
    }
  }
}
