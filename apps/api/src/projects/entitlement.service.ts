import type { Executor } from '@gitaudience/db';
import {
  countProcessedCapped,
  countProcessedExact,
  hasOpenRepoPrivateAlert,
  type ProjectWithRepo,
  readCompletedProjectIds,
  readProjectById,
  readStargazerBandContext,
} from '@gitaudience/db/projects/read';
import {
  DomainError,
  type EntitlementReason,
  type EntitlementState,
  type EntitlementStatusView,
  entitlementStatusViewSchema,
  FREE_TIER_LIMIT,
  isWithinStargazerBand,
  limitStatus,
} from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { CLOCK, DB, DEMO_MODE, PROCESS_KIND, type ProcessKind } from '../infra/tokens.js';
import { CheckClient } from './check-client.js';
import { revalidateCachedEnvelope, type VerifiedCheckEnvelope, verifySignedCheckResponse } from './check-verifier.js';

/** Normal in-memory TTL before a lazy refresh is attempted (1 h, model §3 bis). */
const CACHE_TTL_MS = 60 * 60 * 1000;

/** Backoff after a network/verification failure on lazy reads (5 min, model §3 bis). */
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;

/** Anti-burst cooldown on explicit `force: true` checks (10 s, fiche 26). */
const FORCE_COOLDOWN_MS = 10 * 1000;

/** Anti-burst cooldown on `stargazer_count` band-mismatch live refresh (60 s, fiche 26). */
const MISMATCH_REFRESH_COOLDOWN_MS = 60 * 1000;

/** Hourly background refresh interval inside `api` only (`.unref()`, no pg-boss). */
const HOURLY_REFRESH_MS = 60 * 60 * 1000;

export interface ComputedEntitlement {
  readonly state: EntitlementState;
  readonly reason: EntitlementReason | null;
}

interface ProjectCacheEntry {
  envelope: VerifiedCheckEnvelope | null;
  lastSuccessMonoMs: number | null;
  lastFailureMonoMs: number | null;
  lastForceAttemptMonoMs: number | null;
  lastForceFailed: boolean;
  lastMismatchRefreshMonoMs: number | null;
  wallRollbackInvalidated: boolean;
}

type FetchOutcome =
  | { readonly ok: true; readonly payloadUpdated: boolean }
  | { readonly ok: false; readonly reason: string };

/**
 * In-memory entitlement evaluator for every project (model §3 bis, fiches 25 & 26).
 *
 * Zero Postgres storage: each process (`api` and `worker`) keeps its own RAM
 * map of signed `check.gitaudience.com` envelopes and re-verifies signature,
 * repository identity (`repo` + `repo_id`), dual monotonic/wall `< 48 h`
 * freshness, wall-clock rollback, and `stargazer_count` band on every read.
 */
@Injectable()
export class EntitlementService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('Entitlement');
  private readonly cache = new Map<number, ProjectCacheEntry>();
  private readonly inFlight = new Map<number, Promise<FetchOutcome>>();
  private readonly shutdown = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CheckClient) private readonly client: CheckClient,
    @Inject(PROCESS_KIND) private readonly processKind: ProcessKind,
    @Inject(DEMO_MODE) private readonly demoMode: boolean,
  ) {}

  onApplicationBootstrap(): void {
    if (this.demoMode) return;
    // Non-blocking startup prewarm of completed projects (model §3 bis).
    void this.prewarmCompletedProjects();
    if (this.processKind === 'api') {
      this.timer = setInterval(() => {
        void this.prewarmCompletedProjects();
      }, HOURLY_REFRESH_MS);
      this.timer.unref();
    }
  }

  onModuleDestroy(): void {
    this.closed = true;
    this.shutdown.abort();
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Drops the cached envelope for one project (e.g. after `DELETE /api/projects/:slug`). */
  clearProject(projectId: number): void {
    this.cache.delete(projectId);
  }

  /** Drops the entire in-memory cache (used by test harness resets). */
  clearCache(): void {
    this.cache.clear();
  }

  private entryOf(projectId: number): ProjectCacheEntry {
    let entry = this.cache.get(projectId);
    if (entry === undefined) {
      entry = {
        envelope: null,
        lastSuccessMonoMs: null,
        lastFailureMonoMs: null,
        lastForceAttemptMonoMs: null,
        lastForceFailed: false,
        lastMismatchRefreshMonoMs: null,
        wallRollbackInvalidated: false,
      };
      this.cache.set(projectId, entry);
    }
    return entry;
  }

  private async prewarmCompletedProjects(): Promise<void> {
    if (this.closed || this.demoMode) return;
    try {
      const ids = await readCompletedProjectIds(this.db);
      for (const projectId of ids) {
        if (this.closed) return;
        await this.evaluate(projectId, 'lazy').catch(() => undefined);
      }
    } catch {
      // Non-blocking prewarm: never crashes process start-up or shutdown.
    }
  }

  /**
   * Re-verifies the in-memory envelope for `project` without any network call.
   * Evicts the envelope immediately on transfer mismatch, expiry or rollback.
   */
  private readVerifiedCache(project: ProjectWithRepo, entry: ProjectCacheEntry): VerifiedCheckEnvelope | null {
    if (entry.envelope === null) return null;
    const nowWallMs = this.clock.now().getTime();
    const nowMonoMs = this.clock.monotonicMs();
    const result = revalidateCachedEnvelope({
      envelope: entry.envelope,
      publicKeyPem: this.client.publicKeyPem,
      expected: { repoFullName: project.repoFullName, repoGithubId: project.repoGithubId },
      nowWallMs,
      nowMonoMs,
    });
    if (result.ok) return entry.envelope;

    entry.envelope = null;
    if (result.reason === 'repo_mismatch') {
      // Repo transfer: old cache belongs to previous name, clear TTL so new name is fetched immediately (T26.4).
      entry.lastSuccessMonoMs = null;
      entry.lastFailureMonoMs = null;
      entry.wallRollbackInvalidated = false;
    } else if (result.reason === 'wall_rollback' || result.reason === 'mono_rollback') {
      // Clock rollback: invalidate immediately without silently re-fetching within 1h TTL (T26.14).
      entry.wallRollbackInvalidated = true;
    }
    return null;
  }

  /** Single-flight live fetch from `check`, verifying Ed25519 + repo identity + freshness + anti-replay. */
  private fetchAndUpdateCache(project: ProjectWithRepo, entry: ProjectCacheEntry): Promise<FetchOutcome> {
    const existing = this.inFlight.get(project.id);
    if (existing !== undefined) return existing;

    const promise = (async (): Promise<FetchOutcome> => {
      const res = await this.client.fetchSignedStatus(project.repoFullName, this.shutdown.signal);
      const nowWallMs = this.clock.now().getTime();
      const nowMonoMs = this.clock.monotonicMs();

      if (!res.ok) {
        entry.lastFailureMonoMs = nowMonoMs;
        this.logger.warn({ projectId: project.id, error: res.error }, 'entitlement check request failed');
        return { ok: false, reason: res.error };
      }

      const verified = verifySignedCheckResponse({
        raw: res.body,
        publicKeyPem: this.client.publicKeyPem,
        expected: { repoFullName: project.repoFullName, repoGithubId: project.repoGithubId },
        nowWallMs,
        nowMonoMs,
      });
      if (!verified.ok) {
        entry.lastFailureMonoMs = nowMonoMs;
        this.logger.warn({ projectId: project.id, reason: verified.reason }, 'entitlement check signature rejected');
        return { ok: false, reason: verified.reason };
      }

      // Monotonic anti-replay: ignore an older `issued_at` than a currently valid cached envelope.
      const currentValid = this.readVerifiedCache(project, entry);
      if (currentValid !== null && verified.envelope.issuedAtMs < currentValid.issuedAtMs) {
        entry.lastSuccessMonoMs = nowMonoMs;
        entry.lastFailureMonoMs = null;
        return { ok: true, payloadUpdated: false };
      }

      entry.envelope = verified.envelope;
      entry.lastSuccessMonoMs = nowMonoMs;
      entry.lastFailureMonoMs = null;
      entry.wallRollbackInvalidated = false;
      return { ok: true, payloadUpdated: true };
    })().finally(() => {
      this.inFlight.delete(project.id);
    });

    this.inFlight.set(project.id, promise);
    return promise;
  }

  /** Resolves `(state, reason)` from the verified cached envelope + `stargazer_count` band check. */
  private async resolveFromCache(
    project: ProjectWithRepo,
    entry: ProjectCacheEntry,
    alreadyFetchedFresh: boolean,
    allowMismatchRefresh: boolean,
  ): Promise<ComputedEntitlement> {
    const valid = this.readVerifiedCache(project, entry);
    if (valid === null) return { state: 'unknown', reason: null };

    const status = valid.payload.status;
    if (status === 'free') return { state: 'free', reason: null };

    // status is 'badge' or 'sponsor': verify local stargazer band after at least one complete own_repo pass (T26.13).
    const bandContext = await readStargazerBandContext(this.db, project.id);
    if (!bandContext.hasCompleteOwnRepoPass) {
      return { state: 'unlimited', reason: status };
    }
    if (isWithinStargazerBand(bandContext.localStarCount, valid.payload.stargazer_count)) {
      return { state: 'unlimited', reason: status };
    }

    // Outside band: trigger one live refresh (60s anti-burst) to absorb a genuine viral spike.
    const nowMonoMs = this.clock.monotonicMs();
    const canRefresh =
      allowMismatchRefresh &&
      !alreadyFetchedFresh &&
      (entry.lastMismatchRefreshMonoMs === null ||
        nowMonoMs - entry.lastMismatchRefreshMonoMs >= MISMATCH_REFRESH_COOLDOWN_MS);
    if (canRefresh) {
      entry.lastMismatchRefreshMonoMs = nowMonoMs;
      await this.fetchAndUpdateCache(project, entry);
      const afterRefresh = this.readVerifiedCache(project, entry);
      if (afterRefresh === null) return { state: 'unknown', reason: null };
      if (afterRefresh.payload.status === 'free') return { state: 'free', reason: null };
      if (isWithinStargazerBand(bandContext.localStarCount, afterRefresh.payload.stargazer_count)) {
        return { state: 'unlimited', reason: afterRefresh.payload.status };
      }
      return { state: 'free', reason: 'mismatch' };
    }

    return { state: 'free', reason: 'mismatch' };
  }

  /**
   * Evaluates a project's entitlement state (`unlimited`, `free` or `unknown`):
   * - `'lazy'`: reuses valid `< 1 h` cache (and respects 5 min failure backoff);
   * - `'live'`: always calls `check` (e.g. `export.csv`), falling back to `< 48 h` cache on error;
   * - `'force'`: explicit « Vérifier » button (10 s anti-burst), throws `503` on failure without overwriting `< 48 h` cache.
   */
  async evaluate(projectId: number, mode: 'lazy' | 'live' | 'force' = 'lazy'): Promise<ComputedEntitlement> {
    if (this.demoMode) return { state: 'unlimited', reason: 'demo' };

    const project = await readProjectById(this.db, projectId);
    if (project === null) return { state: 'unknown', reason: null };

    const entry = this.entryOf(project.id);

    // Private repo guard (fiche 04 T04.27): NEVER send a private repo URL to `check.gitaudience.com`.
    if (await hasOpenRepoPrivateAlert(this.db, project.id)) {
      entry.envelope = null;
      if (mode === 'force') throw new DomainError('entitlement_check_unavailable');
      return { state: 'unknown', reason: null };
    }

    const nowMonoMs = this.clock.monotonicMs();

    if (mode === 'force') {
      if (entry.lastForceAttemptMonoMs !== null && nowMonoMs - entry.lastForceAttemptMonoMs < FORCE_COOLDOWN_MS) {
        if (entry.lastForceFailed) throw new DomainError('entitlement_check_unavailable');
        return this.resolveFromCache(project, entry, true, false);
      }
      entry.lastForceAttemptMonoMs = nowMonoMs;
      const outcome = await this.fetchAndUpdateCache(project, entry);
      if (!outcome.ok) {
        entry.lastForceFailed = true;
        throw new DomainError('entitlement_check_unavailable');
      }
      entry.lastForceFailed = false;
      return this.resolveFromCache(project, entry, true, false);
    }

    if (mode === 'live') {
      await this.fetchAndUpdateCache(project, entry);
      return this.resolveFromCache(project, entry, true, false);
    }

    // Lazy mode: validate existing cache first (evicting on transfer mismatch, expiry or clock rollback).
    const validBefore = this.readVerifiedCache(project, entry);
    const cacheFresh =
      validBefore !== null && entry.lastSuccessMonoMs !== null && nowMonoMs - entry.lastSuccessMonoMs < CACHE_TTL_MS;
    const wallRollbackStillRecent =
      entry.wallRollbackInvalidated &&
      entry.lastSuccessMonoMs !== null &&
      nowMonoMs - entry.lastSuccessMonoMs < CACHE_TTL_MS;
    const inFailureBackoff =
      entry.lastFailureMonoMs !== null && nowMonoMs - entry.lastFailureMonoMs < FAILURE_BACKOFF_MS;

    let fetched = false;
    if (!cacheFresh && !wallRollbackStillRecent && !inFailureBackoff) {
      await this.fetchAndUpdateCache(project, entry);
      fetched = true;
    }

    return this.resolveFromCache(project, entry, fetched, true);
  }

  /**
   * Strict live check for `enrichment.trim_excess` (fiche 25, fiche 26, T25.9, T26.11):
   * NEVER relies on stale cached `free` during a `check` outage to authorize destructive deletion.
   * Returns `null` if the project no longer exists.
   */
  async evaluateLiveForTrim(projectId: number): Promise<ComputedEntitlement | null> {
    if (this.demoMode) return { state: 'unlimited', reason: 'demo' };

    const project = await readProjectById(this.db, projectId);
    if (project === null) return null;

    const entry = this.entryOf(project.id);
    if (await hasOpenRepoPrivateAlert(this.db, project.id)) {
      entry.envelope = null;
      return { state: 'unknown', reason: null };
    }

    const outcome = await this.fetchAndUpdateCache(project, entry);
    if (!outcome.ok) {
      // Live check failed: treat strictly as `unknown` for trim authorization (do not overwrite < 48h cache).
      return { state: 'unknown', reason: null };
    }
    return this.resolveFromCache(project, entry, true, false);
  }

  /**
   * Pure in-memory re-verification inside a DB transaction (0 network, 0 SQL):
   * used inside `trimExcessSlice` after acquiring locks to ensure the cached
   * state hasn't expired, rolled back, or flipped out of `free`.
   */
  recheckCachedFreeForTrim(project: ProjectWithRepo): { ok: true } | { ok: false; reason: string } {
    if (this.demoMode) return { ok: false, reason: 'entitlement_changed' };
    const entry = this.cache.get(project.id);
    if (entry === undefined) return { ok: false, reason: 'check_unavailable' };
    const valid = this.readVerifiedCache(project, entry);
    if (valid === null) return { ok: false, reason: 'check_unavailable' };
    if (valid.payload.status !== 'free') return { ok: false, reason: 'entitlement_changed' };
    return { ok: true };
  }

  /** Fast check on hot paths (`ProjectLimitGuard`, `McpController`, `GET /api/projects`). */
  async isBlocked(projectId: number): Promise<boolean> {
    const { state } = await this.evaluate(projectId, 'lazy');
    if (state === 'unlimited') return false;
    const used = await countProcessedCapped(this.db, projectId, FREE_TIER_LIMIT + 1);
    return limitStatus(state, used).blockedByLimit;
  }

  /** Enforces MCP tool blocking when `blockedByLimit = true` (model §4.1, fiche 25). */
  async assertMcpAllowed(projectId: number): Promise<void> {
    if (await this.isBlocked(projectId)) {
      throw new DomainError('project_limit_exceeded');
    }
  }

  /** Full entitlement status with exact `used` counter (`GET /api/projects/:slug`, `POST .../entitlement/check`). */
  async statusView(projectId: number, mode: 'lazy' | 'live' | 'force' = 'lazy'): Promise<EntitlementStatusView> {
    const computed = await this.evaluate(projectId, mode);
    const used = await countProcessedExact(this.db, projectId);
    const flags = limitStatus(computed.state, used);
    return entitlementStatusViewSchema.parse({
      state: computed.state,
      reason: computed.reason,
      used,
      limit: FREE_TIER_LIMIT,
      blockedByLimit: flags.blockedByLimit,
      canTrim: flags.canTrim,
    });
  }
}
