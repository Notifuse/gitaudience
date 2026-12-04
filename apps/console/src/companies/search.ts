import {
  type BestStargazer,
  COMPANY_FACT_CARD_VALUES,
  CONFIG_KEY_PATTERN,
  type CompanyFactCard,
  type DashboardFilter,
  dashboardFilterParamSchema,
  dashboardFilterSchema,
  isEmptyDashboardFilter,
  type ProfileLevel,
  type ProfileSlice,
  profileSliceSchema,
} from '@gitaudience/shared';
import { z } from 'zod';
import { ApiError } from '../api/client.js';

/**
 * The state of the screen Entreprises (fiche 17, maquettes
 * `V2-Companies`), kept in the address: the search, the repository, the
 * filters `fact.<clé>`, « Au moins 2 stargazers » and the page. The same
 * values make the query of `GET /api/companies`; a change of the search, the
 * repository, a filter or the minimum comes back to the page 1.
 */
export interface CompaniesSearch {
  q?: string;
  /** A followed repository (`repos.id`); absent: « Mes repos ». */
  repo?: number;
  /** Active target profile (`target_profiles.id`), fiche 17 (#150). */
  profile?: number;
  /** Target profile slice (only meaningful when `profile` is set); absent: `'high_medium'`. */
  profile_slice?: ProfileSlice;
  /** Cross-filters forwarded from a profile page (`people_filter` JSON). */
  people_filter?: DashboardFilter;
  /** `fact.<clé>` → its value (an option key, `true` / `false`, a raw value, or `unknown`). */
  facts?: Record<string, string>;
  /**
   * « Au moins 2 stargazers » ticked (`min=2` in the address and API query). Absent: unticked, the default at opening
   * and after « Effacer les filtres » (shows all companies including single-stargazer ones).
   */
  min?: 2;
  /** Absent: the page 1. */
  page?: number;
}

/** At most 30 filters of facts (the bound of the configuration, `configBounds.factsMax`). */
const FACTS_MAX = 30;

const factsSchema = z
  .record(z.string().regex(CONFIG_KEY_PATTERN), z.string().min(1).max(200))
  .refine((facts) => Object.keys(facts).length <= FACTS_MAX);

function text(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function positive(value: unknown, max: number): number | undefined {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isInteger(number) && number >= 1 && number <= max ? number : undefined;
}

/** The search of the address as the router reads it (its values JSON-parsed when they can be). */
export function validateCompaniesSearch(raw: Record<string, unknown>): CompaniesSearch {
  const search: CompaniesSearch = {};
  const q = text(raw.q);
  if (q !== undefined && q.length <= 200) search.q = q;
  const repo = positive(raw.repo, 2_147_483_647);
  if (repo !== undefined) search.repo = repo;
  const profile = positive(raw.profile, 2_147_483_647);
  if (profile !== undefined) {
    search.profile = profile;
    const slice = profileSliceSchema.safeParse(raw.profile_slice);
    if (slice.success && slice.data !== 'high_medium') search.profile_slice = slice.data;
  }
  const rawPeopleFilter = raw.people_filter;
  if (typeof rawPeopleFilter === 'string') {
    const parsed = dashboardFilterParamSchema.safeParse(rawPeopleFilter);
    if (parsed.success && !isEmptyDashboardFilter(parsed.data)) search.people_filter = parsed.data;
  } else if (typeof rawPeopleFilter === 'object' && rawPeopleFilter !== null) {
    const parsed = dashboardFilterSchema.safeParse(rawPeopleFilter);
    if (parsed.success && !isEmptyDashboardFilter(parsed.data)) search.people_filter = parsed.data;
  }
  let factsValue = raw.facts;
  if (typeof factsValue === 'string') {
    try {
      factsValue = JSON.parse(factsValue);
    } catch {
      factsValue = undefined;
    }
  }
  const facts = factsSchema.safeParse(factsValue);
  if (facts.success && Object.keys(facts.data).length > 0) search.facts = facts.data;
  if (raw.min === 2 || raw.min === '2') search.min = 2;
  const page = positive(raw.page, 10_000);
  if (page !== undefined && page > 1) search.page = page;
  return search;
}

/**
 * The query of `GET /api/companies`: `q` without its edge spaces, `repo`,
 * each `fact.<clé>`, `min=2` when « Au moins 2 stargazers » is ticked
 * (unticked by default; the server's default is 1), the page beyond the first.
 */
export function companiesQuery(search: CompaniesSearch): URLSearchParams {
  const params = new URLSearchParams();
  const q = search.q?.trim() ?? '';
  if (q !== '') params.set('q', q);
  if (search.repo !== undefined) params.set('repo', String(search.repo));
  if (search.profile !== undefined) {
    params.set('profile', String(search.profile));
    if (search.profile_slice !== undefined && search.profile_slice !== 'high_medium') {
      params.set('profile_slice', search.profile_slice);
    }
  }
  if (search.people_filter !== undefined && !isEmptyDashboardFilter(search.people_filter)) {
    params.set('people_filter', JSON.stringify(search.people_filter));
  }
  for (const [key, value] of Object.entries(search.facts ?? {})) params.set(`fact.${key}`, value);
  if (isAtLeastTwo(search)) params.set('min', '2');
  if (search.page !== undefined && search.page > 1) params.set('page', String(search.page));
  return params;
}

/** The search without its page (a change of what is listed comes back to the page 1). */
function firstPage(search: CompaniesSearch): CompaniesSearch {
  const { page: _page, ...rest } = search;
  return rest;
}

export function withQ(search: CompaniesSearch, q: string): CompaniesSearch {
  const { q: _q, ...rest } = firstPage(search);
  return q === '' ? rest : { ...rest, q };
}

/**
 * Merges a pending debounced search input into another search update so
 * toggling a filter before the debounce timer fires preserves both changes
 * without letting the stale timer overwrite the new filter.
 */
export function flushPendingQ(next: CompaniesSearch, typed: string, lastSent: string): CompaniesSearch {
  return typed === lastSent ? next : withQ(next, typed);
}

export function withRepo(search: CompaniesSearch, repo: number | null): CompaniesSearch {
  const { repo: _repo, ...rest } = firstPage(search);
  return repo === null ? rest : { ...rest, repo };
}

export function withProfile(search: CompaniesSearch, profile: number | null, slice?: ProfileSlice): CompaniesSearch {
  const { profile: _profile, profile_slice: _slice, people_filter: _pf, ...rest } = firstPage(search);
  if (profile === null) return rest;
  const nextSlice = slice ?? search.profile_slice;
  return {
    ...rest,
    profile,
    ...(nextSlice !== undefined && nextSlice !== 'high_medium' ? { profile_slice: nextSlice } : {}),
  };
}

export function withProfileSlice(search: CompaniesSearch, slice: ProfileSlice): CompaniesSearch {
  if (search.profile === undefined) return search;
  const { profile_slice: _slice, ...rest } = firstPage(search);
  return slice === 'high_medium' ? rest : { ...rest, profile_slice: slice };
}

/** A filter `fact.<clé>` set (`null`: « {fait} : tous »). */
export function withFact(search: CompaniesSearch, key: string, value: string | null): CompaniesSearch {
  const { facts: _facts, ...rest } = firstPage(search);
  const facts = Object.fromEntries(Object.entries(search.facts ?? {}).filter(([name]) => name !== key));
  if (value !== null) facts[key] = value;
  return Object.keys(facts).length === 0 ? rest : { ...rest, facts };
}

/** Whether « Au moins 2 stargazers » is ticked (unticked by default). */
export function isAtLeastTwo(search: CompaniesSearch): boolean {
  return search.min === 2;
}

/** « Au moins 2 stargazers » ticked (`true`) or unticked (`false`, the default). */
export function withMinimum(search: CompaniesSearch, atLeastTwo: boolean): CompaniesSearch {
  const { min: _min, ...rest } = firstPage(search);
  return atLeastTwo ? { ...rest, min: 2 } : rest;
}

export function withPage(search: CompaniesSearch, page: number): CompaniesSearch {
  const rest = firstPage(search);
  return page > 1 ? { ...rest, page } : rest;
}

/**
 * « Tout effacer » / « Effacer les filtres » (fiche 17, #131): clears all
 * filters including repository, empties search, unticks « At least 2 stargazers »
 * (its default) and returns to page 1.
 */
export function clearedFilters(_search?: CompaniesSearch): CompaniesSearch {
  return {};
}

/** Whether the search or the filters differ from the opening (the empty state offers « Effacer les filtres »). */
export function hasFilters(search: CompaniesSearch): boolean {
  return (
    (search.q?.trim() ?? '') !== '' ||
    search.repo !== undefined ||
    search.profile !== undefined ||
    (search.people_filter !== undefined && !isEmptyDashboardFilter(search.people_filter)) ||
    Object.keys(search.facts ?? {}).length > 0 ||
    isAtLeastTwo(search)
  );
}

/**
 * The fact (or `'profile'`) a refused filter names (`validation` with `details.key`, E-CMP-10:
 * « Ce filtre ne correspond plus à la configuration publiée. » near it),
 * when it is one of the filters of the address; null otherwise.
 */
export function refusedFilter(error: unknown, search: CompaniesSearch): string | null {
  if (!(error instanceof ApiError) || error.code !== 'validation') return null;
  const details = z.object({ key: z.string() }).safeParse(error.details);
  if (!details.success) return null;
  if (details.data.key === 'profile' && search.profile !== undefined) return 'profile';
  return Object.hasOwn(search.facts ?? {}, details.data.key) ? details.data.key : null;
}

/**
 * The cell of the best stargazer (C2): the name (otherwise `@login`), then
 * « {profil} : {niveau} » when it has a score; `null`: « — ».
 */
export function bestCell(
  best: BestStargazer | null,
  name: (person: Pick<BestStargazer, 'name' | 'login'>) => string,
): { name: string; profile: { name: string; level: ProfileLevel; stale?: true } | null } | null {
  if (best === null) return null;
  return {
    name: name(best),
    profile:
      best.profile === null
        ? null
        : {
            name: best.profile.name,
            level: best.profile.level,
            ...(best.profile.stale === true ? { stale: true as const } : {}),
          },
  };
}

/**
 * The bars of a card « par {fait} » (fiche 17): the api gives them all, the
 * most companies first; the console shows 7 of them, then « {n} autres »
 * (the number of values left out) with the companies they hold.
 */
export function cardBars(card: CompanyFactCard): {
  shown: CompanyFactCard['bars'];
  others: { values: number; count: number } | null;
} {
  const shown = card.bars.slice(0, COMPANY_FACT_CARD_VALUES);
  const rest = card.bars.slice(COMPANY_FACT_CARD_VALUES);
  return {
    shown,
    others: rest.length === 0 ? null : { values: rest.length, count: rest.reduce((sum, bar) => sum + bar.count, 0) },
  };
}

/** The initials of a company name, for its mark in the panel (maquette). */
export type CoverageLevel = 'all' | 'most' | 'few' | 'none';

/**
 * Coverage of a company fact, shown as a coloured dot: `all` when every enriched stargazer has it known, `most` from
 * half of them, `few` below, `none` when nobody is known.
 */
export function coverageLevel(known: number, voters: number): CoverageLevel {
  if (known <= 0 || voters <= 0) return 'none';
  if (known >= voters) return 'all';
  return known * 2 >= voters ? 'most' : 'few';
}

export function companyInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter((word) => word !== '')
    .map((word) => [...word][0] ?? '')
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

/** The short name of a repository (`owner/name` → `name`), as the maquettes write it. */
export function shortRepo(fullName: string): string {
  return fullName.split('/').at(-1) ?? fullName;
}

/**
 * The state of the panel of a company (fiche 17, E-CMP-11): a refusal
 * `not_found` (a company gone after a recomputation) wins over a detail
 * still in cache: « Cette entreprise n'existe plus. »; another failure,
 * the error and « Réessayer » (never the detail of an older read).
 */
export function panelState(read: { data: unknown; error: unknown }): 'gone' | 'error' | 'data' | 'loading' {
  if (read.error instanceof ApiError && read.error.code === 'not_found') return 'gone';
  if (read.error !== null && read.error !== undefined) return 'error';
  return read.data === undefined ? 'loading' : 'data';
}

/**
 * The filters of the address whose fact no longer has a filter on the
 * screen (a fact a publication removed, E-CMP-10): shown refused, with the
 * means to take them away.
 */
export function strayFilters(
  search: CompaniesSearch,
  filters: readonly { key: string }[],
): Array<{ key: string; value: string }> {
  const shown = new Set(filters.map((filter) => filter.key));
  return Object.entries(search.facts ?? {})
    .filter(([key]) => !shown.has(key))
    .map(([key, value]) => ({ key, value }));
}
