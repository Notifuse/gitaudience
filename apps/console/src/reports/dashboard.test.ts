import {
  type ApiTokenView,
  DASHBOARD_FILTER_JSON_MAX,
  type DashboardView,
  type EnrichmentScreenView,
  type OnboardingProgressView,
  withoutFactKey,
} from '@gitaudience/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.js';
import {
  addCountryFilter,
  dashboardChipRefs,
  dashboardFilterTooLong,
  employerKpi,
  enrichedDetail,
  gettingStarted,
  hasFactCriteria,
  initials,
  invalidFilterPaths,
  isDayOne,
  keepPolling,
  listsRead,
  overlapRows,
  pauseResumeTime,
  profilesScored,
  pruneFilterPaths,
  removeFilterChip,
  scrollToDashboardTop,
  setFactContains,
  setFactRange,
  setProfileFilter,
  setRecentAlternativeStar,
  setReposFilter,
  toggleCountry,
  toggleFactKnown,
  toggleFactNotSearched,
  toggleFactUnknown,
  toggleFactValue,
  toggleLabel,
  toggleProfile,
  toggleRepo,
  validateDashboardSearch,
} from './dashboard.js';

const kpis = (over: Partial<DashboardView['kpis']> = {}): DashboardView['kpis'] => ({
  stargazers: 2291,
  suspects: 87,
  audience: 2204,
  new30Days: 143,
  enriched: 0,
  pending: 2204,
  toReview: 0,
  skipped: 0,
  error: 0,
  withEmployer: 0,
  companies: 0,
  declaredCompanies: 412,
  ...over,
});

const token = (over: Partial<ApiTokenView>): ApiTokenView => ({
  id: 1,
  name: 'Enrichment agent',
  prefix: 'ga_live_ab',
  scope: 'agent',
  createdAt: '2026-11-22T09:00:00.000Z',
  lastUsedAt: null,
  ...over,
});

const progress = (over: Partial<OnboardingProgressView> = {}): OnboardingProgressView => ({
  ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 3, expected: 3 } },
  people: { unique: 2291, suspects: 87 },
  starred: { status: 'running', lotsDone: 4, lotsExpected: 10, cost: 120, estimatedSeconds: 4200, pausedUntil: null },
  lists: { audience: 2204, read: 948 },
  calibrationDrawn: true,
  calibrationCount: 50,
  calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
  ...over,
});

const calibrationPerson = (id: number, enrichState: 'pending' | 'done') => ({
  personId: id,
  login: `p${id}`,
  name: null,
  roles: null,
  profile: null,
  confidence: null,
  sources: null,
  enrichState,
});

const enrichment = (
  over: Partial<Pick<EnrichmentScreenView, 'phase' | 'openedAt' | 'calibration'>> = {},
): Pick<EnrichmentScreenView, 'phase' | 'openedAt' | 'calibration'> => ({
  phase: 'calibration',
  openedAt: null,
  calibration: { drawn: true, count: 50, people: [calibrationPerson(1, 'pending')] },
  ...over,
});

describe('the dashboard on « jour 1 » (fiche 18, V2-Day1-Main)', () => {
  it('is « jour 1 » while nobody of a non-empty audience is enriched', () => {
    expect(isDayOne(kpis())).toBe(true);
    expect(isDayOne(kpis({ enriched: 1 }))).toBe(false);
    expect(isDayOne(kpis({ audience: 0, stargazers: 0, pending: 0 }))).toBe(false);
  });

  it('shows « Entreprises déclarées » while enriched = 0, then « Personnes avec employeur identifié » (T18.18)', () => {
    expect(employerKpi(kpis())).toEqual({ kind: 'declared', value: 412 });
    expect(employerKpi(kpis({ enriched: 27, withEmployer: 16 }))).toEqual({ kind: 'employer', value: 16 });
  });

  it('says « le calibrage n’est pas encore tiré » before the draw, the partition once someone is enriched or launched', () => {
    const notDrawn = enrichment({ calibration: { drawn: false, count: 0, people: [] } });
    expect(enrichedDetail(kpis(), notDrawn)).toBe('notDrawn');
    expect(enrichedDetail(kpis(), enrichment())).toBe('drawn');
    expect(enrichedDetail(kpis({ enriched: 3 }), notDrawn)).toBe('partition');
    expect(enrichedDetail(kpis(), enrichment({ phase: 'open' }))).toBe('partition');
    expect(enrichedDetail(kpis(), undefined)).toBe('partition');
  });

  it('« Mise en route »: the agent used, the sync of the repositories then of the lists, the calibration', () => {
    const before = gettingStarted(
      [token({})],
      progress({ ownRepo: { projectId: 1, fullName: 'acme/app', run: null }, starred: null }),
      enrichment({ calibration: { drawn: false, count: 0, people: [] } }),
    );
    expect(before.agent.state).toBe('todo');
    expect(before.sync).toEqual({ state: 'running', stage: 'repos' });
    expect(before.calibration).toEqual({ state: 'todo', drawn: false });
    expect(before.visible).toBe(true);

    const reading = gettingStarted(
      [token({ lastUsedAt: '2026-11-22T10:32:00.000Z' })],
      progress(),
      enrichment({
        calibration: {
          drawn: true,
          count: 50,
          people: [calibrationPerson(1, 'done'), calibrationPerson(2, 'pending')],
        },
      }),
    );
    expect(reading.agent.state).toBe('done');
    expect(reading.agent.token?.name).toBe('Enrichment agent');
    expect(reading.sync).toEqual({
      state: 'running',
      stage: 'lists',
      percent: 43,
      estimatedSeconds: 4200,
      pausedUntil: null,
    });
    expect(reading.calibration).toEqual({ state: 'running', processed: 1, count: 50 });

    const finished = gettingStarted(
      [token({ lastUsedAt: '2026-11-22T10:32:00.000Z' })],
      progress({
        starred: {
          status: 'complete',
          lotsDone: 10,
          lotsExpected: 10,
          cost: 300,
          estimatedSeconds: null,
          pausedUntil: null,
        },
      }),
      enrichment({ phase: 'open', openedAt: '2026-11-22T11:00:00.000Z' }),
    );
    expect(finished.sync).toEqual({ state: 'done' });
    expect(finished.calibration).toEqual({ state: 'done', openedAt: '2026-11-22T11:00:00.000Z' });
    expect(finished.visible).toBe(false);
  });

  it('the overlap: the share of the lists read, a bar per comparison repository, none for one not found yet', () => {
    const repo = (id: number, githubId: number | null) => ({
      id,
      fullName: `other/repo-${id}`,
      mode: 'compare' as const,
      githubId,
    });
    const view = {
      kpis: kpis({ audience: 2204 }),
      overlap: {
        listsRead: 2182,
        repos: [
          { repo: repo(2, 10), count: 386 },
          { repo: repo(3, null), count: 0 },
        ],
      },
    } as const satisfies Pick<DashboardView, 'kpis' | 'overlap'>;
    const shares = overlapRows(view);
    expect(Math.round(shares.readShare * 100)).toBe(99);
    expect(shares.rows.map((row) => [row.name, row.found, row.count])).toEqual([
      ['repo-2', true, 386],
      ['repo-3', false, 0],
    ]);
    expect(shares.rows[0]?.width).toBeCloseTo(70.76, 1);
  });

  it('writes the initials of a person from its name, else its login', () => {
    expect(initials('Lena Kovač', 'lenakv')).toBe('LK');
    expect(initials(null, 'lenakv')).toBe('LE');
  });

  it('a pass `failed` or `incomplete` is no finished sync: « Mise en route » stays (revue du lot 3)', () => {
    for (const status of ['failed', 'incomplete'] as const) {
      const repos = gettingStarted(
        [token({ lastUsedAt: '2026-11-22T10:32:00.000Z' })],
        progress({ ownRepo: { projectId: 1, fullName: 'acme/app', run: { status, done: 1, expected: 3 } } }),
        enrichment({ phase: 'open', openedAt: '2026-11-22T11:00:00.000Z' }),
      );
      expect(repos.sync).toEqual({ state: 'running', stage: 'repos' });
      expect(repos.visible).toBe(true);
      const lists = gettingStarted(
        [token({ lastUsedAt: '2026-11-22T10:32:00.000Z' })],
        progress({
          starred: { status, lotsDone: 4, lotsExpected: 10, cost: 120, estimatedSeconds: null, pausedUntil: null },
        }),
        enrichment({ phase: 'open', openedAt: '2026-11-22T11:00:00.000Z' }),
      );
      expect(lists.sync).toMatchObject({ state: 'running', stage: 'lists' });
      expect(lists.visible).toBe(true);
    }
  });

  it('« Profils visés » is empty on « jour 1 » only while no profile has any score (a correction counts)', () => {
    const row = (over: Partial<DashboardView['profiles']['profiles'][number]>) => ({
      profileId: 1,
      name: 'Founders',
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
      stale: 0,
      unscored: 2204,
      ...over,
    });
    expect(profilesScored({ base: 2204, profiles: [] })).toBe(false);
    expect(profilesScored({ base: 2204, profiles: [row({})] })).toBe(false);
    expect(profilesScored({ base: 2204, profiles: [row({}), row({ profileId: 2, high: 1, unscored: 2203 })] })).toBe(
      true,
    );
    expect(profilesScored({ base: 2204, profiles: [row({ stale: 1, unscored: 2203 })] })).toBe(true);
  });

  it('the card Overlap and « Mise en route » agree: the lists are read only after a pass `complete` (revue du lot 3, tour 2)', () => {
    expect(
      listsRead(
        progress({
          starred: {
            status: 'complete',
            lotsDone: 10,
            lotsExpected: 10,
            cost: 3,
            estimatedSeconds: null,
            pausedUntil: null,
          },
        }),
      ),
    ).toBe(true);
    for (const status of ['running', 'failed', 'incomplete'] as const) {
      expect(
        listsRead(
          progress({
            starred: { status, lotsDone: 4, lotsExpected: 10, cost: 3, estimatedSeconds: null, pausedUntil: null },
          }),
        ),
      ).toBe(false);
    }
    expect(listsRead(progress({ starred: null }))).toBe(false);
  });

  it('the dashboard is read again until it has seen the first enrichment, even once « Mise en route » is gone (tour 3)', () => {
    expect(keepPolling(true, false)).toBe(true);
    expect(keepPolling(false, false)).toBe(true);
    expect(keepPolling(true, true)).toBe(true);
    expect(keepPolling(false, true)).toBe(false);
  });

  it('« Mise en route » marks the starred lists sync as paused only while status is running and pausedUntil is in the future', () => {
    const now = new Date('2026-11-28T19:30:00.000Z');
    const futureIso = '2026-11-28T20:05:00.000Z';
    const pastIso = '2026-11-28T19:00:00.000Z';
    const doneTokens = [token({ lastUsedAt: '2026-11-28T19:00:00.000Z' })];
    const doneEnrichment = enrichment({ phase: 'open', openedAt: '2026-11-28T18:00:00.000Z' });

    const paused = gettingStarted(
      doneTokens,
      progress({
        starred: {
          status: 'running',
          lotsDone: 4,
          lotsExpected: 10,
          cost: 4_000,
          estimatedSeconds: 4200,
          pausedUntil: futureIso,
        },
      }),
      doneEnrichment,
      now,
    );
    expect(paused.sync).toEqual({
      state: 'paused',
      stage: 'lists',
      percent: 43,
      estimatedSeconds: 4200,
      pausedUntil: futureIso,
    });
    expect(paused.visible).toBe(true);

    // Past or equal timestamp clears the pause.
    for (const expired of [pastIso, now.toISOString()]) {
      const resumed = gettingStarted(
        doneTokens,
        progress({
          starred: {
            status: 'running',
            lotsDone: 4,
            lotsExpected: 10,
            cost: 4_000,
            estimatedSeconds: 4200,
            pausedUntil: expired,
          },
        }),
        doneEnrichment,
        now,
      );
      expect(resumed.sync).toEqual({
        state: 'running',
        stage: 'lists',
        percent: 43,
        estimatedSeconds: 4200,
        pausedUntil: null,
      });
    }

    // Non-running statuses ignore pausedUntil even if set in the future.
    for (const status of ['failed', 'incomplete'] as const) {
      const stopped = gettingStarted(
        doneTokens,
        progress({
          starred: {
            status,
            lotsDone: 4,
            lotsExpected: 10,
            cost: 4_000,
            estimatedSeconds: null,
            pausedUntil: futureIso,
          },
        }),
        doneEnrichment,
        now,
      );
      expect(stopped.sync).toEqual({
        state: 'running',
        stage: 'lists',
        percent: 43,
        estimatedSeconds: null,
        pausedUntil: null,
      });
    }
  });

  it('formats the quota pause resume time as local 24h HH:MM', () => {
    expect(pauseResumeTime('2026-11-28T20:05:00.000Z', 'en', 'Europe/Paris')).toBe('21:05');
    expect(pauseResumeTime('2026-11-28T20:05:00.000Z', 'fr', 'Europe/Paris')).toBe('21:05');
    expect(pauseResumeTime('2026-11-28T23:05:00.000Z', 'en', 'Europe/Paris')).toBe('00:05');
    expect(pauseResumeTime('2026-11-28T23:05:00.000Z', 'fr', 'Europe/Paris')).toBe('00:05');
  });

  it('T18.22 distinguishes Day 1 from a filtered subset with 0 enriched people using projectHasEnriched', () => {
    expect(isDayOne(kpis({ enriched: 0, audience: 12 }), false)).toBe(true);
    expect(isDayOne(kpis({ enriched: 0, audience: 12 }), true)).toBe(false);
    expect(employerKpi(kpis({ enriched: 0, declaredCompanies: 5, withEmployer: 0 }), false)).toEqual({
      kind: 'declared',
      value: 5,
    });
    expect(employerKpi(kpis({ enriched: 0, declaredCompanies: 5, withEmployer: 0 }), true)).toEqual({
      kind: 'employer',
      value: 0,
    });
    const notDrawn = enrichment({ calibration: { drawn: false, count: 0, people: [] } });
    expect(enrichedDetail(kpis({ enriched: 0 }), notDrawn, true)).toBe('partition');
  });
});

describe('T18.22 global dashboard cross-filters pure logic (#129)', () => {
  it('validates ?filter= and ?period= from the URL and drops corrupted or default values', () => {
    expect(validateDashboardSearch({})).toEqual({});
    expect(validateDashboardSearch({ period: '12m', filter: '{}' })).toEqual({});
    expect(
      validateDashboardSearch({
        period: '90d',
        filter: JSON.stringify({ facts: { roles: { values: ['cto'] } }, countries: ['FR'] }),
      }),
    ).toEqual({
      period: '90d',
      filter: { facts: { roles: { values: ['cto'] } }, countries: ['FR'] },
    });
    expect(
      validateDashboardSearch({
        period: 'all',
        filter: { recent_alternative_star: true, labels: ['vip'] },
      }),
    ).toEqual({
      period: 'all',
      filter: { recent_alternative_star: true, labels: ['vip'] },
    });
    // Corrupted JSON, unknown keys (`suspects`, `states`), invalid period, or > 4000 chars are cleaned properly.
    expect(validateDashboardSearch({ filter: '{bad json', period: '5y' })).toEqual({});
    expect(validateDashboardSearch({ filter: '{"suspects":"only"}' })).toEqual({});
    expect(validateDashboardSearch({ filter: '{"states":["done"]}' })).toEqual({});
    const huge = JSON.stringify({ facts: { headline: { contains: 'a'.repeat(DASHBOARD_FILTER_JSON_MAX + 50) } } });
    expect(validateDashboardSearch({ filter: huge })).toEqual({});
  });

  it('toggles fact values (OR within one fact, AND across facts) and reports whether an addition happened', () => {
    const r1 = toggleFactValue(undefined, 'roles', 'cto');
    expect(r1).toEqual({ next: { facts: { roles: { values: ['cto'] } } }, added: true });

    // Second click on same fact accumulates in OR.
    const r2 = toggleFactValue(r1.next, 'roles', 'founder');
    expect(r2).toEqual({ next: { facts: { roles: { values: ['cto', 'founder'] } } }, added: true });

    // Click on another fact accumulates in AND.
    const r3 = toggleFactValue(r2.next, 'decision_maker', 'true');
    expect(r3).toEqual({
      next: { facts: { roles: { values: ['cto', 'founder'] }, decision_maker: { values: ['true'] } } },
      added: true,
    });

    // Cross-facet helper removes only the source fact.
    expect(withoutFactKey(r3.next, 'roles')).toEqual({ facts: { decision_maker: { values: ['true'] } } });

    // Re-click removes the value and reports added: false.
    const r4 = toggleFactValue(r3.next, 'roles', 'cto');
    expect(r4).toEqual({
      next: { facts: { roles: { values: ['founder'] }, decision_maker: { values: ['true'] } } },
      added: false,
    });

    // Removing the last value of a fact removes the fact key; removing the last fact returns undefined.
    const r5 = toggleFactValue(r4.next, 'roles', 'founder');
    expect(r5).toEqual({ next: { facts: { decision_maker: { values: ['true'] } } }, added: false });
    const r6 = toggleFactValue(r5.next, 'decision_maker', 'true');
    expect(r6).toEqual({ next: undefined, added: false });

    // For list facts, matching uses valueNorm so case/whitespace differences toggle cleanly.
    const l1 = toggleFactValue(undefined, 'tools', 'React', { list: true });
    expect(l1).toEqual({ next: { facts: { tools: { values: ['React'] } } }, added: true });
    const l2 = toggleFactValue(l1.next, 'tools', ' react ', { list: true });
    expect(l2).toEqual({ next: undefined, added: false });
  });

  it('toggles unknown, not_searched, known, contains (mutually exclusive with known), and ordered ranges', () => {
    const u1 = toggleFactUnknown(undefined, 'roles');
    expect(u1).toEqual({ next: { facts: { roles: { unknown: true } } }, added: true });
    expect(toggleFactUnknown(u1.next, 'roles')).toEqual({ next: undefined, added: false });

    const ns1 = toggleFactNotSearched(u1.next, 'roles');
    expect(ns1).toEqual({ next: { facts: { roles: { unknown: true, not_searched: true } } }, added: true });
    expect(toggleFactNotSearched(ns1.next, 'roles')).toEqual({
      next: { facts: { roles: { unknown: true } } },
      added: false,
    });

    const withContains = setFactContains(undefined, 'headline', '  alice@acme.example  ');
    expect(withContains).toEqual({ facts: { headline: { contains: 'alice@acme.example' } } });
    expect(hasFactCriteria(withContains)).toBe(true);

    // Ticking known clears contains; setting contains clears known.
    const withKnown = toggleFactKnown(withContains, 'headline');
    expect(withKnown).toEqual({ next: { facts: { headline: { known: true } } }, added: true });
    expect(setFactContains(withKnown.next, 'headline', 'platform')).toEqual({
      facts: { headline: { contains: 'platform' } },
    });
    expect(setFactContains(withContains, 'headline', '   ')).toBeUndefined();

    const withRange = setFactRange(undefined, 'company_size', { from: '11-50', to: '201-1000' });
    expect(withRange).toEqual({ facts: { company_size: { range: { from: '11-50', to: '201-1000' } } } });
    expect(setFactRange(withRange, 'company_size', undefined)).toBeUndefined();
  });

  it('toggles countries, profiles, repos, labels and recent_alternative_star and removes chips cleanly', () => {
    const c1 = toggleCountry(undefined, 'FR');
    expect(c1).toEqual({ next: { countries: ['FR'] }, added: true });
    expect(hasFactCriteria(c1.next)).toBe(false);
    const c2 = addCountryFilter(c1.next, 'FR');
    expect(c2).toEqual({ next: { countries: ['FR'] }, added: false });
    const c3 = addCountryFilter(c1.next, 'DE');
    expect(c3).toEqual({ next: { countries: ['FR', 'DE'] }, added: true });
    expect(toggleCountry(c3.next, 'FR')).toEqual({ next: { countries: ['DE'] }, added: false });

    let filter = setProfileFilter(c3.next, 4, { min: 'high', fresh_only: true });
    filter = toggleRepo(filter, 7, 'any');
    filter = toggleRepo(filter, 9);
    filter = toggleLabel(filter, 'vip');
    filter = setRecentAlternativeStar(filter, true);
    expect(filter).toEqual({
      countries: ['FR', 'DE'],
      profiles: { '4': { min: 'high', fresh_only: true } },
      repos: { mode: 'any', ids: [7, 9] },
      labels: ['vip'],
      recent_alternative_star: true,
    });

    expect(toggleProfile(filter, 4, 'high')).toEqual({
      countries: ['FR', 'DE'],
      repos: { mode: 'any', ids: [7, 9] },
      labels: ['vip'],
      recent_alternative_star: true,
    });
    expect(setReposFilter(filter, 'all', [7])?.repos).toEqual({ mode: 'all', ids: [7] });

    const refs = dashboardChipRefs(filter);
    expect(refs.map((ref) => ref.id)).toEqual(['countries', 'profile:4', 'repos', 'labels', 'recent_alternative_star']);
    expect(removeFilterChip(filter, 'profile:4')?.profiles).toBeUndefined();
    expect(removeFilterChip(filter, 'repos')?.repos).toBeUndefined();
    expect(removeFilterChip(filter, 'labels')?.labels).toBeUndefined();
    expect(removeFilterChip(filter, 'recent_alternative_star')?.recent_alternative_star).toBeUndefined();
    expect(removeFilterChip({ countries: ['FR'] }, 'countries')).toBeUndefined();
  });

  it('prunes multiple obsolete paths at once and falls back to full reset when paths are missing or unchanged', () => {
    const filter = {
      facts: {
        gone_fact: { values: ['x'] },
        roles: { values: ['cto'] },
      },
      profiles: {
        '99': { min: 'high' as const },
        '2': { min: 'medium' as const },
      },
      repos: { mode: 'any' as const, ids: [42] },
      countries: ['FR'],
    };

    expect(pruneFilterPaths(filter, ['facts.gone_fact', 'profiles.99', 'repos.ids'])).toEqual({
      facts: { roles: { values: ['cto'] } },
      profiles: { '2': { min: 'medium' } },
      countries: ['FR'],
    });
    // Nested sub-paths such as `facts.roles.values` prune the whole fact criterion.
    expect(pruneFilterPaths(filter, ['facts.roles.values'])?.facts).toEqual({ gone_fact: { values: ['x'] } });
    // Empty or unmatched paths fall back to undefined to avoid infinite retry loops.
    expect(pruneFilterPaths(filter, [])).toBeUndefined();
    expect(pruneFilterPaths(filter, ['facts.not_present'])).toBeUndefined();

    expect(
      invalidFilterPaths(
        new ApiError(400, 'validation', null, { paths: ['facts.old', 'profiles.5'], path: 'facts.old' }),
      ),
    ).toEqual(['facts.old', 'profiles.5']);
    expect(invalidFilterPaths(new ApiError(400, 'validation', null, { path: 'repos.ids' }))).toEqual(['repos.ids']);
    expect(invalidFilterPaths(new ApiError(400, 'validation', null, {}))).toEqual([]);
    expect(invalidFilterPaths(new ApiError(400, 'validation', 'fact_not_distributable'))).toBeNull();
    expect(invalidFilterPaths(new ApiError(500, 'unexpected'))).toBeNull();
  });

  it('enforces the 4,000-character JSON cap and scrolls to top respecting prefers-reduced-motion', () => {
    expect(dashboardFilterTooLong({ countries: ['FR'] })).toBe(false);
    expect(
      dashboardFilterTooLong({
        facts: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`fact_${i}`, { contains: 'a'.repeat(120) }])),
      }),
    ).toBe(true);

    const scrollTo = vi.fn();
    const matchMedia = vi.fn().mockReturnValue({ matches: false });
    vi.stubGlobal('window', { scrollTo, matchMedia });
    try {
      scrollToDashboardTop();
      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });

      scrollTo.mockClear();
      matchMedia.mockReturnValue({ matches: true });
      scrollToDashboardTop();
      expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
