import type { CompanyFactCard } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.js';
import {
  bestCell,
  cardBars,
  clearedFilters,
  companiesQuery,
  companyInitials,
  coverageLevel,
  flushPendingQ,
  hasFilters,
  isAtLeastTwo,
  panelState,
  refusedFilter,
  strayFilters,
  validateCompaniesSearch,
  withFact,
  withMinimum,
  withPage,
  withQ,
  withRepo,
} from './search.js';

describe('the address of Entreprises (fiche 17)', () => {
  it('T17.17 at the opening, « Au moins 2 stargazers » is unticked: the query carries no minimum (server default 1)', () => {
    expect(isAtLeastTwo({})).toBe(false);
    expect(companiesQuery({}).toString()).toBe('');
    expect(companiesQuery(validateCompaniesSearch({})).toString()).toBe('');
  });

  it('T17.17 ticked, the address keeps min=2 and the query sends min=2; unticking again comes back to the default', () => {
    const ticked = withMinimum({}, true);
    expect(ticked).toEqual({ min: 2 });
    expect(isAtLeastTwo(ticked)).toBe(true);
    expect(companiesQuery(ticked).toString()).toBe('min=2');
    expect(withMinimum(ticked, false)).toEqual({});
    expect(companiesQuery(withMinimum(ticked, false)).toString()).toBe('');
  });

  it('the search without its edge spaces, the repository, each fact.<clé>, min=2 when ticked, the page beyond the first', () => {
    const query = companiesQuery({
      q: '  acme ',
      repo: 4,
      facts: { industry: 'saas', competitor_tool: 'Brevo' },
      page: 3,
    });
    expect([...query.entries()]).toEqual([
      ['q', 'acme'],
      ['repo', '4'],
      ['fact.industry', 'saas'],
      ['fact.competitor_tool', 'Brevo'],
      ['page', '3'],
    ]);
  });

  it('a change of the search, the repository, a filter or the minimum comes back to the page 1', () => {
    const search = { q: 'a', page: 2, repo: 3 };
    expect(withQ(search, 'ab').page).toBeUndefined();
    expect(withRepo(search, null)).toEqual({ q: 'a' });
    expect(withFact(search, 'industry', 'saas')).toEqual({ q: 'a', repo: 3, facts: { industry: 'saas' } });
    expect(withMinimum(search, true)).toEqual({ q: 'a', repo: 3, min: 2 });
    expect(withMinimum(search, false)).toEqual({ q: 'a', repo: 3 });
    expect(withPage(search, 1)).toEqual({ q: 'a', repo: 3 });
    expect(withPage({}, 4)).toEqual({ page: 4 });
  });

  it('« {fait} : tous » takes the filter away; the other filters stay', () => {
    const search = { facts: { industry: 'saas', company_size: '1' } };
    expect(withFact(search, 'industry', null)).toEqual({ facts: { company_size: '1' } });
    expect(withFact({ facts: { industry: 'saas' } }, 'industry', null)).toEqual({});
  });

  it('T17.17 « Effacer les filtres » empties the search, takes every filter (including repository) away, unticks « Au moins 2 stargazers » (default) and gives page 1', () => {
    const search = { q: 'zephyr', repo: 2, facts: { industry: 'saas' }, min: 2 as const, page: 2 };
    expect(clearedFilters(search)).toEqual({});
    expect(isAtLeastTwo(clearedFilters(search))).toBe(false);
    expect(companiesQuery(clearedFilters(search)).toString()).toBe('');
    expect(hasFilters(search)).toBe(true);
    expect(hasFilters({ repo: 2 })).toBe(true);
    expect(hasFilters({ min: 2 })).toBe(true);
    expect(hasFilters({})).toBe(false);
    expect(hasFilters({ q: '  ' })).toBe(false);
  });

  it('the address is read back as the router gives it: a JSON object of facts, numbers made texts, bad values left out', () => {
    expect(validateCompaniesSearch({ q: 42, repo: '7', facts: '{"industry":"saas"}', min: '2', page: '2' })).toEqual({
      q: '42',
      repo: 7,
      facts: { industry: 'saas' },
      min: 2,
      page: 2,
    });
    expect(validateCompaniesSearch({ min: 2 })).toEqual({ min: 2 });
    // Unticked is the default: an address without `min=2` (or with legacy `all=1`) reads as unticked.
    expect(validateCompaniesSearch({ all: 1 })).toEqual({});
    expect(validateCompaniesSearch({ facts: { 'Bad key': 'x' }, page: 1, repo: -1, min: 3 })).toEqual({});
    expect(validateCompaniesSearch({ facts: '{', page: 20_000 })).toEqual({});
  });
});

describe('a refused filter (E-CMP-10)', () => {
  it('names the fact of the address that `details.key` points at', () => {
    const error = new ApiError(400, 'validation', 'option_not_published', {
      key: 'industry',
      check: 'option_not_published',
    });
    expect(refusedFilter(error, { facts: { industry: 'gaming' } })).toBe('industry');
  });

  it('is no filter refusal otherwise: another key, another code, no details', () => {
    expect(refusedFilter(new ApiError(400, 'validation', null, { key: 'q' }), { facts: { industry: 'x' } })).toBeNull();
    expect(
      refusedFilter(new ApiError(404, 'not_found', null, { key: 'industry' }), { facts: { industry: 'x' } }),
    ).toBeNull();
    expect(refusedFilter(new ApiError(400, 'validation'), { facts: { industry: 'x' } })).toBeNull();
    expect(refusedFilter(new Error('network'), { facts: { industry: 'x' } })).toBeNull();
  });
});

describe('the cell of the best stargazer (C2)', () => {
  const name = (person: { name: string | null; login: string }) => person.name ?? `@${person.login}`;

  it('« — » without a best stargazer', () => {
    expect(bestCell(null, name)).toBeNull();
  });

  it('the name, otherwise @login, then the profile at its best level', () => {
    expect(
      bestCell(
        { personId: 1, login: 'jw', name: null, profile: { profileId: 2, name: 'Founders', level: 'high' } },
        name,
      ),
    ).toEqual({ name: '@jw', profile: { name: 'Founders', level: 'high' } });
  });

  it('the fallback (no score): the name alone', () => {
    expect(bestCell({ personId: 1, login: 'jw', name: 'Jonas', profile: null }, name)).toEqual({
      name: 'Jonas',
      profile: null,
    });
  });
});

describe('the cards « par {fait} »', () => {
  const card = (counts: number[]): CompanyFactCard => ({
    key: 'industry',
    label: 'Industry',
    known: counts.reduce((sum, count) => sum + count, 0),
    bars: counts.map((count, index) => ({ value: { key: `v${index}`, label: `V${index}`, removed: false }, count })),
  });

  it('7 bars, then « {n} autres » with the companies of the values left out', () => {
    const bars = cardBars(card([9, 8, 7, 6, 5, 4, 3, 2, 1]));
    expect(bars.shown.map((bar) => bar.count)).toEqual([9, 8, 7, 6, 5, 4, 3]);
    expect(bars.others).toEqual({ values: 2, count: 3 });
  });

  it('7 values or fewer: no « autres »', () => {
    expect(cardBars(card([3, 2])).others).toBeNull();
    expect(cardBars(card([])).shown).toEqual([]);
  });
});

describe('the mark of a company', () => {
  it('the first letters of its first two words', () => {
    expect(companyInitials('Lumen Mail')).toBe('LM');
    expect(companyInitials('  élan  ')).toBe('É');
  });
});

describe('the panel and the filters gone (revue du lot 3)', () => {
  it('a refusal `not_found` wins over a detail in cache: « Cette entreprise n’existe plus. »', () => {
    const gone = new ApiError(404, 'not_found');
    expect(panelState({ data: { key: 'acme.example' }, error: gone })).toBe('gone');
    expect(panelState({ data: undefined, error: gone })).toBe('gone');
    expect(panelState({ data: { key: 'acme.example' }, error: new ApiError(500, 'unexpected') })).toBe('error');
    expect(panelState({ data: undefined, error: new Error('network') })).toBe('error');
    expect(panelState({ data: { key: 'acme.example' }, error: null })).toBe('data');
    expect(panelState({ data: undefined, error: null })).toBe('loading');
  });

  it('the filters of the address whose fact has no filter any more (a fact removed by a publication)', () => {
    const filters = [{ key: 'company_size' }, { key: 'competitor_tool' }];
    expect(strayFilters({ facts: { industry: 'saas', company_size: '11-50' } }, filters)).toEqual([
      { key: 'industry', value: 'saas' },
    ]);
    expect(strayFilters({}, filters)).toEqual([]);
    expect(strayFilters({ facts: { company_size: '11-50' } }, filters)).toEqual([]);
  });
});

describe('coverageLevel', () => {
  it('is all only when everybody is known and none only when nobody is', () => {
    expect(coverageLevel(4, 4)).toBe('all');
    expect(coverageLevel(0, 4)).toBe('none');
    expect(coverageLevel(0, 0)).toBe('none');
  });

  it('is most from half of the enriched stargazers, few below', () => {
    expect(coverageLevel(3, 4)).toBe('most');
    expect(coverageLevel(2, 4)).toBe('most');
    expect(coverageLevel(49, 50)).toBe('most');
    expect(coverageLevel(1, 4)).toBe('few');
    expect(coverageLevel(24, 50)).toBe('few');
  });
});

describe('flushPendingQ', () => {
  it('preserves both a pending search query and a newly toggled filter', () => {
    expect(flushPendingQ(withMinimum({}, true), 'acme', '')).toEqual({ min: 2, q: 'acme' });
    expect(flushPendingQ(withMinimum({ q: 'acme' }, true), '', 'acme')).toEqual({ min: 2 });
  });

  it('leaves the next search untouched (including page) when no search edit is pending', () => {
    const next = { q: 'acme', page: 2 };
    expect(flushPendingQ(next, 'acme', 'acme')).toBe(next);
  });
});
