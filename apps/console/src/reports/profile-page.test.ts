import { DASHBOARD_FILTER_JSON_MAX, type ProfileReportView, type StoredFact } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import {
  clampedOutOfBoundsPage,
  factCardIsSettled,
  isPriority1Settled,
  parseProfileIdParam,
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
  validateProfilePageSearch,
} from './profile-page.js';

describe('T18.30 profile-page pure helpers (#150)', () => {
  it('T18.30 parses strict decimal int32 profileId route params only', () => {
    expect(parseProfileIdParam('1')).toBe(1);
    expect(parseProfileIdParam('42')).toBe(42);
    expect(parseProfileIdParam('2147483647')).toBe(2_147_483_647);
    expect(parseProfileIdParam('0')).toBeNull();
    expect(parseProfileIdParam('-5')).toBeNull();
    expect(parseProfileIdParam('12abc')).toBeNull();
    expect(parseProfileIdParam('01')).toBeNull();
    expect(parseProfileIdParam('2147483648')).toBeNull();
    expect(parseProfileIdParam('1.5')).toBeNull();
    expect(parseProfileIdParam(undefined)).toBeNull();
  });

  it('T18.30 normalizes ProfilePage URL search and strips redundant current profile filter', () => {
    expect(
      validateProfilePageSearch({ slice: 'high_medium', period: '12m', page: '1', page_size: '10', cpage: '1' }, 7),
    ).toEqual({});
    expect(
      validateProfilePageSearch(
        {
          slice: 'medium',
          period: '90d',
          filter: JSON.stringify({
            countries: ['FR'],
            profiles: { '7': { min: 'high' }, '9': { min: 'medium', fresh_only: true } },
          }),
          q: 'alice',
          page: '2',
          page_size: '25',
          cpage: '3',
        },
        7,
      ),
    ).toEqual({
      slice: 'medium',
      period: '90d',
      filter: {
        countries: ['FR'],
        profiles: { '9': { min: 'medium', fresh_only: true } },
      },
      q: 'alice',
      page: 2,
      page_size: 25,
      cpage: 3,
    });
    expect(stripCurrentProfileFilter({ profiles: { '7': { min: 'high' } } }, 7)).toBeUndefined();
  });

  it('T18.30 builds canonical effective report and shortlist filters across all 5 slices, injecting states:[done] on fact filters', () => {
    expect(profilePageReportFilter(7, 'high_medium', undefined)).toEqual({
      profiles: { '7': { min: 'medium', fresh_only: true } },
    });
    expect(profilePageReportFilter(7, 'medium', { countries: ['FR'] })).toEqual({
      countries: ['FR'],
      profiles: { '7': { levels: ['medium'], fresh_only: true } },
    });
    expect(profilePageReportFilter(7, 'stale', undefined)).toEqual({
      profiles: { '7': { stale_only: true } },
    });
    // `all`: reports target all scored people; shortlist omits profile 7 to show full audience with unscored at bottom
    expect(profilePageReportFilter(7, 'all', undefined)).toEqual({
      profiles: { '7': { levels: ['high', 'medium', 'low', 'unknown'] } },
    });
    expect(profilePageShortlistFilter(7, 'all', undefined)).toEqual({});

    // Fact filter present -> explicit `states: ['done']` on shortlist & export to match reports & companies
    expect(
      profilePageShortlistFilter(7, 'high_medium', {
        facts: { decision_maker: { values: ['true'] } },
      }),
    ).toEqual({
      facts: { decision_maker: { values: ['true'] } },
      profiles: { '7': { min: 'medium', fresh_only: true } },
      states: ['done'],
    });
    expect(
      profilePageShortlistFilter(7, 'all', {
        facts: { decision_maker: { values: ['true'] } },
      }),
    ).toEqual({
      facts: { decision_maker: { values: ['true'] } },
      states: ['done'],
    });
  });

  it('T18.30 checks 4000-char limit AFTER injecting profile slice and prunes obsolete extra filters without touching slice', () => {
    // Build a filter just below 4000 chars alone, but exceeding 4000 chars once `profiles[7]` is injected
    const bigValues = Array.from({ length: 43 }, (_, i) => `${'x'.repeat(86)}-${String(i).padStart(2, '0')}`);
    const nearLimit = { facts: { stack: { values: bigValues } } };
    const rawLen = JSON.stringify(nearLimit).length;
    expect(rawLen).toBeLessThanOrEqual(DASHBOARD_FILTER_JSON_MAX);
    expect(profilePageFilterTooLong(7, 'all', nearLimit)).toBe(true);

    // Surgical pruning removes obsolete extra criteria and never drops the rest or touches self
    const pruned = pruneProfilePageExtraFilter(
      7,
      {
        countries: ['FR'],
        facts: { removed_fact: { values: ['a'] }, kept_fact: { values: ['b'] } },
        profiles: { '99': { min: 'high' } },
      },
      ['facts.removed_fact', 'profiles.99', 'profiles.7'],
    );
    expect(pruned).toEqual({
      countries: ['FR'],
      facts: { kept_fact: { values: ['b'] } },
    });
  });

  it('T18.30 builds Stargazers and Companies navigation searches preserving slice, filter, q and sort', () => {
    const sg = profilePageStargazersSearch(7, 'high', { facts: { roles: { values: ['cto'] } } }, 'alice');
    expect(sg).toEqual({
      filter: {
        facts: { roles: { values: ['cto'] } },
        profiles: { '7': { min: 'high', fresh_only: true } },
        states: ['done'],
      },
      q: 'alice',
      sort: 'profile:7',
    });

    const cmp = profilePageCompaniesSearch(7, 'medium', { countries: ['FR'] });
    expect(cmp).toEqual({
      profile: 7,
      profile_slice: 'medium',
      people_filter: { countries: ['FR'] },
    });
  });

  it('T18.30 classifies all 4 empty states and slice counts accurately', () => {
    const base: ProfileReportView['counts'] = {
      profileId: 7,
      name: 'Buyers',
      audience: 0,
      enriched: 0,
      overrides: 0,
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
      stale: 0,
      unscored: 0,
    };
    expect(profileEmptyState(base, 'high_medium')).toBe('empty_audience');
    expect(profileEmptyState({ ...base, audience: 10, unscored: 10 }, 'high_medium')).toBe('day_one');
    expect(profileEmptyState({ ...base, audience: 10, high: 2, overrides: 2, unscored: 8 }, 'high_medium')).toBe(
      'manual_before_first_done',
    );
    expect(profileEmptyState({ ...base, audience: 10, enriched: 5, low: 5, unscored: 5 }, 'high_medium')).toBe(
      'empty_slice',
    );
    expect(
      profileEmptyState({ ...base, audience: 10, enriched: 5, high: 2, medium: 1, low: 2, unscored: 5 }, 'high_medium'),
    ).toBe('ready');

    const populated = {
      ...base,
      audience: 20,
      enriched: 12,
      high: 4,
      medium: 3,
      low: 2,
      unknown: 1,
      stale: 2,
      unscored: 8,
    };
    expect(profileSliceCount(populated, 'high_medium')).toBe(7);
    expect(profileSliceCount(populated, 'high')).toBe(4);
    expect(profileSliceCount(populated, 'medium')).toBe(3);
    expect(profileSliceCount(populated, 'stale')).toBe(2);
    expect(profileSliceCount(populated, 'all')).toBe(20);
  });

  it('T18.30 orders focus distributable facts before remaining facts and excludes text facts', () => {
    const published: StoredFact[] = [
      { key: 'bio_note', label: 'Bio note', type: 'text', scope: 'person', description: 'Note' },
      { key: 'seniority', label: 'Seniority', type: 'choice', scope: 'person', description: 'Seniority', options: [] },
      { key: 'roles', label: 'Roles', type: 'multi', scope: 'person', description: 'Roles', options: [] },
      {
        key: 'company_size',
        label: 'Company size',
        type: 'choice',
        scope: 'company',
        description: 'Size',
        options: [],
      },
    ];
    const res = profilePortraitFacts(
      {
        profile: {
          id: 7,
          version: 1,
          name: 'Buyers',
          description: '',
          focus: [
            { fact_key: 'bio_note' },
            { fact_key: 'company_size' },
            { fact_key: 'roles', option_key: 'cto' },
            { fact_key: 'roles', option_key: 'vp' },
          ],
          focusDisplay: [],
          displayOrder: 0,
          publishedAt: '2026-11-29T12:00:00.000Z',
        },
      },
      published,
    );
    expect(res.orderedFactKeys).toEqual(['company_size', 'roles', 'seniority']);
    expect([...res.focusFactKeys]).toEqual(['company_size', 'roles']);
  });

  it('T18.30 gates Priority 2 on both detail and shortlist settling, and gates FactCard settlement on enabled + non-placeholder + generation', () => {
    const baseP1 = {
      blocked: false,
      filterTooLong: false,
      detailData: true,
      detailFetching: false,
      shortlistPending: false,
      shortlistFetching: false,
      shortlistPlaceholder: false,
    };
    expect(isPriority1Settled(baseP1)).toBe(true);
    // Delaying /people (pending, fetching, or placeholder data from prior slice) holds Priority 2 back
    expect(isPriority1Settled({ ...baseP1, shortlistPending: true })).toBe(false);
    expect(isPriority1Settled({ ...baseP1, shortlistFetching: true })).toBe(false);
    expect(isPriority1Settled({ ...baseP1, shortlistPlaceholder: true })).toBe(false);
    // Missing or fetching detail, blocked or filterTooLong also hold Priority 2 back
    expect(isPriority1Settled({ ...baseP1, detailData: false })).toBe(false);
    expect(isPriority1Settled({ ...baseP1, detailFetching: true })).toBe(false);
    expect(isPriority1Settled({ ...baseP1, blocked: true })).toBe(false);
    expect(isPriority1Settled({ ...baseP1, filterTooLong: true })).toBe(false);

    // FactCard.onSettled fires ONLY when enabled, not fetching, not placeholder, and settled (success or error)
    expect(
      factCardIsSettled({
        enabled: true,
        isFetching: false,
        isPlaceholderData: false,
        isSuccess: true,
        isError: false,
      }),
    ).toBe(true);
    expect(
      factCardIsSettled({
        enabled: true,
        isFetching: false,
        isPlaceholderData: false,
        isSuccess: false,
        isError: true,
      }),
    ).toBe(true);
    expect(
      factCardIsSettled({
        enabled: false,
        isFetching: false,
        isPlaceholderData: false,
        isSuccess: true,
        isError: false,
      }),
    ).toBe(false);
    expect(
      factCardIsSettled({ enabled: true, isFetching: false, isPlaceholderData: true, isSuccess: true, isError: false }),
    ).toBe(false);
    expect(
      factCardIsSettled({ enabled: true, isFetching: true, isPlaceholderData: false, isSuccess: true, isError: false }),
    ).toBe(false);

    // Generation-bound staggered batching resets synchronously on filter switch and ignores stale generations
    let prog: StaggeredProgress = { key: null, settled: [] };
    expect(staggeredUnlockedCount(prog, null, 6)).toBe(0);
    expect(staggeredUnlockedCount(prog, 'gen1', 6)).toBe(2);
    prog = recordStaggeredSettlement(prog, 'gen1', 'gen1', 'roles');
    expect(staggeredUnlockedCount(prog, 'gen1', 6)).toBe(3);
    // Duplicate settlement is idempotent
    prog = recordStaggeredSettlement(prog, 'gen1', 'gen1', 'roles');
    expect(staggeredUnlockedCount(prog, 'gen1', 6)).toBe(3);
    // Switching to gen2 synchronously resets unlockedCount to 2 (zero effect-ordering lag!)
    expect(staggeredUnlockedCount(prog, 'gen2', 6)).toBe(2);
    // Late settlement from gen1 is ignored while gen2 is active
    const ignored = recordStaggeredSettlement(prog, 'gen2', 'gen1', 'company_size');
    expect(ignored).toBe(prog);
    expect(staggeredUnlockedCount(ignored, 'gen2', 6)).toBe(2);
    // gen2 settlement starts clean
    prog = recordStaggeredSettlement(prog, 'gen2', 'gen2', 'roles');
    expect(staggeredUnlockedCount(prog, 'gen2', 6)).toBe(3);
  });

  it('T18.30 clamps out-of-bounds companies page without touching in-bounds or genuinely empty pages', () => {
    expect(clampedOutOfBoundsPage(2, 0, 8, 10)).toBe(1);
    expect(clampedOutOfBoundsPage(5, 0, 23, 10)).toBe(3);
    expect(clampedOutOfBoundsPage(1, 0, 8, 10)).toBeNull();
    expect(clampedOutOfBoundsPage(1, 0, 0, 10)).toBeNull();
    expect(clampedOutOfBoundsPage(2, 3, 13, 10)).toBeNull();
  });
});
