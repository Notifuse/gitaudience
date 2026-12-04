import { describe, expect, it } from 'vitest';
import { collectCatalog, createdLongEnoughBefore } from '../../packages/fixtures/scripts/catalog-select.mjs';

// Pure part of packages/fixtures/scripts/build-catalog.mjs (fiche 23, #82): the
// script keeps only repositories created at least 365 days before the record,
// takes as many pages as needed to keep `size` of them, and fails, writing
// nothing, when the search runs out first.

interface Item {
  id: number;
  full_name: string;
  stargazers_count: number;
  created_at: string;
  topics?: string[];
  fork?: boolean;
  private?: boolean;
}

const RECORDED_AT = '2026-11-17';

function item(id: number, stars: number, createdAt: string, extra: Partial<Item> = {}): Item {
  return {
    id,
    full_name: `owner-${id}/repo-${id}`,
    stargazers_count: stars,
    created_at: `${createdAt}T10:00:00Z`,
    ...extra,
  };
}

/** A fake search: the items sorted by stars, 100 a page, at most 1,000 a query, like the GitHub search API. */
function fakeSearch(items: readonly Item[]) {
  const calls: string[] = [];
  const sorted = [...items].sort((a, b) => b.stargazers_count - a.stargazers_count);
  const search = async (query: string, page: number): Promise<Item[]> => {
    calls.push(`${query}#${page}`);
    const band = /^stars:1000\.\.(\d+)$/.exec(query);
    const max = band === null ? Number.POSITIVE_INFINITY : Number(band[1]);
    const matching = sorted.filter((it) => it.stargazers_count > 1000 && it.stargazers_count <= max).slice(0, 1000);
    return matching.slice((page - 1) * 100, page * 100);
  };
  return { search, calls };
}

const noPause = async () => {};

describe('build-catalog (fiche 23, #82)', () => {
  it('T23.3 a repository counts as old enough when created at least 365 days before the record', () => {
    expect(createdLongEnoughBefore('2025-11-17T23:59:59Z', RECORDED_AT)).toBe(true);
    expect(createdLongEnoughBefore('2025-11-18T00:00:00Z', RECORDED_AT)).toBe(false);
    expect(createdLongEnoughBefore('2014-07-11T00:00:00Z', RECORDED_AT)).toBe(true);
  });

  it('T23.3 recent repositories are left out, and more pages are read to keep exactly `size`', async () => {
    // 150 recent repositories on top, then 200 old ones: the first page alone holds no old repository.
    const items = [
      ...Array.from({ length: 150 }, (_, k) => item(k + 1, 900_000 - k, '2026-04-14')),
      ...Array.from({ length: 200 }, (_, k) => item(1000 + k, 500_000 - k, '2019-06-22')),
    ];
    const { search, calls } = fakeSearch(items);
    const repos = await collectCatalog({ search, size: 120, recordedAt: RECORDED_AT, pause: noPause });
    expect(repos).toHaveLength(120);
    expect(repos.every((repo) => repo.created_at <= '2025-11-17')).toBe(true);
    expect(repos[0]).toEqual({
      github_id: 1000,
      full_name: 'owner-1000/repo-1000',
      topics: [],
      stargazer_count: 500_000,
      created_at: '2019-06-22',
    });
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it('T23.3 forks and private repositories are left out; topics are sorted; no description is kept', async () => {
    const items = [
      item(1, 9_000, '2015-01-01', { fork: true }),
      item(2, 8_000, '2015-01-01', { private: true }),
      item(3, 7_000, '2015-01-01', { topics: ['zeta', 'alpha'] }),
      item(4, 6_000, '2015-01-01'),
    ];
    const { search } = fakeSearch(items);
    const repos = await collectCatalog({ search, size: 2, recordedAt: RECORDED_AT, pause: noPause });
    expect(repos.map((repo) => repo.github_id)).toEqual([3, 4]);
    expect(repos[0]?.topics).toEqual(['alpha', 'zeta']);
    expect(Object.keys(repos[0] ?? {})).not.toContain('description');
  });

  it('T23.3 the search goes past the 1,000 results of one query with a lower star band', async () => {
    const items = Array.from({ length: 1_250 }, (_, k) => item(k + 1, 400_000 - k * 10, '2018-01-01'));
    const { search, calls } = fakeSearch(items);
    const repos = await collectCatalog({ search, size: 1_100, recordedAt: RECORDED_AT, pause: noPause });
    expect(repos).toHaveLength(1_100);
    expect(new Set(repos.map((repo) => repo.github_id)).size).toBe(1_100);
    expect(calls.some((call) => call.startsWith('stars:1000..'))).toBe(true);
  });

  it('T23.3 a search that runs out before `size` old repositories fails with an explicit message', async () => {
    const items = [
      ...Array.from({ length: 30 }, (_, k) => item(k + 1, 90_000 - k, '2026-08-13')),
      ...Array.from({ length: 50 }, (_, k) => item(100 + k, 50_000 - k, '2017-03-01')),
    ];
    const { search } = fakeSearch(items);
    await expect(collectCatalog({ search, size: 60, recordedAt: RECORDED_AT, pause: noPause })).rejects.toThrow(
      /search ran out: 50 repositories created at least 365 days before 2026-11-17, 60 needed; no catalog written/,
    );
  });
});
