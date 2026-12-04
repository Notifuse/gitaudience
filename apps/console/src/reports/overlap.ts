import { type FactBar, OVERLAP_REPOS_MAX, REPORT_MIN_GROUP, SAME_WEEK_MS } from '@gitaudience/shared';
import { STRONG_INDEX } from './distinguish.js';

/**
 * v17 Overlap helpers (fiche 18, #149):
 * The pivot is always the project's own repository (no `pivot` query param).
 * `repos` lists 0 to 11 (`OVERLAP_REPOS_MAX - 1`) comparison repository IDs.
 */

export const OVERLAP_COMPARE_MAX = OVERLAP_REPOS_MAX - 1;

export interface OverlapSearch {
  /** Selected comparison repo IDs; absent means all comparison repos (up to 11). */
  repos?: number[];
  selected?: number | 'all';
}

const MAX_ID = 2_147_483_647;

function id(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && value !== '' ? Number(value) : value;
  return typeof parsed === 'number' && Number.isInteger(parsed) && parsed > 0 && parsed <= MAX_ID ? parsed : undefined;
}

export function validateOverlapSearch(raw: Record<string, unknown>): OverlapSearch {
  const search: OverlapSearch = {};
  const explicitlyEmpty =
    raw.repos === '' || raw.repos === 'none' || (Array.isArray(raw.repos) && raw.repos.length === 0);
  if (explicitlyEmpty) {
    search.repos = [];
  } else {
    const list: unknown[] = Array.isArray(raw.repos)
      ? raw.repos
      : typeof raw.repos === 'string'
        ? raw.repos.split(',')
        : typeof raw.repos === 'number'
          ? [raw.repos]
          : [];
    const repos = [...new Set(list.map(id).filter((value): value is number => value !== undefined))].slice(
      0,
      OVERLAP_COMPARE_MAX,
    );
    if (repos.length > 0) search.repos = repos;
  }
  const selected = raw.selected === 'all' ? 'all' : id(raw.selected);
  if (selected !== undefined) search.selected = selected;
  return search;
}

export interface OverlapQuery {
  /** Comparison repository IDs passed to `GET /api/projects/:slug/reports/overlap`. */
  repos: number[];
  selected?: number | 'all';
}

/** Resolves query from URL search and the project's current `compare_repos` IDs. */
export function overlapQuery(search: OverlapSearch, compareIds: readonly number[]): OverlapQuery {
  const known = new Set(compareIds);
  const wanted = search.repos ?? compareIds;
  const repos = [...new Set(wanted.filter((repoId) => known.has(repoId)))].slice(0, OVERLAP_COMPARE_MAX);
  const first = repos[0];
  if (first === undefined) return { repos: [] };
  const selected = search.selected;
  const kept =
    selected === 'all'
      ? repos.length >= 2
        ? 'all'
        : undefined
      : selected !== undefined && repos.includes(selected)
        ? selected
        : undefined;
  return { repos, selected: kept ?? first };
}

/** Toggles a comparison repo chip (capped at 11 comparison repos + 1 own pivot = 12). */
export function toggledCompareRepos(current: readonly number[], repoId: number): number[] | null {
  if (current.includes(repoId)) return current.filter((candidate) => candidate !== repoId);
  if (current.length >= OVERLAP_COMPARE_MAX) return null;
  return [...current, repoId];
}

export function starSequence(stars: readonly { repo: number; at: string }[]): {
  repos: { repo: number; at: string }[];
  sameWeek: boolean;
} {
  const sorted = [...stars].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.repo - b.repo);
  const first = sorted[0];
  const last = sorted.at(-1);
  const sameWeek =
    sorted.length >= 2 &&
    first !== undefined &&
    last !== undefined &&
    Date.parse(last.at) - Date.parse(first.at) < SAME_WEEK_MS;
  return { repos: sorted, sameWeek };
}

export type RoleBar = { kind: 'value'; key: string } | { kind: 'removed' } | { kind: 'unknown' };

export type RoleIndex = { kind: 'none' } | { kind: 'masked' } | { kind: 'shown'; rounded: number; strong: boolean };

export interface RoleRow {
  id: string;
  bar: RoleBar;
  count: number;
  rest: number;
  index: RoleIndex;
}

function barId(bar: RoleBar): string {
  return bar.kind === 'value' ? `value:${bar.key}` : bar.kind;
}

export function roleRows(
  roles: { base: number; bars: readonly FactBar[] },
  rest: { base: number; bars: readonly FactBar[] } | null,
  optionOrder: readonly string[],
): RoleRow[] {
  const restBase = rest?.base ?? 0;
  const rows = new Map<string, Omit<RoleRow, 'index'>>();
  const add = (bar: FactBar, side: 'count' | 'rest') => {
    const kept: RoleBar = bar.kind === 'value' ? { kind: 'value', key: bar.key } : { kind: bar.kind };
    const id = barId(kept);
    const row = rows.get(id) ?? { id, bar: kept, count: 0, rest: 0 };
    row[side] += bar.count;
    rows.set(id, row);
  };
  for (const bar of roles.bars) add(bar, 'count');
  for (const bar of rest?.bars ?? []) add(bar, 'rest');
  const met = [...rows.keys()];
  const optionRank = (row: Omit<RoleRow, 'index'>): number => {
    if (row.bar.kind !== 'value') return 0;
    const index = optionOrder.indexOf(row.bar.key);
    return index < 0 ? optionOrder.length + met.indexOf(row.id) : index;
  };
  const hasDefinedRatio = (row: Omit<RoleRow, 'index'>): boolean =>
    row.bar.kind === 'value' && roles.base > 0 && restBase > 0 && row.rest > 0;
  const groupRank = (row: Omit<RoleRow, 'index'>): number => {
    if (row.bar.kind === 'unknown') return 3;
    if (row.bar.kind === 'removed') return 2;
    return hasDefinedRatio(row) ? 0 : 1;
  };
  const indexOf = (row: Omit<RoleRow, 'index'>): RoleIndex => {
    if (row.bar.kind !== 'value') return { kind: 'none' };
    if (!hasDefinedRatio(row) || row.count < REPORT_MIN_GROUP || row.rest < REPORT_MIN_GROUP) {
      return { kind: 'masked' };
    }
    const num = BigInt(row.count) * BigInt(restBase);
    const den = BigInt(roles.base) * BigInt(row.rest);
    const tenths = Number((20n * num + den) / (2n * den));
    const rounded = tenths / 10;
    return { kind: 'shown', rounded, strong: tenths >= Math.round(STRONG_INDEX * 10) };
  };
  return [...rows.values()]
    .filter((row) => row.bar.kind !== 'removed' || row.count > 0 || row.rest > 0)
    .sort((a, b) => {
      const ga = groupRank(a);
      const gb = groupRank(b);
      if (ga !== gb) return ga - gb;
      if (ga === 0) {
        // Exact BigInt cross-product: (a.count / roles.base) / (a.rest / restBase) vs (b.count / roles.base) / (b.rest / restBase).
        const left = BigInt(b.count) * BigInt(a.rest);
        const right = BigInt(a.count) * BigInt(b.rest);
        if (left !== right) return left > right ? 1 : -1;
      }
      return optionRank(a) - optionRank(b);
    })
    .map((row) => ({ ...row, index: indexOf(row) }));
}
