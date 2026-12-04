import { describe, expect, it } from 'vitest';
import type { StoredFact } from './config.js';
import {
  bucketPoints,
  cohortsView,
  cumulatedPoints,
  DASHBOARD_FILTER_JSON_MAX,
  dashboardCards,
  dashboardFilterParamSchema,
  dashboardFilterSchema,
  dashboardQuerySchema,
  dashboardViewSchema,
  distributableFacts,
  factDistributionBars,
  factDistributionSchema,
  factReportQuerySchema,
  geoQuerySchema,
  isDistributableType,
  isEmptyDashboardFilter,
  overlapQuerySchema,
  periodBounds,
  profileCountRow,
  profileFocusIndex,
  profileIdParamSchema,
  profileReportViewSchema,
  profileTrendView,
  regionOf,
  repoAudienceQuerySchema,
  rolesFactOf,
  withoutFactKey,
} from './reports.js';

function fact(key: string, type: StoredFact['type'], options: string[] = [], scope: StoredFact['scope'] = 'person') {
  return {
    key,
    label: key,
    description: '',
    type,
    scope,
    ...(options.length > 0 ? { options: options.map((option) => ({ key: option, label: option.toUpperCase() })) } : {}),
  } satisfies StoredFact;
}

describe('facts that can be broken down (fiche 18, #106)', () => {
  it('bool, choice, multi and list have a distribution; text has none', () => {
    const types: StoredFact['type'][] = ['bool', 'choice', 'multi', 'list'];
    expect(types.every(isDistributableType)).toBe(true);
    expect(isDistributableType('text')).toBe(false);
    const facts = [fact('a', 'text'), fact('b', 'list'), fact('c', 'bool')];
    expect(distributableFacts(facts).map((f) => f.key)).toEqual(['b', 'c']);
  });

  it('the fact roles splits by role only as a multi of scope person', () => {
    expect(rolesFactOf([fact('roles', 'multi', ['cto'])])?.key).toBe('roles');
    expect(rolesFactOf([])).toBeNull();
    expect(rolesFactOf([fact('roles', 'text')])).toBeNull();
    expect(rolesFactOf([fact('roles', 'multi', ['cto'], 'company')])).toBeNull();
  });
});

describe('GET /api/reports/fact query', () => {
  it('requires fact, accepts optional repo, filter and limit (1..50)', () => {
    expect(factReportQuerySchema.parse({ fact: 'company_size' })).toEqual({ fact: 'company_size' });
    expect(factReportQuerySchema.parse({ fact: 'roles', repo: '3' })).toEqual({ fact: 'roles', repo: 3 });
    expect(
      factReportQuerySchema.parse({ fact: 'competitor_tool', limit: '30', filter: '{"countries":["FR"]}' }),
    ).toEqual({
      fact: 'competitor_tool',
      limit: 30,
      filter: { countries: ['FR'] },
    });
    expect(factReportQuerySchema.parse({ fact: 'competitor_tool', limit: 50 }).limit).toBe(50);
  });

  it('refuses a missing or malformed fact, a bad repo, a bad limit and an unknown parameter', () => {
    for (const query of [
      {},
      { fact: '' },
      { fact: 'Roles' },
      { fact: 'a.b' },
      { fact: 'roles', repo: '0' },
      { fact: 'roles', repo: 'x' },
      { fact: 'roles', limit: '0' },
      { fact: 'roles', limit: '51' },
      { fact: 'roles', limit: '1.5' },
      { fact: 'roles', limit: '' },
      { fact: 'roles', limit: 'abc' },
      { fact: 'roles', field: 'x' },
    ]) {
      expect(factReportQuerySchema.safeParse(query).success, JSON.stringify(query)).toBe(false);
    }
  });
});

describe('factDistributionBars (fiche 18)', () => {
  it('choice: published options with people in their order, then removed, then unknown (golden set of T18.12 on S)', () => {
    const stage = fact('stage', 'choice', ['startup', 'scaleup'], 'company');
    const bars = factDistributionBars(
      { type: 'choice', options: stage.options },
      [
        { key: 'scaleup', count: 3 },
        { key: 'established', count: 2 },
        { key: 'startup', count: 2 },
      ],
      { base: 10, known: 7, removed: 2 },
    );
    expect(bars).toEqual([
      { kind: 'value', key: 'startup', count: 2 },
      { kind: 'value', key: 'scaleup', count: 3 },
      { kind: 'removed', count: 2 },
      { kind: 'unknown', count: 3 },
    ]);
    expect(bars.reduce((sum, bar) => sum + bar.count, 0)).toBe(10);
  });

  it('choice: an option without people has no bar, removed is hidden when empty, unknown is kept at 0', () => {
    const bars = factDistributionBars(
      {
        type: 'choice',
        options: [
          { key: 'a', label: 'A' },
          { key: 'b', label: 'B' },
        ],
      },
      [{ key: 'b', count: 5 }],
      { base: 5, known: 5, removed: 0 },
    );
    expect(bars).toEqual([
      { kind: 'value', key: 'b', count: 5 },
      { kind: 'unknown', count: 0 },
    ]);
  });

  it('multi: one bar per value, removed counted once per person from the base query (golden set of T18.13)', () => {
    const bars = factDistributionBars(
      { type: 'multi', options: fact('roles', 'multi', ['founder', 'cto', 'backend']).options },
      [
        { key: 'agency', count: 2 },
        { key: 'backend', count: 2 },
        { key: 'cto', count: 2 },
        { key: 'founder', count: 2 },
        { key: 'intern', count: 1 },
      ],
      { base: 7, known: 6, removed: 2 },
    );
    expect(bars).toEqual([
      { kind: 'value', key: 'founder', count: 2 },
      { kind: 'value', key: 'cto', count: 2 },
      { kind: 'value', key: 'backend', count: 2 },
      { kind: 'removed', count: 2 },
      { kind: 'unknown', count: 1 },
    ]);
  });

  it('bool: yes and no always, even at 0, then unknown', () => {
    expect(
      factDistributionBars({ type: 'bool' }, [{ key: 'true', count: 3 }], { base: 10, known: 3, removed: 3 }),
    ).toEqual([
      { kind: 'value', key: 'true', count: 3 },
      { kind: 'value', key: 'false', count: 0 },
      { kind: 'unknown', count: 7 },
    ]);
  });

  it('list: the groups in the order of the query with their label, no removed bar, then unknown', () => {
    const bars = factDistributionBars(
      { type: 'list' },
      [
        { key: 'beta', label: 'Beta', count: 3 },
        { key: 'alpha', label: 'Alpha', count: 2 },
      ],
      { base: 10, known: 6, removed: 6 },
    );
    expect(bars).toEqual([
      { kind: 'value', key: 'beta', label: 'Beta', count: 3 },
      { kind: 'value', key: 'alpha', label: 'Alpha', count: 2 },
      { kind: 'unknown', count: 4 },
    ]);
  });
});

describe('factDistributionSchema', () => {
  const view = {
    fact: 'tools',
    type: 'list',
    scope: 'company',
    base: 10,
    not_searched: 1,
    bars: [
      { kind: 'value', key: 'beta', label: 'Beta', count: 3 },
      { kind: 'unknown', count: 4 },
    ],
    distinct_values: 4,
    computed_at: '2026-11-23T10:00:00.000Z',
  };

  it('accepts a list with distinct_values and the unknown bar last', () => {
    expect(factDistributionSchema.safeParse(view).success).toBe(true);
  });

  it('refuses distinct_values outside a list, a list without it, and an unknown bar missing or not last', () => {
    expect(factDistributionSchema.safeParse({ ...view, type: 'choice' }).success).toBe(false);
    expect(factDistributionSchema.safeParse({ ...view, distinct_values: undefined }).success).toBe(false);
    expect(factDistributionSchema.safeParse({ ...view, bars: view.bars.slice(0, 1) }).success).toBe(false);
    expect(factDistributionSchema.safeParse({ ...view, bars: [...view.bars].reverse() }).success).toBe(false);
  });

  it('refuses a text fact', () => {
    expect(factDistributionSchema.safeParse({ ...view, type: 'text', distinct_values: undefined }).success).toBe(false);
  });
});

describe('profileCountRow (fiche 18, #107)', () => {
  it('unscored is the audience minus every score of the profile; the six columns add up to the audience', () => {
    const row = profileCountRow(
      { profileId: 1, name: 'A', high: 2, medium: 1, low: 0, unknown: 1, stale: 1, scored: 5 },
      6,
    );
    expect(row).toEqual({ profileId: 1, name: 'A', high: 2, medium: 1, low: 0, unknown: 1, stale: 1, unscored: 1 });
    expect(row.high + row.medium + row.low + row.unknown + row.stale + row.unscored).toBe(6);
  });
});

describe('dashboardCards (fiche 18, #111, #128)', () => {
  const facts = [fact('roles', 'multi', ['cto']), fact('notes', 'text'), fact('company_size', 'choice', ['1-10'])];

  it('the highlighted reports first, then overlap, companies not chosen, then the other facts', () => {
    expect(dashboardCards(['fact:roles', 'overlap'], facts)).toEqual({
      highlighted: ['fact:roles', 'overlap'],
      cards: ['fact:roles', 'overlap', 'companies', 'fact:company_size'],
    });
  });

  it('ignores a fact absent from the published configuration or of type text', () => {
    expect(dashboardCards(['fact:gone', 'fact:notes', 'companies'], facts).highlighted).toEqual(['companies']);
  });

  it('keeps an explicit empty selection; a null column reads as empty', () => {
    const expected = ['overlap', 'companies', 'fact:roles', 'fact:company_size'];
    expect(dashboardCards([], facts)).toEqual({ highlighted: [], cards: expected });
    expect(dashboardCards(null, facts)).toEqual({ highlighted: [], cards: expected });
  });
});

describe('queries of the reports', () => {
  it('T18.22 dashboard: period 12m/90d/30d/all + optional filter; geo: filter only (repo and role refused, #129)', () => {
    expect(dashboardQuerySchema.parse({})).toEqual({ period: '12m' });
    expect(dashboardQuerySchema.parse({ period: '30d', filter: '{"countries":["FR"]}' })).toEqual({
      period: '30d',
      filter: { countries: ['FR'] },
    });
    expect(dashboardQuerySchema.safeParse({ period: '7d' }).success).toBe(false);

    expect(geoQuerySchema.parse({})).toEqual({});
    expect(geoQuerySchema.parse({ filter: '{"facts":{"roles":{"values":["founder"]}}}' })).toEqual({
      filter: { facts: { roles: { values: ['founder'] } } },
    });
    expect(geoQuerySchema.safeParse({ repo: '2' }).success).toBe(false);
    expect(geoQuerySchema.safeParse({ role: 'founder' }).success).toBe(false);
    expect(geoQuerySchema.safeParse({ repo: '2', role: 'founder' }).success).toBe(false);
  });

  it('repo: repo optional, period 12m or all', () => {
    expect(repoAudienceQuerySchema.parse({ repo: '4' })).toEqual({ repo: 4, period: '12m' });
    expect(repoAudienceQuerySchema.parse({})).toEqual({ period: '12m' });
    expect(repoAudienceQuerySchema.safeParse({ repo: '4', period: '90d' }).success).toBe(false);
  });

  it('overlap: pivot is always the project own repo; up to 11 comparison repos, selected among them or all', () => {
    expect(overlapQuerySchema.parse({})).toEqual({ repos: [] });
    expect(overlapQuerySchema.parse({ repos: '' })).toEqual({ repos: [] });
    expect(overlapQuerySchema.parse({ repos: '1,2,3', selected: '2' })).toEqual({
      repos: [1, 2, 3],
      selected: 2,
    });
    expect(overlapQuerySchema.parse({ repos: '1,2', selected: 'all' }).selected).toBe('all');
    const twelve = Array.from({ length: 12 }, (_, index) => index + 1).join(',');
    for (const query of [
      { repos: twelve },
      { repos: '1,2', selected: '3' },
      { selected: 'all' },
      { repos: '1,1' },
      { repos: '1,x' },
      { repos: '1', pivot: '1' },
      { repos: '1', extra: '1' },
    ]) {
      expect(overlapQuerySchema.safeParse(query).success, JSON.stringify(query)).toBe(false);
    }
  });
});

describe('T18.22 dashboardFilterSchema, isEmptyDashboardFilter and withoutFactKey (#129)', () => {
  it('accepts facts, countries, profiles, repos, labels and recent_alternative_star; refuses suspects, states, __proto__ and oversized JSON', () => {
    const valid = {
      facts: {
        roles: { values: ['cto'] },
        headline: { contains: 'workflow', unknown: true },
        decision_maker: { known: true },
      },
      countries: ['FR', 'unknown'],
      profiles: { '1': { min: 'high', fresh_only: true } },
      repos: { mode: 'any', ids: [1, 2] },
      labels: ['vip'],
      recent_alternative_star: false,
    };
    expect(dashboardFilterSchema.parse(valid)).toEqual(valid);
    expect(dashboardFilterSchema.safeParse({ suspects: 'only' }).success).toBe(false);
    expect(dashboardFilterSchema.safeParse({ states: ['done'] }).success).toBe(false);
    expect(dashboardFilterSchema.safeParse({ extra: true }).success).toBe(false);
    expect(dashboardFilterSchema.safeParse(JSON.parse('{"__proto__":{}}')).success).toBe(false);
    expect(dashboardFilterSchema.safeParse(JSON.parse('{"facts":{"__proto__":{}}}')).success).toBe(false);
    expect(dashboardFilterParamSchema.safeParse('not-json').success).toBe(false);

    const exactLimit = `{"facts":{"headline":{"contains":"${'a'.repeat(100)}"}}}`.padEnd(
      DASHBOARD_FILTER_JSON_MAX,
      ' ',
    );
    expect(dashboardFilterParamSchema.safeParse(exactLimit).success).toBe(true);
    expect(dashboardFilterParamSchema.safeParse(`${exactLimit} `).success).toBe(false);
  });

  it('isEmptyDashboardFilter normalises empty filters and preserves active criteria including false', () => {
    expect(isEmptyDashboardFilter(undefined)).toBe(true);
    expect(isEmptyDashboardFilter(null)).toBe(true);
    expect(isEmptyDashboardFilter({})).toBe(true);
    expect(isEmptyDashboardFilter({ facts: {} })).toBe(true);
    expect(isEmptyDashboardFilter({ recent_alternative_star: false })).toBe(false);
    expect(isEmptyDashboardFilter({ countries: ['FR'] })).toBe(false);
    expect(isEmptyDashboardFilter({ facts: { roles: { values: ['cto'] } } })).toBe(false);
  });

  it('withoutFactKey removes one fact purely and returns undefined when nothing remains', () => {
    expect(withoutFactKey(undefined, 'roles')).toBeUndefined();
    expect(withoutFactKey({}, 'roles')).toBeUndefined();
    const single = { facts: { roles: { values: ['cto'] } } };
    expect(withoutFactKey(single, 'roles')).toBeUndefined();
    expect(single.facts.roles).toEqual({ values: ['cto'] });

    const multi = {
      countries: ['FR'],
      facts: { roles: { values: ['cto'] }, headline: { contains: 'workflow' } },
    };
    expect(withoutFactKey(multi, 'roles')).toEqual({
      countries: ['FR'],
      facts: { headline: { contains: 'workflow' } },
    });
    expect(withoutFactKey({ countries: ['FR'], facts: { roles: { values: ['cto'] } } }, 'roles')).toEqual({
      countries: ['FR'],
    });
    expect(withoutFactKey(multi, 'unknown_fact')).toBe(multi);
  });

  it('dashboardViewSchema requires projectHasEnriched, cohorts and companies.top[].hasPage', () => {
    const valid = {
      computedAt: '2026-11-29T10:00:00.000Z',
      projectHasEnriched: true,
      highlighted: ['fact:roles'],
      cards: ['fact:roles', 'overlap', 'companies'],
      scope: { own: [], compare: [], lastSyncAt: null },
      kpis: {
        stargazers: 10,
        suspects: 0,
        audience: 10,
        new30Days: 2,
        enriched: 5,
        pending: 5,
        toReview: 0,
        skipped: 0,
        error: 0,
        withEmployer: 3,
        companies: 2,
        declaredCompanies: 4,
      },
      curve: null,
      profiles: { base: 10, profiles: [] },
      countries: { located: 5, top: [] },
      companies: { people: 3, total: 2, top: [{ key: 'acme.example', name: 'Acme', count: 2, hasPage: false }] },
      overlap: { listsRead: 5, repos: [] },
      recent: [],
      cohorts: { quarters: [{ start: '2026-10-01T00:00:00.000Z', enriched: 5 }], byRole: null },
    };
    expect(dashboardViewSchema.safeParse(valid).success).toBe(true);
    expect(dashboardViewSchema.safeParse({ ...valid, projectHasEnriched: undefined }).success).toBe(false);
    expect(dashboardViewSchema.safeParse({ ...valid, cohorts: undefined }).success).toBe(false);
    expect(
      dashboardViewSchema.safeParse({
        ...valid,
        companies: { people: 3, total: 2, top: [{ key: 'acme.example', name: 'Acme', count: 2 }] },
      }).success,
    ).toBe(false);
  });
});

describe('regionOf', () => {
  it('gives the region of a country code, null for a code of no region', () => {
    expect(regionOf('FR')).toBe('europe');
    expect(regionOf('US')).toBe('north_america');
    expect(regionOf('ZZ')).toBeNull();
  });
});

describe('profile detail helpers and schemas (fiche 18, #150)', () => {
  it('profileIdParamSchema validates strict positive decimal int32 only', () => {
    expect(profileIdParamSchema.parse('1')).toBe(1);
    expect(profileIdParamSchema.parse('2147483647')).toBe(2_147_483_647);
    for (const bad of ['0', '-1', '01', '1.5', '2147483648', '1e2', ' 1', 'abc']) {
      expect(profileIdParamSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('profileTrendView populates all 4 UTC quarters with zero-filled empty buckets', () => {
    const now = new Date('2026-11-23T15:30:00.000Z');
    const trend = profileTrendView(
      [
        {
          quarter: new Date('2026-04-01T00:00:00.000Z'),
          enriched: 12,
          high: 4,
          medium: 3,
          low: 2,
          unknown: 1,
          stale: 2,
        },
        {
          quarter: new Date('2026-10-01T00:00:00.000Z'),
          enriched: 8,
          high: 2,
          medium: 1,
          low: 3,
          unknown: 2,
          stale: 0,
        },
      ],
      now,
    );
    expect(trend).toEqual([
      { start: '2026-01-01T00:00:00.000Z', enriched: 0, high: 0, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-04-01T00:00:00.000Z', enriched: 12, high: 4, medium: 3, low: 2, unknown: 1, stale: 2 },
      { start: '2026-07-01T00:00:00.000Z', enriched: 0, high: 0, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-10-01T00:00:00.000Z', enriched: 8, high: 2, medium: 1, low: 3, unknown: 2, stale: 0 },
    ]);
  });

  it('profileFocusIndex uses BigInt cross-product with 30-match threshold on each side and 1.2x highlight', () => {
    expect(profileFocusIndex({ targetMatched: 29, targetBase: 100, restMatched: 30, restBase: 100 })).toBeNull();
    expect(profileFocusIndex({ targetMatched: 30, targetBase: 100, restMatched: 29, restBase: 100 })).toBeNull();
    expect(profileFocusIndex({ targetMatched: 30, targetBase: 0, restMatched: 30, restBase: 100 })).toBeNull();
    expect(profileFocusIndex({ targetMatched: 30, targetBase: 100, restMatched: 30, restBase: 0 })).toBeNull();
    expect(profileFocusIndex({ targetMatched: 60, targetBase: 100, restMatched: 50, restBase: 100 })).toEqual({
      tenths: 12,
      ratio: 1.2,
      highlighted: true,
    });
    expect(profileFocusIndex({ targetMatched: 33, targetBase: 100, restMatched: 30, restBase: 100 })).toEqual({
      tenths: 11,
      ratio: 1.1,
      highlighted: false,
    });
    expect(profileFocusIndex({ targetMatched: 35, targetBase: 100, restMatched: 30, restBase: 100 })).toEqual({
      tenths: 12,
      ratio: 1.2,
      highlighted: true,
    });
  });

  it('profileReportViewSchema validates complete profile detail response', () => {
    const parsed = profileReportViewSchema.parse({
      computedAt: '2026-11-29T10:00:00.000Z',
      projectHasEnriched: true,
      profile: {
        id: 1,
        version: 2,
        name: 'Founders',
        description: 'Startup founders',
        focus: [{ fact_key: 'roles', option_key: 'founder' }],
        focusDisplay: [{ factKey: 'roles', factLabel: 'Roles', optionKey: 'founder', optionLabel: 'Founder' }],
        displayOrder: 0,
        publishedAt: '2026-11-28T10:00:00.000Z',
      },
      counts: {
        profileId: 1,
        name: 'Founders',
        high: 10,
        medium: 5,
        low: 2,
        unknown: 1,
        stale: 3,
        unscored: 4,
        audience: 25,
        enriched: 21,
        overrides: 2,
      },
      trend: [],
      focusDiagnostics: [],
    });
    expect(parsed.counts.overrides).toBe(2);
  });
});

describe('the curves and the cohorts of the reports (fiche 18)', () => {
  const now = new Date('2026-11-23T15:30:00.000Z');

  it('12 months by month, 90 days by week, 30 days by day, all by month since the first star; then the end just after now', () => {
    const months = periodBounds('12m', now, null);
    expect(months).toHaveLength(13);
    expect(months[0]?.toISOString()).toBe('2025-12-01T00:00:00.000Z');
    expect(months[11]?.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(months[12]?.getTime()).toBe(now.getTime() + 1);
    const weeks = periodBounds('90d', now, null);
    expect(weeks).toHaveLength(14);
    expect(weeks[0]?.toISOString()).toBe('2026-08-25T00:00:00.000Z');
    expect(weeks[12]?.toISOString()).toBe('2026-11-17T00:00:00.000Z');
    const days = periodBounds('30d', now, null);
    expect(days).toHaveLength(31);
    expect(days[0]?.toISOString()).toBe('2026-10-25T00:00:00.000Z');
    expect(days[29]?.toISOString()).toBe('2026-11-23T00:00:00.000Z');
    const all = periodBounds('all', now, new Date('2026-09-14T10:00:00.000Z'));
    expect(all.map((bound) => bound.toISOString()).slice(0, 3)).toEqual([
      '2026-09-01T00:00:00.000Z',
      '2026-10-01T00:00:00.000Z',
      '2026-11-01T00:00:00.000Z',
    ]);
    expect(all).toHaveLength(4);
    expect(periodBounds('all', now, null)).toHaveLength(2);
  });

  it('a cumulated curve starts with the stars before the period and ends at now, multiplied by the scale', () => {
    const bounds = [new Date('2026-09-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'), new Date(now.getTime() + 1)];
    expect(cumulatedPoints(bounds, [5, 2, 3], now, 1)).toEqual([
      { at: '2026-09-01T00:00:00.000Z', value: 5 },
      { at: '2026-10-01T00:00:00.000Z', value: 7 },
      { at: now.toISOString(), value: 10 },
    ]);
    expect(cumulatedPoints(bounds, [5, 2, 3], now, 2.5).map((point) => point.value)).toEqual([13, 18, 25]);
    // The stars of each bucket at its start, those before the period left out.
    expect(bucketPoints(bounds, [5, 2, 3])).toEqual([
      { at: '2026-09-01T00:00:00.000Z', value: 2 },
      { at: '2026-10-01T00:00:00.000Z', value: 3 },
    ]);
  });

  it('cohorts: the last 4 quarters (all of them since the first for all), the 4 most frequent published roles, then Autres', () => {
    const q = (text: string) => new Date(text);
    const quarters = [
      { quarter: q('2026-04-01T00:00:00Z'), count: 10 },
      { quarter: q('2026-10-01T00:00:00Z'), count: 4 },
    ];
    const values = [
      { quarter: q('2026-04-01T00:00:00Z'), key: 'cto', count: 6 },
      { quarter: q('2026-04-01T00:00:00Z'), key: 'founder', count: 3 },
      { quarter: q('2026-04-01T00:00:00Z'), key: 'unknown', count: 2 },
      { quarter: q('2026-04-01T00:00:00Z'), key: 'gone_option', count: 9 },
      { quarter: q('2026-10-01T00:00:00Z'), key: 'backend', count: 3 },
      { quarter: q('2026-10-01T00:00:00Z'), key: 'data', count: 1 },
      { quarter: q('2026-10-01T00:00:00Z'), key: 'devops', count: 1 },
    ];
    const options = ['founder', 'cto', 'backend', 'data', 'devops'];
    const view = cohortsView(quarters, values, { now, period: '12m', optionKeys: options });
    expect(view.quarters).toEqual([
      { start: '2026-01-01T00:00:00.000Z', enriched: 0 },
      { start: '2026-04-01T00:00:00.000Z', enriched: 10 },
      { start: '2026-07-01T00:00:00.000Z', enriched: 0 },
      { start: '2026-10-01T00:00:00.000Z', enriched: 4 },
    ]);
    // cto 6, founder 3, backend 3 (founder first: the order of the options), then data and devops at 1: data.
    expect(view.byRole?.roles).toEqual([
      { key: 'cto', counts: [0, 6, 0, 0] },
      { key: 'founder', counts: [0, 3, 0, 0] },
      { key: 'backend', counts: [0, 0, 0, 3] },
      { key: 'data', counts: [0, 0, 0, 1] },
    ]);
    // Autres: devops, unknown and the removed option.
    expect(view.byRole?.others).toEqual([0, 11, 0, 1]);
    expect(cohortsView(quarters, [], { now, period: 'all', optionKeys: null })).toEqual({
      quarters: [
        { start: '2026-04-01T00:00:00.000Z', enriched: 10 },
        { start: '2026-07-01T00:00:00.000Z', enriched: 0 },
        { start: '2026-10-01T00:00:00.000Z', enriched: 4 },
      ],
      byRole: null,
    });
  });
});
