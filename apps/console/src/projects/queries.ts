import {
  type CompareRepoListView,
  type DashboardFilter,
  isEmptyDashboardFilter,
  type RepoReportPeriod,
  type ReportPeriod,
  type ReviewFilter,
} from '@gitaudience/shared';
import { keepPreviousData, type QueryClient, queryOptions } from '@tanstack/react-query';
import { ApiError } from '../api/client.js';
import { api } from '../api/v17.js';
import { pollInterval } from '../enrichment/screen.js';

/**
 * TanStack Query definitions for the v17 console.
 * Every project-scoped key starts with `['v17', 'project', slug, ...]` so
 * switching tabs never mixes caches between projects, and invalidation can
 * target a single project cleanly.
 */

export const POLL_MS = 3_000;
export const SETTINGS_POLL_MS = 2_000;
const POLL_LIMIT_MS = 10 * 60_000;

const retryNonClient = (count: number, error: unknown) =>
  !(error instanceof ApiError && error.status < 500) && count < 2;

// ---------- Global instance queries ----------

export const aboutQuery = queryOptions({
  queryKey: ['v17', 'about'],
  queryFn: ({ signal }) => api.about(signal),
  staleTime: 5 * 60_000,
});

export const projectsQuery = queryOptions({
  queryKey: ['v17', 'projects'],
  queryFn: ({ signal }) => api.projects(signal),
  staleTime: 30_000,
});

export const membersQuery = queryOptions({
  queryKey: ['v17', 'members'],
  queryFn: ({ signal }) => api.members(signal),
});

let appsWaitingSince: number | null = null;

export const githubAppsQuery = queryOptions({
  queryKey: ['v17', 'github', 'apps'],
  queryFn: ({ signal }) => api.githubApps(signal),
  refetchInterval: (query) => {
    const apps = query.state.data?.apps;
    if (apps === undefined) return false;
    const waiting = apps.some(
      (app) => app.status === 'exchanging' || (app.status === 'ready' && app.installations.length === 0),
    );
    if (!waiting) {
      appsWaitingSince = null;
      return false;
    }
    const now = Date.now();
    appsWaitingSince ??= now;
    return now - appsWaitingSince < POLL_LIMIT_MS ? POLL_MS : false;
  },
});

// ---------- Project-scoped queries ----------

export function projectQueryKey(slug: string) {
  return ['v17', 'project', slug] as const;
}

export function projectQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'detail'],
    queryFn: ({ signal }) => api.project(slug, signal),
    retry: false,
  });
}

export function configQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'config'],
    queryFn: ({ signal }) => api.config(slug, signal),
    retry: retryNonClient,
  });
}

/** A published version and its configuration (`GET …/config/versions/:version`): never changes once published. */
export function configVersionQuery(slug: string, version: number) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'config', 'version', version],
    queryFn: ({ signal }) => api.configVersion(slug, version, signal),
    staleTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Poll the competing repositories while one waits for its GitHub lookup, but only when the project has a connected
 * GitHub App: without one the worker skips the lookup until an App is installed, so polling would never end.
 */
export function compareReposPollMs(
  data: CompareRepoListView | undefined,
  appConnected: boolean,
  everyMs: number,
): number | false {
  return appConnected && data?.items.some((repo) => repo.lookupPending) === true ? everyMs : false;
}

export function compareReposQueryKey(slug: string) {
  return [...projectQueryKey(slug), 'compare-repos'] as const;
}

export function compareReposQuery(slug: string, appConnected: boolean) {
  return queryOptions({
    queryKey: compareReposQueryKey(slug),
    queryFn: ({ signal }) => api.compareRepos(slug, signal),
    retry: retryNonClient,
    refetchInterval: (query) => compareReposPollMs(query.state.data, appConnected, 1_500),
  });
}

export function tokensQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'tokens'],
    queryFn: ({ signal }) => api.tokens(slug, signal),
  });
}

export function alertsQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'alerts'],
    queryFn: ({ signal }) => api.alerts(slug, signal),
    staleTime: 60_000,
  });
}

export function onboardingProgressQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'onboarding-progress'],
    queryFn: ({ signal }) => api.onboardingProgress(slug, signal),
    refetchInterval: POLL_MS,
  });
}

export function enrichmentQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'enrichment'],
    queryFn: ({ signal }) => api.enrichment(slug, signal),
    retry: retryNonClient,
    refetchInterval: (query) => {
      if (query.state.error instanceof ApiError && query.state.error.status < 500) return false;
      return query.state.data === undefined ? false : pollInterval(query.state.data);
    },
  });
}

export function enrichmentProgressQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'enrichment-progress'],
    queryFn: ({ signal }) => api.enrichment(slug, signal),
    select: (view) => view.progress,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
}

// ---------- Reports ----------

function filterCacheKey(filter: DashboardFilter | undefined): string | null {
  return filter === undefined || isEmptyDashboardFilter(filter) ? null : JSON.stringify(filter);
}

export function dashboardQuery(slug: string, period: ReportPeriod, filter?: DashboardFilter) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'reports', 'dashboard', period, filterCacheKey(filter)],
    queryFn: ({ signal }) => api.dashboard(slug, period, filter, signal),
    placeholderData: keepPreviousData,
    retry: retryNonClient,
  });
}

export function factReportQuery(
  slug: string,
  fact: string,
  options: { repo?: number; filter?: DashboardFilter; limit?: number } = {},
) {
  return queryOptions({
    queryKey: [
      ...projectQueryKey(slug),
      'reports',
      'fact',
      fact,
      options.repo ?? 'all',
      filterCacheKey(options.filter),
      options.limit ?? null,
    ],
    queryFn: ({ signal }) => api.factReport(slug, fact, options, signal),
    placeholderData: keepPreviousData,
    retry: retryNonClient,
  });
}

export function repoAudienceQuery(slug: string, repo: number | undefined, period: RepoReportPeriod) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'reports', 'repo', repo ?? 'own', period],
    queryFn: ({ signal }) => api.repoReport(slug, repo, period, signal),
    placeholderData: keepPreviousData,
    retry: retryNonClient,
  });
}

export function overlapQuery(slug: string, repos: readonly number[], selected: number | 'all' | undefined) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'reports', 'overlap', repos.join(','), selected ?? null],
    queryFn: ({ signal }) =>
      api.overlapReport(slug, { repos, ...(selected === undefined ? {} : { selected }) }, signal),
    placeholderData: keepPreviousData,
    retry: retryNonClient,
  });
}

export function topReposQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'reports', 'top-repos'],
    queryFn: ({ signal }) => api.topRepos(slug, signal),
    retry: retryNonClient,
  });
}

export function geoQuery(slug: string, filter?: DashboardFilter) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'reports', 'geo', filterCacheKey(filter)],
    queryFn: ({ signal }) => api.geoReport(slug, filter, signal),
    placeholderData: keepPreviousData,
    retry: retryNonClient,
  });
}

export function profilesNavQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'reports', 'profiles'],
    queryFn: ({ signal }) => api.profileCounts(slug, signal),
    staleTime: 60_000,
    retry: retryNonClient,
  });
}

export function profileDetailQuery(slug: string, profileId: number) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'reports', 'profiles', profileId],
    queryFn: ({ signal }) => api.profileDetail(slug, profileId, signal),
    retry: retryNonClient,
  });
}

// ---------- Companies ----------

export function companiesSummaryQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'companies', 'summary'],
    queryFn: ({ signal }) => api.companiesSummary(slug, signal),
    retry: retryNonClient,
  });
}

export function companiesListQuery(slug: string, query: URLSearchParams) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'companies', 'list', query.toString()],
    queryFn: ({ signal }) => api.companies(slug, query, signal),
    placeholderData: keepPreviousData,
    retry: retryNonClient,
  });
}

export function companyQuery(slug: string, key: string, repo: number | undefined) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'companies', 'detail', key, repo ?? null],
    queryFn: ({ signal }) => api.company(slug, key, repo, signal),
    retry: retryNonClient,
  });
}

// ---------- People & Review ----------

export function peopleQuery(slug: string, query: URLSearchParams) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'people', 'list', query.toString()],
    queryFn: ({ signal }) => api.people(slug, query, signal),
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function labelsQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'people', 'labels'],
    queryFn: ({ signal }) => api.peopleLabels(slug, signal),
  });
}

export function savedFiltersQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'people', 'saved-filters'],
    queryFn: ({ signal }) => api.savedFilters(slug, signal),
  });
}

export function countriesQuery(slug: string) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'people', 'countries'],
    queryFn: ({ signal }) => api.geoReport(slug, undefined, signal),
    staleTime: 60_000,
  });
}

export function personQuery(slug: string, personId: number) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'people', 'person', personId],
    queryFn: ({ signal }) => api.person(slug, personId, signal),
    retry: false,
  });
}

export function reviewQuery(slug: string, filter: ReviewFilter, page: number) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'review', filter, page],
    queryFn: ({ signal }) => api.reviewQueue(slug, filter, page, signal),
    placeholderData: keepPreviousData,
  });
}

export function enrichmentCaseQuery(slug: string, enrichmentId: number) {
  return queryOptions({
    queryKey: [...projectQueryKey(slug), 'enrichments', enrichmentId],
    queryFn: ({ signal }) => api.enrichmentCase(slug, enrichmentId, signal),
  });
}

// ---------- Shared invalidation helpers ----------

export async function refreshCompareRepos(queryClient: QueryClient, slug: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: compareReposQueryKey(slug) }),
    queryClient.invalidateQueries({ queryKey: aboutQuery.queryKey }),
    queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports'] }),
  ]);
}

export async function refreshMembers(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: membersQuery.queryKey }),
    queryClient.invalidateQueries({ queryKey: aboutQuery.queryKey }),
    queryClient.invalidateQueries({ queryKey: ['v17', 'project'] }),
  ]);
}

export async function refreshProject(queryClient: QueryClient, slug: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: projectQuery(slug).queryKey }),
    queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey }),
    queryClient.invalidateQueries({ queryKey: aboutQuery.queryKey }),
  ]);
}

/** Detects `403 project_limit_exceeded` refusals from `ProjectLimitGuard`. */
export function isProjectLimitError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'project_limit_exceeded';
}

/** Extracts the project slug from a project-scoped query key (excluding `projectQuery(slug)` itself). */
export function projectSlugFromQueryKey(queryKey: readonly unknown[]): string | null {
  if (queryKey[0] !== 'v17' || queryKey[1] !== 'project') return null;
  if (typeof queryKey[2] !== 'string' || queryKey[2] === '') return null;
  if (queryKey[3] === 'detail') return null;
  return queryKey[2];
}

/** Invalide le projet actif et la liste des projets après un `403 project_limit_exceeded` (affiche `LimitBlockingModal`). */
export async function invalidateProjectLimit(queryClient: QueryClient, slug: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: projectQuery(slug).queryKey }),
    queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey }),
  ]);
}

/**
 * Global `QueryCache.onError` handler: any project-scoped query failing with
 * `403 project_limit_exceeded` refreshes the project detail and list so
 * `LimitBlockingModal` opens immediately even if other queries stay cached.
 */
export function projectLimitQueryErrorHandler(
  queryClient: QueryClient,
): (error: unknown, query: { queryKey: readonly unknown[] }) => void {
  return (error, query) => {
    if (!isProjectLimitError(error)) return;
    const slug = projectSlugFromQueryKey(query.queryKey);
    if (slug !== null) void invalidateProjectLimit(queryClient, slug);
  };
}

/** Invalidation centralisée des rapports (profils, tableau de bord, faits, géo) et des entreprises après mutation (#150). */
export async function refreshProfilesReports(queryClient: QueryClient, slug: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports'] }),
    queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'companies'] }),
  ]);
}
