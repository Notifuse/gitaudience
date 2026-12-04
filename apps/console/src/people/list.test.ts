import { describe, expect, it } from 'vitest';
import {
  cleared,
  exportHref,
  factCriteriaCount,
  isEmptyFilter,
  LABELS_MAX,
  labelChipItems,
  listFilterValue,
  listQuery,
  pageNumbers,
  pageRange,
  sameFilter,
  scoresUnlocked,
  setFactRange,
  setFactText,
  setProfileFilter,
  setRecentAlternativeStar,
  setState,
  setSuspects,
  sortProfileId,
  toggleFactFlag,
  toggleFactValue,
  toggleLabel,
  validateListSearch,
  withFilter,
} from './list.js';

describe('the state of the list in the address (fiche 19)', () => {
  it('reads the filter, the search, the sort and the page, as JSON or as text, and drops what is not valid', () => {
    expect(
      validateListSearch({
        filter: { labels: ['vip'], suspects: 'only' },
        q: 'pier',
        sort: 'profile:3',
        page: 2,
      }),
    ).toEqual({ filter: { labels: ['vip'], suspects: 'only' }, q: 'pier', sort: 'profile:3', page: 2 });
    expect(validateListSearch({ filter: '{"countries":["FR"]}', page: '3' })).toEqual({
      filter: { countries: ['FR'] },
      page: 3,
    });
    // A search of digits comes back from the router as a number.
    expect(validateListSearch({ q: 123 })).toEqual({ q: '123' });
    expect(
      validateListSearch({ filter: { roles: ['founder'] }, sort: 'fit', page: 0, deleted: 'x'.repeat(101) }),
    ).toEqual({});
    expect(validateListSearch({ filter: '{not json', sort: 'first_star', page: 1.5 })).toEqual({});
    // A fact of the filter is checked by the api against the published configuration, not here.
    expect(validateListSearch({ filter: { facts: { gone: { values: ['a'] } } } })).toEqual({
      filter: { facts: { gone: { values: ['a'] } } },
    });
  });

  it('makes the query of GET /api/people with only what differs from the defaults', () => {
    expect(listQuery({}).toString()).toBe('');
    const query = listQuery({ filter: { suspects: 'exclude', labels: ['vip'] }, q: '  pier  ', page: 2 });
    expect(Object.fromEntries(query)).toEqual({ filter: '{"labels":["vip"]}', q: 'pier', page: '2' });
    expect(listQuery({ sort: 'profile:7', page: 1 }).toString()).toBe('sort=profile%3A7');
  });

  it('exports the filter, the search and the sort of the list under /api/projects/:slug/export.csv (#87)', () => {
    const href = exportHref('orbit', { filter: { countries: ['FR'] }, q: 'alice', sort: 'profile:2', page: 4 }, true);
    const url = new URL(href, 'http://localhost');
    expect(url.pathname).toBe('/api/projects/orbit/export.csv');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      filter: '{"countries":["FR"]}',
      q: 'alice',
      sort: 'profile:2',
      emails: 'true',
    });
    expect(exportHref('orbit', {}, false)).toBe('/api/projects/orbit/export.csv?emails=false');
  });

  it('a change of the filter comes back to the page 1; « Effacer les filtres » keeps the sort only', () => {
    const search = { filter: { labels: ['vip'] }, q: 'x', sort: 'profile:1', page: 3, deleted: 'mo' };
    expect(withFilter(search, { countries: ['FR'] })).toEqual({
      filter: { countries: ['FR'] },
      q: 'x',
      sort: 'profile:1',
    });
    expect(withFilter(search, {})).toEqual({ q: 'x', sort: 'profile:1' });
    expect(cleared(search)).toEqual({ sort: 'profile:1' });
    expect(cleared({ q: 'x', page: 2 })).toEqual({});
  });

  it('ticks the values of a fact, its « Inconnu » and « Non cherché », its slice and the value typed for a list', () => {
    let filter = toggleFactValue({}, 'roles', 'cto');
    filter = toggleFactValue(filter, 'roles', 'backend');
    filter = toggleFactFlag(filter, 'roles', 'not_searched');
    expect(filter).toEqual({ facts: { roles: { values: ['cto', 'backend'], not_searched: true } } });
    expect(factCriteriaCount(filter.facts?.roles)).toBe(3);
    expect(factCriteriaCount({ contains: 'saas', known: true })).toBe(2);
    expect(factCriteriaCount({ contains: 'alice@example.com' })).toBe(1);
    expect(factCriteriaCount({ known: true, unknown: true })).toBe(2);
    filter = toggleFactValue(filter, 'roles', 'cto');
    filter = toggleFactValue(filter, 'roles', 'backend');
    filter = toggleFactFlag(filter, 'roles', 'not_searched');
    expect(filter).toEqual({});

    expect(setFactRange({}, 'seniority', { from: 'senior', to: 'executive' })).toEqual({
      facts: { seniority: { range: { from: 'senior', to: 'executive' } } },
    });
    expect(setFactRange({ facts: { seniority: { range: { from: 'a' } } } }, 'seniority', undefined)).toEqual({});
    expect(setFactText({}, 'competitor_tool', '  Brevo ')).toEqual({
      facts: { competitor_tool: { values: ['Brevo'] } },
    });
    expect(setFactText({ facts: { competitor_tool: { values: ['Brevo'] } } }, 'competitor_tool', ' ')).toEqual({});
    expect(toggleFactValue({}, 'decision_maker', 'true')).toEqual({ facts: { decision_maker: { values: ['true'] } } });
  });

  it('the label filter takes several labels, 20 at most', () => {
    let filter = {};
    for (let index = 0; index < LABELS_MAX + 2; index += 1) filter = toggleLabel(filter, `label ${index}`);
    expect((filter as { labels: string[] }).labels).toHaveLength(LABELS_MAX);
    expect(toggleLabel({ labels: ['a', 'b'] }, 'a')).toEqual({ labels: ['b'] });
    expect(toggleLabel({ labels: ['a'] }, 'a')).toEqual({});
  });

  it('sets the profiles, the state, the recent star and the suspects', () => {
    let filter = setProfileFilter({}, 4, { min: 'medium', fresh_only: false });
    expect(filter).toEqual({ profiles: { '4': { min: 'medium' } } });
    filter = setProfileFilter(filter, 4, { min: 'high', fresh_only: true });
    expect(filter).toEqual({ profiles: { '4': { min: 'high', fresh_only: true } } });
    expect(setProfileFilter(filter, 4, undefined)).toEqual({});
    expect(setState({}, 'error')).toEqual({ states: ['error'] });
    expect(setState({ states: ['done'] }, null)).toEqual({});
    expect(setRecentAlternativeStar({}, true)).toEqual({ recent_alternative_star: true });
    expect(setRecentAlternativeStar({ recent_alternative_star: true }, false)).toEqual({});
    expect(setSuspects({}, true)).toEqual({ suspects: 'only' });
    expect(setSuspects({ suspects: 'only' }, false)).toEqual({});
  });

  it('compares two filters whatever the order of their keys and lists, the default suspects included', () => {
    expect(sameFilter({ states: ['pending'] }, { states: ['pending'], suspects: 'exclude' })).toBe(true);
    expect(sameFilter({ labels: ['a', 'b'], countries: ['FR'] }, { countries: ['FR'], labels: ['b', 'a'] })).toBe(true);
    expect(sameFilter({}, { states: ['pending'] })).toBe(false);
    expect(isEmptyFilter({ suspects: 'exclude', labels: [] })).toBe(true);
    expect(isEmptyFilter({ suspects: 'only' })).toBe(false);
  });

  it('reads the profile of a sort', () => {
    expect(sortProfileId(undefined)).toBeNull();
    expect(sortProfileId('profile:12')).toBe(12);
  });

  it('numbers the pages of the pager, and the range of a page', () => {
    expect(pageNumbers(1, 0)).toEqual([]);
    expect(pageNumbers(2, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(pageNumbers(1, 45)).toEqual([1, 2, 3, '…', 45]);
    expect(pageNumbers(37, 45)).toEqual([1, '…', 36, 37, 38, '…', 45]);
    expect(pageNumbers(45, 45)).toEqual([1, '…', 43, 44, 45]);
    expect(pageRange(1, 50, 2204)).toEqual({ from: 1, to: 50 });
    expect(pageRange(45, 50, 2204)).toEqual({ from: 2201, to: 2204 });
  });

  it('the label chip never shows a value the catalogue does not resolve: it may hold a removed address (E-SGS-4)', () => {
    const catalogue = [
      { label: 'vip', value: 'vip' },
      { label: 'via [email removed]', value: '0b9f6f2e-7a1c-4d2e-9c3b-5f6a7b8c9d0e' },
    ];
    expect(
      labelChipItems(['vip', '0b9f6f2e-7a1c-4d2e-9c3b-5f6a7b8c9d0e', 'via alice@acme.example'], catalogue),
    ).toEqual([
      { kind: 'label', label: 'vip' },
      { kind: 'label', label: 'via [email removed]' },
      { kind: 'unresolved' },
    ]);
    expect(labelChipItems(['vip'], undefined)).toEqual([{ kind: 'loading' }]);
  });

  it('a value typed for a list beyond 120 characters is refused before the navigation (the filter stays)', () => {
    expect(listFilterValue('  Brevo ')).toEqual({ value: 'Brevo' });
    expect(listFilterValue(' ')).toEqual({ value: null });
    expect(listFilterValue('x'.repeat(120))).toEqual({ value: 'x'.repeat(120) });
    expect(listFilterValue('x'.repeat(121))).toBe('invalid');
    expect(listFilterValue('a\u0000b')).toBe('invalid');
    // Counted as the schema of the api counts (zod: characters, not UTF-16 units): 120 emoji pass, 121 do not.
    expect(listFilterValue('😀'.repeat(120))).toEqual({ value: '😀'.repeat(120) });
    expect(listFilterValue('😀'.repeat(121))).toBe('invalid');
    expect(listFilterValue('a\ud800b')).toBe('invalid');
  });

  it('« jour 1 »: the scores open only on an enriched person confirmed, never while the count is unknown', () => {
    expect(scoresUnlocked(undefined)).toBe(false);
    expect(scoresUnlocked({ enriched: 0 })).toBe(false);
    expect(scoresUnlocked({ enriched: 1 })).toBe(true);
  });
});
