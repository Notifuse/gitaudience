import { describe, expect, it } from 'vitest';
import {
  companiesQuerySchema,
  companyDetailQuerySchema,
  companyFactEntries,
  companyItemSchema,
  companyProfileScores,
  levelOfRank,
  resolveCompanyFactFilters,
  shownProfileOf,
  storedCompanyFactSchema,
  storedCompanyFactsSchema,
  storedProfileScoresSchema,
  valueLabelOf,
} from './companies.js';
import type { StoredFact } from './config.js';

function fact(key: string, type: StoredFact['type'], scope: StoredFact['scope'], options: string[] = []) {
  return {
    key,
    type,
    scope,
    ...(options.length > 0 ? { options: options.map((option) => ({ key: option, label: `L ${option}` })) } : {}),
  };
}

const published = {
  facts: [
    fact('roles', 'multi', 'person', ['cto']),
    fact('company_size', 'choice', 'company', ['1-10', '11-50']),
    fact('self_hosted', 'bool', 'company'),
    fact('stack', 'multi', 'company', ['go', 'rust']),
    fact('tools', 'list', 'company'),
    fact('motto', 'text', 'company'),
  ],
};
const older = [{ facts: [{ key: 'company_size', options: [{ key: '5000+', label: 'Huge' }] }] }];

describe('companiesQuerySchema (fiche 17)', () => {
  it('collects the filters fact.<key> and applies the defaults', () => {
    expect(
      companiesQuerySchema.parse({ q: 'acme', repo: '2', 'fact.company_size': '11-50', 'fact.tools': 'Go' }),
    ).toEqual({
      q: 'acme',
      repo: 2,
      facts: [
        { key: 'company_size', value: '11-50' },
        { key: 'tools', value: 'Go' },
      ],
      min: 1,
      page: 1,
    });
    expect(companiesQuerySchema.parse({})).toEqual({ facts: [], min: 1, page: 1 });
  });

  it('refuses the v15 parameters, an unknown parameter, a malformed key, a repeated or empty value', () => {
    for (const query of [
      { size: '1-10' },
      { industry: 'saas' },
      { 'field.stage': 'seed' },
      { other: '1' },
      { 'fact.Company': 'x' },
      { 'fact.': 'x' },
      { 'fact.a.b': 'x' },
      { 'fact.tools': ['a', 'b'] },
      { 'fact.tools': '' },
    ]) {
      expect(companiesQuerySchema.safeParse(query).success, JSON.stringify(query)).toBe(false);
    }
  });

  it('refuses U+0000 and a lone UTF-16 surrogate in a value fact.<key> and in q, as the configuration (PostgreSQL refuses them)', () => {
    for (const query of [
      { 'fact.tools': 'a\u0000b' },
      { 'fact.tools': 'a\uD800' },
      { 'fact.main_product': '\uDC00x' },
      { q: 'acme\u0000' },
      { q: '\uD83D' },
    ]) {
      expect(companiesQuerySchema.safeParse(query).success, JSON.stringify(query)).toBe(false);
    }
    expect(companiesQuerySchema.parse({ 'fact.tools': 'Big Query \uD83D\uDE00', q: 'Acmé' })).toMatchObject({
      q: 'Acmé',
      facts: [{ key: 'tools', value: 'Big Query \uD83D\uDE00' }],
    });
  });

  it('refuses page outside 1 to 10,000, min outside 1 to 2, and page_size outside 1 to 50', () => {
    for (const query of [
      { page: '0' },
      { page: '10001' },
      { page: '1.5' },
      { min: '0' },
      { min: '3' },
      { page_size: '0' },
      { page_size: '51' },
      { page_size: '1.5' },
    ]) {
      expect(companiesQuerySchema.safeParse(query).success, JSON.stringify(query)).toBe(false);
    }
    expect(companiesQuerySchema.parse({ page: '10000', min: '2', page_size: '10' })).toMatchObject({
      page: 10_000,
      min: 2,
      page_size: 10,
    });
  });

  it('the panel takes an optional repo only', () => {
    expect(companyDetailQuerySchema.parse({ repo: '3' })).toEqual({ repo: 3 });
    expect(companyDetailQuerySchema.safeParse({ page: '1' }).success).toBe(false);
  });
});

describe('resolveCompanyFactFilters (fiche 17)', () => {
  it('resolves option keys, yes / no, normalised texts and unknown', () => {
    expect(
      resolveCompanyFactFilters(
        [
          { key: 'company_size', value: '11-50' },
          { key: 'stack', value: 'go' },
          { key: 'self_hosted', value: 'false' },
          { key: 'tools', value: '  Big   Query ' },
          { key: 'motto', value: 'UNKNOWN' },
          { key: 'company_size', value: 'unknown' },
        ],
        published.facts,
      ),
    ).toEqual({
      ok: true,
      filters: [
        { key: 'company_size', type: 'choice', match: 'value', value: '11-50' },
        { key: 'stack', type: 'multi', match: 'value', value: 'go' },
        { key: 'self_hosted', type: 'bool', match: 'value', value: 'false' },
        { key: 'tools', type: 'list', match: 'value', value: 'big query' },
        { key: 'motto', type: 'text', match: 'unknown' },
        { key: 'company_size', type: 'choice', match: 'unknown' },
      ],
    });
  });

  it('refuses a fact absent from the published configuration, a person fact, an absent option, a bad yes / no', () => {
    const refused = (key: string, value: string) => resolveCompanyFactFilters([{ key, value }], published.facts);
    expect(refused('industry', 'saas')).toEqual({ ok: false, key: 'industry', check: 'fact_not_published' });
    expect(refused('roles', 'cto')).toEqual({ ok: false, key: 'roles', check: 'fact_not_company' });
    expect(refused('company_size', '5000+')).toEqual({ ok: false, key: 'company_size', check: 'option_not_published' });
    expect(refused('self_hosted', 'yes')).toEqual({ ok: false, key: 'self_hosted', check: 'bool_invalid' });
    expect(refused('tools', '   ')).toEqual({ ok: false, key: 'tools', check: 'value_empty' });
  });
});

describe('companies.facts and companies.profile_scores (model §4.6)', () => {
  it('reads {type, value} and {type, values} with voters and known; a text and each value of a list with its valueNorm (norm)', () => {
    expect(storedCompanyFactSchema.safeParse({ type: 'bool', value: 'true', voters: 3, known: 2 }).success).toBe(true);
    const list = { type: 'list', values: [{ value: 'Go', norm: 'go', count: 2 }], voters: 3, known: 2 };
    expect(storedCompanyFactSchema.safeParse(list).success).toBe(true);
    const text = { type: 'text', value: 'Rocket', norm: 'rocket', voters: 1, known: 1 };
    expect(storedCompanyFactSchema.safeParse(text).success).toBe(true);
    // The filters `fact.<key>` of a text or a list match on the norm (review of step 6): it is required.
    expect(storedCompanyFactSchema.safeParse({ ...text, norm: undefined }).success).toBe(false);
    expect(storedCompanyFactSchema.safeParse({ ...list, values: [{ value: 'Go', count: 2 }] }).success).toBe(false);
  });

  it('refuses a bool stored as a JSON boolean, values on a choice, and more than 5 values', () => {
    expect(storedCompanyFactSchema.safeParse({ type: 'bool', value: true, voters: 1, known: 1 }).success).toBe(false);
    expect(
      storedCompanyFactSchema.safeParse({ type: 'choice', values: [{ value: 'a', count: 1 }], voters: 1, known: 1 })
        .success,
    ).toBe(false);
    const six = Array.from({ length: 6 }, (_, index) => ({ value: `v${index}`, count: 1 }));
    expect(storedCompanyFactSchema.safeParse({ type: 'multi', values: six, voters: 6, known: 6 }).success).toBe(false);
  });

  it('profile_scores is keyed by profile id, ranks from 0 to 3', () => {
    expect(storedProfileScoresSchema.safeParse({ 1: { best_rank: 3, high_count: 2, medium_count: 0 } }).success).toBe(
      true,
    );
    expect(storedProfileScoresSchema.safeParse({ 1: { best_rank: 4, high_count: 0, medium_count: 0 } }).success).toBe(
      false,
    );
    expect(storedProfileScoresSchema.safeParse({ x: { best_rank: 1, high_count: 0, medium_count: 0 } }).success).toBe(
      false,
    );
  });

  it('levelOfRank is the inverse of profileLevelRank', () => {
    expect([3, 2, 1, 0].map(levelOfRank)).toEqual(['high', 'medium', 'low', 'unknown']);
  });
});

describe('valueLabelOf', () => {
  it('the published label; a removed option keeps its last label, otherwise its key', () => {
    expect(valueLabelOf(published, older, 'company_size', '11-50')).toEqual({
      key: '11-50',
      label: 'L 11-50',
      removed: false,
    });
    expect(valueLabelOf(published, older, 'company_size', '5000+')).toEqual({
      key: '5000+',
      label: 'Huge',
      removed: true,
    });
    expect(valueLabelOf(null, [], 'company_size', 'x')).toEqual({ key: 'x', label: 'x', removed: true });
  });
});

describe('companyFactEntries (fiche 17)', () => {
  it('one entry per company fact of the published configuration, in its order, typed for the screen', () => {
    const stored = storedCompanyFactsSchema.parse({
      company_size: { type: 'choice', value: '5000+', voters: 4, known: 3 },
      self_hosted: { type: 'bool', value: 'false', voters: 4, known: 4 },
      stack: { type: 'multi', values: [{ value: 'rust', count: 2 }], voters: 4, known: 2 },
      tools: { type: 'list', values: [{ value: 'Big Query', norm: 'big query', count: 2 }], voters: 4, known: 2 },
      industry: { type: 'choice', value: 'saas', voters: 4, known: 4 },
    });
    expect(companyFactEntries(published, older, stored)).toEqual([
      {
        key: 'company_size',
        value: { type: 'choice', value: { key: '5000+', label: 'Huge', removed: true }, voters: 4, known: 3 },
      },
      { key: 'self_hosted', value: { type: 'bool', value: false, voters: 4, known: 4 } },
      {
        key: 'stack',
        value: {
          type: 'multi',
          values: [{ value: { key: 'rust', label: 'L rust', removed: false }, count: 2 }],
          voters: 4,
          known: 2,
        },
      },
      { key: 'tools', value: { type: 'list', values: [{ value: 'Big Query', count: 2 }], voters: 4, known: 2 } },
      { key: 'motto', value: null },
    ]);
  });

  it('a stored type that differs from the published one is not shown', () => {
    const stored = storedCompanyFactsSchema.parse({ motto: { type: 'choice', value: 'x', voters: 1, known: 1 } });
    expect(companyFactEntries(published, [], stored).find((entry) => entry.key === 'motto')?.value).toBeNull();
  });
});

describe('scores by profile and best stargazer (#107)', () => {
  const active = [
    { id: 7, name: 'Agencies', displayOrder: 2 },
    { id: 3, name: 'Founders', displayOrder: 1 },
  ];

  it('the scores of the active profiles that have an entry, in display_order', () => {
    const stored = storedProfileScoresSchema.parse({
      7: { best_rank: 2, high_count: 0, medium_count: 1 },
      3: { best_rank: 3, high_count: 1, medium_count: 0 },
      9: { best_rank: 3, high_count: 5, medium_count: 0 },
    });
    expect(companyProfileScores(stored, active)).toEqual([
      { profileId: 3, name: 'Founders', bestLevel: 'high', highCount: 1, mediumCount: 0 },
      { profileId: 7, name: 'Agencies', bestLevel: 'medium', highCount: 0, mediumCount: 1 },
    ]);
  });

  it('the profile shown is the first in display_order at the best level; null without a score', () => {
    expect(
      shownProfileOf(
        [
          { profileId: 7, level: 'high' },
          { profileId: 3, level: 'high' },
        ],
        active,
      ),
    ).toEqual({ profileId: 3, name: 'Founders', level: 'high' });
    expect(
      shownProfileOf(
        [
          { profileId: 7, level: 'high' },
          { profileId: 3, level: 'low' },
        ],
        active,
      ),
    ).toEqual({ profileId: 7, name: 'Agencies', level: 'high' });
    expect(shownProfileOf([{ profileId: 3, level: 'unknown' }], active)).toEqual({
      profileId: 3,
      name: 'Founders',
      level: 'unknown',
    });
    expect(shownProfileOf([{ profileId: 9, level: 'high' }], active)).toBeNull();
    expect(shownProfileOf([], [])).toBeNull();
  });

  it('companiesQuerySchema accepts profile, profile_slice and people_filter and rejects profile_slice without profile (#150)', () => {
    expect(companiesQuerySchema.parse({ profile: '3', profile_slice: 'stale' })).toEqual({
      profile: 3,
      profile_slice: 'stale',
      facts: [],
      min: 1,
      page: 1,
    });
    expect(
      companiesQuerySchema.parse({
        profile: '3',
        people_filter: JSON.stringify({ countries: ['FR'] }),
      }).people_filter,
    ).toEqual({ countries: ['FR'] });
    expect(companiesQuerySchema.safeParse({ profile_slice: 'high' }).success).toBe(false);
    for (const bad of ['0', '-1', '01', '1.5', '2147483648', 'abc']) {
      expect(companiesQuerySchema.safeParse({ profile: bad }).success, bad).toBe(false);
    }
    const item = companyItemSchema.parse({
      key: 'acme.example',
      name: 'Acme',
      domain: 'acme.example',
      facts: [],
      stargazers: 5,
      repos: [],
      best: {
        personId: 1,
        login: 'ada',
        name: 'Ada',
        profile: { profileId: 3, name: 'Founders', level: 'high', stale: true },
      },
      profileCounts: { high: 1, medium: 2, matching: 4 },
    });
    expect(item.profileCounts).toEqual({ high: 1, medium: 2, matching: 4 });
    expect(item.best?.profile?.stale).toBe(true);
  });
});
