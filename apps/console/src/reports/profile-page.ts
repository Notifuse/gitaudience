import {
  canonicalProfileFilter,
  DASHBOARD_FILTER_JSON_MAX,
  type DashboardFilter,
  dashboardFilterParamSchema,
  dashboardFilterSchema,
  isEmptyDashboardFilter,
  type PeopleFilter,
  type PeoplePageSize,
  type ProfileReportView,
  type ProfileSlice,
  peoplePageSizes,
  profileIdParamSchema,
  profileSliceListFilter,
  profileSliceReportFilter,
  profileSliceSchema,
  type ReportPeriod,
  reportPeriods,
  type StoredFact,
} from '@gitaudience/shared';
import type { CompaniesSearch } from '../companies/search.js';
import type { ListSearch } from '../people/list.js';
import { pruneFilterPaths } from './dashboard.js';

/**
 * Pure URL-search, effective-filter, empty-state, and focus-ordering helpers for
 * the dedicated target profile page (`/p/:slug/profiles/:profileId`, decision #150).
 */

export const PROFILE_PAGE_DEFAULT_SLICE: ProfileSlice = 'high_medium';
export const PROFILE_PAGE_DEFAULT_PAGE_SIZE: PeoplePageSize = 10;

export interface ProfilePageSearch {
  /** Default `'high_medium'` (omitted from canonical URL). */
  slice?: ProfileSlice;
  /** Default `'12m'` (omitted from canonical URL). */
  period?: ReportPeriod;
  /** Extra cross-filters (current profile always stripped). */
  filter?: DashboardFilter;
  /** Local shortlist search (only applies to shortlist & CSV export). */
  q?: string;
  /** Shortlist page (default 1, omitted when 1). */
  page?: number;
  /** Shortlist page size (default 10 on ProfilePage, omitted when 10). */
  page_size?: PeoplePageSize;
  /** Companies card page (default 1, omitted when 1). */
  cpage?: number;
}

/** Strictly parses a route `:profileId` segment (`1..2_147_483_647` decimal integer, no whitespace/hex/overflow). */
export function parseProfileIdParam(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const parsed = profileIdParamSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Strips any redundant `filter.profiles[profileId]` entry so `slice` stays the sole source of truth for the current profile. */
export function stripCurrentProfileFilter(
  filter: DashboardFilter | undefined,
  profileId: number,
): DashboardFilter | undefined {
  if (filter === undefined) return undefined;
  const key = String(profileId);
  if (filter.profiles === undefined || !(key in filter.profiles)) {
    return isEmptyDashboardFilter(filter) ? undefined : filter;
  }
  const restProfiles = Object.fromEntries(Object.entries(filter.profiles).filter(([id]) => id !== key));
  const { profiles: _old, ...rest } = filter;
  const next: DashboardFilter = Object.keys(restProfiles).length === 0 ? rest : { ...rest, profiles: restProfiles };
  return isEmptyDashboardFilter(next) ? undefined : next;
}

function positiveInt(value: unknown, max: number): number | undefined {
  const num = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof num === 'number' && Number.isInteger(num) && num >= 1 && num <= max ? num : undefined;
}

/** Validates and normalizes the URL search params of `/p/$slug/profiles/$profileId`. */
export function validateProfilePageSearch(raw: Record<string, unknown>, profileId?: number): ProfilePageSearch {
  const out: ProfilePageSearch = {};

  const slice = profileSliceSchema.safeParse(raw.slice);
  if (slice.success && slice.data !== PROFILE_PAGE_DEFAULT_SLICE) out.slice = slice.data;

  const period = raw.period;
  if (typeof period === 'string' && period !== '12m' && (reportPeriods as readonly string[]).includes(period)) {
    out.period = period as ReportPeriod;
  }

  let parsedFilter: DashboardFilter | undefined;
  const rawFilter = raw.filter;
  if (typeof rawFilter === 'string') {
    const res = dashboardFilterParamSchema.safeParse(rawFilter);
    if (res.success) parsedFilter = res.data;
  } else if (typeof rawFilter === 'object' && rawFilter !== null) {
    const res = dashboardFilterSchema.safeParse(rawFilter);
    if (res.success) parsedFilter = res.data;
  }
  if (parsedFilter !== undefined) {
    const cleaned = profileId === undefined ? parsedFilter : stripCurrentProfileFilter(parsedFilter, profileId);
    if (cleaned !== undefined && !isEmptyDashboardFilter(cleaned)) out.filter = cleaned;
  }

  const q = typeof raw.q === 'string' ? raw.q : undefined;
  if (q !== undefined && q.trim() !== '' && q.length <= 200) out.q = q;

  const page = positiveInt(raw.page, 1_000_000);
  if (page !== undefined && page > 1) out.page = page;

  const pageSize = positiveInt(raw.page_size, 50);
  if (
    pageSize !== undefined &&
    peoplePageSizes.includes(pageSize as PeoplePageSize) &&
    pageSize !== PROFILE_PAGE_DEFAULT_PAGE_SIZE
  ) {
    out.page_size = pageSize as PeoplePageSize;
  }

  const cpage = positiveInt(raw.cpage, 10_000);
  if (cpage !== undefined && cpage > 1) out.cpage = cpage;

  return out;
}

/** Effective `DashboardFilter` sent to `GET /reports/dashboard`, `/reports/fact`, and `/reports/geo`. */
export function profilePageReportFilter(
  profileId: number,
  slice: ProfileSlice,
  extraFilter: DashboardFilter | undefined,
): DashboardFilter {
  const cleaned = stripCurrentProfileFilter(extraFilter, profileId);
  const profileCriterion = canonicalProfileFilter(profileSliceReportFilter(slice));
  return {
    ...(cleaned ?? {}),
    profiles: {
      ...(cleaned?.profiles ?? {}),
      [String(profileId)]: profileCriterion,
    },
  };
}

/**
 * Effective `PeopleFilter` sent to `GET /people`, `GET /export.csv`, and « Open in Stargazers »:
 * - merges `profileSliceListFilter(slice)` (omitted for `all` so the full audience is listed with « Not scored » at bottom),
 * - injects `states: ['done']` whenever any fact filter (`extraFilter.facts`) is active so shortlist & export
 *   align strictly with filtered reports and companies (#150, reserve #1 & #3).
 */
export function profilePageShortlistFilter(
  profileId: number,
  slice: ProfileSlice,
  extraFilter: DashboardFilter | undefined,
): PeopleFilter {
  const cleaned = stripCurrentProfileFilter(extraFilter, profileId);
  const sliceCriterion = profileSliceListFilter(slice);
  const profiles: Record<string, ReturnType<typeof canonicalProfileFilter>> = {
    ...(cleaned?.profiles ?? {}),
    ...(sliceCriterion === undefined ? {} : { [String(profileId)]: canonicalProfileFilter(sliceCriterion) }),
  };
  const hasFactFilter = cleaned?.facts !== undefined && Object.keys(cleaned.facts).length > 0;
  const next: PeopleFilter = {
    ...(cleaned ?? {}),
    ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
    ...(hasFactFilter ? { states: ['done'] } : {}),
  };
  if (Object.keys(profiles).length === 0) delete next.profiles;
  return next;
}

/** Checks `DASHBOARD_FILTER_JSON_MAX` AFTER injecting the current profile slice criterion (and `states: ['done']` if applicable). */
export function profilePageFilterTooLong(
  profileId: number,
  slice: ProfileSlice,
  extraFilter: DashboardFilter | undefined,
): boolean {
  const reportJson = JSON.stringify(profilePageReportFilter(profileId, slice, extraFilter));
  if (reportJson.length > DASHBOARD_FILTER_JSON_MAX) return true;
  const shortlistJson = JSON.stringify(profilePageShortlistFilter(profileId, slice, extraFilter));
  return shortlistJson.length > DASHBOARD_FILTER_JSON_MAX;
}

/**
 * Surgically removes obsolete extra criteria reported in `details.paths` while ALWAYS preserving
 * the implicit current profile slice (`slice`) — never touches `slice` or current profile id.
 */
export function pruneProfilePageExtraFilter(
  profileId: number,
  extraFilter: DashboardFilter | undefined,
  invalidPaths: readonly string[],
): DashboardFilter | undefined {
  const withoutSelf = invalidPaths.filter((path) => path !== `profiles.${profileId}`);
  const pruned = pruneFilterPaths(extraFilter, withoutSelf);
  return stripCurrentProfileFilter(pruned, profileId);
}

/** Builds the `ListSearch` for « Open in Stargazers » (carries effective shortlist filter, `q`, and `sort=profile:<id>`). */
export function profilePageStargazersSearch(
  profileId: number,
  slice: ProfileSlice,
  extraFilter: DashboardFilter | undefined,
  q: string | undefined,
): ListSearch {
  const filter = profilePageShortlistFilter(profileId, slice, extraFilter);
  const trimmedQ = q?.trim() ?? '';
  return {
    ...(Object.keys(filter).length === 0 ? {} : { filter }),
    ...(trimmedQ === '' ? {} : { q: trimmedQ }),
    sort: `profile:${profileId}`,
  };
}

/** Builds the `CompaniesSearch` for « View in Companies » (carries `profile`, `profile_slice`, and `people_filter`). */
export function profilePageCompaniesSearch(
  profileId: number,
  slice: ProfileSlice,
  extraFilter: DashboardFilter | undefined,
): CompaniesSearch {
  const cleaned = stripCurrentProfileFilter(extraFilter, profileId);
  return {
    profile: profileId,
    ...(slice === PROFILE_PAGE_DEFAULT_SLICE ? {} : { profile_slice: slice }),
    ...(cleaned !== undefined && !isEmptyDashboardFilter(cleaned) ? { people_filter: cleaned } : {}),
  };
}

/** Count displayed on each slice tab from `ProfileReportView['counts']`. */
export function profileSliceCount(counts: ProfileReportView['counts'], slice: ProfileSlice): number {
  switch (slice) {
    case 'high_medium':
      return counts.high + counts.medium;
    case 'high':
      return counts.high;
    case 'medium':
      return counts.medium;
    case 'stale':
      return counts.stale;
    case 'all':
      return counts.audience;
  }
}

export type ProfileEmptyState = 'empty_audience' | 'day_one' | 'manual_before_first_done' | 'empty_slice' | 'ready';

/**
 * Classifies the 4 distinct empty states of `ProfilePage` (#150):
 * 1. `empty_audience`: `counts.audience === 0`;
 * 2. `day_one`: `counts.audience > 0 && counts.enriched === 0 && scoredTotal === 0`;
 * 3. `manual_before_first_done`: `counts.enriched === 0 && scoredTotal > 0` (manual overrides exist before first `done`);
 * 4. `empty_slice`: `counts.enriched > 0` and the active slice has 0 matching people (unfiltered slice count is 0);
 * 5. `ready`: normal populated view.
 */
export function profileEmptyState(counts: ProfileReportView['counts'], slice: ProfileSlice): ProfileEmptyState {
  if (counts.audience === 0) return 'empty_audience';
  const scoredTotal = counts.high + counts.medium + counts.low + counts.unknown + counts.stale;
  if (counts.enriched === 0) {
    return scoredTotal === 0 ? 'day_one' : 'manual_before_first_done';
  }
  if (profileSliceCount(counts, slice) === 0) return 'empty_slice';
  return 'ready';
}

/**
 * Orders distributable facts for the analytical portrait of `ProfilePage`:
 * 1. Distributable (`type !== 'text'`) facts referenced in `profile.focus` (deduplicated, in focus order);
 * 2. Remaining distributable published facts (in config order).
 * Returns `{ focusFactKeys, orderedFactKeys }`.
 */
export function profilePortraitFacts(
  detail: Pick<ProfileReportView, 'profile'>,
  publishedFacts: readonly StoredFact[],
): { focusFactKeys: ReadonlySet<string>; orderedFactKeys: string[] } {
  const distributable = publishedFacts.filter((fact) => fact.type !== 'text');
  const distSet = new Set(distributable.map((fact) => fact.key));
  const focusKeys: string[] = [];
  const focusSeen = new Set<string>();
  for (const ref of detail.profile.focus) {
    if (!distSet.has(ref.fact_key) || focusSeen.has(ref.fact_key)) continue;
    focusSeen.add(ref.fact_key);
    focusKeys.push(ref.fact_key);
  }
  const rest = distributable.map((fact) => fact.key).filter((key) => !focusSeen.has(key));
  return {
    focusFactKeys: focusSeen,
    orderedFactKeys: [...focusKeys, ...rest],
  };
}

/** Priority 1 (`detail` + `shortlist`) must have settled for the current scope before Priority 2 starts (#150). */
export function isPriority1Settled(state: {
  blocked: boolean;
  filterTooLong: boolean;
  detailData: boolean;
  detailFetching: boolean;
  shortlistPending: boolean;
  shortlistFetching: boolean;
  shortlistPlaceholder: boolean;
}): boolean {
  if (state.blocked || state.filterTooLong) return false;
  if (!state.detailData || state.detailFetching) return false;
  return !state.shortlistPending && !state.shortlistFetching && !state.shortlistPlaceholder;
}

/** A staggered `FactCard` may advance the batch only when enabled and holding a non-placeholder result. */
export function factCardIsSettled(state: {
  enabled: boolean;
  isFetching: boolean;
  isPlaceholderData: boolean;
  isSuccess: boolean;
  isError: boolean;
}): boolean {
  return state.enabled && !state.isFetching && !state.isPlaceholderData && (state.isSuccess || state.isError);
}

/** Returns the clamped last page when an empty page is beyond `total`, or `null` when already in bounds. */
export function clampedOutOfBoundsPage(
  page: number,
  itemCount: number,
  total: number,
  pageSize: number,
): number | null {
  if (itemCount > 0 || total <= 0 || pageSize <= 0) return null;
  const maxPage = Math.max(1, Math.ceil(total / pageSize));
  return page > maxPage ? maxPage : null;
}

export interface StaggeredProgress {
  key: string | null;
  settled: readonly string[];
}

/** Synchronously computes how many staggered cards are unlocked for the active filter generation. */
export function staggeredUnlockedCount(
  progress: StaggeredProgress,
  generationKey: string | null,
  totalCards: number,
  batchSize = 2,
): number {
  if (generationKey === null || totalCards <= 0) return 0;
  const settledCount = progress.key === generationKey ? progress.settled.length : 0;
  return Math.min(totalCards, settledCount + batchSize);
}

/** Records a card settlement only if its generation still matches the active filter generation. */
export function recordStaggeredSettlement(
  progress: StaggeredProgress,
  activeGenerationKey: string | null,
  forGenerationKey: string,
  factKey: string,
): StaggeredProgress {
  if (activeGenerationKey === null || activeGenerationKey !== forGenerationKey) return progress;
  const base = progress.key === forGenerationKey ? progress.settled : [];
  if (base.includes(factKey)) {
    return progress.key === forGenerationKey ? progress : { key: forGenerationKey, settled: base };
  }
  return { key: forGenerationKey, settled: [...base, factKey] };
}
