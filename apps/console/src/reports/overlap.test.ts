import { describe, expect, it } from 'vitest';
import { overlapQuery, roleRows, starSequence, toggledCompareRepos, validateOverlapSearch } from './overlap.js';

const compareIds = [5, 7];

describe('v17 Overlap query and role index fusion (fiche 18, #149)', () => {
  it('parses comma-separated compare repo IDs, explicit empty repos, and selected intersection', () => {
    expect(validateOverlapSearch({ repos: '5,5,x,7', selected: 'all' })).toEqual({ repos: [5, 7], selected: 'all' });
    expect(validateOverlapSearch({ repos: 3, selected: 'none' })).toEqual({ repos: [3] });
    expect(validateOverlapSearch({ repos: '' })).toEqual({ repos: [] });
    expect(validateOverlapSearch({ repos: 'none' })).toEqual({ repos: [] });
    expect(validateOverlapSearch({ repos: [] })).toEqual({ repos: [] });
    expect(validateOverlapSearch({})).toEqual({});
  });

  it('defaults to all comparison repos when absent, preserves explicit empty repos, and keeps all only with >= 2 compare repos', () => {
    expect(overlapQuery({}, compareIds)).toEqual({ repos: [5, 7], selected: 5 });
    expect(overlapQuery({ repos: [] }, compareIds)).toEqual({ repos: [] });
    expect(overlapQuery({ repos: [5, 7], selected: 'all' }, compareIds)).toEqual({ repos: [5, 7], selected: 'all' });
    expect(overlapQuery({ repos: [5], selected: 'all' }, compareIds)).toEqual({ repos: [5], selected: 5 });
    expect(overlapQuery({}, [])).toEqual({ repos: [] });
  });

  it('toggles comparison repos and caps at 11', () => {
    expect(toggledCompareRepos([5], 5)).toEqual([]);
    expect(toggledCompareRepos([5], 7)).toEqual([5, 7]);
    const eleven = Array.from({ length: 11 }, (_, idx) => idx + 1);
    expect(toggledCompareRepos(eleven, 99)).toBeNull();
  });

  it('computes star sequence cleanly', () => {
    expect(
      starSequence([
        { repo: 1, at: '2026-11-10T00:00:00Z' },
        { repo: 5, at: '2026-03-01T00:00:00Z' },
      ]).sameWeek,
    ).toBe(false);
  });

  it('T18.27 sorts roleRows by exact integer cross-product, keeps masked <30 rows in place, puts undefined ratios before removed and unknown, and highlights rounded >= 1.2', () => {
    const order = ['founder', 'cto', 'backend', 'frontend', 'fullstack'];
    const rows = roleRows(
      {
        base: 60,
        bars: [
          { kind: 'value', key: 'founder', count: 40 },
          { kind: 'value', key: 'cto', count: 30 },
          { kind: 'value', key: 'backend', count: 45 },
          { kind: 'value', key: 'frontend', count: 30 },
          { kind: 'value', key: 'fullstack', count: 10 },
          { kind: 'removed', count: 2 },
          { kind: 'unknown', count: 4 },
        ],
      },
      {
        base: 60,
        bars: [
          { kind: 'value', key: 'founder', count: 30 },
          { kind: 'value', key: 'cto', count: 30 },
          { kind: 'value', key: 'backend', count: 15 },
          { kind: 'value', key: 'frontend', count: 30 },
          { kind: 'unknown', count: 6 },
        ],
      },
      order,
    );
    expect(rows.map((row) => row.id)).toEqual([
      'value:backend',
      'value:founder',
      'value:cto',
      'value:frontend',
      'value:fullstack',
      'removed',
      'unknown',
    ]);
    expect(rows.map((row) => row.index)).toEqual([
      { kind: 'masked' }, // rest = 15 < 30, keeps rank 1 (raw 3.0)
      { kind: 'shown', rounded: 1.3, strong: true },
      { kind: 'shown', rounded: 1, strong: false },
      { kind: 'shown', rounded: 1, strong: false },
      { kind: 'masked' }, // rest = 0 (undefined), after defined ratios
      { kind: 'none' },
      { kind: 'none' },
    ]);
  });

  it('T18.27 avoids IEEE-754 tie drift, rounds exact 1.15 half-up to 1.2 (strong), and handles BigInt products', () => {
    // In IEEE-754 JS: (10/70)/(10/100) === 1.4285714285714286 > (30/70)/(30/100) === 1.4285714285714284,
    // so naive float sorting puts `first` BEFORE `second` even when `optionOrder` is `['second', 'first']`!
    const tied = roleRows(
      {
        base: 70,
        bars: [
          { kind: 'value', key: 'first', count: 10 },
          { kind: 'value', key: 'second', count: 30 },
        ],
      },
      {
        base: 100,
        bars: [
          { kind: 'value', key: 'first', count: 10 },
          { kind: 'value', key: 'second', count: 30 },
        ],
      },
      ['second', 'first'],
    );
    expect(tied.map((row) => row.id)).toEqual(['value:second', 'value:first']);

    // Exact 1.15 ratio: (129/220) / (129/253) = 253/220 = 1.15 -> in JS float 1.1499999999999997,
    // exact BigInt rounding gives 1.2 (strong: true)!
    const exactHalf = roleRows(
      {
        base: 220,
        bars: [
          { kind: 'value', key: 'exact115', count: 129 },
          { kind: 'value', key: 'lo', count: 125 },
        ],
      },
      {
        base: 253,
        bars: [
          { kind: 'value', key: 'exact115', count: 129 },
          { kind: 'value', key: 'lo', count: 129 },
        ],
      },
      ['exact115', 'lo'],
    );
    expect(exactHalf.map((row) => row.index)).toEqual([
      { kind: 'shown', rounded: 1.2, strong: true },
      { kind: 'shown', rounded: 1.1, strong: false },
    ]);

    // Large counts exceeding Number.MAX_SAFE_INTEGER when squared: 100_000_000^2 vs 100_000_001 * 99_999_999.
    const huge = roleRows(
      {
        base: 200_000_000,
        bars: [
          { kind: 'value', key: 'slightlySmaller', count: 99_999_999 },
          { kind: 'value', key: 'slightlyLarger', count: 100_000_000 },
        ],
      },
      {
        base: 200_000_000,
        bars: [
          { kind: 'value', key: 'slightlySmaller', count: 100_000_000 },
          { kind: 'value', key: 'slightlyLarger', count: 100_000_001 },
        ],
      },
      ['slightlySmaller', 'slightlyLarger'],
    );
    // 100_000_000 / 100_000_001 > 99_999_999 / 100_000_000 because 100_000_000^2 = 10^16 > 10^16 - 1!
    expect(huge.map((row) => row.id)).toEqual(['value:slightlyLarger', 'value:slightlySmaller']);

    // restBase === 0 (or rest === null): all value rows get masked undefined index in option order.
    const noRest = roleRows(
      {
        base: 40,
        bars: [
          { kind: 'value', key: 'b', count: 35 },
          { kind: 'value', key: 'a', count: 32 },
          { kind: 'removed', count: 0 },
        ],
      },
      { base: 0, bars: [{ kind: 'removed', count: 0 }] },
      ['a', 'b'],
    );
    expect(noRest.map((row) => [row.id, row.index])).toEqual([
      ['value:a', { kind: 'masked' }],
      ['value:b', { kind: 'masked' }],
    ]);
  });
});
