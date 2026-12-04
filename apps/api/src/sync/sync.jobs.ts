import type { Executor } from '@gitaudience/db';
import { raiseAlert } from '@gitaudience/db/alerts/write';
import { upsertRepoMetadata } from '@gitaudience/db/catalog/write';
import { installationOf, installationOfAccountId, readInstallations } from '@gitaudience/db/github/read';
import { readProjectById } from '@gitaudience/db/projects/read';
import { updateProjectRepoMeta } from '@gitaudience/db/projects/write';
import { advanceRun } from '@gitaudience/db/runs/write';
import { readOwnProjectIdsWithReadyApp, readStarredBudget } from '@gitaudience/db/sync/read';
import {
  failOwnRepoPass,
  finishOwnRepoPass,
  type Stargazer,
  startOwnRepoPass,
  writeOwnRepoLot,
} from '@gitaudience/db/sync/write';
import {
  type JobData,
  jobQueueOptions,
  type OwnRepoFailureReason,
  ownRepoRunDetailSchema,
  projectOwnRepoSingletonKey,
  syncRules,
} from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import { GithubAppAccess } from '../github-client/app-access.js';
import { GithubClient, isReadFailure, type QuotaWait, type RateLimit } from '../github-client/github-client.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { GithubBudget } from './budget.js';

const HOUR_MS = 60 * 60 * 1000;

function quotaReset(wait: QuotaWait | null, rate: RateLimit | null, now: Date): Date {
  if (wait?.retryAfterSeconds != null) return new Date(now.getTime() + wait.retryAfterSeconds * 1000);
  if (wait?.resetAt != null) return wait.resetAt;
  return rate?.resetAt ?? new Date(now.getTime() + HOUR_MS);
}

function graphqlBudgetExhausted(rate: RateLimit, pointsPerHour: number | null): boolean {
  if (rate.remaining < Math.max(1, rate.cost)) return true;
  if (pointsPerHour !== null && rate.limit != null && rate.limit - rate.remaining >= pointsPerHour) return true;
  return false;
}

/**
 * The jobs of SyncModule (fiche 12, v17), run by the worker only: the sync of
 * the stargazers of a project's repository (`sync.own_repo`) and its daily
 * fan-out planning. Tracks GraphQL quota per `installationId`, detects repo
 * privatization (`repo_private`), checks `databaseId` on every page, and
 * follows repo rename/transfer via `updateProjectRepoMeta`.
 */
@Injectable()
export class SyncJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('Sync');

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
    await this.worker.work('sync.own_repo', (job) => this.ownRepo(job), { localConcurrency: 2 });
    await this.worker.schedule(
      'sync.own_repo',
      syncRules.dailyCron,
      {},
      {
        tz: 'UTC',
        singletonKey: projectOwnRepoSingletonKey(),
      },
    );
  }

  async ownRepo(job: Job<JobData<'sync.own_repo'>>): Promise<void> {
    const projectId = job.data.project_id;
    if (projectId === undefined) {
      await this.planDaily();
      return;
    }
    const project = await readProjectById(this.db, projectId);
    if (project === null) {
      this.logger.log({ projectId }, 'sync skipped: project no longer exists');
      return;
    }
    const app = await this.access.appCredentialsForOwner(project.repoOwnerGithubId);
    if (app === null) {
      this.logger.log({ projectId }, 'sync skipped: no ready App');
      return;
    }
    const installations = await readInstallations(this.db, app.githubAppId);
    const installation =
      installationOfAccountId(installations, project.repoOwnerGithubId) ??
      installationOf(installations, project.repoOwnerLogin);
    if (installation === null) {
      this.logger.log({ projectId }, 'sync skipped: no installation of the account of the repository');
      return;
    }
    const now = this.clock.now();
    const alertKey = String(installation.installationId);
    const appScope = { githubAppId: installation.githubAppId };
    if (installation.suspendedAt !== null) {
      await this.uow.run(({ tx, jobs }) =>
        raiseAlert(
          tx,
          jobs,
          {
            scope: appScope,
            kind: 'installation_suspended',
            key: alertKey,
            detail: { account: installation.accountLogin },
          },
          now,
        ),
      );
      this.logger.log({ projectId }, 'sync skipped: installation suspended');
      return;
    }
    if (installation.repositorySelection !== 'selected') {
      await this.uow.run(({ tx, jobs }) =>
        raiseAlert(
          tx,
          jobs,
          {
            scope: appScope,
            kind: 'installation_not_selected',
            key: alertKey,
            detail: { account: installation.accountLogin },
          },
          now,
        ),
      );
      this.logger.log({ projectId }, 'sync skipped: installation not on « Only select repositories »');
      return;
    }

    const expectedPages =
      project.stargazerCountApi === null
        ? null
        : Math.max(1, Math.ceil(project.stargazerCountApi / syncRules.pageSize));
    const run = await this.uow.run(({ tx }) => startOwnRepoPass(tx, { projectId, expectedPages }, now));
    if (run === null) return;
    const quotaWaits = job.data.quota_waits ?? 0;
    const { pointsPerHour } = await readStarredBudget(this.db);
    const cachedRate = this.budget.currentGraphql(installation.installationId, now);
    if (cachedRate !== null && graphqlBudgetExhausted(cachedRate, pointsPerHour)) {
      await this.waitForQuota(run.id, projectId, quotaWaits, cachedRate.resetAt, 0);
      return;
    }

    let excludedSeen = 0;
    let lotsWritten = 0;
    let totalCount = 0;
    let currentFullName = project.repoFullName;
    let currentOwnerLogin = project.repoOwnerLogin;
    let currentOwnerId = project.repoOwnerGithubId;
    let currentPublicCount = project.stargazerCountApi;
    const aborted = () => job.signal.aborted;
    const fail = async (
      reason: OwnRepoFailureReason,
      inaccessible: boolean,
      alert?: 'repo_inaccessible' | 'repo_private',
    ): Promise<boolean> =>
      this.uow.run(({ tx, jobs }) =>
        failOwnRepoPass(
          tx,
          jobs,
          {
            runId: run.id,
            projectId,
            reason,
            excludedSeen,
            inaccessible,
            ...(alert === undefined ? {} : { alert }),
          },
          this.clock.now(),
        ),
      );

    try {
      const first = await this.access.stargazersToken(app.jwt, installation, currentFullName);
      if (first === null) {
        await fail('not_granted', true);
        this.logger.warn({ projectId }, 'sync failed: the repository is no longer granted to the installation');
        return;
      }
      let access: { token: string; repositories: string[] } = first;
      let tokenAt = this.clock.now();
      let cursor: string | null = null;
      let buffer: Stargazer[] = [];
      let pages = 0;
      let lotPages = 0;
      let lotCost = 0;
      let rate: RateLimit | null = null;
      for (;;) {
        if (aborted()) return;
        if (this.clock.now().getTime() - tokenAt.getTime() > syncRules.tokenRenewalMs) {
          const credentials = await this.access.appCredentialsById(app.githubAppId);
          const renewed: { token: string; repositories: string[] } | null =
            credentials === null
              ? null
              : await this.access.stargazersToken(credentials.jwt, installation, currentFullName);
          if (renewed === null) throw new Error('the installation token could not be asked again');
          access = renewed;
          tokenAt = this.clock.now();
        }
        const page = await this.client.stargazersPage(access.token, currentFullName, cursor);
        if (aborted()) return;
        if (page.kind === 'not_found') {
          await fail('not_found', true);
          this.logger.warn({ projectId }, 'sync failed: repository not found');
          return;
        }
        if (page.kind === 'rate_limited') {
          await this.waitForQuota(
            run.id,
            projectId,
            quotaWaits,
            quotaReset(page.wait, rate, this.clock.now()),
            excludedSeen,
          );
          return;
        }
        rate = page.rateLimit;
        this.budget.observeGraphql(installation.installationId, rate);
        if (page.databaseId !== project.repoGithubId) {
          await fail('not_found', true);
          this.logger.warn({ projectId }, 'sync failed: repository databaseId mismatch');
          return;
        }
        if (page.isPrivate) {
          await fail('repo_private', false, 'repo_private');
          this.logger.warn({ projectId }, 'sync failed: repository became private');
          return;
        }
        if (
          page.nameWithOwner !== currentFullName ||
          page.ownerLogin !== currentOwnerLogin ||
          page.ownerId !== currentOwnerId
        ) {
          const renamedAt = this.clock.now();
          await this.uow.run(async ({ tx }) => {
            await upsertRepoMetadata(
              tx,
              {
                githubId: page.databaseId,
                fullName: page.nameWithOwner,
                description: null,
                stargazerCount: page.stargazerCount,
                topics: [],
              },
              renamedAt,
            );
            await updateProjectRepoMeta(tx, projectId, {
              repoFullName: page.nameWithOwner,
              repoOwnerLogin: page.ownerLogin,
              repoOwnerGithubId: page.ownerId,
              stargazerCountApi: page.stargazerCount,
            });
          });
          currentFullName = page.nameWithOwner;
          currentOwnerLogin = page.ownerLogin;
          currentOwnerId = page.ownerId;
          currentPublicCount = page.stargazerCount;
        }
        totalCount = page.totalCount;
        pages += 1;
        lotPages += 1;
        lotCost += page.rateLimit?.cost ?? 1;
        buffer.push(...page.stargazers);
        const nextWouldWait = page.hasNextPage && rate !== null && graphqlBudgetExhausted(rate, pointsPerHour);
        if (lotPages === syncRules.pagesPerLot || !page.hasNextPage || nextWouldWait) {
          const stargazers = buffer;
          const lot = { pages: lotPages, cost: lotCost };
          const written = await this.uow.run(async ({ tx, jobs }) => {
            const result = await writeOwnRepoLot(
              tx,
              jobs,
              { runId: run.id, projectId, stargazers, pages: lot.pages, cost: lot.cost },
              this.clock.now(),
            );
            if (result.status === 'written') {
              excludedSeen += result.excluded;
              await advanceRun(tx, run.id, 0, 0, ownRepoRunDetailSchema.parse({ excluded_seen: excludedSeen }));
            }
            return result;
          });
          if (written.status === 'superseded') {
            this.logger.log({ projectId }, 'sync stopped: the pass was closed by another attempt');
            return;
          }
          if (written.status === 'gone') {
            await this.uow.run(({ tx, jobs }) =>
              failOwnRepoPass(
                tx,
                jobs,
                { runId: run.id, projectId, reason: 'gone', excludedSeen, inaccessible: false },
                this.clock.now(),
              ),
            );
            this.logger.log({ projectId }, 'sync ended: the project was deleted');
            return;
          }
          lotsWritten += 1;
          buffer = [];
          lotPages = 0;
          lotCost = 0;
        }
        if (!page.hasNextPage) break;
        cursor = page.endCursor;
        if (nextWouldWait && rate !== null) {
          await this.waitForQuota(run.id, projectId, quotaWaits, rate.resetAt, excludedSeen);
          return;
        }
      }
      if (aborted()) return;
      const end = await this.closePass(run.id, projectId, totalCount, currentPublicCount, excludedSeen, true);
      this.logger.log({ projectId, pages, status: end }, 'sync of the stargazers done');
    } catch (error) {
      if (aborted()) return;
      const message = error instanceof Error ? error.message : 'error';
      const lastAttempt = job.retryCount >= jobQueueOptions['sync.own_repo'].attempts - 1;
      if (lastAttempt && lotsWritten > 0 && isReadFailure(error)) {
        const end = await this.closePass(run.id, projectId, totalCount, currentPublicCount, excludedSeen, false);
        this.logger.warn({ projectId, error: message, status: end }, 'sync truncated after the last attempt');
        return;
      }
      if (!(await fail('error', false))) {
        this.logger.log({ projectId, error: message }, 'sync stopped: the pass was closed by another attempt');
        return;
      }
      this.logger.warn({ projectId, error: message }, 'sync failed');
      throw error;
    }
  }

  private async closePass(
    runId: number,
    projectId: number,
    totalCount: number,
    publicCount: number | null,
    excludedSeen: number,
    paginationComplete: boolean,
  ): Promise<string> {
    return this.uow.run(async ({ tx, jobs }) => {
      const result = await finishOwnRepoPass(
        tx,
        jobs,
        { runId, projectId, expected: totalCount, publicCount, excludedSeen, paginationComplete },
        this.clock.now(),
      );
      if (result.status === 'complete' || result.status === 'incomplete') {
        await jobs.send('github.repo_lookup', { kind: 'project', project_id: projectId });
      }
      return result.status;
    });
  }

  private async planDaily(): Promise<void> {
    const ids = await readOwnProjectIdsWithReadyApp(this.db);
    await this.uow.run(async ({ jobs }) => {
      for (const id of ids)
        await jobs.send('sync.own_repo', { project_id: id }, { singletonKey: projectOwnRepoSingletonKey(id) });
    });
    this.logger.log({ projects: ids.length }, 'daily sync planned');
  }

  private async waitForQuota(
    runId: number,
    projectId: number,
    quotaWaits: number,
    resetAt: Date,
    excludedSeen: number,
  ) {
    const now = this.clock.now();
    const again = quotaWaits < syncRules.maxQuotaWaits;
    await this.uow.run(async ({ tx, jobs }) => {
      const closed = await failOwnRepoPass(
        tx,
        jobs,
        { runId, projectId, reason: 'rate_limited', excludedSeen, inaccessible: false },
        now,
      );
      if (!closed || !again) return;
      await jobs.send(
        'sync.own_repo',
        { project_id: projectId, quota_waits: quotaWaits + 1 },
        { singletonKey: projectOwnRepoSingletonKey(projectId), startAfter: resetAt },
      );
    });
    this.logger.log({ projectId, quotaWaits, requeued: again }, 'sync paused for the GitHub quota');
  }
}
