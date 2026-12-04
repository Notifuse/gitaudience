import { EditOutlined, FilterOutlined } from '@ant-design/icons';
import {
  type CompanyItem,
  type DashboardFilter,
  type DashboardView,
  type DraftProfile,
  isEmptyDashboardFilter,
  type PeoplePageSize,
  type ProfileFocusDiagnostic,
  type ProfileReportView,
  type ProfileSlice,
  type ProfileTrendQuarter,
  peoplePageSizes,
  profileFocusIndex,
  REPORT_MIN_GROUP,
  type ReportPeriod,
  roleAllows,
  type StoredFact,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate } from '@tanstack/react-router';
import { Button, Input, Tooltip } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { bestCell, companiesQuery } from '../../companies/search.js';
import { CompanyCountries } from '../../components/CompanyCountries.js';
import { boxBorder, pageShell, pillInfo, segmentGroup, segmentItem, segmentItemActive } from '../../components/ui.js';
import { editableConfig, type ProfileRefusal, profileRefusalOf } from '../../config/instructions.js';
import { type ConsoleLocale, normalizeConsoleLocale } from '../../i18n/locale.js';
import { exportHref, listQuery } from '../../people/list.js';
import { useProject } from '../../projects/context.js';
import {
  companiesListQuery,
  compareReposQuery,
  compareReposQueryKey,
  configQuery,
  dashboardQuery,
  invalidateProjectLimit,
  isProjectLimitError,
  peopleQuery,
  profileDetailQuery,
  profilesNavQuery,
  projectQueryKey,
} from '../../projects/queries.js';
import {
  invalidFilterPaths,
  scrollToDashboardTop,
  toggleCountry,
  toggleFactUnknown,
  toggleFactValue,
  toggleProfile,
} from '../../reports/dashboard.js';
import type { FactBarRow } from '../../reports/facts.js';
import {
  clampedOutOfBoundsPage,
  isPriority1Settled,
  PROFILE_PAGE_DEFAULT_PAGE_SIZE,
  PROFILE_PAGE_DEFAULT_SLICE,
  type ProfilePageSearch,
  profileEmptyState,
  profilePageCompaniesSearch,
  profilePageFilterTooLong,
  profilePageReportFilter,
  profilePageShortlistFilter,
  profilePageStargazersSearch,
  profilePortraitFacts,
  profileSliceCount,
  pruneProfilePageExtraFilter,
  recordStaggeredSettlement,
  type StaggeredProgress,
  staggeredUnlockedCount,
  stripCurrentProfileFilter,
} from '../../reports/profile-page.js';
import { palette } from '../../theme/palette.js';
import { CompanyDrawer } from '../companies/panel.js';
import { useCompanyTexts } from '../companies/texts.js';
import { ProfileModal } from '../onboarding/ProfileModal.js';
import { Banner, ReloadButton } from '../onboarding/ui.js';
import { ExportModal } from '../people/list-modals.js';
import { PersonDrawerHost } from '../people/PersonDrawerHost.js';
import { StargazersTable } from '../people/StargazersTable.js';
import {
  h1,
  LevelTag,
  muted,
  Notice,
  Pager,
  small,
  table,
  tableSmall,
  tag,
  tagBlue,
  tagGold,
  tagGreen,
  td,
  tdSmall,
  th,
  thSmall,
  useDates,
  useShown,
} from '../people/ui.js';
import { DashboardFilterBar } from './DashboardFilterBar.js';
import { levelColors, OverlapCard } from './DashboardPage.js';
import { GeoSection } from './GeoPage.js';
import {
  CardLoading,
  card,
  DescriptionsAsTips,
  Empty,
  FactCard,
  LoadFailure,
  ReportCard,
  useFactConfig,
  useNumbers,
  usePersonLabel,
} from './ui.js';

const PRIORITY_2_DEBOUNCE_MS = 120;
const COMPANIES_PAGE_SIZES = [10, 25, 50] as const;

function usePropagateProjectLimit(slug: string, errors: readonly unknown[]) {
  const queryClient = useQueryClient();
  const limitError = errors.find(isProjectLimitError);
  const handledRef = useRef<unknown>(null);
  useEffect(() => {
    if (limitError === undefined || handledRef.current === limitError) return;
    handledRef.current = limitError;
    void invalidateProjectLimit(queryClient, slug);
  }, [limitError, queryClient, slug]);
}

/**
 * `/p/$slug/profiles` index redirect (decision #150):
 * Waits for `profilesNavQuery(slug)` before deciding:
 * - read error -> shows explicit error + Retry (never redirects wrongly);
 * - non-empty list -> redirects to first active profile by `displayOrder`;
 * - truly empty list -> redirects to `/p/$slug`.
 */
export function ProfilesIndexRedirect() {
  const { slug, project } = useProject();
  const blocked = project.limit.blockedByLimit;
  const profilesNav = useQuery({
    ...profilesNavQuery(slug),
    enabled: !blocked,
  });
  usePropagateProjectLimit(slug, [profilesNav.error]);

  if (blocked) return null;
  if (profilesNav.isPending) {
    return (
      <main className={pageShell}>
        <section className={card}>
          <CardLoading />
        </section>
      </main>
    );
  }
  if (profilesNav.isError || profilesNav.data === undefined) {
    return (
      <main className={pageShell}>
        <LoadFailure error={profilesNav.error} onRetry={() => void profilesNav.refetch()} />
      </main>
    );
  }
  const first = profilesNav.data.profiles[0];
  if (first === undefined) {
    return <Navigate to="/p/$slug" params={{ slug }} replace />;
  }
  return <Navigate to="/p/$slug/profiles/$profileId" params={{ slug, profileId: String(first.profileId) }} replace />;
}

/**
 * Dedicated autonomous page for a target profile (`/p/:slug/profiles/:profileId`, decision #150).
 */
export function ProfilePage({
  profileId,
  search = {},
  onSearch,
}: {
  profileId: number;
  search?: ProfilePageSearch;
  onSearch?: (next: ProfilePageSearch, options?: { replace?: boolean }) => void;
}) {
  const { slug, project, isDemo } = useProject();
  const { t, i18n } = useLingui();
  const locale: ConsoleLocale = normalizeConsoleLocale(i18n.locale);
  const shown = useShown();
  const { n } = useNumbers();
  const queryClient = useQueryClient();

  const blocked = project.limit.blockedByLimit;
  const slice: ProfileSlice = search.slice ?? PROFILE_PAGE_DEFAULT_SLICE;
  const period: ReportPeriod = search.period ?? '12m';
  const extraFilter = useMemo(() => stripCurrentProfileFilter(search.filter, profileId), [search.filter, profileId]);
  const hasExtraFilter = !isEmptyDashboardFilter(extraFilter);
  const page = search.page ?? 1;
  const pageSize: PeoplePageSize = search.page_size ?? PROFILE_PAGE_DEFAULT_PAGE_SIZE;
  const cpage = search.cpage ?? 1;

  const [typedQ, setTypedQ] = useState(search.q ?? '');
  const [companyPageSize, setCompanyPageSize] = useState<number>(COMPANIES_PAGE_SIZES[0]);
  const [openCompanyKey, setOpenCompanyKey] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [editRefusal, setEditRefusal] = useState<ProfileRefusal | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [obsoleteForKey, setObsoleteForKey] = useState<string | null>(null);
  const [tooLongForKey, setTooLongForKey] = useState<string | null>(null);

  const pageScopeKey = `${slug}:${profileId}`;
  const obsoleteNotice = obsoleteForKey === pageScopeKey;
  const tooLongNotice = tooLongForKey === pageScopeKey;

  // Strip redundant `filter.profiles[profileId]` from URL if present on arrival.
  useEffect(() => {
    if (search.filter?.profiles !== undefined && String(profileId) in search.filter.profiles) {
      const { filter: _old, ...rest } = search;
      onSearch?.(extraFilter === undefined ? rest : { ...rest, filter: extraFilter }, { replace: true });
    }
  }, [search, profileId, extraFilter, onSearch]);

  // 500-limit transitions: close modals/drawers, cancel in-flight queries on block, refresh on unblock.
  const prevBlockedRef = useRef(blocked);
  useEffect(() => {
    const wasBlocked = prevBlockedRef.current;
    prevBlockedRef.current = blocked;
    if (blocked) {
      setOpenCompanyKey(null);
      setEditOpen(false);
      setExportOpen(false);
      void queryClient.cancelQueries({ queryKey: [...projectQueryKey(slug), 'reports'] });
      void queryClient.cancelQueries({ queryKey: [...projectQueryKey(slug), 'people', 'list'] });
      void queryClient.cancelQueries({ queryKey: [...projectQueryKey(slug), 'companies', 'list'] });
      void queryClient.cancelQueries({ queryKey: configQuery(slug).queryKey });
      void queryClient.cancelQueries({ queryKey: compareReposQueryKey(slug) });
    } else if (wasBlocked && !blocked) {
      void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports'] });
      void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people', 'list'] });
      void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'companies', 'list'] });
      void queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey });
      void queryClient.invalidateQueries({ queryKey: compareReposQueryKey(slug) });
    }
  }, [blocked, queryClient, slug]);

  // Keep local search input synced with URL `q` and debounce changes back to URL.
  const addressQ = search.q ?? '';
  const lastSentQ = useRef(addressQ);
  useEffect(() => {
    if (addressQ !== lastSentQ.current) {
      lastSentQ.current = addressQ;
      setTypedQ(addressQ);
    }
  }, [addressQ]);

  const commitSearch = useCallback(
    (next: ProfilePageSearch, options?: { replace?: boolean }) => {
      const cleaned: ProfilePageSearch = {};
      if (next.slice !== undefined && next.slice !== PROFILE_PAGE_DEFAULT_SLICE) cleaned.slice = next.slice;
      if (next.period !== undefined && next.period !== '12m') cleaned.period = next.period;
      const stripped = stripCurrentProfileFilter(next.filter, profileId);
      if (stripped !== undefined && !isEmptyDashboardFilter(stripped)) cleaned.filter = stripped;
      const q = next.q?.trim() ?? '';
      if (q !== '') cleaned.q = q;
      if (next.page !== undefined && next.page > 1) cleaned.page = next.page;
      if (next.page_size !== undefined && next.page_size !== PROFILE_PAGE_DEFAULT_PAGE_SIZE) {
        cleaned.page_size = next.page_size;
      }
      if (next.cpage !== undefined && next.cpage > 1) cleaned.cpage = next.cpage;
      onSearch?.(cleaned, options);
    },
    [onSearch, profileId],
  );

  useEffect(() => {
    if (typedQ === lastSentQ.current) return;
    const timer = setTimeout(() => {
      lastSentQ.current = typedQ;
      const { page: _page, ...rest } = search;
      commitSearch({ ...rest, q: typedQ.trim() === '' ? undefined : typedQ }, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [typedQ, search, commitSearch]);

  const effectiveReportFilter = useMemo(
    () => profilePageReportFilter(profileId, slice, extraFilter),
    [profileId, slice, extraFilter],
  );
  const effectiveShortlistFilter = useMemo(
    () => profilePageShortlistFilter(profileId, slice, extraFilter),
    [profileId, slice, extraFilter],
  );
  const filterTooLong = useMemo(
    () => profilePageFilterTooLong(profileId, slice, extraFilter),
    [profileId, slice, extraFilter],
  );

  // ---------- Priority 1 queries (immediate) ----------
  const me = useQuery(meQuery);
  const config = useQuery({ ...configQuery(slug), enabled: !blocked });
  const detail = useQuery({ ...profileDetailQuery(slug, profileId), enabled: !blocked });
  const profilesNav = useQuery({ ...profilesNavQuery(slug), enabled: !blocked });
  const compareRepos = useQuery({
    ...compareReposQuery(slug, project.githubAppConnected),
    enabled: !blocked,
  });

  const shortlistParams = useMemo(
    () =>
      listQuery({
        filter: effectiveShortlistFilter,
        q: search.q,
        sort: `profile:${profileId}`,
        page,
        page_size: pageSize,
      }),
    [effectiveShortlistFilter, search.q, profileId, page, pageSize],
  );
  const shortlist = useQuery({
    ...peopleQuery(slug, shortlistParams),
    enabled:
      !blocked &&
      !filterTooLong &&
      !(detail.isError && detail.error instanceof ApiError && detail.error.code === 'not_found'),
  });

  // ---------- Priority 2 progressive loading (debounced after Priority 1 detail + shortlist settle) ----------
  const analyticalBaseKey = useMemo(
    () => `${pageScopeKey}:${slice}:${period}:${JSON.stringify(effectiveReportFilter)}:${cpage}:${companyPageSize}`,
    [pageScopeKey, slice, period, effectiveReportFilter, cpage, companyPageSize],
  );
  const scopeTransitionRef = useRef<{ baseKey: string; epoch: number }>({ baseKey: analyticalBaseKey, epoch: 1 });
  if (scopeTransitionRef.current.baseKey !== analyticalBaseKey) {
    scopeTransitionRef.current = { baseKey: analyticalBaseKey, epoch: scopeTransitionRef.current.epoch + 1 };
  }
  const scopeEpoch = scopeTransitionRef.current.epoch;
  const analyticalTargetKey = `${scopeEpoch}:${analyticalBaseKey}`;
  const priority1Settled = isPriority1Settled({
    blocked,
    filterTooLong,
    detailData: detail.data !== undefined,
    detailFetching: detail.isFetching,
    shortlistPending: shortlist.isPending,
    shortlistFetching: shortlist.isFetching,
    shortlistPlaceholder: shortlist.isPlaceholderData,
  });
  const [settledAnalyticalKey, setSettledAnalyticalKey] = useState<string | null>(null);
  const firstPriority2 = useRef(true);
  const lastScopeKeyRef = useRef(pageScopeKey);
  if (lastScopeKeyRef.current !== pageScopeKey) {
    lastScopeKeyRef.current = pageScopeKey;
    firstPriority2.current = true;
  }
  useEffect(() => {
    if (blocked || detail.data === undefined || filterTooLong) {
      setSettledAnalyticalKey(null);
      return;
    }
    if (settledAnalyticalKey === analyticalTargetKey) return;
    if (!priority1Settled) return;
    if (firstPriority2.current) {
      firstPriority2.current = false;
      setSettledAnalyticalKey(analyticalTargetKey);
      return;
    }
    const timer = setTimeout(() => {
      setSettledAnalyticalKey(analyticalTargetKey);
    }, PRIORITY_2_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [blocked, detail.data, filterTooLong, analyticalTargetKey, settledAnalyticalKey, priority1Settled]);

  const priority2Ready =
    !blocked && detail.data !== undefined && !filterTooLong && settledAnalyticalKey === analyticalTargetKey;

  const dashboard = useQuery({
    ...dashboardQuery(slug, period, effectiveReportFilter),
    enabled: priority2Ready,
  });

  const companiesParams = useMemo(() => {
    const params = companiesQuery({
      profile: profileId,
      ...(slice === PROFILE_PAGE_DEFAULT_SLICE ? {} : { profile_slice: slice }),
      ...(extraFilter === undefined ? {} : { people_filter: extraFilter }),
      ...(cpage > 1 ? { page: cpage } : {}),
    });
    params.set('page_size', String(companyPageSize));
    return params;
  }, [profileId, slice, extraFilter, cpage, companyPageSize]);

  const companies = useQuery({
    ...companiesListQuery(slug, companiesParams),
    enabled: priority2Ready,
  });

  // Surgical pruning of obsolete extra filters from URL (`details.paths`) while preserving `slice`.
  const invalidPaths = useMemo(
    () => (hasExtraFilter && dashboard.isError ? invalidFilterPaths(dashboard.error) : null),
    [hasExtraFilter, dashboard.isError, dashboard.error],
  );
  useEffect(() => {
    if (invalidPaths === null) return;
    const pruned = pruneProfilePageExtraFilter(profileId, extraFilter, invalidPaths);
    setObsoleteForKey(pageScopeKey);
    const { page: _p, cpage: _cp, ...rest } = search;
    commitSearch({ ...rest, filter: pruned }, { replace: true });
  }, [invalidPaths, profileId, extraFilter, pageScopeKey, search, commitSearch]);

  // Clamp shortlist page if beyond last page (never clamp on placeholder data).
  useEffect(() => {
    if (shortlist.isPlaceholderData) return;
    const data = shortlist.data;
    if (data === undefined || data.items.length > 0 || data.total === 0 || data.pages === 0) return;
    if (page > data.pages) commitSearch({ ...search, page: data.pages }, { replace: true });
  }, [shortlist.isPlaceholderData, shortlist.data, page, search, commitSearch]);

  // Clamp companies page if beyond last page (never clamp on placeholder data).
  useEffect(() => {
    if (companies.isPlaceholderData) return;
    const data = companies.data;
    if (data === undefined) return;
    const nextPage = clampedOutOfBoundsPage(cpage, data.items.length, data.total, data.pageSize);
    if (nextPage !== null) commitSearch({ ...search, cpage: nextPage }, { replace: true });
  }, [companies.isPlaceholderData, companies.data, cpage, search, commitSearch]);

  // ---------- Mutations (Edit profile & Export CSV) ----------
  const canEdit = (me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'administer')) || isDemo;

  const saveProfile = useMutation({
    mutationFn: (draft: DraftProfile) => api.updateProfile(slug, profileId, draft),
    onMutate: () => setEditRefusal(null),
    onSuccess: async () => {
      setEditOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey }),
        queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports'] }),
        queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people', 'list'] }),
        queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'companies', 'list'] }),
      ]);
    },
    onError: (error) => {
      if (isProjectLimitError(error)) {
        setEditOpen(false);
        void invalidateProjectLimit(queryClient, slug);
        return;
      }
      setEditRefusal(profileRefusalOf(error));
    },
  });

  const exporting = useRef<AbortController | null>(null);
  const exportRun = useMutation({
    mutationFn: ({ emails, signal }: { emails: boolean; signal: AbortSignal }) =>
      api.exportCsv(
        exportHref(slug, { filter: effectiveShortlistFilter, q: search.q, sort: `profile:${profileId}` }, emails),
        signal,
      ),
    onSuccess: (file, { signal }) => {
      if (signal.aborted) return;
      exporting.current = null;
      const url = URL.createObjectURL(file);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `gitaudience-${slug}-profile-${profileId}.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setExportOpen(false);
    },
    onError: (error) => {
      if (isProjectLimitError(error)) {
        setExportOpen(false);
        void invalidateProjectLimit(queryClient, slug);
      }
    },
  });

  // Propagate any 403 project_limit_exceeded from any query or mutation on the page.
  usePropagateProjectLimit(slug, [
    detail.error,
    shortlist.error,
    dashboard.error,
    companies.error,
    profilesNav.error,
    config.error,
    compareRepos.error,
    saveProfile.error,
    exportRun.error,
  ]);
  useEffect(() => () => exporting.current?.abort(), []);
  const closeExport = () => {
    exporting.current?.abort();
    exporting.current = null;
    exportRun.reset();
    setExportOpen(false);
  };
  const startExport = (emails: boolean) => {
    exporting.current?.abort();
    const controller = new AbortController();
    exporting.current = controller;
    exportRun.mutate({ emails, signal: controller.signal });
  };

  // ---------- Handlers for filter & slice changes ----------
  const selectSlice = useCallback(
    (nextSlice: ProfileSlice) => {
      const { page: _p, cpage: _cp, ...rest } = search;
      commitSearch({ ...rest, slice: nextSlice });
    },
    [search, commitSearch],
  );

  const updateExtraFilter = useCallback(
    (nextFilter: DashboardFilter | undefined, options?: { replace?: boolean; scrollTop?: boolean }) => {
      const stripped = stripCurrentProfileFilter(nextFilter, profileId);
      if (profilePageFilterTooLong(profileId, slice, stripped)) {
        setTooLongForKey(pageScopeKey);
        return;
      }
      setTooLongForKey(null);
      const { page: _p, cpage: _cp, ...rest } = search;
      commitSearch({ ...rest, filter: stripped }, options);
      if (options?.scrollTop === true) scrollToDashboardTop();
    },
    [profileId, slice, pageScopeKey, search, commitSearch],
  );

  const factConfig = useFactConfig();
  const handleToggleBar = useCallback(
    (factKey: string, criterion: NonNullable<FactBarRow['filter']>) => {
      const isList = factConfig.facts.find((fact) => fact.key === factKey)?.type === 'list';
      const result =
        'unknown' in criterion
          ? toggleFactUnknown(extraFilter, factKey)
          : toggleFactValue(extraFilter, factKey, criterion.values[0], { list: isList });
      updateExtraFilter(result.next, { scrollTop: result.added });
    },
    [factConfig.facts, extraFilter, updateExtraFilter],
  );

  const handleToggleCountry = useCallback(
    (code: string) => {
      const result = toggleCountry(extraFilter, code);
      updateExtraFilter(result.next, { scrollTop: result.added });
    },
    [extraFilter, updateExtraFilter],
  );

  const onFactGone = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports'] });
    void queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey });
  }, [queryClient, slug]);

  // ---------- Blocked / Loading / 404 / Archived gates ----------
  if (blocked) return null;

  if (detail.isError && detail.error instanceof ApiError && detail.error.code === 'not_found') {
    if (config.isPending) {
      return (
        <main className={pageShell}>
          <section className={card}>
            <CardLoading />
          </section>
        </main>
      );
    }
    const archivedProfile = config.data?.profiles.find((p) => p.id === profileId && p.archivedAt !== null);
    if (archivedProfile !== undefined) {
      return (
        <main className={pageShell}>
          <section
            data-testid="profile-archived-state"
            className={`${card} flex max-w-[580px] flex-col items-start gap-3 p-6`}
          >
            <h1 className={h1}>
              <Trans>This target profile is archived</Trans>
            </h1>
            <span className={muted}>
              <Trans>
                Its scores are no longer calculated or displayed. You can reactivate it from Agent instructions or
                return to the dashboard.
              </Trans>
            </span>
            <div className="flex flex-wrap items-center gap-3 pt-1">
              {canEdit ? (
                <Link to="/p/$slug/settings/profiles" params={{ slug }} className="font-medium text-primary-text">
                  <Trans>Go to Target profiles</Trans> →
                </Link>
              ) : null}
              <Link to="/p/$slug" params={{ slug }} className="font-medium text-primary-text">
                <Trans>Back to dashboard</Trans>
              </Link>
            </div>
          </section>
        </main>
      );
    }
    const activeList = profilesNav.data?.profiles ?? [];
    return (
      <main className={pageShell}>
        <section
          data-testid="profile-not-found-state"
          className={`${card} flex max-w-[580px] flex-col items-start gap-3 p-6`}
        >
          <h1 className={h1}>
            <Trans>Target profile not found</Trans>
          </h1>
          <span className={muted}>
            <Trans>This target profile does not exist or is no longer available in this project.</Trans>
          </span>
          {activeList.length > 0 ? (
            <div className="flex flex-wrap gap-2 pt-1">
              {activeList.map((item) => (
                <Link
                  key={item.profileId}
                  to="/p/$slug/profiles/$profileId"
                  params={{ slug, profileId: String(item.profileId) }}
                  className="rounded-field bg-primary-soft px-3 py-1 text-body font-medium text-primary-text no-underline hover:bg-primary-light hover:no-underline"
                >
                  {shown(item.name)}
                </Link>
              ))}
            </div>
          ) : null}
          <Link to="/p/$slug" params={{ slug }} className="font-medium text-primary-text">
            <Trans>Back to dashboard</Trans>
          </Link>
        </section>
      </main>
    );
  }

  if (detail.data === undefined) {
    return (
      <main className={pageShell}>
        {detail.isError ? (
          <LoadFailure error={detail.error} onRetry={() => void detail.refetch()} />
        ) : (
          <section className={card}>
            <CardLoading />
          </section>
        )}
      </main>
    );
  }

  const report = detail.data;
  const profileName = shown(report.profile.name);
  const emptyState = profileEmptyState(report.counts, slice);
  const scoredTotal =
    report.counts.high + report.counts.medium + report.counts.low + report.counts.unknown + report.counts.stale;
  const publishedFacts = config.data?.published?.config.facts ?? [];
  const { focusFactKeys, orderedFactKeys } = profilePortraitFacts(report, publishedFacts);
  const compared = compareRepos.data?.items ?? [];
  const reportCompareRepos = compared.map((repo) => ({
    id: repo.id,
    fullName: repo.fullName,
    mode: 'compare' as const,
    githubId: repo.githubId,
  }));

  const sliceLabels: Record<ProfileSlice, string> = {
    high_medium: t`High + Medium`,
    high: t({ message: 'High', context: 'profile level' }),
    medium: t({ message: 'Medium', context: 'profile level' }),
    stale: t`To recompute`,
    all: t`All`,
  };
  const visibleSlices: ProfileSlice[] = [
    'high_medium',
    'high',
    'medium',
    ...(report.counts.stale > 0 || slice === 'stale' ? (['stale'] as const) : []),
    'all',
  ];

  const stargazersLinkSearch = profilePageStargazersSearch(profileId, slice, extraFilter, search.q);
  const companiesLinkSearch = profilePageCompaniesSearch(profileId, slice, extraFilter);
  const hasSearchQ = (search.q?.trim() ?? '') !== '';
  const stage2bReady =
    priority2Ready && dashboard.data !== undefined && !dashboard.isFetching && !dashboard.isPlaceholderData;

  const editableDraft =
    config.data?.published !== null && config.data?.published !== undefined
      ? editableConfig(config.data.draft ?? config.data.published.config)
      : null;
  const configProfile = config.data?.profiles.find((item) => item.id === profileId);

  return (
    <DescriptionsAsTips.Provider value={true}>
      <PersonDrawerHost>
        <main data-testid="profile-page" className={pageShell}>
          {/* 1. Header */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className={h1}>{profileName}</h1>
              <span data-testid="profile-version-badge" className={tag}>
                v{report.profile.version}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canEdit && editableDraft !== null ? (
                <Button
                  icon={<EditOutlined aria-hidden="true" />}
                  onClick={() => {
                    setEditRefusal(null);
                    setEditOpen(true);
                  }}
                >
                  <Trans>Edit</Trans>
                </Button>
              ) : null}
              <Button
                type="primary"
                ghost
                disabled={filterTooLong}
                onClick={() => {
                  exportRun.reset();
                  setExportOpen(true);
                }}
              >
                <Trans>Export CSV</Trans>
              </Button>
            </div>
          </div>

          {/* 2. Identity & 6-level distribution */}
          <IdentityDistributionCard
            slug={slug}
            report={report}
            slice={slice}
            emptyState={emptyState}
            onSelectSlice={selectSlice}
          />

          {/* 3. Sticky slice & cross-filter bar */}
          <DashboardFilterBar
            barTestId="profile-filter-bar"
            filter={extraFilter}
            excludeProfileId={profileId}
            projectHasEnriched={report.counts.enriched > 0}
            profilesUnlocked={report.counts.enriched > 0 || scoredTotal > 0}
            compareRepos={reportCompareRepos}
            onChange={(next) => updateExtraFilter(next)}
            clearAllFrom={1}
            placeholder={null}
            leading={
              <fieldset
                aria-label={t`Profile slice`}
                data-testid="profile-slice-selector"
                className={`m-0 flex-wrap border-0 ${segmentGroup}`}
              >
                {visibleSlices.map((candidate) => {
                  const active = slice === candidate;
                  const count = profileSliceCount(report.counts, candidate);
                  return (
                    <button
                      key={candidate}
                      type="button"
                      data-testid={`profile-slice-${candidate}`}
                      aria-pressed={active}
                      onClick={() => selectSlice(candidate)}
                      className={`${active ? segmentItemActive : segmentItem} inline-flex items-center gap-1.5`}
                    >
                      <span>{sliceLabels[candidate]}</span>
                      <span className="tabular-nums opacity-80">{n(count)}</span>
                    </button>
                  );
                })}
              </fieldset>
            }
          />

          {obsoleteNotice ? (
            <Notice kind="info" onClose={() => setObsoleteForKey(null)}>
              <span>
                <Trans>One or more filters in the URL are no longer in the configuration and were removed.</Trans>
              </span>
            </Notice>
          ) : null}

          {tooLongNotice || filterTooLong ? (
            <Notice kind="warn" onClose={filterTooLong ? undefined : () => setTooLongForKey(null)}>
              <span>
                <Trans>Too many active filters at once.</Trans>
              </span>
            </Notice>
          ) : null}

          {/* 4. Quality & Diagnostic row (always on `done` across whole profile, independent of slice) */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <QuarterlyTrendCard trend={report.trend} enriched={report.counts.enriched} />
            <FocusDiagnosticsCard diagnostics={report.focusDiagnostics} enriched={report.counts.enriched} />
          </div>

          {/* 5. Shortlist of people */}
          <ReportCard
            label={t`People`}
            title={
              <span className="inline-flex flex-wrap items-center gap-2">
                <span>
                  {shortlist.data === undefined
                    ? t`People · ${sliceLabels[slice]}`
                    : t`People · ${sliceLabels[slice]} (${n(shortlist.data.total)})`}
                </span>
                {slice === 'all' ? (
                  <span className={pillInfo}>
                    <Trans>Full audience</Trans>
                  </span>
                ) : null}
              </span>
            }
            aside={
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  type="search"
                  allowClear
                  size="small"
                  value={typedQ}
                  placeholder={t`Login, name, bio, company or email…`}
                  aria-label={t`Search in shortlist`}
                  onChange={(event) => setTypedQ(event.target.value)}
                  className="!w-[230px]"
                />
                {hasSearchQ ? (
                  <Tooltip title={t`A saved segment in Stargazers stores the filter only, not the text search.`}>
                    <Link
                      to="/p/$slug/stargazers"
                      params={{ slug }}
                      search={stargazersLinkSearch}
                      data-testid="profile-open-stargazers"
                      className={`${small} font-medium text-primary-text`}
                    >
                      <Trans>Open in Stargazers</Trans> →
                    </Link>
                  </Tooltip>
                ) : (
                  <Link
                    to="/p/$slug/stargazers"
                    params={{ slug }}
                    search={stargazersLinkSearch}
                    data-testid="profile-open-stargazers"
                    className={`${small} font-medium text-primary-text`}
                  >
                    <Trans>Open in Stargazers</Trans> →
                  </Link>
                )}
              </div>
            }
          >
            {emptyState === 'empty_slice' && !hasExtraFilter && !hasSearchQ ? (
              <Empty>
                <span className="font-medium text-base-content">
                  <Trans>No person in the “{sliceLabels[slice]}” slice yet.</Trans>
                </span>
                <div className="flex flex-wrap gap-2">
                  {slice !== 'high_medium' ? (
                    <Button size="small" onClick={() => selectSlice('high_medium')}>
                      <Trans>Back to High + Medium</Trans>
                    </Button>
                  ) : null}
                  {slice !== 'all' ? (
                    <Button size="small" onClick={() => selectSlice('all')}>
                      <Trans>Show all</Trans>
                    </Button>
                  ) : null}
                </div>
              </Empty>
            ) : (
              <StargazersTable
                mode="full"
                bare
                compactProfile
                slug={slug}
                isDemo={isDemo}
                data={shortlist.data}
                isError={shortlist.isError}
                error={shortlist.error}
                onRetry={() => void shortlist.refetch()}
                page={page}
                onPage={(nextPage) => commitSearch({ ...search, page: nextPage })}
                pageSizeOptions={peoplePageSizes}
                onPageSizeChange={(nextSize) => {
                  const { page: _p, ...rest } = search;
                  commitSearch({ ...rest, page_size: nextSize });
                }}
                filter={effectiveShortlistFilter}
                config={config.data}
                compared={compared}
                sortedBy={{ id: profileId, name: profileName }}
                onClearFilters={
                  hasExtraFilter || hasSearchQ
                    ? () => {
                        lastSentQ.current = '';
                        setTypedQ('');
                        const { filter: _f, q: _q, page: _p, cpage: _cp, ...rest } = search;
                        commitSearch(rest);
                      }
                    : undefined
                }
                onClearAll={() => {
                  lastSentQ.current = '';
                  setTypedQ('');
                  commitSearch({ slice });
                }}
              />
            )}
          </ReportCard>

          {/* 6. Companies of this profile */}
          <ProfileCompaniesCard
            slug={slug}
            slice={slice}
            companiesLinkSearch={companiesLinkSearch}
            list={companies.isError ? undefined : companies.data}
            isPending={!priority2Ready || companies.isPending}
            isFetching={companies.isPlaceholderData}
            error={companies.isError ? companies.error : null}
            onRetry={() => void companies.refetch()}
            publishedFacts={publishedFacts}
            page={cpage}
            pageSize={companyPageSize}
            onPage={(next) => commitSearch({ ...search, cpage: next })}
            onPageSizeChange={(next) => {
              setCompanyPageSize(next);
              if (cpage > 1) commitSearch({ ...search, cpage: 1 });
            }}
            onSelectCompany={(key) => setOpenCompanyKey(key)}
          />

          {/* 7. Analytical portrait filtered on active slice + extra filters (Priority 2) */}
          <section aria-label={t`Analytical portrait`} className="flex flex-col gap-6">
            {dashboard.data === undefined ? (
              dashboard.isError && invalidPaths === null ? (
                <LoadFailure error={dashboard.error} onRetry={() => void dashboard.refetch()} />
              ) : (
                <section className={card}>
                  <CardLoading />
                </section>
              )
            ) : (
              <>
                <StaggeredPortraitGrid
                  ready={stage2bReady}
                  epoch={scopeEpoch}
                  orderedFactKeys={orderedFactKeys}
                  focusFactKeys={focusFactKeys}
                  filter={effectiveReportFilter}
                  noneEnriched={report.counts.enriched === 0}
                  dashboardView={dashboard.data}
                  onToggleBar={handleToggleBar}
                  onGone={onFactGone}
                />

                {stage2bReady ? (
                  <GeoSection
                    key={`${slug}:${profileId}`}
                    filter={effectiveReportFilter}
                    repoFullName={dashboard.data.scope.own[0]?.fullName ?? project.repoFullName}
                    onToggleCountry={handleToggleCountry}
                  />
                ) : (
                  <section className={card}>
                    <CardLoading />
                  </section>
                )}

                <OtherProfilesOverlapCard
                  slug={slug}
                  currentProfileId={profileId}
                  dashboardView={dashboard.data}
                  extraFilter={extraFilter}
                  onCrossFilter={(otherId) =>
                    updateExtraFilter(toggleProfile(extraFilter, otherId, 'medium', true), { scrollTop: true })
                  }
                />
              </>
            )}
          </section>

          {/* Local CompanyDrawer (decoupled from companiesSummaryQuery) */}
          <CompanyDrawer companyKey={openCompanyKey} repo={undefined} onClose={() => setOpenCompanyKey(null)} />

          {/* Edit profile drawer (owner outside demo) */}
          {canEdit && editableDraft !== null ? (
            <ProfileModal
              open={editOpen}
              draft={editableDraft}
              index={null}
              facts={publishedFacts}
              initial={{
                name: configProfile?.name ?? report.profile.name,
                description: configProfile?.description ?? report.profile.description,
                focus: configProfile?.focus ?? report.profile.focus,
              }}
              duplicateName={() => false}
              onClose={() => {
                setEditOpen(false);
                setEditRefusal(null);
              }}
              onSave={(draft) => saveProfile.mutate(draft)}
              extras={{
                nameTaken: editRefusal?.kind === 'name_taken',
                saving: saveProfile.isPending,
                onEdit: () => setEditRefusal(null),
                note: (
                  <Banner kind="info">
                    <span className={small}>
                      <Trans>
                        Scores already calculated stay shown, marked “to recompute”, until the next enrichment or the
                        requalification of these people.
                      </Trans>
                    </span>
                  </Banner>
                ),
                refusal:
                  editRefusal?.kind === 'focus' ? (
                    <Banner kind="warn">
                      <span className={small}>
                        <Trans>The published configuration has changed: reload the page.</Trans>
                      </span>
                      <ReloadButton />
                    </Banner>
                  ) : editRefusal?.kind === 'other' ? (
                    <Banner kind="warn">
                      <span className={small}>
                        {errorMessage(editRefusal.error, locale) ?? t`Something went wrong. Try again.`}
                      </span>
                    </Banner>
                  ) : null,
              }}
            />
          ) : null}

          {/* Export CSV modal */}
          {exportOpen ? (
            <ExportModal
              slug={slug}
              limit={project.limit}
              checking={exportRun.isPending}
              error={exportRun.error}
              onCancel={closeExport}
              onDownload={startExport}
            />
          ) : null}
        </main>
      </PersonDrawerHost>
    </DescriptionsAsTips.Provider>
  );
}

// ---------- Identity & 6-level distribution card ----------

function IdentityDistributionCard({
  slug,
  report,
  slice,
  emptyState,
  onSelectSlice,
}: {
  slug: string;
  report: ProfileReportView;
  slice: ProfileSlice;
  emptyState: ReturnType<typeof profileEmptyState>;
  onSelectSlice: (slice: ProfileSlice) => void;
}) {
  const { t } = useLingui();
  const { n, pct } = useNumbers();
  const c = report.counts;
  const levels: ReadonlyArray<{
    key: string;
    label: string;
    value: number;
    color: string;
    targetSlice?: ProfileSlice;
  }> = [
    {
      key: 'high',
      label: t({ message: 'High', context: 'profile level' }),
      value: c.high,
      color: levelColors[0],
      targetSlice: 'high',
    },
    {
      key: 'medium',
      label: t({ message: 'Medium', context: 'profile level' }),
      value: c.medium,
      color: levelColors[1],
      targetSlice: 'medium',
    },
    { key: 'low', label: t({ message: 'Low', context: 'profile level' }), value: c.low, color: levelColors[2] },
    {
      key: 'unknown',
      label: t({ message: 'Unknown', context: 'profile level' }),
      value: c.unknown,
      color: levelColors[3],
    },
    { key: 'stale', label: t`To recompute`, value: c.stale, color: levelColors[4], targetSlice: 'stale' },
    { key: 'unscored', label: t`Not scored`, value: c.unscored, color: levelColors[5] },
  ];

  if (emptyState === 'empty_audience') {
    return (
      <section aria-label={t`Profile overview`} className={card}>
        <Empty>
          <span className="font-medium text-base-content">
            <Trans>No stargazers synced yet.</Trans>
          </span>
        </Empty>
      </section>
    );
  }
  if (emptyState === 'day_one') {
    return (
      <section aria-label={t`Profile overview`} className={card}>
        <Empty>
          <span className="font-medium text-base-content">
            <Trans>No one is enriched yet.</Trans>
          </span>
          <span className={`${small} ${muted}`}>
            <Trans>
              All {n(c.audience)} stargazers are currently “Not scored”. Start enrichment to score your audience against
              this profile.
            </Trans>
          </span>
          <Link to="/p/$slug/enrichment" params={{ slug }} className={`${small} font-medium text-primary-text`}>
            <Trans>Go to Enrichment</Trans> →
          </Link>
        </Empty>
      </section>
    );
  }

  return (
    <section aria-label={t`Profile overview`} className="flex flex-col gap-3">
      {emptyState === 'manual_before_first_done' ? (
        <Notice kind="info">
          <span className={small}>
            <Trans>
              No one has been enriched by the agent yet: the scores shown below come from manual corrections.
            </Trans>
          </span>
        </Notice>
      ) : null}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {levels.map((level) => {
          const clickable = level.targetSlice !== undefined && level.value > 0;
          const isCurrent = level.targetSlice !== undefined && slice === level.targetSlice;
          return (
            <div
              key={level.key}
              className={`flex flex-col gap-0.5 rounded-box px-3.5 py-2.5 ${isCurrent ? 'border border-solid border-primary/30 bg-primary-soft' : `${boxBorder} bg-base-100`}`}
            >
              <span className="inline-flex items-center gap-1.5 text-caption text-base-content/70">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-xs"
                  style={{
                    background: level.color,
                    boxShadow: level.key === 'unscored' ? `inset 0 0 0 1px ${palette.baseContent10}` : undefined,
                  }}
                />
                <span className="truncate">{level.label}</span>
              </span>
              {clickable ? (
                <button
                  type="button"
                  onClick={() => level.targetSlice !== undefined && onSelectSlice(level.targetSlice)}
                  className="cursor-pointer self-start border-0 bg-transparent p-0 text-left font-[inherit] text-title font-semibold tabular-nums text-primary-text hover:underline"
                >
                  {n(level.value)}
                </button>
              ) : (
                <span className="text-title font-semibold tabular-nums text-base-content">{n(level.value)}</span>
              )}
              <span className={`${small} ${muted} tabular-nums`}>{pct(level.value, c.audience)}</span>
            </div>
          );
        })}
      </div>

      {c.overrides > 0 ? (
        <span className={`${small} ${muted}`}>
          <Plural
            value={c.overrides}
            one="Includes # manual correction (counted in its level above)."
            other="Includes # manual corrections (counted in their levels above)."
          />
        </span>
      ) : null}

      {c.stale > 0 ? (
        <Notice kind="info">
          <span className={`${small} flex flex-wrap items-center gap-x-2 gap-y-1`}>
            <Plural
              value={c.stale}
              one="# person has a score computed with an older version of this profile."
              other="# people have a score computed with an older version of this profile."
            />
            <Link to="/p/$slug/enrichment" params={{ slug }} className="font-medium text-primary-text underline">
              <Trans>Requalify in Enrichment</Trans> →
            </Link>
          </span>
        </Notice>
      ) : null}
    </section>
  );
}

// ---------- Quarterly trend card ----------

function formatQuarterLabel(iso: string, locale: ConsoleLocale): string {
  const date = new Date(iso);
  const quarter = Math.floor(date.getUTCMonth() / 3) + 1;
  const year = date.getUTCFullYear();
  if (locale === 'zh-CN') return `${year}年Q${quarter}`;
  if (locale === 'fr' || locale === 'es' || locale === 'pt-BR') return `T${quarter} ${year}`;
  return `Q${quarter} ${year}`;
}

function QuarterlyTrendCard({ trend, enriched }: { trend: readonly ProfileTrendQuarter[]; enriched: number }) {
  const { t } = useLingui();
  const { locale } = useDates();
  const { n, pct1, signedDec1 } = useNumbers();
  const title = t`Current scores by arrival quarter`;
  const highLabel = t({ message: 'High', context: 'profile level' });
  const mediumLabel = t({ message: 'Medium', context: 'profile level' });

  return (
    <ReportCard
      label={title}
      title={title}
      subtitle={
        <Trans>
          Up-to-date High and Medium share among enriched stargazers (done) by first-star UTC quarter. Reflects the
          current profile version and manual corrections.
        </Trans>
      }
    >
      {enriched === 0 ? (
        <Empty>
          <span>
            <Trans>No one is enriched yet.</Trans>
          </span>
        </Empty>
      ) : (
        <div className="flex flex-col gap-3">
          {trend.map((quarter, index) => {
            const quarterLabel = formatQuarterLabel(quarter.start, locale);
            const prev = index > 0 ? trend[index - 1] : undefined;
            const qualified = quarter.high + quarter.medium;
            const highPct = quarter.enriched === 0 ? 0 : (quarter.high / quarter.enriched) * 100;
            const medPct = quarter.enriched === 0 ? 0 : (quarter.medium / quarter.enriched) * 100;
            const share = quarter.enriched === 0 ? null : (qualified / quarter.enriched) * 100;
            const prevShare =
              prev === undefined || prev.enriched === 0 ? null : ((prev.high + prev.medium) / prev.enriched) * 100;
            const delta = share !== null && prevShare !== null ? share - prevShare : null;
            const deltaValue = delta === null ? null : signedDec1(delta);
            const deltaText = deltaValue === null ? '—' : t`${deltaValue} pts`;
            const smallBase = quarter.enriched > 0 && quarter.enriched < REPORT_MIN_GROUP;
            return (
              <div key={quarter.start} className="flex flex-col gap-1">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="inline-flex items-center gap-2 font-medium text-base-content">
                    <span>{quarterLabel}</span>
                    {smallBase ? (
                      <Tooltip
                        title={t`Small base: fewer than ${REPORT_MIN_GROUP} enriched stargazers in this quarter.`}
                      >
                        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard trigger for small-base tooltip */}
                        <span tabIndex={0} className={`${tag} cursor-help`}>
                          &lt; {REPORT_MIN_GROUP}
                        </span>
                      </Tooltip>
                    ) : null}
                  </span>
                  <span className={`${small} ${muted} inline-flex items-center gap-3 tabular-nums`}>
                    <span>
                      {n(qualified)} / {n(quarter.enriched)}{' '}
                      {quarter.enriched > 0 ? `(${pct1(qualified, quarter.enriched)})` : ''}
                    </span>
                    <span className="min-w-[64px] text-right font-medium text-base-content">{deltaText}</span>
                  </span>
                </div>
                <div
                  className="flex h-3 w-full overflow-hidden rounded-xs bg-base-200"
                  role="img"
                  aria-label={t`${quarterLabel}: ${n(quarter.high)} ${highLabel}, ${n(quarter.medium)} ${mediumLabel} / ${n(quarter.enriched)}`}
                >
                  {highPct > 0 ? (
                    <span style={{ width: `${highPct.toFixed(1)}%`, background: levelColors[0] }} />
                  ) : null}
                  {medPct > 0 ? <span style={{ width: `${medPct.toFixed(1)}%`, background: levelColors[1] }} /> : null}
                </div>
              </div>
            );
          })}
          <div className={`${small} ${muted} flex flex-wrap items-center gap-4 pt-1`}>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs" style={{ background: levelColors[0] }} />
              <Trans context="profile level">High</Trans>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs" style={{ background: levelColors[1] }} />
              <Trans context="profile level">Medium</Trans>
            </span>
          </div>
        </div>
      )}
    </ReportCard>
  );
}

// ---------- Focus diagnostics card ----------

function FocusDiagnosticsCard({
  diagnostics,
  enriched,
}: {
  diagnostics: readonly ProfileFocusDiagnostic[];
  enriched: number;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const { n, pct, pct1, dec1 } = useNumbers();
  const title = t`Profile focus diagnostic`;

  return (
    <ReportCard
      label={title}
      title={title}
      subtitle={
        <Trans>
          Denominator: all enriched stargazers (done) in each group. “Rest of enriched” includes stale scores. Index
          shown from {REPORT_MIN_GROUP} matches on each side.
        </Trans>
      }
    >
      {enriched === 0 ? (
        <Empty>
          <span>
            <Trans>No one is enriched yet.</Trans>
          </span>
        </Empty>
      ) : diagnostics.length === 0 ? (
        <Empty>
          <span>
            <Trans>No published focus fact to diagnose.</Trans>
          </span>
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className={tableSmall}>
            <thead>
              <tr>
                <th className={thSmall}>
                  <Trans>Focus fact</Trans>
                </th>
                <th className={`${thSmall} text-right`}>
                  <Trans>Coverage</Trans>
                </th>
                <th className={`${thSmall} text-right`}>
                  <Trans>High + Med</Trans>
                </th>
                <th className={`${thSmall} text-right`}>
                  <Trans>Rest</Trans>
                </th>
                <th className={`${thSmall} text-right`}>
                  <Trans>Index</Trans>
                </th>
              </tr>
            </thead>
            <tbody>
              {diagnostics.map((row) => {
                const idx = profileFocusIndex(row.comparison);
                const covTip = t`Known: ${n(row.coverage.known)} · Unknown: ${n(row.coverage.unknown)} · Not searched: ${n(row.coverage.notSearched)}`;
                const indexTip =
                  idx === null
                    ? t`Fewer than ${REPORT_MIN_GROUP} matching people on one side (${n(row.comparison.targetMatched)} vs ${n(row.comparison.restMatched)}).`
                    : t`${n(row.comparison.targetMatched)} / ${n(row.comparison.targetBase)} vs ${n(row.comparison.restMatched)} / ${n(row.comparison.restBase)}`;
                const optionSummary =
                  row.targetOptions.length === 0 ? null : row.targetOptions.map((opt) => shown(opt.label)).join(', ');
                return (
                  <tr key={row.factKey}>
                    <td className={tdSmall}>
                      <span className="flex flex-col">
                        <span className="font-medium text-base-content">{shown(row.label)}</span>
                        {optionSummary === null ? null : (
                          <span className={`${small} ${muted} truncate`}>{optionSummary}</span>
                        )}
                      </span>
                    </td>
                    <td className={`${tdSmall} text-right tabular-nums`}>
                      <Tooltip title={covTip}>
                        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard trigger for coverage breakdown tooltip */}
                        <span tabIndex={0} className="cursor-help">
                          {pct(row.coverage.known, row.coverage.enriched)}
                        </span>
                      </Tooltip>
                    </td>
                    <td className={`${tdSmall} text-right tabular-nums`}>
                      {row.comparison.targetBase === 0
                        ? '—'
                        : pct1(row.comparison.targetMatched, row.comparison.targetBase)}
                    </td>
                    <td className={`${tdSmall} text-right tabular-nums`}>
                      {row.comparison.restBase === 0 ? '—' : pct1(row.comparison.restMatched, row.comparison.restBase)}
                    </td>
                    <td className={`${tdSmall} text-right tabular-nums`}>
                      <Tooltip title={indexTip}>
                        <span
                          // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard trigger for focus index tooltip
                          tabIndex={0}
                          className={idx?.highlighted === true ? `${tagGreen} cursor-help` : `${muted} cursor-help`}
                        >
                          {idx === null ? '—' : `${dec1(idx.ratio)}×`}
                        </span>
                      </Tooltip>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </ReportCard>
  );
}

// ---------- Companies of this profile card ----------

export function ProfileCompaniesCard({
  slug,
  slice,
  companiesLinkSearch,
  list,
  isPending,
  isFetching,
  error,
  onRetry,
  publishedFacts,
  page,
  pageSize,
  onPage,
  onPageSizeChange,
  onSelectCompany,
}: {
  slug: string;
  slice: ProfileSlice;
  companiesLinkSearch: ReturnType<typeof profilePageCompaniesSearch>;
  list: { items: CompanyItem[]; total: number; page: number; pageSize: number } | undefined;
  isPending: boolean;
  isFetching: boolean;
  error: unknown;
  onRetry: () => void;
  publishedFacts: readonly StoredFact[];
  page: number;
  pageSize: number;
  onPage: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onSelectCompany: (companyKey: string) => void;
}) {
  const { t } = useLingui();
  const texts = useCompanyTexts();
  const personLabel = usePersonLabel();
  const { n } = useNumbers();
  const showMatching = slice === 'stale' || slice === 'all';
  const companyFactCols = publishedFacts.filter((fact) => fact.scope === 'company' && fact.type !== 'text').slice(0, 2);
  const outOfBounds = list !== undefined && list.items.length === 0 && list.total > 0 && page > 1;

  return (
    <ReportCard
      label={t`Companies`}
      title={
        <span className="inline-flex flex-wrap items-center gap-2">
          <span>{list === undefined ? t`Companies` : t`Companies (${n(list.total)})`}</span>
          {slice === 'all' ? (
            <span className={pillInfo}>
              <Trans>Scored people</Trans>
            </span>
          ) : null}
        </span>
      }
      aside={
        <Link
          to="/p/$slug/companies"
          params={{ slug }}
          search={companiesLinkSearch}
          data-testid="profile-open-companies"
          className={`${small} font-medium text-primary-text`}
        >
          <Trans>View in Companies</Trans> →
        </Link>
      }
      busy={isFetching}
    >
      {error !== null ? (
        <LoadFailure error={error} onRetry={onRetry} />
      ) : isPending || list === undefined || outOfBounds ? (
        <CardLoading />
      ) : list.items.length === 0 ? (
        <Empty>
          <span>
            <Trans>No identified company matches this slice and these filters.</Trans>
          </span>
        </Empty>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className={`${table} min-w-[740px] ${isFetching ? 'opacity-60' : ''}`}>
              <thead>
                <tr>
                  <th className={th}>
                    <Trans>Company</Trans>
                  </th>
                  <th className={th}>
                    <Trans>Country</Trans>
                  </th>
                  {companyFactCols.map((fact) => (
                    <th key={fact.key} className={th}>
                      {texts.shown(fact.label)}
                    </th>
                  ))}
                  <th className={`${th} text-right`}>
                    <Trans context="profile level">High</Trans>
                  </th>
                  <th className={`${th} text-right`}>
                    <Trans context="profile level">Medium</Trans>
                  </th>
                  {showMatching ? (
                    <th className={`${th} text-right`}>
                      <Trans>Matching</Trans>
                    </th>
                  ) : null}
                  <th className={`${th} text-right`}>
                    <Trans>Total stargazers</Trans>
                  </th>
                  <th className={th}>
                    <Trans>Best stargazer (filtered group)</Trans>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.items.map((item) => {
                  const best = bestCell(item.best, personLabel);
                  return (
                    <tr
                      key={item.key}
                      onClick={() => onSelectCompany(item.key)}
                      className="cursor-pointer hover:[&>td]:bg-base-content/5"
                    >
                      <td className={td}>
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          onClick={(event) => {
                            event.stopPropagation();
                            onSelectCompany(item.key);
                          }}
                          className="flex cursor-pointer flex-col border-0 bg-transparent p-0 text-left font-[inherit] font-medium text-primary-text focus-visible:outline-2 focus-visible:outline-primary-text"
                        >
                          <span className="[overflow-wrap:anywhere]">{texts.shown(item.name)}</span>
                          {item.domain === null ? null : (
                            <span className={`${small} ${muted} font-normal`}>{item.domain}</span>
                          )}
                        </button>
                      </td>
                      <td className={td}>
                        <CompanyCountries countries={item.countries} />
                      </td>
                      {companyFactCols.map((fact) => {
                        const entry = item.facts.find((candidate) => candidate.key === fact.key);
                        const value = entry?.value ?? null;
                        return (
                          <td key={fact.key} className={`${td} ${value === null ? muted : ''}`}>
                            {texts.fact(value)}
                          </td>
                        );
                      })}
                      <td className={`${td} text-right tabular-nums`}>{n(item.profileCounts?.high ?? 0)}</td>
                      <td className={`${td} text-right tabular-nums`}>{n(item.profileCounts?.medium ?? 0)}</td>
                      {showMatching ? (
                        <td className={`${td} text-right tabular-nums`}>{n(item.profileCounts?.matching ?? 0)}</td>
                      ) : null}
                      <td className={`${td} text-right tabular-nums`}>{n(item.stargazers)}</td>
                      <td className={`${td} ${small}`}>
                        {best === null ? (
                          <span className={muted}>—</span>
                        ) : (
                          <span className="flex flex-col">
                            <span className="truncate">{best.name}</span>
                            {best.profile === null ? null : (
                              <span className="inline-flex flex-wrap items-center gap-1">
                                <LevelTag level={best.profile.level} />
                                {best.profile.stale ? (
                                  <span className={tagGold}>
                                    <Trans>to recompute</Trans>
                                  </span>
                                ) : null}
                              </span>
                            )}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {list.total > COMPANIES_PAGE_SIZES[0] ? (
            <Pager
              page={page}
              pageSize={pageSize}
              total={list.total}
              onPage={onPage}
              pageSizeOptions={COMPANIES_PAGE_SIZES}
              onPageSizeChange={onPageSizeChange}
              line={({ from, to, total }) => t`${from}–${to} of ${total}`}
            />
          ) : null}
        </>
      )}
    </ReportCard>
  );
}

// ---------- Staggered Priority-2 fact grid (batches of 2 to never saturate REPORTS_AT_ONCE = 4) ----------

function StaggeredPortraitGrid({
  ready,
  epoch,
  orderedFactKeys,
  focusFactKeys,
  filter,
  noneEnriched,
  dashboardView,
  onToggleBar,
  onGone,
}: {
  ready: boolean;
  epoch: number;
  orderedFactKeys: readonly string[];
  focusFactKeys: ReadonlySet<string>;
  filter: DashboardFilter;
  noneEnriched: boolean;
  dashboardView: DashboardView;
  onToggleBar: (factKey: string, criterion: NonNullable<FactBarRow['filter']>) => void;
  onGone: () => void;
}) {
  const filterKey = JSON.stringify(filter);
  const generationKey = ready ? `${epoch}|${filterKey}|${orderedFactKeys.join(',')}` : null;
  const activeGenerationRef = useRef<string | null>(generationKey);
  activeGenerationRef.current = generationKey;
  const [progress, setProgress] = useState<StaggeredProgress>({ key: null, settled: [] });
  const unlockedCount = staggeredUnlockedCount(progress, generationKey, orderedFactKeys.length);

  const handleCardSettled = useCallback((forGenerationKey: string, factKey: string) => {
    setProgress((current) =>
      recordStaggeredSettlement(current, activeGenerationRef.current, forGenerationKey, factKey),
    );
  }, []);

  const cardSettledHandlers = useMemo(() => {
    if (generationKey === null) return new Map<string, () => void>();
    return new Map(orderedFactKeys.map((factKey) => [factKey, () => handleCardSettled(generationKey, factKey)]));
  }, [generationKey, orderedFactKeys, handleCardSettled]);

  const focusList = orderedFactKeys.filter((key) => focusFactKeys.has(key));
  const otherList = orderedFactKeys.filter((key) => !focusFactKeys.has(key));

  const renderCard = (factKey: string, globalIndex: number, isFocus: boolean) => (
    <FactCard
      key={factKey}
      factKey={factKey}
      filter={filter}
      noneEnriched={noneEnriched}
      enabled={generationKey !== null && globalIndex < unlockedCount}
      onSettled={cardSettledHandlers.get(factKey)}
      badge={
        isFocus ? (
          <span className={tagBlue}>
            <Trans>Profile focus</Trans>
          </span>
        ) : undefined
      }
      onToggleBar={onToggleBar}
      onGone={onGone}
    />
  );

  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(340px,100%),1fr))] gap-6">
      {focusList.map((factKey, idx) => renderCard(factKey, idx, true))}
      {dashboardView.scope.compare.length > 0 ? <OverlapCard view={dashboardView} /> : null}
      {otherList.map((factKey, idx) => renderCard(factKey, focusList.length + idx, false))}
    </div>
  );
}

// ---------- Overlap with other target profiles (reuses dashboardView.profiles, zero extra query) ----------

function OtherProfilesOverlapCard({
  slug,
  currentProfileId,
  dashboardView,
  extraFilter,
  onCrossFilter,
}: {
  slug: string;
  currentProfileId: number;
  dashboardView: DashboardView;
  extraFilter: DashboardFilter | undefined;
  onCrossFilter: (otherProfileId: number) => void;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const { n, pct } = useNumbers();
  const others = dashboardView.profiles.profiles.filter((item) => item.profileId !== currentProfileId);
  if (others.length === 0) return null;
  const base = dashboardView.profiles.base;
  const title = t`Overlap with other target profiles`;

  return (
    <ReportCard
      label={title}
      title={title}
      subtitle={<Trans>Up-to-date scores among the {n(base)} people of the current slice</Trans>}
    >
      <div className="overflow-x-auto">
        <table className={table}>
          <thead>
            <tr>
              <th className={th}>
                <Trans>Target profile</Trans>
              </th>
              <th className={`${th} text-right`}>
                <Trans context="profile level">High</Trans>
              </th>
              <th className={`${th} text-right`}>
                <Trans context="profile level">Medium</Trans>
              </th>
              <th className={`${th} text-right`}>
                <Trans>High + Medium</Trans>
              </th>
              <th className={`${th} text-right`}>
                <span className="sr-only">
                  <Trans>Cross-filter</Trans>
                </span>
              </th>
            </tr>
          </thead>
          <tbody>
            {others.map((other) => {
              const qualified = other.high + other.medium;
              const otherName = shown(other.name);
              const existing = extraFilter?.profiles?.[String(other.profileId)];
              const active =
                existing !== undefined &&
                existing.min === 'medium' &&
                existing.fresh_only === true &&
                existing.levels === undefined &&
                existing.stale_only !== true;
              return (
                <tr key={other.profileId}>
                  <td className={`${td} font-medium`}>
                    <Link
                      to="/p/$slug/profiles/$profileId"
                      params={{ slug, profileId: String(other.profileId) }}
                      className="text-primary-text no-underline hover:underline"
                    >
                      {otherName}
                    </Link>
                  </td>
                  <td className={`${td} text-right tabular-nums`}>{n(other.high)}</td>
                  <td className={`${td} text-right tabular-nums`}>{n(other.medium)}</td>
                  <td className={`${td} text-right tabular-nums`}>
                    {n(qualified)} ({pct(qualified, base)})
                  </td>
                  <td className={`${td} text-right`}>
                    <Button
                      size="small"
                      color={active ? 'primary' : 'default'}
                      variant={active ? 'filled' : 'outlined'}
                      icon={<FilterOutlined aria-hidden="true" />}
                      aria-pressed={active}
                      onClick={() => onCrossFilter(other.profileId)}
                    >
                      <Trans>Cross-filter with this profile</Trans>
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </ReportCard>
  );
}
