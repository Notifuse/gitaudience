import {
  type ApiTokenView,
  canonicalProfileFilter,
  DASHBOARD_FILTER_JSON_MAX,
  type DashboardFilter,
  type DashboardView,
  dashboardFilterParamSchema,
  dashboardFilterSchema,
  type EnrichmentScreenView,
  FACT_NOT_DISTRIBUTABLE,
  type FactFilter,
  isEmptyDashboardFilter,
  type OnboardingProgressView,
  type ProfileFilter,
  type RepoFilterMode,
  type ReportPeriod,
  reportPeriods,
  valueNorm,
} from '@gitaudience/shared';
import { ApiError } from '../api/client.js';
import { agentTokenFollowed } from '../onboarding/mcp.js';
import { LABELS_MAX } from '../people/list.js';

/**
 * The dashboard (fiche 18, maquettes `V2-Main`, `V2-Day1-Main`, #129) as pure
 * functions: « jour 1 », the card « Mise en route », the KPI « Enrichis »
 * and the employer KPI, the card of the overlap, and global cross-filters.
 */

type Kpis = DashboardView['kpis'];

/**
 * « Jour 1 » (fiche 18, #129): nobody in the whole project is enriched yet
 * (`!projectHasEnriched`), with a non-empty audience. An empty audience is no
 * « jour 1 » (E-DSH-13, T18.19), and a filtered subset with 0 enriched people
 * on an already enriched project (`projectHasEnriched === true`) is never
 * « jour 1 ».
 */
export function isDayOne(kpis: Kpis, projectHasEnriched = kpis.enriched > 0): boolean {
  return !projectHasEnriched && kpis.audience > 0;
}

/**
 * The employer KPI (fiche 18, règle d'affichage du jour 1, #129): « Entreprises
 * déclarées » (`declaredCompanies`) while `!projectHasEnriched`, then
 * « Personnes avec employeur identifié » (`withEmployer`).
 */
export function employerKpi(
  kpis: Kpis,
  projectHasEnriched = kpis.enriched > 0,
): { kind: 'declared'; value: number } | { kind: 'employer'; value: number } {
  return !projectHasEnriched
    ? { kind: 'declared', value: kpis.declaredCompanies }
    : { kind: 'employer', value: kpis.withEmployer };
}

/**
 * The detail of the KPI « Enrichis »: before the draw of the calibration
 * (phase `calibration`), « {n} en attente · le calibrage n'est pas encore
 * tiré »; drawn but nobody enriched, « … · le calibrage vient en premier :
 * {n} stargazers tirés »; otherwise the partition of the audience.
 */
export function enrichedDetail(
  kpis: Kpis,
  enrichment: Pick<EnrichmentScreenView, 'phase' | 'calibration'> | undefined,
  projectHasEnriched = kpis.enriched > 0,
): 'notDrawn' | 'drawn' | 'partition' {
  if (projectHasEnriched || kpis.enriched > 0 || enrichment === undefined || enrichment.phase === 'open') {
    return 'partition';
  }
  return enrichment.calibration.drawn ? 'drawn' : 'notDrawn';
}

export type StepState = 'done' | 'running' | 'paused' | 'todo';

export interface GettingStarted {
  agent: { state: StepState; token: ApiTokenView | null };
  sync:
    | { state: 'running'; stage: 'repos' }
    | { state: 'running'; stage: 'lists'; percent: number; estimatedSeconds: number | null; pausedUntil: null }
    | { state: 'paused'; stage: 'lists'; percent: number; estimatedSeconds: number | null; pausedUntil: string }
    | { state: 'done' };
  calibration:
    | { state: 'done'; openedAt: string | null }
    | { state: 'running'; processed: number; count: number }
    | { state: 'todo'; drawn: false }
    | { state: 'todo'; drawn: true; count: number };
  /** The card disappears once its three steps are « Fait » (Q-D1M-4). */
  visible: boolean;
}

function futureIso(iso: string | null, now: Date): string | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > now.getTime() ? iso : null;
}

/** Local 24h HH:MM time when a GitHub quota pause resumes (fiches 13 & 18). */
export function pauseResumeTime(iso: string, locale: string, timeZone?: string): string {
  const zone = timeZone === undefined ? {} : { timeZone };
  return new Intl.DateTimeFormat(locale, {
    ...zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(Date.parse(iso));
}

/**
 * The card « Mise en route » of « jour 1 » (fiche 18, `V2-Day1-Main`):
 * « Agent connecté » (an `agent` token used on /mcp), « Synchronisation
 * GitHub » (the pass of the project's repository, then of the starred
 * lists, including quota pauses), « Calibrage » (its draw, its progress,
 * « Fait » at the launch, phase `open`), read from `GET
 * /api/projects/:slug/tokens`, `GET /api/projects/:slug/onboarding/progress`
 * and `GET /api/projects/:slug/enrichment`.
 */
export function gettingStarted(
  tokens: readonly ApiTokenView[],
  progress: OnboardingProgressView,
  enrichment: Pick<EnrichmentScreenView, 'phase' | 'openedAt' | 'calibration'>,
  now: Date = new Date(),
): GettingStarted {
  const followed = agentTokenFollowed(tokens);
  const used = tokens
    .filter((token) => token.scope === 'agent' && token.lastUsedAt !== null)
    .reduce<ApiTokenView | null>(
      (latest, token) => (latest === null || (token.lastUsedAt ?? '') > (latest.lastUsedAt ?? '') ? token : latest),
      null,
    );
  const agent = used === null ? { state: 'todo' as const, token: followed } : { state: 'done' as const, token: used };

  // Only a pass `complete` is a finished sync: `failed` and `incomplete` leave the step to do.
  const reposDone = progress.ownRepo.run?.status === 'complete';
  let sync: GettingStarted['sync'];
  if (!reposDone) sync = { state: 'running', stage: 'repos' };
  else if (listsRead(progress)) sync = { state: 'done' };
  else {
    const { audience, read } = progress.lists;
    const percent = audience === 0 ? 0 : Math.min(100, Math.floor((read / audience) * 100));
    const estimatedSeconds = progress.starred?.estimatedSeconds ?? null;
    const pausedUntil = progress.starred?.status === 'running' ? futureIso(progress.starred.pausedUntil, now) : null;
    sync =
      pausedUntil !== null
        ? { state: 'paused', stage: 'lists', percent, estimatedSeconds, pausedUntil }
        : { state: 'running', stage: 'lists', percent, estimatedSeconds, pausedUntil: null };
  }

  let calibration: GettingStarted['calibration'];
  if (enrichment.phase === 'open') calibration = { state: 'done', openedAt: enrichment.openedAt };
  else if (!enrichment.calibration.drawn) calibration = { state: 'todo', drawn: false };
  else {
    const processed = enrichment.calibration.people.filter((person) => person.enrichState !== 'pending').length;
    calibration =
      processed === 0
        ? { state: 'todo', drawn: true, count: enrichment.calibration.count }
        : { state: 'running', processed, count: enrichment.calibration.count };
  }
  return {
    agent,
    sync,
    calibration,
    visible: agent.state !== 'done' || sync.state !== 'done' || calibration.state !== 'done',
  };
}

/**
 * « Profils visés » shows its counters as soon as one active profile has a
 * score (an owner's correction on a person not enriched included); on
 * « jour 1 » without any, « Personne n'est encore enrichi. ».
 */
export function profilesScored(view: DashboardView['profiles']): boolean {
  return view.profiles.some(
    (profile) => profile.high + profile.medium + profile.low + profile.unknown + profile.stale > 0,
  );
}

/**
 * The starred lists are read: the last pass `starred_new` is `complete`
 * (`failed` and `incomplete` are not). « Mise en route » and the card
 * Overlap (« partiel · lecture en cours ») read the same (revue du lot 3).
 */
export function listsRead(progress: Pick<OnboardingProgressView, 'starred'>): boolean {
  return progress.starred?.status === 'complete';
}

/**
 * What « Mise en route » shows is read again while the card is shown, and until the dashboard has seen the first
 * enrichment: the token may be used before it lands, and the KPI and the distributions must follow it (tour 3).
 */
export function keepPolling(gettingStartedShown: boolean, enrichedYet: boolean): boolean {
  return gettingStartedShown || !enrichedYet;
}

/**
 * The card « Overlap avec les repos tiers »: the share of the audience
 * whose starred list is read, and per comparison repository the share of
 * those lists that starred it (the width of its bar, ×4 as the maquette
 * draws it, 100 % at most). A repository not found on GitHub yet
 * (`githubId` null) has no bar (« pas encore trouvé sur GitHub »).
 */
export function overlapRows(view: Pick<DashboardView, 'kpis' | 'overlap'>): {
  readShare: number;
  rows: Array<{ id: number; name: string; found: boolean; count: number; width: number }>;
} {
  const base = view.overlap.listsRead;
  return {
    readShare: view.kpis.audience === 0 ? 0 : Math.min(1, base / view.kpis.audience),
    rows: view.overlap.repos.map(({ repo, count }) => ({
      id: repo.id,
      name: shortName(repo.fullName),
      found: repo.githubId !== null,
      count,
      width: base === 0 ? 0 : Math.min(100, (count / base) * 100 * 4),
    })),
  };
}

/** `owner/name` → `name`, as the maquettes name the repositories in the cards. */
export function shortName(fullName: string): string {
  return fullName.split('/').at(-1) ?? fullName;
}

/** The initials of a person (the round of « Derniers stargazers »): its name, otherwise its login. */
export function initials(name: string | null, login: string): string {
  const words = (name ?? login)
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  const letters = words.length >= 2 ? `${words[0]?.[0] ?? ''}${words.at(-1)?.[0] ?? ''}` : (words[0] ?? '').slice(0, 2);
  return letters.toUpperCase();
}

// ---------------------------------------------------------------------------
// Global dashboard cross-filters (#129)
// ---------------------------------------------------------------------------

/** URL search state of `/p/$slug/` (fiche 18, #129): `period` omitted when `'12m'`, `filter` omitted when empty. */
export interface DashboardSearch {
  filter?: DashboardFilter;
  period?: ReportPeriod;
}

const VALID_PERIODS: ReadonlySet<string> = new Set(reportPeriods);

function normalizeDashboardFilter(filter: DashboardFilter | undefined): DashboardFilter | undefined {
  if (filter === undefined) return undefined;
  const out: DashboardFilter = {};
  if (filter.facts !== undefined) {
    const facts: Record<string, FactFilter> = {};
    for (const [key, criterion] of Object.entries(filter.facts)) {
      const cleaned = cleanFactCriterion(criterion);
      if (cleaned !== undefined) facts[key] = cleaned;
    }
    if (Object.keys(facts).length > 0) out.facts = facts;
  }
  if (filter.countries !== undefined && filter.countries.length > 0) out.countries = filter.countries;
  if (filter.profiles !== undefined && Object.keys(filter.profiles).length > 0) out.profiles = filter.profiles;
  if (filter.repos !== undefined && filter.repos.ids.length > 0) out.repos = filter.repos;
  if (filter.labels !== undefined && filter.labels.length > 0) out.labels = filter.labels;
  if (filter.recent_alternative_star !== undefined) out.recent_alternative_star = filter.recent_alternative_star;
  return isEmptyDashboardFilter(out) ? undefined : out;
}

function cleanFactCriterion(criterion: Partial<FactFilter> | undefined): FactFilter | undefined {
  if (criterion === undefined) return undefined;
  const cleaned: Partial<FactFilter> = {};
  if (criterion.values !== undefined && criterion.values.length > 0) cleaned.values = criterion.values;
  if (criterion.range !== undefined && (criterion.range.from !== undefined || criterion.range.to !== undefined)) {
    cleaned.range = {
      ...(criterion.range.from === undefined ? {} : { from: criterion.range.from }),
      ...(criterion.range.to === undefined ? {} : { to: criterion.range.to }),
    };
  }
  if (criterion.contains !== undefined && criterion.contains.trim() !== '')
    cleaned.contains = criterion.contains.trim();
  if (criterion.known === true) cleaned.known = true;
  if (criterion.unknown === true) cleaned.unknown = true;
  if (criterion.not_searched === true) cleaned.not_searched = true;
  return Object.keys(cleaned).length === 0 ? undefined : (cleaned as FactFilter);
}

/** Validates `?filter=` and `?period=` on `/p/$slug/`, tolerating corrupted URLs by dropping invalid parts. */
export function validateDashboardSearch(raw: Record<string, unknown>): DashboardSearch {
  const search: DashboardSearch = {};
  const rawFilter = raw.filter;
  if (typeof rawFilter === 'string') {
    const parsed = dashboardFilterParamSchema.safeParse(rawFilter);
    if (parsed.success) {
      const clean = normalizeDashboardFilter(parsed.data);
      if (clean !== undefined) search.filter = clean;
    }
  } else if (rawFilter !== undefined) {
    const parsed = dashboardFilterSchema.safeParse(rawFilter);
    if (parsed.success) {
      const clean = normalizeDashboardFilter(parsed.data);
      if (clean !== undefined && !dashboardFilterTooLong(clean)) search.filter = clean;
    }
  }
  if (typeof raw.period === 'string' && VALID_PERIODS.has(raw.period) && raw.period !== '12m') {
    search.period = raw.period as ReportPeriod;
  }
  return search;
}

/** Whether serializing `filter` exceeds the 4,000-character API bound (`DASHBOARD_FILTER_JSON_MAX`). */
export function dashboardFilterTooLong(filter: DashboardFilter | undefined): boolean {
  if (filter === undefined || isEmptyDashboardFilter(filter)) return false;
  return JSON.stringify(filter).length > DASHBOARD_FILTER_JSON_MAX;
}

/** Whether at least one fact criterion is active in `filter` (switches audience blocks to `done`, fiche 18 #129). */
export function hasFactCriteria(filter: DashboardFilter | undefined): boolean {
  return filter?.facts !== undefined && Object.keys(filter.facts).length > 0;
}

function withFactCriterion(
  filter: DashboardFilter | undefined,
  factKey: string,
  criterion: Partial<FactFilter> | undefined,
): DashboardFilter | undefined {
  const facts = { ...(filter?.facts ?? {}) };
  const cleaned = cleanFactCriterion(criterion);
  if (cleaned === undefined) delete facts[factKey];
  else facts[factKey] = cleaned;
  const { facts: _old, ...rest } = filter ?? {};
  return normalizeDashboardFilter(Object.keys(facts).length === 0 ? rest : { ...rest, facts });
}

/** Toggles a single value of a fact (OR within the same fact, AND across facts). Returns `{ next, added }`. */
export function toggleFactValue(
  filter: DashboardFilter | undefined,
  factKey: string,
  value: string,
  options?: { list?: boolean },
): { next: DashboardFilter | undefined; added: boolean } {
  const current = filter?.facts?.[factKey] ?? {};
  const values = current.values ?? [];
  const norm = options?.list === true ? valueNorm(value) : value;
  const exists = values.some((item) => (options?.list === true ? valueNorm(item) === norm : item === value));
  const nextValues = exists
    ? values.filter((item) => (options?.list === true ? valueNorm(item) !== norm : item !== value))
    : [...values, value];
  return {
    next: withFactCriterion(filter, factKey, { ...current, values: nextValues.length === 0 ? undefined : nextValues }),
    added: !exists,
  };
}

/** Toggles `unknown: true` on a fact. Returns `{ next, added }`. */
export function toggleFactUnknown(
  filter: DashboardFilter | undefined,
  factKey: string,
): { next: DashboardFilter | undefined; added: boolean } {
  const current = filter?.facts?.[factKey] ?? {};
  const adding = current.unknown !== true;
  return {
    next: withFactCriterion(filter, factKey, { ...current, unknown: adding ? true : undefined }),
    added: adding,
  };
}

/** Toggles `not_searched: true` on a fact. Returns `{ next, added }`. */
export function toggleFactNotSearched(
  filter: DashboardFilter | undefined,
  factKey: string,
): { next: DashboardFilter | undefined; added: boolean } {
  const current = filter?.facts?.[factKey] ?? {};
  const adding = current.not_searched !== true;
  return {
    next: withFactCriterion(filter, factKey, { ...current, not_searched: adding ? true : undefined }),
    added: adding,
  };
}

/**
 * Toggles `known: true` on a fact. Checking `known` clears `contains` (mutually
 * exclusive in the UI since `contains` already implies a known value, spec §2.2).
 */
export function toggleFactKnown(
  filter: DashboardFilter | undefined,
  factKey: string,
): { next: DashboardFilter | undefined; added: boolean } {
  const current = filter?.facts?.[factKey] ?? {};
  const adding = current.known !== true;
  return {
    next: withFactCriterion(filter, factKey, {
      ...current,
      known: adding ? true : undefined,
      ...(adding ? { contains: undefined } : {}),
    }),
    added: adding,
  };
}

/** Sets or clears `contains` on a `text` fact (setting `contains` clears `known`). */
export function setFactContains(
  filter: DashboardFilter | undefined,
  factKey: string,
  text: string | undefined,
): DashboardFilter | undefined {
  const current = filter?.facts?.[factKey] ?? {};
  const trimmed = text?.trim() ?? '';
  return withFactCriterion(filter, factKey, {
    ...current,
    contains: trimmed === '' ? undefined : trimmed,
    ...(trimmed === '' ? {} : { known: undefined }),
  });
}

/** Sets or clears an ordered `choice` range (`from`/`to`). */
export function setFactRange(
  filter: DashboardFilter | undefined,
  factKey: string,
  range: { from?: string; to?: string } | undefined,
): DashboardFilter | undefined {
  const current = filter?.facts?.[factKey] ?? {};
  return withFactCriterion(filter, factKey, { ...current, range });
}

/** Toggles a country ISO-2 code (or `'unknown'`) in `filter.countries`. Returns `{ next, added }`. */
export function toggleCountry(
  filter: DashboardFilter | undefined,
  code: string,
): { next: DashboardFilter | undefined; added: boolean } {
  const current = filter?.countries ?? [];
  const exists = current.includes(code);
  const nextCountries = exists ? current.filter((item) => item !== code) : [...current, code];
  const { countries: _old, ...rest } = filter ?? {};
  return {
    next: normalizeDashboardFilter(nextCountries.length === 0 ? rest : { ...rest, countries: nextCountries }),
    added: !exists,
  };
}

/** Adds a country code to `filter.countries` if not already present. Returns `{ next, added }`. */
export function addCountryFilter(
  filter: DashboardFilter | undefined,
  code: string,
): { next: DashboardFilter | undefined; added: boolean } {
  if (filter?.countries?.includes(code) === true) return { next: filter, added: false };
  return toggleCountry(filter, code);
}

/** Sets or clears a target profile criterion. */
export function setProfileFilter(
  filter: DashboardFilter | undefined,
  profileId: number,
  criterion: ProfileFilter | undefined,
): DashboardFilter | undefined {
  const profiles = { ...(filter?.profiles ?? {}) };
  if (criterion === undefined) delete profiles[String(profileId)];
  else profiles[String(profileId)] = canonicalProfileFilter(criterion);
  const { profiles: _old, ...rest } = filter ?? {};
  return normalizeDashboardFilter(Object.keys(profiles).length === 0 ? rest : { ...rest, profiles });
}

/** Toggles a target profile criterion (removes it when clicking the same `min` level, sets it otherwise). */
export function toggleProfile(
  filter: DashboardFilter | undefined,
  profileId: number,
  min: NonNullable<ProfileFilter['min']>,
  freshOnly?: boolean,
): DashboardFilter | undefined {
  const existing = filter?.profiles?.[String(profileId)];
  const nextFresh = freshOnly ?? existing?.fresh_only === true;
  if (
    existing !== undefined &&
    existing.min === min &&
    existing.levels === undefined &&
    existing.stale_only !== true &&
    (existing.fresh_only === true) === nextFresh
  ) {
    return setProfileFilter(filter, profileId, undefined);
  }
  return setProfileFilter(filter, profileId, {
    min,
    ...(nextFresh ? { fresh_only: true } : {}),
  });
}

/** Sets or clears the comparison repositories filter (`mode` + `ids`). */
export function setReposFilter(
  filter: DashboardFilter | undefined,
  mode: RepoFilterMode,
  ids: readonly number[],
): DashboardFilter | undefined {
  const { repos: _old, ...rest } = filter ?? {};
  return normalizeDashboardFilter(ids.length === 0 ? rest : { ...rest, repos: { mode, ids: [...ids] } });
}

/** Toggles a comparison repository id in `filter.repos`, preserving the current mode (default `'any'`). */
export function toggleRepo(
  filter: DashboardFilter | undefined,
  repoId: number,
  mode?: RepoFilterMode,
): DashboardFilter | undefined {
  const currentMode = mode ?? filter?.repos?.mode ?? 'any';
  const ids = filter?.repos?.ids ?? [];
  const nextIds = ids.includes(repoId) ? ids.filter((id) => id !== repoId) : [...ids, repoId];
  return setReposFilter(filter, currentMode, nextIds);
}

/** Toggles a team label in `filter.labels` (at most 20). */
export function toggleLabel(filter: DashboardFilter | undefined, value: string): DashboardFilter | undefined {
  const labels = filter?.labels ?? [];
  if (!labels.includes(value) && labels.length >= LABELS_MAX) return filter;
  const nextLabels = labels.includes(value) ? labels.filter((item) => item !== value) : [...labels, value];
  const { labels: _old, ...rest } = filter ?? {};
  return normalizeDashboardFilter(nextLabels.length === 0 ? rest : { ...rest, labels: nextLabels });
}

/** Sets or clears `recent_alternative_star`. */
export function setRecentAlternativeStar(
  filter: DashboardFilter | undefined,
  value: boolean | undefined,
): DashboardFilter | undefined {
  const { recent_alternative_star: _old, ...rest } = filter ?? {};
  return normalizeDashboardFilter(value === undefined ? rest : { ...rest, recent_alternative_star: value });
}

export type DashboardChipRef =
  | { id: string; kind: 'fact'; key: string }
  | { id: 'countries'; kind: 'countries' }
  | { id: string; kind: 'profile'; profileId: string }
  | { id: 'repos'; kind: 'repos' }
  | { id: 'labels'; kind: 'labels' }
  | { id: 'recent_alternative_star'; kind: 'recent_alternative_star' };

/** Lists the active filter chips of the sticky bar in a deterministic order. */
export function dashboardChipRefs(filter: DashboardFilter | undefined): DashboardChipRef[] {
  if (filter === undefined) return [];
  const refs: DashboardChipRef[] = [];
  for (const key of Object.keys(filter.facts ?? {})) refs.push({ id: `fact:${key}`, kind: 'fact', key });
  if ((filter.countries?.length ?? 0) > 0) refs.push({ id: 'countries', kind: 'countries' });
  for (const profileId of Object.keys(filter.profiles ?? {})) {
    refs.push({ id: `profile:${profileId}`, kind: 'profile', profileId });
  }
  if ((filter.repos?.ids.length ?? 0) > 0) refs.push({ id: 'repos', kind: 'repos' });
  if ((filter.labels?.length ?? 0) > 0) refs.push({ id: 'labels', kind: 'labels' });
  if (filter.recent_alternative_star !== undefined) {
    refs.push({ id: 'recent_alternative_star', kind: 'recent_alternative_star' });
  }
  return refs;
}

/** Removes one chip from the dashboard filter by its chip id (`fact:<key>`, `countries`, `profile:<id>`, `repos`, `labels`, `recent_alternative_star`). */
export function removeFilterChip(filter: DashboardFilter | undefined, chipId: string): DashboardFilter | undefined {
  if (filter === undefined) return undefined;
  if (chipId.startsWith('fact:')) return withFactCriterion(filter, chipId.slice('fact:'.length), undefined);
  if (chipId.startsWith('profile:'))
    return setProfileFilter(filter, Number(chipId.slice('profile:'.length)), undefined);
  switch (chipId) {
    case 'countries': {
      const { countries: _old, ...rest } = filter;
      return normalizeDashboardFilter(rest);
    }
    case 'repos': {
      const { repos: _old, ...rest } = filter;
      return normalizeDashboardFilter(rest);
    }
    case 'labels': {
      const { labels: _old, ...rest } = filter;
      return normalizeDashboardFilter(rest);
    }
    case 'recent_alternative_star':
      return setRecentAlternativeStar(filter, undefined);
    default:
      return filter;
  }
}

/**
 * Surgical removal of every obsolete criterion named in `ApiError.details.paths`
 * (fiche 18, #129). Falls back to clearing the whole filter if `paths` is empty
 * or produces no change so the UI never loops on a persistent 400.
 */
export function pruneFilterPaths(
  filter: DashboardFilter | undefined,
  paths: readonly string[],
): DashboardFilter | undefined {
  const normalized = normalizeDashboardFilter(filter);
  if (normalized === undefined) return undefined;
  if (paths.length === 0) return undefined;
  const before = JSON.stringify(normalized);
  let next: DashboardFilter | undefined = normalized;
  for (const rawPath of paths) {
    const path = rawPath.startsWith('filter.') ? rawPath.slice('filter.'.length) : rawPath;
    if (path.startsWith('facts.')) {
      const factKey = path.slice('facts.'.length).split('.')[0];
      if (factKey !== undefined && factKey !== '') next = removeFilterChip(next, `fact:${factKey}`);
    } else if (path.startsWith('profiles.')) {
      const profileId = path.slice('profiles.'.length).split('.')[0];
      if (profileId !== undefined && profileId !== '') next = removeFilterChip(next, `profile:${profileId}`);
    } else if (path === 'repos' || path.startsWith('repos.')) {
      next = removeFilterChip(next, 'repos');
    } else if (path === 'countries' || path.startsWith('countries.')) {
      next = removeFilterChip(next, 'countries');
    } else if (path === 'labels' || path.startsWith('labels.')) {
      next = removeFilterChip(next, 'labels');
    } else if (path === 'recent_alternative_star') {
      next = removeFilterChip(next, 'recent_alternative_star');
    }
  }
  const after = next === undefined ? '' : JSON.stringify(next);
  return after === before ? undefined : next;
}

/**
 * Extracts invalid filter paths from an API `400 validation` error (returns `null`
 * for non-validation errors or `fact_not_distributable`, returns `string[]` —
 * possibly empty to signal a full reset — for filter validation errors).
 */
export function invalidFilterPaths(error: unknown): string[] | null {
  if (!(error instanceof ApiError) || error.code !== 'validation' || error.check === FACT_NOT_DISTRIBUTABLE) {
    return null;
  }
  if (typeof error.details === 'object' && error.details !== null) {
    const rawPaths = Reflect.get(error.details, 'paths');
    if (Array.isArray(rawPaths)) {
      const paths = rawPaths.filter((item): item is string => typeof item === 'string');
      if (paths.length > 0) return paths;
    }
    const single = Reflect.get(error.details, 'path');
    if (typeof single === 'string' && single !== '') return [single];
  }
  return [];
}

/**
 * Scrolls smoothly back to the top of the dashboard when adding a filter by
 * clicking a card bar or the « Filter on this country » shortcut (spec §2.3, §2.4),
 * honouring `prefers-reduced-motion: reduce`.
 */
export function scrollToDashboardTop(): void {
  if (typeof window === 'undefined' || typeof window.scrollTo !== 'function') return;
  const reduced =
    typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
}
