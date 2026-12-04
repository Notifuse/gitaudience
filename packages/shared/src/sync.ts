import { z } from 'zod';

/**
 * The sync of the stargazers (fiche 12, model §2.2, §3): kinds and states
 * of the passes, rules of a pass of an "own" repository, the suspect rule.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** `sync_runs.kind` (model §2.2). */
export const syncRunKinds = ['own_repo', 'starred_new', 'starred_incremental', 'starred_full', 'bulk'] as const;
export type SyncRunKind = (typeof syncRunKinds)[number];

/** `sync_runs.status` (model §2.2). */
export const syncRunStatuses = ['running', 'complete', 'incomplete', 'failed'] as const;
export type SyncRunStatus = (typeof syncRunStatuses)[number];

/** `starred_reads.state` (model §2.2). */
export const starredReadStates = ['pending', 'complete', 'capped', 'hidden'] as const;
export type StarredReadState = (typeof starredReadStates)[number];

/** `instance_settings.enrichment_phase` (model §2.1). */
export const enrichmentPhases = ['calibration', 'open'] as const;
export type EnrichmentPhase = (typeof enrichmentPhases)[number];

/** `people.suspect_reasons` (model §3): why the sync marks an account suspect. */
export const suspectReasons = ['young_account', 'no_activity'] as const;
export type SuspectReason = (typeof suspectReasons)[number];

export const syncRules = {
  /** GraphQL stargazers per page (model §3). */
  pageSize: 100,
  /** Pages per lot: one transaction per 500 people (model §3, P5). */
  pagesPerLot: 5,
  /** The list is complete when the count read is within ±2 % of the expected count (#90 (1)). */
  completeTolerance: 0.02,
  /** Public organisations kept per person (#77), read by `people.orgs` (#101). */
  orgsPerProfile: 10,
  /** `people.orgs` (#101): people per lot (one transaction), every hour. */
  orgsLot: 100,
  orgsCron: '0 * * * *',
  /** Organisations read more than this long ago are read again. */
  orgsStaleMs: 30 * DAY_MS,
  /** The job stops when the REST quota left is this, or after this long (under its expiration of an hour). */
  orgsRestReserve: 500,
  orgsMaxRunMs: 50 * 60 * 1000,
  /** Consecutive server errors after which the job stops. */
  orgsMaxServerErrors: 5,
  /** Public repositories kept per person (#144), read by `people.repos`. */
  reposPerProfile: 20,
  /** The most starred repositories kept first, before the most recently pushed (`selectOwnRepos`, #144). */
  reposMostStarred: 10,
  /** The GraphQL query `UserRepos` (#148): the most starred and the most recently pushed of the owned, public, non-fork repositories. */
  reposStarredFirst: 10,
  reposRecentFirst: 20,
  /** `people.repos` (#144): people per lot (one transaction), every hour, half an hour after `people.orgs`. */
  reposLot: 100,
  reposCron: '30 * * * *',
  /** Repositories read more than this long ago are read again. */
  reposStaleMs: 30 * DAY_MS,
  /**
   * The job stops when the GraphQL quota left of its installation is this plus `ownRepoReserve` (#148), when it has
   * used this share of `github_points_per_hour` in the hour, or after this long (under its expiration of an hour).
   */
  reposGraphqlReserve: 500,
  reposHourlyCapShare: 0.8,
  reposMaxRunMs: 50 * 60 * 1000,
  /** Consecutive server errors (or unreadable answers) after which the job stops. */
  reposMaxServerErrors: 5,
  /** An account younger than this at its first star is suspect (model §3). */
  youngAccountMs: 30 * DAY_MS,
  /** The daily pass of every "own" repository, at 1 h UTC (schedule of the worker; fiche 03: "chaque jour"). */
  dailyCron: '0 1 * * *',
  /** People per transaction of `sync.repo_removed` (model §3). */
  removedSlice: 1000,
  /** Waits for the quota per job of the planning (#90 (6), `quota_waits`). */
  maxQuotaWaits: 2,
  /** An installation token is asked again when it is older than this (#90 (9)). */
  tokenRenewalMs: 50 * 60 * 1000,
  /** Every request to GitHub has this delay (#90 (8)); a parameter of the client, shorter in the tests. */
  requestTimeoutMs: 60 * 1000,
  /** The safety net (#90 (1)): a totalCount below this share of `stargazer_count_api` gives `incomplete`. */
  publicCountFloor: 0.5,
  /** The `singletonKey` of the job of the daily planning (#90 (12)). */
  planSingletonKey: 'plan',
} as const;

/**
 * The suspect rule (model §3): an account younger than 30 days, or with no
 * public repository and no follower. It reads only `github_created_at`, the
 * two booleans `public_repos > 0` and `followers > 0`, and the date of the
 * first star of the person (the age is taken at that star, as the PoC did:
 * the result does not drift with the clock).
 */
export function suspectOf(profile: {
  githubCreatedAt: Date | null;
  followers: number;
  publicRepos: number;
  firstStarredAt: Date;
}): { suspect: boolean; reasons: SuspectReason[] } {
  const reasons: SuspectReason[] = [];
  if (
    profile.githubCreatedAt !== null &&
    profile.firstStarredAt.getTime() - profile.githubCreatedAt.getTime() < syncRules.youngAccountMs
  ) {
    reasons.push('young_account');
  }
  if (profile.followers === 0 && profile.publicRepos === 0) reasons.push('no_activity');
  return { suspect: reasons.length > 0, reasons };
}

/**
 * Whether the count read covers the public count (model §3): within ±2 %
 * of the expected count, which the handler takes from
 * `repos.stargazer_count_api` (only packages/fixtures passes another one,
 * T23.9).
 */
export function countIsComplete(read: number, expected: number): boolean {
  return Math.abs(read - expected) <= expected * syncRules.completeTolerance;
}

/**
 * The key of the alerts `sync_incomplete` and `repo_inaccessible`: the name
 * of the repository in lower case, as `repo_lookup_failed` (fiche 11).
 */
export function syncAlertKey(fullName: string): string {
  return fullName.toLowerCase();
}

/** Why a pass of an "own" repository closed `failed` (`sync_runs.detail.reason`). */
export const ownRepoFailureReasons = [
  'error',
  'not_found',
  'repo_private',
  'rate_limited',
  'interrupted',
  'not_granted',
  'gone',
] as const;
export type OwnRepoFailureReason = (typeof ownRepoFailureReasons)[number];

/**
 * `sync_runs.detail` of a pass of an "own" repository (AGENTS.md §8: zod
 * for the JSON in the database): stargazers ignored because excluded, the
 * count read and the expected count written by the close (#90 (11)), and
 * why it failed.
 */
export const ownRepoRunDetailSchema = z.object({
  excluded_seen: z.number().int().min(0).optional(),
  read: z.number().int().min(0).optional(),
  expected: z.number().int().min(0).optional(),
  reason: z.enum(ownRepoFailureReasons).optional(),
});
export type OwnRepoRunDetail = z.infer<typeof ownRepoRunDetailSchema>;

/** The detail of a pass as stored, read with its schema; an unreadable one reads as empty. */
export function readOwnRepoRunDetail(detail: unknown): OwnRepoRunDetail {
  return ownRepoRunDetailSchema.catch({}).parse(detail);
}

/**
 * The close of a pass is complete (model §3, #90 (1)): the pagination went
 * to the end, the count read is within ±2 % of the `totalCount` of the last
 * page, and that `totalCount` is not below half of the public count read
 * before the pass (safety net; ignored when the public count is null or 0).
 */
export function passIsComplete(input: {
  paginationComplete: boolean;
  read: number;
  expected: number;
  publicCount: number | null;
}): boolean {
  if (!input.paginationComplete || !countIsComplete(input.read, input.expected)) return false;
  const floor =
    input.publicCount === null || input.publicCount === 0 ? 0 : input.publicCount * syncRules.publicCountFloor;
  return input.expected >= floor;
}

/**
 * The starred lists of the audience (fiche 13, model §3, #114): three kinds
 * of plan, read in lots of 100 people via REST `GET /user/{github_id}/starred`
 * (100 stars per page, at most 30 pages / 3,000 entries scanned per person,
 * on the REST core quota with a 1,000-request reserve).
 */
export const starredPlanKinds = ['new', 'incremental', 'full'] as const;
export type StarredPlanKind = (typeof starredPlanKinds)[number];

export type StarredRunKind = 'starred_new' | 'starred_incremental' | 'starred_full';

/** The `sync_runs.kind` of a plan kind. */
export function starredRunKind(kind: StarredPlanKind): StarredRunKind {
  switch (kind) {
    case 'new':
      return 'starred_new';
    case 'incremental':
      return 'starred_incremental';
    case 'full':
      return 'starred_full';
  }
}

/** The plan kind of a `sync_runs.kind` of the starred lists, null for another kind. */
export function starredPlanKindOf(runKind: string): StarredPlanKind | null {
  return starredPlanKinds.find((kind) => starredRunKind(kind) === runKind) ?? null;
}

/** How a list is read (fiche 13): in full (`new`, `full`), or newest first down to `newest_starred_at`. */
export function starredReadMode(kind: StarredPlanKind): 'full' | 'incremental' {
  return kind === 'incremental' ? 'incremental' : 'full';
}

export const starredRules = {
  /** People per lot, by ranges of sorted ids (model §3). */
  lotSize: 100,
  /** Stars per REST page (`per_page=100`), newest first (fiche 13, #114). */
  pageSize: 100,
  /** Maximum REST pages per person (#114, double cap with `cap`). */
  maxPages: 30,
  /** Entries scanned at most per person (model §2.2, #114). */
  cap: 3000,
  /** REST core quota reserve left untouched by `sync.starred_lot` (500 for `people.orgs` + 500 for admin/lookups, #114). */
  restReserve: 1000,
  /** Usable REST requests per hour for `sync.starred_lot` (5,000 − 1,000 reserve, #114). */
  usableRestPerHour: 4000,
  /** Requests required before starting a new person (30 pages + confirmation + possible 401 retry, #114). */
  restPrePersonBudget: 32,
  /** Clock-skew margin added to `x-ratelimit-reset` (#114). */
  restResetMarginMs: 5_000,
  /** Share of `github_points_per_hour` allocated to `sync.starred_lot` so `people.orgs` keeps 20 % (#114). */
  hourlyCapShare: 0.8,
  /** Proactive renewal margin before installation token `expires_at` (#114). */
  tokenRenewBeforeExpiryMs: 5 * 60 * 1000,
  /** Minimum raw items on a page before 0 valid items triggers a systemic schema anomaly (#114). */
  minPageSizeForAllInvalidAnomaly: 10,
  /** Minimum raw items traversed before the 10 % invalid-item threshold triggers a systemic anomaly (#114). */
  minScannedForInvalidShareAnomaly: 100,
  /** Invalid-item share above which a person triggers a systemic schema anomaly (#114). */
  maxInvalidShare: 0.1,
  /** Consecutive systemic anomalies within one lot execution that fail the lot transiently (#114). */
  consecutiveAnomaliesLimit: 2,
  /** Maximum runtime of one `sync.starred_lot` attempt under its 4 h expiration before clean requeue (#113, #114). */
  maxLotRunMs: 3.5 * 60 * 60 * 1000,
  /** The metadata of a `github_repos` row are rewritten only when older than this (model §3). */
  metaStaleMs: 7 * DAY_MS,
  /** A pass without any lot finished for this long is closed `incomplete` by the next plan (lost lot). */
  lostPassMs: DAY_MS,
  /** Legacy GraphQL reserve factor kept exported for `ownRepoReserve` tests. */
  reserveFactor: 1.5,
  /** Topics read with each repository of a list (`github_repos.topics`). */
  topicsPerRepo: 20,
  /**
   * The schedules of the worker (model §3: `new` every day, `incremental`
   * every month but the months of a full reading, #91 (2), `full` on the
   * 1st of January, April, July and October), after the daily pass of the
   * "own" repositories (1 h UTC).
   */
  crons: { new: '0 2 * * *', incremental: '0 3 1 2,3,5,6,8,9,11,12 *', full: '0 4 1 1,4,7,10 *' },
  /** `views.refresh_repo_counts` every hour during the first pass (fiche 03). */
  hourlyRefreshCron: '0 * * * *',
} as const;

/** Staggered hourly cap for `sync.starred_lot` (`max(1, floor(0.8 × P))`), null when unconfigured (#114). */
export function starredHourlyCap(pointsPerHour: number | null): number | null {
  if (pointsPerHour === null) return null;
  return Math.max(1, Math.floor(pointsPerHour * starredRules.hourlyCapShare));
}

/** Indicative REST throughput per hour for Step 6 duration estimates (fiche 21, #114). */
export function starredEffectiveRatePerHour(pointsPerHour: number | null): number {
  const cap = starredHourlyCap(pointsPerHour);
  return cap === null ? starredRules.usableRestPerHour : Math.min(cap, starredRules.usableRestPerHour);
}

/**
 * Whether the REST core quota has reached its stop threshold for a task (#114):
 * checks both the real GitHub `remaining` against `reserve` (requiring `reserve + needed`
 * when `needed > 1`, or `> reserve` when `needed === 1`) and, when an hourly cap is set,
 * `cap - (limit - remaining) < min(needed, cap)`.
 */
export function restBudgetExhausted(
  rate: { remaining: number; limit?: number | null },
  options: { reserve: number; hourlyCap: number | null; needed?: number },
): boolean {
  const needed = options.needed ?? 1;
  if (needed > 1) {
    if (rate.remaining < options.reserve + needed) return true;
  } else if (rate.remaining <= options.reserve) {
    return true;
  }
  if (options.hourlyCap !== null && rate.limit != null) {
    const used = rate.limit - rate.remaining;
    const required = Math.min(needed, options.hourlyCap);
    if (options.hourlyCap - used < required) return true;
  }
  return false;
}

/**
 * Whether an HTTP `Link` header advertises `rel="next"` (#114).
 * Never extracts or follows the URL itself.
 */
export function hasNextLink(linkHeader: string | null | undefined): boolean {
  if (linkHeader === null || linkHeader === undefined || linkHeader === '') return false;
  return /<[^>]+>\s*;\s*[^,]*\brel="next"/i.test(linkHeader);
}

/**
 * The reserve that protects the "own" repositories (fiche 03, model §3):
 * 1.5 × the sum of `ceil(stargazer_count_api / 100)` of the "own"
 * repositories (a null count counts 0). The tasks of the starred lists stop
 * when the points left fall below it; `sync.own_repo` may use it.
 */
export function ownRepoReserve(stargazerCounts: readonly (number | null)[]): number {
  const pages = stargazerCounts.reduce<number>((sum, count) => sum + Math.ceil((count ?? 0) / syncRules.pageSize), 0);
  return starredRules.reserveFactor * pages;
}

/**
 * Whether `people.repos` stops on the GraphQL quota of its installation
 * (#148, model §3): the real reserve reached (`remaining <= reserve`, the
 * reserve being `500 + ownRepoReserve` of the projects of the installation),
 * or, when `github_points_per_hour` (P) is set and the limit of the hour
 * known, `max(1, floor(0.8 × P))` points used in the hour, so that 20 % of P
 * are always left to `sync.own_repo` and the job never starves.
 */
export function reposGraphqlBudgetExhausted(
  rate: { remaining: number; limit?: number | null },
  options: { reserve: number; pointsPerHour: number | null },
): boolean {
  const hourlyCap =
    options.pointsPerHour === null
      ? null
      : Math.max(1, Math.floor(options.pointsPerHour * syncRules.reposHourlyCapShare));
  return restBudgetExhausted(rate, { reserve: options.reserve, hourlyCap });
}

/**
 * The points left for the instance (model §3, P12): the `remaining` of
 * GraphQL's `rateLimit`, capped by `github_points_per_hour` when it is set
 * (the points already used in the hour, `limit − remaining`, count against
 * it).
 */
export function pointsLeft(rate: { remaining: number; limit: number | null }, pointsPerHour: number | null): number {
  if (pointsPerHour === null || rate.limit === null) return rate.remaining;
  return Math.min(rate.remaining, pointsPerHour - (rate.limit - rate.remaining));
}

/**
 * The state of a list after a reading (fiche 13): `capped` when the cap was
 * reached; an incremental reading that stopped at `newest_starred_at` keeps
 * a list `capped` (its old part was capped); otherwise `complete`.
 */
export function starredStateAfterRead(input: {
  mode: 'full' | 'incremental';
  previous: StarredReadState;
  reachedCap: boolean;
  stoppedAtPoint: boolean;
}): 'complete' | 'capped' {
  if (input.reachedCap) return 'capped';
  if (input.mode === 'incremental' && input.stoppedAtPoint && input.previous === 'capped') return 'capped';
  return 'complete';
}

/**
 * `sync_runs.detail` of a pass of the starred lists (fiche 13): why it closed
 * without its lots (`reason: 'lost'`), or when a running pass resumes after a
 * GitHub REST quota pause (`paused_until`, ISO datetime).
 */
export const starredRunDetailSchema = z.object({
  reason: z.enum(['lost']).optional(),
  paused_until: z.iso.datetime().nullable().optional(),
});
export type StarredRunDetail = z.infer<typeof starredRunDetailSchema>;

/** The detail of a starred pass as stored, read with its schema; an unreadable one reads as empty. */
export function readStarredRunDetail(detail: unknown): StarredRunDetail {
  return starredRunDetailSchema.catch({}).parse(detail);
}
