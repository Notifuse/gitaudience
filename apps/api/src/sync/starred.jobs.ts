import type { Executor } from '@gitaudience/db';
import { readCompletedProjectIds, readProjectById } from '@gitaudience/db/projects/read';
import { advanceRun } from '@gitaudience/db/runs/write';
import {
  readStarredBudget,
  readStarredLot,
  readStarredLotPeople,
  type StarredListTarget,
  type StarredLotRow,
} from '@gitaudience/db/sync/read';
import {
  finishStarredLot,
  type ListedStar,
  markPersonGone,
  planStarredPass,
  writeHiddenList,
  writeStarredList,
  writeStarredReadError,
} from '@gitaudience/db/sync/write';
import {
  type JobData,
  jobQueueOptions,
  projectStarredPlanSingletonKey,
  restBudgetExhausted,
  starredHourlyCap,
  starredLotSingletonKey,
  starredPlanKindOf,
  starredPlanKinds,
  starredReadMode,
  starredRules,
  starredRunDetailSchema,
  syncRules,
} from '@gitaudience/shared';
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import type { Job } from 'pg-boss';
import { GithubAppAccess, type ProjectGithubRef } from '../github-client/app-access.js';
import { GithubClient, GithubError, type QuotaWait, type RateLimit } from '../github-client/github-client.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { GithubBudget } from './budget.js';

const HOUR_MS = 60 * 60 * 1000;
/** Time left to active starred lots to finish their in-flight request and requeue before pg-boss / DB pool close. */
const SHUTDOWN_DRAIN_MS = 8_000;

/** What the reading of one list gave (#114). */
type ListRead =
  | {
      kind: 'read';
      stars: ListedStar[];
      reachedCap: boolean;
      stoppedAtPoint: boolean;
      skipRemovals: boolean;
      emptyRawList: boolean;
    }
  | { kind: 'gone' }
  | { kind: 'hidden' }
  | { kind: 'wait'; resetAt: Date }
  | { kind: 'max_duration' }
  | { kind: 'shutdown' };

/** Mutable installation-token session scoped to a single `runLot` execution (#114). */
interface TokenSession {
  project: ProjectGithubRef;
  installationId: number;
  token: string;
  expiresAt: Date | null;
  obtainedAt: Date;
}

/**
 * The starred lists of the audience (fiche 13, model §3, #114), worker only:
 * `sync.starred_plan` (the pass and its lots, three schedules) and
 * `sync.starred_lot` (the lists of one lot, one transaction per person).
 * Reads `GET /user/{github_id}/starred` on the REST core quota (separate from
 * GraphQL's), with proactive token renewal and a single retry on 401.
 */
@Injectable()
export class StarredJobs implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger('Starred');
  private readonly shutdownController = new AbortController();
  private offWorkDone: Promise<void> = Promise.resolve();
  private readonly activeLots = new Set<Promise<void>>();

  private get shuttingDown(): boolean {
    return this.shutdownController.signal.aborted;
  }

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
    await this.worker.work('sync.starred_plan', (job) => this.plan(job));
    // Fiche 03: 4 lots at a time.
    await this.worker.work('sync.starred_lot', (job) => this.lot(job), { localConcurrency: 4 });
    // Model §3: `new` every day, `incremental` every month, `full` every quarter; one schedule per kind.
    for (const kind of starredPlanKinds) {
      await this.worker.schedule(
        'sync.starred_plan',
        starredRules.crons[kind],
        { kind },
        { tz: 'UTC', key: kind, singletonKey: projectStarredPlanSingletonKey(kind) },
      );
    }
  }

  /**
   * Graceful worker shutdown: stop claiming new `sync.starred_lot` jobs, abort
   * any in-flight GitHub request immediately so active lots requeue cleanly
   * without spending an attempt, and wait for them to finish before pg-boss
   * and the DB pool close.
   */
  async beforeApplicationShutdown(): Promise<void> {
    this.offWorkDone = this.worker.offWork('sync.starred_lot', { wait: false }).catch(() => undefined);
    this.shutdownController.abort();
    await this.offWorkDone;
    if (this.activeLots.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.activeLots]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, SHUTDOWN_DRAIN_MS);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * `sync.starred_plan` (fiche 13): the pass and its lots in one
   * transaction; nothing when a pass of the same kind is `running` (a plan
   * replayed or sent during a pass); a pass without lot closes at once.
   */
  async plan(job: Job<JobData<'sync.starred_plan'>>): Promise<void> {
    const projectId = job.data.project_id;
    if (projectId === undefined) {
      const ids = await readCompletedProjectIds(this.db);
      await this.uow.run(async ({ jobs }) => {
        for (const id of ids) {
          await jobs.send(
            'sync.starred_plan',
            { project_id: id, kind: job.data.kind },
            { singletonKey: projectStarredPlanSingletonKey(job.data.kind, id) },
          );
        }
      });
      this.logger.log({ kind: job.data.kind, projects: ids.length }, 'starred lists fan-out planned');
      return;
    }
    const now = this.clock.now();
    const result = await this.uow.run(({ tx, jobs }) =>
      planStarredPass(tx, jobs, { projectId, kind: job.data.kind }, now),
    );
    this.logger.log({ projectId, kind: job.data.kind, ...result }, 'starred lists planned');
  }

  /**
   * `sync.starred_lot` (fiche 13, #114): the lists of the people of the lot not
   * read yet in the pass, one transaction per person at the end of its
   * reading; a lot already finished, or of a pass no longer `running`, does
   * nothing (a replay). Before each person (`+32`) and each page (`+1`), the
   * installation's REST core quota is checked against the reserve (1,000) and
   * staggered hourly cap (`0.8 × github_points_per_hour`); below it, or on a
   * quota wait, the same job is re-queued at `resetAt` without consuming an
   * attempt.
   */
  async lot(job: Job<JobData<'sync.starred_lot'>>): Promise<void> {
    const task = this.runLot(job);
    this.activeLots.add(task);
    try {
      await task;
    } finally {
      this.activeLots.delete(task);
    }
  }

  private async runLot(job: Job<JobData<'sync.starred_lot'>>): Promise<void> {
    const lot = await readStarredLot(this.db, job.data.run_id, job.data.lot);
    if (lot === null || lot.runStatus !== 'running' || lot.finishedAt !== null) return;
    const project = await readProjectById(this.db, lot.projectId);
    if (project === null) return;
    const targets = await readStarredLotPeople(this.db, lot);
    const signal = AbortSignal.any([job.signal, this.shutdownController.signal]);
    const lotStartedAt = this.clock.now();
    const exceededMaxDuration = (): boolean =>
      this.clock.now().getTime() - lotStartedAt.getTime() >= starredRules.maxLotRunMs;
    let cost = 0;
    try {
      if (targets.length > 0) {
        if (this.shuttingDown && !job.signal.aborted) {
          await this.requeueOnShutdown(lot, cost, job.signal);
          return;
        }
        const access = await this.access.projectMetadataToken(project, { signal });
        if (access === null) {
          // #91 (4): without a ready App or a usable installation, nothing is read; the lot is finished, failed.
          await this.uow.run(({ tx, jobs }) =>
            finishStarredLot(tx, jobs, { runId: lot.runId, lot: lot.lot, failed: true, cost: 0 }, this.clock.now()),
          );
          this.logger.log(
            { runId: lot.runId, lot: lot.lot },
            'starred lot failed: no ready App or usable installation',
          );
          return;
        }
        const session: TokenSession = {
          project,
          installationId: access.installationId,
          token: access.token,
          expiresAt: access.expiresAt,
          obtainedAt: this.clock.now(),
        };
        const { reserve, pointsPerHour } = await readStarredBudget(this.db);
        const hourlyCap = starredHourlyCap(pointsPerHour);
        // In-memory per-lot systemic anomaly counter (#114): reset only on a normal non-anomalous read.
        let consecutiveSystemicAnomalies = 0;
        for (const target of targets) {
          if (job.signal.aborted) return;
          if (this.shuttingDown) {
            await this.requeueOnShutdown(lot, cost, job.signal);
            return;
          }
          if (exceededMaxDuration()) {
            await this.requeueOnMaxDuration(lot, cost, job.signal);
            return;
          }
          let read: ListRead;
          try {
            read = await this.readList(
              session,
              lot,
              target,
              { reserve, hourlyCap },
              (requests) => {
                cost += requests;
              },
              signal,
              exceededMaxDuration,
            );
          } catch (error) {
            if (!(error instanceof DurableReadError)) throw error;
            if (error.systemic) {
              consecutiveSystemicAnomalies += 1;
              this.logger.error(
                {
                  runId: lot.runId,
                  lot: lot.lot,
                  personId: target.personId,
                  case: error.reason,
                  consecutive: consecutiveSystemicAnomalies,
                },
                'starred list systemic anomaly detected',
              );
              if (consecutiveSystemicAnomalies >= starredRules.consecutiveAnomaliesLimit) {
                // 2nd consecutive person with a systemic anomaly: fail the lot transiently, nothing written for this person.
                throw error;
              }
            }
            // #92: a durable error of this person is written on its reading; the lot goes on.
            await this.writeReadError(lot, target, error);
            continue;
          }
          if (job.signal.aborted) return;
          if (read.kind === 'shutdown') {
            await this.requeueOnShutdown(lot, cost, job.signal);
            return;
          }
          if (read.kind === 'max_duration') {
            await this.requeueOnMaxDuration(lot, cost, job.signal);
            return;
          }
          if (read.kind === 'wait') {
            await this.waitForQuota(lot, read.resetAt, cost);
            return;
          }
          if (read.kind === 'read') consecutiveSystemicAnomalies = 0;
          await this.writeList(lot, target, read);
        }
      }
      await this.uow.run(({ tx, jobs }) =>
        finishStarredLot(tx, jobs, { runId: lot.runId, lot: lot.lot, failed: false, cost }, this.clock.now()),
      );
    } catch (error) {
      if (job.signal.aborted) return;
      if (this.shuttingDown) {
        await this.requeueOnShutdown(lot, cost, job.signal);
        return;
      }
      if (exceededMaxDuration()) {
        await this.requeueOnMaxDuration(lot, cost, job.signal);
        return;
      }
      const message = error instanceof Error ? error.message : 'error';
      if (job.retryCount >= jobQueueOptions['sync.starred_lot'].attempts - 1) {
        // Model §3: the last attempt records the lot finished, failed; the pass closes `incomplete`.
        await this.uow.run(({ tx, jobs }) =>
          finishStarredLot(tx, jobs, { runId: lot.runId, lot: lot.lot, failed: true, cost }, this.clock.now()),
        );
        this.logger.warn({ runId: lot.runId, lot: lot.lot, error: message }, 'starred lot failed at its last attempt');
        return;
      }
      // The requests of this attempt count in the pass (revue L7), before the retry of pg-boss.
      if (cost > 0) await this.uow.run(({ tx }) => advanceRun(tx, lot.runId, 0, cost));
      this.logger.warn({ runId: lot.runId, lot: lot.lot, error: message }, 'starred lot failed');
      throw error;
    }
  }

  private tokenNeedsRenewal(session: TokenSession, now: Date): boolean {
    if (session.expiresAt !== null) {
      return now.getTime() >= session.expiresAt.getTime() - starredRules.tokenRenewBeforeExpiryMs;
    }
    return now.getTime() - session.obtainedAt.getTime() > syncRules.tokenRenewalMs;
  }

  private async renewToken(session: TokenSession, signal: AbortSignal): Promise<void> {
    const renewed = await this.access.projectMetadataToken(session.project, { signal });
    if (renewed === null) throw new Error('the installation token could not be asked again');
    session.installationId = renewed.installationId;
    session.token = renewed.token;
    session.expiresAt = renewed.expiresAt;
    session.obtainedAt = this.clock.now();
  }

  /**
   * Executes one REST call with proactive token renewal (5 min before `expires_at`,
   * fallback 50 min), a single retry on HTTP 401, and `logger.error` on 403 non-quota (#114).
   */
  private async callRestWithAuth<T extends { kind: string; rateLimit: RateLimit | null }>(
    session: TokenSession,
    lot: StarredLotRow,
    target: StarredListTarget,
    spend: (requests: number) => void,
    signal: AbortSignal,
    exceededMaxDuration: () => boolean,
    run: (token: string) => Promise<T>,
  ): Promise<
    { kind: 'shutdown' } | { kind: 'max_duration' } | { kind: 'ok'; result: Exclude<T, { kind: 'unauthorized' }> }
  > {
    if (this.tokenNeedsRenewal(session, this.clock.now())) {
      await this.renewToken(session, signal);
      if (this.shuttingDown) return { kind: 'shutdown' };
      if (exceededMaxDuration()) return { kind: 'max_duration' };
    }
    const invoke = async (): Promise<T> => {
      try {
        return await run(session.token);
      } catch (error) {
        if (error instanceof GithubError && error.status === 403 && error.quota === null) {
          this.logger.error(
            { runId: lot.runId, lot: lot.lot, personId: target.personId, operation: error.operation },
            'starred REST request forbidden without quota headers',
          );
        }
        throw error;
      }
    };
    let result = await invoke();
    this.budget.observeRest(session.installationId, result.rateLimit);
    spend(1);
    if (this.shuttingDown) return { kind: 'shutdown' };
    if (exceededMaxDuration()) return { kind: 'max_duration' };
    if (result.kind === 'unauthorized') {
      await this.renewToken(session, signal);
      if (this.shuttingDown) return { kind: 'shutdown' };
      if (exceededMaxDuration()) return { kind: 'max_duration' };
      result = await invoke();
      this.budget.observeRest(session.installationId, result.rateLimit);
      spend(1);
      if (this.shuttingDown) return { kind: 'shutdown' };
      if (exceededMaxDuration()) return { kind: 'max_duration' };
      if (result.kind === 'unauthorized') {
        throw new GithubError('starred rest authentication', 401);
      }
    }
    // Type narrowed: `unauthorized` returned/threw above.
    return { kind: 'ok', result: result as Exclude<T, { kind: 'unauthorized' }> };
  }

  /**
   * Reads the starred list of one person via REST `GET /user/{github_id}/starred` (#114):
   * - `hidden` lists are always read in `full` mode;
   * - safe pagination (`rel="next"` without following its URL, full page without `Link` continues,
   *   short page with `rel="next"` is lacunary, empty page with `rel="next"` fails transiently);
   * - double cap at 3,000 scanned entries or 30th page full / with `rel="next"`;
   * - per-element zod validation + non-increasing `starred_at` check;
   * - 404/410 confirmed via `GET /user/{id}` + `GET /users/{login}/starred?per_page=1`
   *   with instant circuit breaker if the login probe is non-empty.
   */
  private async readList(
    session: TokenSession,
    lot: StarredLotRow,
    target: StarredListTarget,
    budget: { reserve: number; hourlyCap: number | null },
    spend: (requests: number) => void,
    signal: AbortSignal,
    exceededMaxDuration: () => boolean,
  ): Promise<ListRead> {
    const kind = starredPlanKindOf(lot.kind) ?? 'full';
    // #114 (S2): a hidden list is always re-read in full mode, even during an incremental pass.
    const effectiveMode = target.state === 'hidden' ? 'full' : starredReadMode(kind);
    const point = effectiveMode === 'incremental' ? target.newestStarredAt : null;

    const checkBudget = (needed: number): { wait: Date } | null => {
      const now = this.clock.now();
      const rate = this.budget.currentRest(session.installationId, now);
      if (
        rate !== null &&
        restBudgetExhausted(rate, { reserve: budget.reserve, hourlyCap: budget.hourlyCap, needed })
      ) {
        return { wait: rate.resetAt };
      }
      return null;
    };

    const stars: ListedStar[] = [];
    let scanned = 0;
    let invalidTotal = 0;
    let lastStarredAtMs: number | null = null;
    let skipRemovals = false;

    for (let page = 1; ; page += 1) {
      if (this.shuttingDown) return { kind: 'shutdown' };
      if (exceededMaxDuration()) return { kind: 'max_duration' };
      const preWait = checkBudget(page === 1 ? starredRules.restPrePersonBudget : 1);
      if (preWait !== null) return { kind: 'wait', resetAt: preWait.wait };

      const call = await this.callRestWithAuth(session, lot, target, spend, signal, exceededMaxDuration, (token) =>
        this.client.starredPage(token, target.githubId, page, signal),
      );
      if (call.kind === 'shutdown') return { kind: 'shutdown' };
      if (call.kind === 'max_duration') return { kind: 'max_duration' };
      const res = call.result;

      if (res.kind === 'rate_limited') {
        const now = this.clock.now();
        return {
          kind: 'wait',
          resetAt: quotaReset(res.wait, this.budget.currentRest(session.installationId, now), now),
        };
      }
      if (res.kind === 'durable_error') {
        throw new DurableReadError(`http_${res.status}`, false);
      }
      if (res.kind === 'not_found') {
        return this.confirmNotFound(session, lot, target, budget, spend, signal, exceededMaxDuration, res.status);
      }

      // Safe pagination (#114): empty page with `rel="next"` is a transient error.
      if (res.rawCount === 0 && res.hasNextLink) {
        throw new GithubError('starred list', 200, null, 'empty page with rel=next');
      }
      // Systemic anomaly: page with >= 10 raw items and 0 valid items.
      if (res.rawCount >= starredRules.minPageSizeForAllInvalidAnomaly && res.stars.length === 0) {
        throw new DurableReadError('all_invalid_page', true);
      }
      // Short page (< 100) with `rel="next"` is lacunary (disables physical deletions).
      if (res.rawCount > 0 && res.rawCount < starredRules.pageSize && res.hasNextLink) {
        skipRemovals = true;
      }
      // Raw empty list on page 1 (`200 []` without `rel="next"`).
      if (page === 1 && res.rawCount === 0) {
        return {
          kind: 'read',
          stars: [],
          reachedCap: false,
          stoppedAtPoint: false,
          skipRemovals: false,
          emptyRawList: true,
        };
      }

      for (const entry of res.entries) {
        if (entry.kind === 'invalid') {
          invalidTotal += 1;
          skipRemovals = true;
          scanned += 1;
          if (
            scanned >= starredRules.minScannedForInvalidShareAnomaly &&
            invalidTotal / scanned > starredRules.maxInvalidShare
          ) {
            throw new DurableReadError('invalid_share', true);
          }
          if (scanned >= starredRules.cap) {
            return {
              kind: 'read',
              stars,
              reachedCap: true,
              stoppedAtPoint: false,
              skipRemovals,
              emptyRawList: false,
            };
          }
          continue;
        }

        const ts = entry.star.starredAt.getTime();
        if (lastStarredAtMs !== null && ts > lastStarredAtMs) {
          throw new DurableReadError('increasing_starred_at', true);
        }
        lastStarredAtMs = ts;

        if (point !== null && ts <= point.getTime()) {
          return {
            kind: 'read',
            stars,
            reachedCap: false,
            stoppedAtPoint: true,
            skipRemovals,
            emptyRawList: false,
          };
        }
        stars.push(entry.star);
        scanned += 1;
        if (
          scanned >= starredRules.minScannedForInvalidShareAnomaly &&
          invalidTotal / scanned > starredRules.maxInvalidShare
        ) {
          throw new DurableReadError('invalid_share', true);
        }
        if (scanned >= starredRules.cap) {
          return {
            kind: 'read',
            stars,
            reachedCap: true,
            stoppedAtPoint: false,
            skipRemovals,
            emptyRawList: false,
          };
        }
      }

      const hasMore = res.hasNextLink || res.rawCount >= starredRules.pageSize;
      if (page >= starredRules.maxPages) {
        return {
          kind: 'read',
          stars,
          reachedCap: hasMore,
          stoppedAtPoint: false,
          skipRemovals,
          emptyRawList: false,
        };
      }
      if (!hasMore) {
        return {
          kind: 'read',
          stars,
          reachedCap: false,
          stoppedAtPoint: false,
          skipRemovals,
          emptyRawList: false,
        };
      }
    }
  }

  /**
   * Confirmation of a 404 or 410 on `GET /user/{id}/starred` (#114):
   * 1. `GET /user/{id}`: 404 -> `gone`; other 4xx -> durable error; 200 -> step 2.
   * 2. `GET /users/{login}/starred?per_page=1`:
   *    - non-empty -> instant circuit breaker (`logger.error` + transient lot failure, nothing written);
   *    - empty or 404/410 -> `hidden`;
   *    - other 4xx -> durable error.
   */
  private async confirmNotFound(
    session: TokenSession,
    lot: StarredLotRow,
    target: StarredListTarget,
    budget: { reserve: number; hourlyCap: number | null },
    spend: (requests: number) => void,
    signal: AbortSignal,
    exceededMaxDuration: () => boolean,
    starredStatus: 404 | 410,
  ): Promise<ListRead> {
    if (this.shuttingDown) return { kind: 'shutdown' };
    if (exceededMaxDuration()) return { kind: 'max_duration' };
    const nowBeforeUser = this.clock.now();
    const rateBeforeUser = this.budget.currentRest(session.installationId, nowBeforeUser);
    if (
      rateBeforeUser !== null &&
      restBudgetExhausted(rateBeforeUser, { reserve: budget.reserve, hourlyCap: budget.hourlyCap, needed: 1 })
    ) {
      return { kind: 'wait', resetAt: rateBeforeUser.resetAt };
    }

    const userCall = await this.callRestWithAuth(session, lot, target, spend, signal, exceededMaxDuration, (token) =>
      this.client.userByIdRest(token, target.githubId, signal),
    );
    if (userCall.kind === 'shutdown') return { kind: 'shutdown' };
    if (userCall.kind === 'max_duration') return { kind: 'max_duration' };
    const userRes = userCall.result;
    if (userRes.kind === 'rate_limited') {
      const now = this.clock.now();
      return {
        kind: 'wait',
        resetAt: quotaReset(userRes.wait, this.budget.currentRest(session.installationId, now), now),
      };
    }
    if (userRes.kind === 'not_found') return { kind: 'gone' };
    if (userRes.kind === 'durable_error') throw new DurableReadError(`confirm_http_${userRes.status}`, false);
    if (userRes.githubId !== target.githubId) throw new DurableReadError('another_id', false);

    if (this.shuttingDown) return { kind: 'shutdown' };
    if (exceededMaxDuration()) return { kind: 'max_duration' };
    const nowBeforeProbe = this.clock.now();
    const rateBeforeProbe = this.budget.currentRest(session.installationId, nowBeforeProbe);
    if (
      rateBeforeProbe !== null &&
      restBudgetExhausted(rateBeforeProbe, { reserve: budget.reserve, hourlyCap: budget.hourlyCap, needed: 1 })
    ) {
      return { kind: 'wait', resetAt: rateBeforeProbe.resetAt };
    }

    const probeCall = await this.callRestWithAuth(session, lot, target, spend, signal, exceededMaxDuration, (token) =>
      this.client.probeStarredByLogin(token, userRes.login, signal),
    );
    if (probeCall.kind === 'shutdown') return { kind: 'shutdown' };
    if (probeCall.kind === 'max_duration') return { kind: 'max_duration' };
    const probeRes = probeCall.result;
    if (probeRes.kind === 'rate_limited') {
      const now = this.clock.now();
      return {
        kind: 'wait',
        resetAt: quotaReset(probeRes.wait, this.budget.currentRest(session.installationId, now), now),
      };
    }
    if (probeRes.kind === 'durable_error') throw new DurableReadError(`probe_http_${probeRes.status}`, false);
    if (probeRes.kind === 'non_empty') {
      this.logger.error(
        { runId: lot.runId, lot: lot.lot, personId: target.personId, status: starredStatus },
        'REST /user/{id}/starred returned 404/410 while /users/{login}/starred is non-empty: circuit breaker triggered',
      );
      throw new CircuitBreakerError('user_id_starred_mismatch');
    }
    return { kind: 'hidden' };
  }

  /** A durable error of one person (#92): `last_error_at` only, in its own transaction. */
  private async writeReadError(lot: StarredLotRow, target: StarredListTarget, error: DurableReadError): Promise<void> {
    const kind = starredPlanKindOf(lot.kind) ?? 'full';
    await this.uow.run(({ tx }) =>
      writeStarredReadError(tx, { personId: target.personId, runStartedAt: lot.runStartedAt, kind }, this.clock.now()),
    );
    this.logger.warn(
      { runId: lot.runId, lot: lot.lot, personId: target.personId, case: error.reason },
      'starred list not read: durable error of the person',
    );
  }

  /** The transaction of one person (model §3): the list, a hidden list, or a 404 (E18). */
  private async writeList(lot: StarredLotRow, target: StarredListTarget, read: ListRead): Promise<void> {
    const kind = starredPlanKindOf(lot.kind) ?? 'full';
    const now = this.clock.now();
    await this.uow.run(async ({ tx, jobs }) => {
      if (read.kind === 'gone') {
        await markPersonGone(tx, jobs, { projectId: lot.projectId, personId: target.personId }, now);
        return;
      }
      if (read.kind === 'hidden') {
        await writeHiddenList(tx, { personId: target.personId, runStartedAt: lot.runStartedAt, kind }, now);
        return;
      }
      if (read.kind !== 'read') return;
      await writeStarredList(
        tx,
        {
          personId: target.personId,
          runStartedAt: lot.runStartedAt,
          kind,
          stars: read.stars,
          reachedCap: read.reachedCap,
          stoppedAtPoint: read.stoppedAtPoint,
          skipRemovals: read.skipRemovals,
          emptyRawList: read.emptyRawList,
        },
        now,
      );
    });
  }

  /**
   * A wait for the quota (fiche 03): the same lot sent again at `resetAt`,
   * same `singletonKey`; its cost so far added to the pass; the current job
   * ends without error (no attempt used). The people already written are
   * skipped when it runs again.
   */
  private async waitForQuota(lot: StarredLotRow, resetAt: Date, cost: number): Promise<void> {
    await this.uow.run(async ({ tx, jobs }) => {
      await advanceRun(tx, lot.runId, 0, cost, starredRunDetailSchema.parse({ paused_until: resetAt.toISOString() }));
      await jobs.send(
        'sync.starred_lot',
        { run_id: lot.runId, lot: lot.lot },
        { singletonKey: starredLotSingletonKey(lot.runId, lot.lot), startAfter: resetAt },
      );
    });
    this.logger.log(
      { runId: lot.runId, lot: lot.lot, resetAt: resetAt.toISOString() },
      'starred lot waits for the quota',
    );
  }

  /**
   * Lot duration cap reached (3 h 30 under the 4 h expiration, #113/#114): record
   * the cost spent so far and requeue the same lot with the same `singletonKey`
   * without consuming an attempt. People already written are skipped on resume.
   */
  private async requeueOnMaxDuration(lot: StarredLotRow, cost: number, jobSignal: AbortSignal): Promise<void> {
    if (jobSignal.aborted) return;
    await this.uow.run(async ({ tx, jobs }) => {
      if (cost > 0) await advanceRun(tx, lot.runId, 0, cost);
      await jobs.send(
        'sync.starred_lot',
        { run_id: lot.runId, lot: lot.lot },
        { singletonKey: starredLotSingletonKey(lot.runId, lot.lot) },
      );
    });
    this.logger.log({ runId: lot.runId, lot: lot.lot }, 'starred lot requeued after max duration');
  }

  /**
   * Worker shutdown while a lot runs: wait until `offWork` has stopped this
   * worker from claiming new `sync.starred_lot` jobs, record the cost spent so
   * far, and send the same lot again (`stately` policy allows one waiting job
   * alongside the active one). The current job then completes without consuming
   * an attempt and the restarted worker picks up the remaining people.
   */
  private async requeueOnShutdown(lot: StarredLotRow, cost: number, jobSignal: AbortSignal): Promise<void> {
    await this.offWorkDone;
    if (jobSignal.aborted) return;
    await this.uow.run(async ({ tx, jobs }) => {
      if (cost > 0) await advanceRun(tx, lot.runId, 0, cost);
      await jobs.send(
        'sync.starred_lot',
        { run_id: lot.runId, lot: lot.lot },
        { singletonKey: starredLotSingletonKey(lot.runId, lot.lot) },
      );
    });
    this.logger.log({ runId: lot.runId, lot: lot.lot }, 'starred lot requeued on worker shutdown');
  }
}

/**
 * A durable error of one person (#92, #114): a non-quota 4xx (`400`, `422`,
 * `451`, etc.), or a systemic schema/date-order anomaly on the first affected
 * person in a lot. A second consecutive systemic anomaly fails the lot transiently.
 */
class DurableReadError extends Error {
  constructor(
    readonly reason: string,
    readonly systemic: boolean,
  ) {
    super(`durable error of reading a starred list: ${reason}`);
    this.name = 'DurableReadError';
  }
}

/** Instant circuit breaker when `/user/{id}/starred` disagrees with `/users/{login}/starred` (#114). */
class CircuitBreakerError extends Error {
  constructor(readonly reason: string) {
    super(`starred list circuit breaker: ${reason}`);
    this.name = 'CircuitBreakerError';
  }
}

/**
 * When to come back after a wait for the quota (#90 (7), #114): now +
 * `retry-after`, otherwise `x-ratelimit-reset` (+5 s margin), otherwise the
 * `resetAt` of the last answer, otherwise an hour.
 */
function quotaReset(wait: QuotaWait | null, rate: RateLimit | null, now: Date): Date {
  if (wait?.retryAfterSeconds != null) return new Date(now.getTime() + wait.retryAfterSeconds * 1000);
  if (wait?.resetAt != null) return wait.resetAt;
  return rate?.resetAt ?? new Date(now.getTime() + HOUR_MS);
}
