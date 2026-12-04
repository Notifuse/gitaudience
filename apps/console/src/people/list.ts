import {
  canonicalProfileFilter,
  type EnrichState,
  type FactFilter,
  factFilterSchema,
  PEOPLE_SORT_PATTERN,
  type PeopleFilter,
  type PeopleFilterView,
  type PeoplePageSize,
  type ProfileFilter,
  peopleFilterSchema,
  peoplePageSizes,
} from '@gitaudience/shared';

/**
 * The state of the screen Stargazers (fiche 19), kept in the address: the
 * filter (`peopleFilterSchema`), the search, the sort and the page. The
 * same values make the query of `GET /api/people` and of the export; a
 * change of the filter, the search or the sort comes back to the page 1
 * (model §6 bis).
 */
export interface ListSearch {
  filter?: PeopleFilter;
  q?: string;
  /** `profile:<id>`; absent: the first star, newest first. */
  sort?: string;
  /** Absent: the page 1. */
  page?: number;
  /** Optional page size (`10 | 25 | 50`); absent: server default (50). */
  page_size?: PeoplePageSize;
  /** The login of a fiche just deleted: « Fiche de @{login} supprimée. » (fiche 20). */
  deleted?: string;
}

/** At most 20 labels in the filter `labels` (fiche 19, E-SGS-5). */
export const LABELS_MAX = 20;

function text(value: unknown): string | undefined {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The search of the address as the router reads it (its values JSON-parsed when they can be). */
export function validateListSearch(raw: Record<string, unknown>): ListSearch {
  const search: ListSearch = {};
  let filterValue = raw.filter;
  if (typeof filterValue === 'string') {
    try {
      filterValue = JSON.parse(filterValue);
    } catch {
      filterValue = undefined;
    }
  }
  const filter = peopleFilterSchema.safeParse(filterValue);
  if (filter.success && !isEmptyFilter(filter.data)) search.filter = filter.data;
  const q = text(raw.q);
  if (q !== undefined && q.length <= 200) search.q = q;
  const sort = text(raw.sort);
  if (sort !== undefined && sort !== 'first_star' && PEOPLE_SORT_PATTERN.test(sort)) search.sort = sort;
  const page = typeof raw.page === 'string' ? Number(raw.page) : raw.page;
  if (typeof page === 'number' && Number.isInteger(page) && page > 1 && page <= 1_000_000) search.page = page;
  const pageSize = typeof raw.page_size === 'string' ? Number(raw.page_size) : raw.page_size;
  if (typeof pageSize === 'number' && peoplePageSizes.includes(pageSize as PeoplePageSize)) {
    search.page_size = pageSize as PeoplePageSize;
  }
  const deleted = text(raw.deleted);
  if (deleted !== undefined && deleted.length <= 100) search.deleted = deleted;
  return search;
}

/** A filter without any criterion: the audience, suspects excluded. */
export function isEmptyFilter(filter: PeopleFilter | PeopleFilterView | undefined): boolean {
  return filter === undefined || Object.keys(normalized(filter)).length === 0;
}

/** The filter without its empty parts (`suspects: 'exclude'` is the default). */
function normalized(filter: PeopleFilter | PeopleFilterView): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    if (key === 'suspects' && value === 'exclude') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0)
      continue;
    out[key] = value;
  }
  return out;
}

/** The profile id of a sort `profile:<id>`, or null for the first star. */
export function sortProfileId(sort: string | undefined): number | null {
  return sort?.startsWith('profile:') === true ? Number(sort.slice('profile:'.length)) : null;
}

/** The query of `GET /api/people` (and, with `emails`, of the export): only what differs from the defaults. */
export function listQuery(search: ListSearch): URLSearchParams {
  const params = new URLSearchParams();
  if (!isEmptyFilter(search.filter)) params.set('filter', JSON.stringify(normalized(search.filter ?? {})));
  const q = search.q?.trim() ?? '';
  if (q !== '') params.set('q', q);
  if (search.sort !== undefined) params.set('sort', search.sort);
  if (search.page !== undefined && search.page > 1) params.set('page', String(search.page));
  if (search.page_size !== undefined) params.set('page_size', String(search.page_size));
  return params;
}

/**
 * `GET /api/projects/:slug/export.csv` (model §7, #87): the filter, the search
 * and the sort of the list, `emails=true|false`; never a language, never a page.
 */
export function exportHref(slug: string, search: ListSearch, emails: boolean): string {
  const params = listQuery({ ...search, page: 1, page_size: undefined });
  params.set('emails', emails ? 'true' : 'false');
  return `/api/projects/${encodeURIComponent(slug)}/export.csv?${params.toString()}`;
}

/** The search with another filter, back to the page 1. */
export function withFilter(search: ListSearch, filter: PeopleFilter): ListSearch {
  const { page: _page, deleted: _deleted, filter: _filter, ...rest } = search;
  return isEmptyFilter(filter) ? rest : { ...rest, filter: normalized(filter) as PeopleFilter };
}

/** « Effacer les filtres » and « Tout effacer »: no filter, no search, the page 1; the sort stays. */
export function cleared(search: ListSearch): ListSearch {
  return search.sort === undefined ? {} : { sort: search.sort };
}

function withFact(filter: PeopleFilter, key: string, criterion: Partial<FactFilter> | undefined): PeopleFilter {
  const facts = { ...(filter.facts ?? {}) };
  const next = Object.fromEntries(
    Object.entries(criterion ?? {}).filter(
      ([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
    ),
  );
  if (Object.keys(next).length === 0) delete facts[key];
  else facts[key] = next as FactFilter;
  const { facts: _facts, ...rest } = filter;
  return Object.keys(facts).length === 0 ? rest : { ...rest, facts };
}

/** Ticks or unticks a value of a fact (an option key, `'true'` / `'false'`, a value of a `list`). */
export function toggleFactValue(filter: PeopleFilter, key: string, value: string): PeopleFilter {
  const current = filter.facts?.[key] ?? {};
  const values = current.values ?? [];
  const next = values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
  return withFact(filter, key, { ...current, values: next.length === 0 ? undefined : next });
}

/** « Inconnu » or « Non cherché » of a fact. */
export function toggleFactFlag(filter: PeopleFilter, key: string, flag: 'unknown' | 'not_searched'): PeopleFilter {
  const current = filter.facts?.[key] ?? {};
  return withFact(filter, key, { ...current, [flag]: current[flag] === true ? undefined : true });
}

/** The slice of an ordered `choice` (« De … à … »), or none. */
export function setFactRange(
  filter: PeopleFilter,
  key: string,
  range: { from?: string; to?: string } | undefined,
): PeopleFilter {
  const current = filter.facts?.[key] ?? {};
  const bounds =
    range === undefined
      ? undefined
      : {
          ...(range.from === undefined ? {} : { from: range.from }),
          ...(range.to === undefined ? {} : { to: range.to }),
        };
  return withFact(filter, key, {
    ...current,
    range: bounds === undefined || Object.keys(bounds).length === 0 ? undefined : bounds,
  });
}

/** The value typed for a `list` (compared after `valueNorm` by the api): one value, or none once emptied. */
export function setFactText(filter: PeopleFilter, key: string, value: string): PeopleFilter {
  const current = filter.facts?.[key] ?? {};
  const trimmed = value.trim();
  return withFact(filter, key, { ...current, values: trimmed === '' ? undefined : [trimmed] });
}

/** Removes every criterion of one fact. */
export function removeFact(filter: PeopleFilter, key: string): PeopleFilter {
  return withFact(filter, key, undefined);
}

/** A filter on a target profile, or none. */
export function setProfileFilter(
  filter: PeopleFilter,
  profileId: number,
  criterion: ProfileFilter | undefined,
): PeopleFilter {
  const profiles = { ...(filter.profiles ?? {}) };
  if (criterion === undefined) delete profiles[String(profileId)];
  else profiles[String(profileId)] = canonicalProfileFilter(criterion);
  const { profiles: _profiles, ...rest } = filter;
  return Object.keys(profiles).length === 0 ? rest : { ...rest, profiles };
}

/** Ticks or unticks a label (its `value` of `GET /api/people/labels`), 20 at most. */
export function toggleLabel(filter: PeopleFilter, value: string): PeopleFilter {
  const labels = filter.labels ?? [];
  if (!labels.includes(value) && labels.length >= LABELS_MAX) return filter;
  const next = labels.includes(value) ? labels.filter((item) => item !== value) : [...labels, value];
  const { labels: _labels, ...rest } = filter;
  return next.length === 0 ? rest : { ...rest, labels: next };
}

/** One state of the enrichment (the select « Enrichissement »), or every state. */
export function setState(filter: PeopleFilter, state: EnrichState | null): PeopleFilter {
  const { states: _states, ...rest } = filter;
  return state === null ? rest : { ...rest, states: [state] };
}

/** « Étoile récente sur une alternative (30 jours) ». */
export function setRecentAlternativeStar(filter: PeopleFilter, on: boolean): PeopleFilter {
  const { recent_alternative_star: _recent, ...rest } = filter;
  return on ? { ...rest, recent_alternative_star: true } : rest;
}

/** « Suspects exclus » (the default) or « Suspects seulement ». */
export function setSuspects(filter: PeopleFilter, only: boolean): PeopleFilter {
  const { suspects: _suspects, ...rest } = filter;
  return only ? { ...rest, suspects: 'only' } : rest;
}

/** The number of criteria of one fact (its counter on its button). */
export function factCriteriaCount(criterion: FactFilter | undefined): number {
  if (criterion === undefined) return 0;
  return (
    (criterion.values?.length ?? 0) +
    (criterion.range === undefined ? 0 : 1) +
    (criterion.contains === undefined ? 0 : 1) +
    (criterion.known === true ? 1 : 0) +
    (criterion.unknown === true ? 1 : 0) +
    (criterion.not_searched === true ? 1 : 0)
  );
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return [...value].map(canonical).sort((a, b) => (String(a) < String(b) ? -1 : 1));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

/** Canonical JSON key of a `PeopleFilter` (invariant to key/array order, default `suspects: 'exclude'` stripped). */
export function canonicalFilterKey(filter: PeopleFilter | PeopleFilterView): string {
  return JSON.stringify(canonical(normalized(filter)));
}

/** The same filter, whatever the order of its keys and of its lists (the segment shown as chosen). */
export function sameFilter(a: PeopleFilter | PeopleFilterView, b: PeopleFilter | PeopleFilterView): boolean {
  return canonicalFilterKey(a) === canonicalFilterKey(b);
}

/** The 3 built-in segments (v16: « Adéquation forte » removed, #107), by their key of `builtinCounts`. */
export const builtInSegments = [
  { key: 'all', filter: {} },
  { key: 'toReview', filter: { states: ['to_review'] } },
  { key: 'pending', filter: { states: ['pending'] } },
] as const satisfies ReadonlyArray<{ key: string; filter: PeopleFilter }>;

/**
 * The numbers of the pager (maquette `V2-Stargazers`): every page up to 5,
 * otherwise the first, the current one and its neighbours, and the last,
 * `'…'` between them.
 */
export function pageNumbers(page: number, pages: number): Array<number | '…'> {
  if (pages <= 5) return Array.from({ length: pages }, (_, index) => index + 1);
  if (page <= 2) return [1, 2, 3, '…', pages];
  if (page >= pages - 1) return [1, '…', pages - 2, pages - 1, pages];
  return [1, '…', page - 1, page, page + 1, '…', pages];
}

/** « {from}–{to} » of a page of `pageSize`, out of `total`. */
export function pageRange(page: number, pageSize: number, total: number): { from: number; to: number } {
  return { from: Math.min((page - 1) * pageSize + 1, total), to: Math.min(page * pageSize, total) };
}

/**
 * The labels of the label chip (E-SGS-4): each value by the label the
 * catalogue gives it (masked where it holds a removed address); a value the
 * catalogue does not know (an old address of the browser, a label removed
 * since) is never shown as it is, it may hold a removed address.
 */
export function labelChipItems(
  values: readonly string[],
  catalogue: ReadonlyArray<{ label: string; value: string }> | undefined,
): Array<{ kind: 'label'; label: string } | { kind: 'unresolved' } | { kind: 'loading' }> {
  return values.map((value) => {
    if (catalogue === undefined) return { kind: 'loading' };
    const found = catalogue.find((item) => item.value === value);
    return found === undefined ? { kind: 'unresolved' } : { kind: 'label', label: found.label };
  });
}

/**
 * The value typed in the filter of a `list` fact: within the bounds of
 * `values` (`factFilterSchema`: 1 to 120 characters, no U+0000 nor lone surrogate), else
 * `'invalid'` and the filter is not changed (an address with a value out of
 * bounds would lose the whole filter); empty: the criterion is removed.
 */
export function listFilterValue(text: string): { value: string | null } | 'invalid' {
  const trimmed = text.trim();
  if (trimmed === '') return { value: null };
  // The schema of the api itself (`FactFilter.values`: its own count of the length, no U+0000 nor lone surrogate).
  return factFilterSchema.safeParse({ values: [trimmed] }).success ? { value: trimmed } : 'invalid';
}

/**
 * « Jour 1 » (fiche 19, Q-D1L-2): the filters of facts and profiles and the
 * sort by a score open only once an enriched person is confirmed
 * (`progress.enriched` > 0); unknown (loading, refused) keeps them closed.
 */
export function scoresUnlocked(progress: { enriched: number } | undefined): boolean {
  return progress !== undefined && progress.enriched > 0;
}
