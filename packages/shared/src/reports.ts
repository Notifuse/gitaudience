import { z } from 'zod';
import { type FactType, factScopes, factTypes, type StoredFact, storedFocusRefSchema } from './config.js';
import { alertKinds } from './github.js';
import { type HighlightedReport, highlightedReportKinds, highlightedReportSchema } from './instance.js';
import { CONFIG_KEY_PATTERN } from './keys.js';
import { enrichStates } from './lifecycle.js';
import { peopleFilterSchema } from './people.js';

/**
 * The reports of the v16 (fiche 18, model §6, #106, #107, #111): the
 * dashboard, the audience of a repository, the cards « Répartition :
 * <fait> », the counters of the target profiles, the overlap, the top of
 * the repositories, the geography and the banner of the alerts. Every
 * figure says its base (`n / N`, suspects excluded) and its date; the
 * distributions read `person_fact_values`, the other figures
 * `person_facts`, both up to date in the transaction of each write. No
 * report reads nor returns `fit`, `tags`, `role`, `employer_size`,
 * `industry`, `signals` nor `company_fields` (T18.16).
 */

/** Fewer people than this in a group: a list instead of a chart (model §1.6, T18.3). */
export const REPORT_MIN_GROUP = 30;
/** The people shown instead of the charts of a group of fewer than 30 (all of them). */
export const SMALL_GROUP_PEOPLE = REPORT_MIN_GROUP - 1;
/** The values of a `list` fact shown by its distribution, the most cited first (fiche 18: 10 by default). */
export const FACT_LIST_TOP = 10;
/** The values of the fact `roles` the cohorts show, then « Autres » (fiche 18). */
export const COHORT_ROLES = 4;
/** « Derniers stargazers » of the dashboard (maquette V1-Main). */
export const RECENT_STARGAZERS = 6;
/** « Top entreprises » of the dashboard (maquette V1-Main). */
export const TOP_COMPANIES = 6;
/** « Top pays » of the dashboard (maquette V1-Main). */
export const TOP_COUNTRIES = 8;
/** The people of a selected intersection listed by the overlap (maquette V1-Overlap). */
export const OVERLAP_PEOPLE = 50;
/** « Repos les plus starrés par votre audience » (maquette V1-Overlap, paginé par 20 sur 200 résultats). */
export const TOP_REPOS = 200;
/** The repositories compared at once by the overlap, pivot included (fiche 18, #96). */
export const OVERLAP_REPOS_MAX = 12;
/** The cities listed per country by the geography (fiche 18). */
export const GEO_CITIES = 4;
/** Two stars closer than this are « la même semaine » (fiche 18: less than 7 days apart). */
export const SAME_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** The periods of the curve of the dashboard (fiche 18: 12 months, 90 days, 30 days, since the start). */
export const reportPeriods = ['12m', '90d', '30d', 'all'] as const;
export type ReportPeriod = (typeof reportPeriods)[number];
/** The periods of the audience of a repository (fiche 18: `12m` or `all`). */
export const repoReportPeriods = ['12m', 'all'] as const;
export type RepoReportPeriod = (typeof repoReportPeriods)[number];

const id = z.coerce.number().int().positive().max(2_147_483_647);
const count = z.number().int().min(0);
const datetime = z.iso.datetime({ offset: true });

// ---------------------------------------------------------------------------
// Facts that can be broken down (#106)
// ---------------------------------------------------------------------------

/** The types of facts a distribution exists for (fiche 18: `bool`, `choice`, `multi`, `list`; not `text`). */
export const distributableFactTypes = ['bool', 'choice', 'multi', 'list'] as const satisfies readonly FactType[];
export type DistributableFactType = (typeof distributableFactTypes)[number];

/** The named check of `GET /api/reports/fact` for a fact absent from the published configuration, or of type `text`. */
export const FACT_NOT_DISTRIBUTABLE = 'fact_not_distributable';

/** Whether a type of fact has a card « Répartition : <fait> ». */
export function isDistributableType(type: FactType): type is DistributableFactType {
  const types: readonly FactType[] = distributableFactTypes;
  return types.includes(type);
}

type FactRef = Pick<StoredFact, 'key' | 'type' | 'scope'>;

/** The facts of a configuration that have a distribution, in its order. */
export function distributableFacts<T extends Pick<StoredFact, 'type'>>(facts: readonly T[]): T[] {
  return facts.filter((fact) => isDistributableType(fact.type));
}

/**
 * The key of the fact the cards by role read (fiche 18: cohorts, « ce qui
 * distingue », filter `role` of the geography, roles of the overlap).
 */
export const ROLES_FACT_KEY = 'roles';

/**
 * The fact `roles` of the published configuration when it can split by role
 * (fiche 18: key `roles`, type `multi`, scope `person`); null otherwise: the
 * cards have no split by role and the parameter `role` is refused.
 */
export function rolesFactOf<T extends FactRef>(facts: readonly T[]): T | null {
  const fact = facts.find((candidate) => candidate.key === ROLES_FACT_KEY);
  return fact !== undefined && fact.type === 'multi' && fact.scope === 'person' ? fact : null;
}

// ---------------------------------------------------------------------------
// Global dashboard cross-filters (#129)
// ---------------------------------------------------------------------------

/** Maximum decoded JSON length of `?filter=` on dashboard/fact/geo routes (fiche 18, #129). */
export const DASHBOARD_FILTER_JSON_MAX = 4_000;

/** Maximum `limit` on `GET /api/projects/:slug/reports/fact` for a `list` fact (fiche 18, #129). */
export const FACT_LIST_LIMIT_MAX = 50;

/**
 * Global cross-filter of the dashboard (fiche 18, #129): all 5 fact types and
 * both scopes, countries, target profiles, comparison repositories, team labels
 * and recent alternative star. `suspects` and `states` (and `__proto__` or any
 * unknown key) are rejected.
 */
export const dashboardFilterSchema = z
  .unknown()
  .refine((raw) => typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, '__proto__'), 'reserved key')
  .pipe(
    z.strictObject({
      facts: peopleFilterSchema.shape.facts,
      countries: peopleFilterSchema.shape.countries,
      profiles: peopleFilterSchema.shape.profiles,
      repos: peopleFilterSchema.shape.repos,
      labels: peopleFilterSchema.shape.labels,
      recent_alternative_star: peopleFilterSchema.shape.recent_alternative_star,
    }),
  );
export type DashboardFilter = z.infer<typeof dashboardFilterSchema>;

/** `filter` query parameter: decoded JSON string ≤ 4,000 characters parsed by `dashboardFilterSchema`. */
export const dashboardFilterParamSchema = z
  .string()
  .max(DASHBOARD_FILTER_JSON_MAX)
  .transform((text, ctx) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'filter is not JSON' });
      return z.NEVER;
    }
  })
  .pipe(dashboardFilterSchema);

/** Whether a dashboard filter holds no active criterion (`{}` normalises to no filter, fiche 18, #129). */
export function isEmptyDashboardFilter(filter: DashboardFilter | undefined | null): boolean {
  if (filter === undefined || filter === null) return true;
  return (
    Object.keys(filter.facts ?? {}).length === 0 &&
    (filter.countries?.length ?? 0) === 0 &&
    Object.keys(filter.profiles ?? {}).length === 0 &&
    filter.repos === undefined &&
    (filter.labels?.length ?? 0) === 0 &&
    filter.recent_alternative_star === undefined
  );
}

/**
 * Pure cross-facet helper (fiche 18, #129): returns `filter` without the
 * criterion on `factKey` (omitting `facts` when empty, returning `undefined`
 * when no filter remains). Never mutates its input.
 */
export function withoutFactKey(filter: DashboardFilter | undefined, factKey: string): DashboardFilter | undefined {
  if (filter === undefined || isEmptyDashboardFilter(filter)) return undefined;
  if (filter.facts === undefined || !Object.hasOwn(filter.facts, factKey)) return filter;
  const { [factKey]: _removed, ...restFacts } = filter.facts;
  const { facts: _oldFacts, ...rest } = filter;
  const next: DashboardFilter = Object.keys(restFacts).length > 0 ? { ...rest, facts: restFacts } : rest;
  return isEmptyDashboardFilter(next) ? undefined : next;
}

const factListLimit = z.union([
  z.number().int().min(1).max(FACT_LIST_LIMIT_MAX),
  z
    .string()
    .regex(/^[0-9]{1,2}$/, 'an integer from 1 to 50')
    .transform(Number)
    .pipe(z.number().int().min(1).max(FACT_LIST_LIMIT_MAX)),
]);

// ---------------------------------------------------------------------------
// GET /api/reports/fact (#106, #129)
// ---------------------------------------------------------------------------

/** `GET /api/projects/:slug/reports/fact?fact=<key>&repo=<id>&filter=<json>&limit=<1..50>`. */
export const factReportQuerySchema = z.strictObject({
  fact: z.string().regex(CONFIG_KEY_PATTERN),
  repo: id.optional(),
  filter: dashboardFilterParamSchema.optional(),
  limit: factListLimit.optional(),
});
export type FactReportQuery = z.infer<typeof factReportQuerySchema>;

/**
 * A bar of a distribution (fiche 18): `value` with `key` = `value_norm`
 * (option key, `'true'` / `'false'` for a `bool`, normalised value for a
 * `list`) and `label` for a `list` only (the smallest `value_display` in
 * binary order; the console writes the labels of the options and « Oui » /
 * « Non »); `removed` (« Retiré ») and `unknown` (« Non déterminé »)
 * without key nor label.
 */
export const factBarSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('value'), key: z.string(), label: z.string().optional(), count }),
  z.object({ kind: z.literal('removed'), count }),
  z.object({ kind: z.literal('unknown'), count }),
]);
export type FactBar = z.infer<typeof factBarSchema>;

/**
 * `FactDistribution` (fiche 18), fields in `snake_case`: `base` = the people
 * of the audience in `done` who have at least one line of
 * `person_fact_values` for the fact (a value or `unknown`); `not_searched` =
 * the other people in `done`, out of the base; the bars in the order of
 * display, « Non déterminé » always last; `distinct_values` for a `list`
 * only. The console computes the shares (`count / base`); for `multi` and
 * `list` their sum can exceed 100 %.
 */
export const factDistributionSchema = z
  .object({
    fact: z.string(),
    type: z.enum(distributableFactTypes),
    scope: z.enum(factScopes),
    base: count,
    not_searched: count,
    bars: z.array(factBarSchema),
    distinct_values: count.optional(),
    computed_at: datetime,
  })
  .refine((view) => (view.type === 'list') === (view.distinct_values !== undefined), {
    message: 'distinct_values for a list only',
    path: ['distinct_values'],
  })
  .refine(
    (view) =>
      view.bars.length > 0 &&
      view.bars.at(-1)?.kind === 'unknown' &&
      view.bars.filter((bar) => bar.kind === 'unknown').length === 1,
    { message: 'one bar unknown, last', path: ['bars'] },
  );
export type FactDistribution = z.infer<typeof factDistributionSchema>;

/** A group of the query of the value bars (fiche 18): a `value_norm`, its people, and its label for a `list`. */
export interface FactValueGroup {
  key: string;
  count: number;
  label?: string;
}

/** The counts of the base query of fiche 18, deduplicated by person. */
export interface FactBaseCounts {
  /** People of the base (at least one line for the fact). */
  base: number;
  /** People with at least one known eligible value. */
  known: number;
  /** People with at least one known eligible value that is not a published option (`choice`, `multi`). */
  removed: number;
}

/** The option keys of a fact (`$2` of the base query of fiche 18 for `choice` and `multi`). */
export function factOptionKeys(fact: Pick<StoredFact, 'options'>): string[] {
  return (fact.options ?? []).map((option) => option.key);
}

/**
 * The bars of a distribution in the order of display (fiche 18):
 * - `bool`: « Oui » (`true`) and « Non » (`false`), always, even at 0;
 * - `choice` and `multi`: one bar per published option that has at least one
 *   person, in the order of the options; the groups of a key no longer
 *   published are ignored here, never added up: « Retiré » is
 *   `counts.removed` (a person counted once), shown when not empty;
 * - `list`: the groups as the query returns them (most cited first, then
 *   binary order of `value_norm`, already limited), with their label; no
 *   « Autres » nor « Retiré »;
 * then « Non déterminé » = `base − known`, always, even at 0.
 */
export function factDistributionBars(
  fact: { type: DistributableFactType } & Pick<StoredFact, 'options'>,
  groups: readonly FactValueGroup[],
  counts: FactBaseCounts,
): FactBar[] {
  const byKey = new Map(groups.map((group) => [group.key, group]));
  const bars: FactBar[] = [];
  switch (fact.type) {
    case 'bool':
      for (const key of ['true', 'false']) bars.push({ kind: 'value', key, count: byKey.get(key)?.count ?? 0 });
      break;
    case 'choice':
    case 'multi':
      for (const key of factOptionKeys(fact)) {
        const n = byKey.get(key)?.count ?? 0;
        if (n > 0) bars.push({ kind: 'value', key, count: n });
      }
      if (counts.removed > 0) bars.push({ kind: 'removed', count: counts.removed });
      break;
    case 'list':
      for (const group of groups) {
        bars.push(
          group.label === undefined
            ? { kind: 'value', key: group.key, count: group.count }
            : { kind: 'value', key: group.key, label: group.label, count: group.count },
        );
      }
      break;
  }
  bars.push({ kind: 'unknown', count: Math.max(0, counts.base - counts.known) });
  return bars;
}

// ---------------------------------------------------------------------------
// Target profiles (#107)
// ---------------------------------------------------------------------------

/**
 * A row of the card « Profils visés » (fiche 18, `readProfileCounts`): an
 * active profile, in `display_order`; `high` to `unknown` = up-to-date
 * scores (`profile_version` = `current_version`, on `effective_level`);
 * `stale` = scores « à recalculer »; `unscored` = people of the audience
 * without a score. The six columns add up to the audience.
 */
export const profileCountRowSchema = z.object({
  profileId: z.number().int().positive(),
  name: z.string(),
  high: count,
  medium: count,
  low: count,
  unknown: count,
  stale: count,
  unscored: count,
});
export type ProfileCountRow = z.infer<typeof profileCountRowSchema>;

/** The card « Profils visés »: the audience (the base) and one row per active profile; no row without one. */
export const profileCountsViewSchema = z.object({
  base: count,
  profiles: z.array(profileCountRowSchema),
});
export type ProfileCountsView = z.infer<typeof profileCountsViewSchema>;

/** A row of the query of fiche 18: the counts by level, `stale`, and every score of the audience (`scored`). */
export interface ProfileCountQueryRow {
  profileId: number;
  name: string;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  stale: number;
  scored: number;
}

/** A row of the card: `unscored` = the audience − `scored` (fiche 18). */
export function profileCountRow(row: ProfileCountQueryRow, audience: number): ProfileCountRow {
  const { scored, ...levels } = row;
  return { ...levels, unscored: Math.max(0, audience - scored) };
}

/** Strict positive decimal `int32` parameter for `GET /api/projects/:slug/reports/profiles/:profileId` (#150). */
export const profileIdParamSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/, 'a positive integer')
  .transform(Number)
  .pipe(z.number().int().positive().max(2_147_483_647));

/** Server-masked display projection of a `focus` reference from the published configuration (#150). */
export const profileFocusDisplayItemSchema = z.object({
  factKey: z.string(),
  factLabel: z.string(),
  optionKey: z.string().nullable(),
  optionLabel: z.string().nullable(),
});
export type ProfileFocusDisplayItem = z.infer<typeof profileFocusDisplayItemSchema>;

/** One UTC quarter of « Notes actuelles par trimestre d'arrivée » (fiche 18, #150). */
export const profileTrendQuarterSchema = z.object({
  start: datetime,
  enriched: count,
  high: count,
  medium: count,
  low: count,
  unknown: count,
  stale: count,
});
export type ProfileTrendQuarter = z.infer<typeof profileTrendQuarterSchema>;

/** One distinct fact of `profile.focus` diagnosed over distinct `done` people (fiche 18, #150). */
export const profileFocusDiagnosticSchema = z.object({
  factKey: z.string(),
  label: z.string(),
  type: z.enum(factTypes),
  scope: z.enum(factScopes),
  targetOptions: z.array(z.object({ key: z.string(), label: z.string() })),
  coverage: z.object({
    enriched: count,
    known: count,
    unknown: count,
    notSearched: count,
  }),
  comparison: z.object({
    targetMatched: count,
    targetBase: count,
    restMatched: count,
    restBase: count,
  }),
});
export type ProfileFocusDiagnostic = z.infer<typeof profileFocusDiagnosticSchema>;

/** `GET /api/projects/:slug/reports/profiles/:profileId` (fiche 18, #150): single-snapshot profile detail. */
export const profileReportViewSchema = z.object({
  computedAt: datetime,
  projectHasEnriched: z.boolean(),
  profile: z.object({
    id: z.number().int().positive(),
    version: z.number().int().positive(),
    name: z.string(),
    description: z.string(),
    focus: z.array(storedFocusRefSchema),
    focusDisplay: z.array(profileFocusDisplayItemSchema),
    displayOrder: z.number().int(),
    publishedAt: datetime,
  }),
  counts: profileCountRowSchema.extend({
    audience: count,
    enriched: count,
    overrides: count,
  }),
  trend: z.array(profileTrendQuarterSchema),
  focusDiagnostics: z.array(profileFocusDiagnosticSchema),
});
export type ProfileReportView = z.infer<typeof profileReportViewSchema>;

export interface ProfileTrendQueryRow {
  quarter: Date;
  enriched: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
  stale: number;
}

/** Builds all 4 UTC quarters (current quarter included) from `quarterStart(now, -3)`, 0-filling empty quarters (#150). */
export function profileTrendView(rows: readonly ProfileTrendQueryRow[], now: Date): ProfileTrendQuarter[] {
  const first = quarterStart(now, -3);
  const last = quarterStart(now, 0);
  const starts: Date[] = [];
  for (let current = first; current <= last; current = quarterStart(current, 1)) starts.push(current);
  const byTime = new Map(rows.map((row) => [row.quarter.getTime(), row]));
  return starts.map((start) => {
    const row = byTime.get(start.getTime());
    return {
      start: start.toISOString(),
      enriched: row?.enriched ?? 0,
      high: row?.high ?? 0,
      medium: row?.medium ?? 0,
      low: row?.low ?? 0,
      unknown: row?.unknown ?? 0,
      stale: row?.stale ?? 0,
    };
  });
}

export interface ProfileFocusIndex {
  /** Index rounded to the nearest tenth as an integer (e.g. `12` for `1.2×`). */
  tenths: number;
  ratio: number;
  highlighted: boolean;
}

/**
 * Over-representation index of a focus diagnostic (fiche 18, #150):
 * exact `BigInt` integer cross-product arithmetic (`(targetMatched / targetBase) / (restMatched / restBase)`),
 * rounded half-up to the nearest tenth; undefined (`null`) below `REPORT_MIN_GROUP` (30) matches on either side
 * or on a zero denominator; highlighted from `1.2×` (`tenths >= 12`).
 */
export function profileFocusIndex(comparison: {
  targetMatched: number;
  targetBase: number;
  restMatched: number;
  restBase: number;
}): ProfileFocusIndex | null {
  const { targetMatched, targetBase, restMatched, restBase } = comparison;
  if (targetMatched < REPORT_MIN_GROUP || restMatched < REPORT_MIN_GROUP) return null;
  if (targetBase <= 0 || restBase <= 0) return null;
  const num = BigInt(targetMatched) * BigInt(restBase) * 10n;
  const den = BigInt(targetBase) * BigInt(restMatched);
  const tenths = Number((num * 2n + den) / (2n * den));
  return { tenths, ratio: tenths / 10, highlighted: tenths >= 12 };
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

/**
 * The order of the cards of the dashboard (fiche 18, #111, #128): the kept
 * highlighted reports first, in their order, then the cards `overlap`,
 * `companies` not chosen, in this order, then one card `fact:<key>` per
 * distributable fact not chosen, in the order of the published configuration.
 * A key `fact:<key>` whose fact is not in the published configuration, or is
 * of type `text`, is ignored; a null column reads as an empty selection,
 * which is kept.
 */
export function dashboardCards(
  stored: readonly HighlightedReport[] | null,
  facts: readonly Pick<StoredFact, 'key' | 'type'>[],
): { highlighted: HighlightedReport[]; cards: HighlightedReport[] } {
  const factCards = distributableFacts(facts).map((fact): HighlightedReport => `fact:${fact.key}`);
  const known = new Set<HighlightedReport>([...highlightedReportKinds, ...factCards]);
  const highlighted: HighlightedReport[] = [];
  for (const report of stored ?? []) {
    if (known.has(report) && !highlighted.includes(report)) highlighted.push(report);
  }
  const rest = [...highlightedReportKinds, ...factCards].filter((report) => !highlighted.includes(report));
  return { highlighted, cards: [...highlighted, ...rest] };
}

/** `GET /api/projects/:slug/reports/dashboard?period=12m|90d|30d|all&filter=<json>`. */
export const dashboardQuerySchema = z.strictObject({
  period: z.enum(reportPeriods).default('12m'),
  filter: dashboardFilterParamSchema.optional(),
});
export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;

/**
 * Cohorts (fiche 18, #129): shared by `DashboardView.cohorts` (last 4 quarters
 * on the project's own repository) and `RepoAudienceView.cohorts`.
 */
export const cohortsViewSchema = z.object({
  quarters: z.array(z.object({ start: datetime, enriched: count })),
  byRole: z
    .object({
      roles: z.array(z.object({ key: z.string(), counts: z.array(count) })),
      others: z.array(count),
    })
    .nullable(),
});
export type CohortsView = z.infer<typeof cohortsViewSchema>;

/** A followed repository as the reports name it. */
export const reportRepoSchema = z.object({
  id: z.number().int(),
  fullName: z.string(),
  mode: z.enum(['own', 'compare']),
  /** `github_id` of the repository (< 10¹²: a real one, linked; fictitious or synthetic otherwise, fiche 23); null until looked up. */
  githubId: z.number().int().nullable(),
});
export type ReportRepo = z.infer<typeof reportRepoSchema>;

/** A point of a curve: the end of a bucket (a day, a week or a month) and its value. */
export const curvePointSchema = z.object({ at: datetime, value: count });
export type CurvePoint = z.infer<typeof curvePointSchema>;

/**
 * The cumulated stars of the main "own" repository (fiche 18: the most
 * active stars; from `stars.starred_at`, suspects and gone accounts
 * included). In sample mode (demo), the points are multiplied by `scale`
 * (`total / size`, 1 otherwise) and the console marks them extrapolated.
 */
export const starCurveSchema = z.object({
  repo: reportRepoSchema,
  /** `repos.created_at` (« début du suivi »). */
  trackedSince: datetime,
  points: z.array(curvePointSchema),
  scale: z.number().positive(),
  /** The other "own" repositories with fewer than 30 active stars (« trop peu pour une courbe »). */
  tooFew: z.array(z.object({ repo: reportRepoSchema, stars: count })),
});
export type StarCurve = z.infer<typeof starCurveSchema>;

/**
 * A person in a report (no email; in demo mode the console shows the name
 * only, fiche 23). provisional decision of 2026-11-23: with the role and the
 * fit gone (#106, #107), a person is shown by name, employer and country;
 * its values of facts are read on the fiche.
 */
export const reportPersonSchema = z.object({
  personId: z.number().int(),
  githubId: z.number().int(),
  login: z.string(),
  name: z.string().nullable(),
  employerName: z.string().nullable(),
  countryCode: z.string().nullable(),
  enrichState: z.enum(enrichStates),
});
export type ReportPerson = z.infer<typeof reportPersonSchema>;

/** The states of the starred lists of the audience (« Couverture des listes d'étoiles »). */
export const coverageSchema = z.object({
  complete: count,
  capped: count,
  hidden: count,
  pending: count,
});
export type Coverage = z.infer<typeof coverageSchema>;

/**
 * `GET /api/reports/dashboard`. provisional decision of 2026-11-23: the
 * cards « Répartition : <fait> » are not embedded; the console reads each
 * one by `GET /api/reports/fact` (without `repo`) in the order of `cards`.
 */
export const dashboardViewSchema = z.object({
  computedAt: datetime,
  /** Unfiltered project flag (#129): distinguishes Day 1 from a filtered subset with 0 enriched people. */
  projectHasEnriched: z.boolean(),
  /** The highlighted reports kept (fiche 18, #111), in their order. */
  highlighted: z.array(highlightedReportSchema),
  /** Every card in the order of display: `highlighted`, then the others (`dashboardCards`). */
  cards: z.array(highlightedReportSchema),
  scope: z.object({
    own: z.array(reportRepoSchema),
    compare: z.array(reportRepoSchema),
    lastSyncAt: datetime.nullable(),
  }),
  kpis: z.object({
    /** In the audience (an active star on an "own" repository), not gone, suspects included. */
    stargazers: count,
    suspects: count,
    /** The audience: suspects excluded (model §2.4). */
    audience: count,
    /** People of the audience whose first star is less than 30 days old. */
    new30Days: count,
    /** The partition of the audience by `enrich_state` (fiche 18, #96). */
    enriched: count,
    pending: count,
    toReview: count,
    skipped: count,
    error: count,
    /** People of the audience with an identified employer, and the distinct employers. */
    withEmployer: count,
    companies: count,
    /**
     * (v16, fiche 18) Distinct `people.company_key`, not null, of the audience: the companies declared on GitHub,
     * without the enrichment. Shown as « Entreprises déclarées » while `!projectHasEnriched`, then `withEmployer` instead.
     */
    declaredCompanies: count,
  }),
  curve: starCurveSchema.nullable(),
  /** The card « Profils visés », fixed under the KPI (#107). */
  profiles: profileCountsViewSchema,
  countries: z.object({ located: count, top: z.array(z.object({ code: z.string(), count })) }),
  /** Top companies (#129): `hasPage` is true when a row exists in `companies` (avoids 404 before `companies.recompute`). */
  companies: z.object({
    people: count,
    total: count,
    top: z.array(z.object({ key: z.string(), name: z.string(), count, hasPage: z.boolean() })),
  }),
  /** « Overlap avec les repos tiers »: the lists read and, per comparison repository, the people who starred it. */
  overlap: z.object({
    listsRead: count,
    repos: z.array(z.object({ repo: reportRepoSchema, count })),
  }),
  /** « Derniers stargazers »: the audience (suspects excluded), the most recent first star first. */
  recent: z.array(reportPersonSchema.extend({ starredAt: datetime, repos: z.array(z.string()) })),
  /** Cohorts integrated directly into the dashboard (last 4 quarters on `scope = 'own'`, #129). */
  cohorts: cohortsViewSchema,
});
export type DashboardView = z.infer<typeof dashboardViewSchema>;

// ---------------------------------------------------------------------------
// Curves and cohorts (pure)
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

function monthStart(at: Date, offset = 0): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + offset, 1));
}

/** The start of the quarter of `at`, moved by `offset` quarters (UTC). */
export function quarterStart(at: Date, offset = 0): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), Math.floor(at.getUTCMonth() / 3) * 3 + offset * 3, 1));
}

/**
 * The bounds of the buckets of a period ending at `now` (fiche 18): the
 * start of each bucket (UTC), then the end of the last one, just after
 * `now`. `12m`: 12 months; `90d`: 13 weeks, the last ending today; `30d`:
 * 30 days; `all`: the months since the month of `first` (the current one
 * without it).
 */
export function periodBounds(period: ReportPeriod, now: Date, first: Date | null): Date[] {
  const bounds: Date[] = [];
  const today = Math.floor(now.getTime() / DAY_MS) * DAY_MS;
  switch (period) {
    case '30d':
      for (let k = 29; k >= 0; k -= 1) bounds.push(new Date(today - k * DAY_MS));
      break;
    case '90d':
      for (let k = 12; k >= 0; k -= 1) bounds.push(new Date(today - (k * 7 + 6) * DAY_MS));
      break;
    case '12m':
      for (let k = 11; k >= 0; k -= 1) bounds.push(monthStart(now, -k));
      break;
    case 'all': {
      const start = first === null || first > now ? now : first;
      const months = (now.getUTCFullYear() - start.getUTCFullYear()) * 12 + now.getUTCMonth() - start.getUTCMonth();
      for (let k = months; k >= 0; k -= 1) bounds.push(monthStart(now, -k));
      break;
    }
  }
  bounds.push(new Date(now.getTime() + 1));
  return bounds;
}

/**
 * A cumulated curve from the counts of `width_bucket` over `bounds` (bucket
 * 0: before the period): the value at the start of the period, then at the
 * end of each bucket (the last one at `now`), multiplied by `scale` and
 * rounded (sample mode of the demo, 1 otherwise).
 */
export function cumulatedPoints(
  bounds: readonly Date[],
  counts: readonly number[],
  now: Date,
  scale: number,
): CurvePoint[] {
  const points: CurvePoint[] = [];
  let total = 0;
  for (let index = 0; index < bounds.length; index += 1) {
    total += counts[index] ?? 0;
    const at = index === bounds.length - 1 ? now : (bounds[index] ?? now);
    points.push({ at: at.toISOString(), value: Math.round(total * scale) });
  }
  return points;
}

/** The count of each bucket at its start (« Nouveaux stargazers par mois »), without the stars before the period. */
export function bucketPoints(bounds: readonly Date[], counts: readonly number[]): CurvePoint[] {
  const points: CurvePoint[] = [];
  for (let index = 1; index < bounds.length; index += 1) {
    const start = bounds[index - 1];
    if (start !== undefined) points.push({ at: start.toISOString(), value: counts[index] ?? 0 });
  }
  return points;
}

/**
 * The cohorts of a repository (fiche 18): the last 4 quarters (`12m`) or
 * every quarter since the first observed (`all`), each with its enriched
 * people; `byRole` with the published options of the fact `roles`
 * (`optionKeys`, null without such a fact): the 4 most frequent options
 * over the quarters shown (ties: the order of the options), then « Autres »
 * (every other value, `unknown` and removed values included). A person
 * counts in each of its values. Provisional decision of 2026-11-23: only
 * a published option can be one of the 4 values.
 */
export function cohortsView(
  quarters: readonly { quarter: Date; count: number }[],
  values: readonly { quarter: Date; key: string; count: number }[],
  options: { now: Date; period: RepoReportPeriod; optionKeys: readonly string[] | null },
): RepoAudienceView['cohorts'] {
  const last = quarterStart(options.now);
  let first = options.period === 'all' ? null : quarterStart(options.now, -3);
  if (first === null) {
    for (const row of quarters) if (first === null || row.quarter < first) first = row.quarter;
  }
  const starts: Date[] = [];
  if (first !== null) {
    for (let start = first; start <= last; start = quarterStart(start, 1)) starts.push(start);
  }
  const position = new Map(starts.map((start, index) => [start.getTime(), index]));
  const enriched = starts.map(() => 0);
  for (const row of quarters) {
    const at = position.get(row.quarter.getTime());
    if (at !== undefined) enriched[at] = (enriched[at] ?? 0) + row.count;
  }
  const view = {
    quarters: starts.map((start, index) => ({ start: start.toISOString(), enriched: enriched[index] ?? 0 })),
  };
  if (options.optionKeys === null) return { ...view, byRole: null };
  const shown = values.filter((row) => position.has(row.quarter.getTime()));
  const totals = new Map<string, number>();
  for (const row of shown) totals.set(row.key, (totals.get(row.key) ?? 0) + row.count);
  const order = new Map(options.optionKeys.map((key, index) => [key, index]));
  const top = options.optionKeys
    .filter((key) => (totals.get(key) ?? 0) > 0)
    .sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || (order.get(a) ?? 0) - (order.get(b) ?? 0))
    .slice(0, COHORT_ROLES);
  const byKey = new Map(top.map((key) => [key, starts.map(() => 0)]));
  const others = starts.map(() => 0);
  for (const row of shown) {
    const at = position.get(row.quarter.getTime()) ?? 0;
    const counts = byKey.get(row.key);
    if (counts === undefined) others[at] = (others[at] ?? 0) + row.count;
    else counts[at] = (counts[at] ?? 0) + row.count;
  }
  return { ...view, byRole: { roles: top.map((key) => ({ key, counts: byKey.get(key) ?? [] })), others } };
}

// ---------------------------------------------------------------------------
// Audience of a repository
// ---------------------------------------------------------------------------

/** `GET /api/projects/:slug/reports/repo?repo=&period=12m|all` (without `repo`: the project's own repository). */
export const repoAudienceQuerySchema = z.strictObject({
  repo: id.optional(),
  period: z.enum(repoReportPeriods).default('12m'),
});
export type RepoAudienceQuery = z.infer<typeof repoAudienceQuerySchema>;

/**
 * A row of « ce qui distingue »: a value of the fact `roles` (option key;
 * the console writes its label) and the enriched people of each group that
 * carry it (a person counts in each of its values). provisional decision of
 * 2026-11-23: the published options only, the removed and unknown values
 * are left out of the rows.
 */
export const distinguishRowSchema = z.object({ key: z.string(), with: count, without: count });
export type DistinguishRow = z.infer<typeof distinguishRowSchema>;

export const repoAudienceViewSchema = z.object({
  computedAt: datetime,
  repo: reportRepoSchema.extend({ description: z.string().nullable() }),
  /** The public star count: `stargazer_count_api` for an "own" repository, `github_repos.stargazer_count` otherwise. */
  publicStars: count.nullable(),
  /** The people of the audience of the repository (suspects excluded), and its enriched people (`done`). */
  audience: count,
  enriched: count,
  /** "Own": active stars of the people in the audience, suspects included. */
  stargazers: count,
  suspects: count,
  new30Days: count,
  /** « Avec entreprise identifiée » (the console shows a percentage only; no « dont N décideurs » in v1). */
  withEmployer: count,
  /** Comparison: the audience whose list is read (`complete` or `capped`), the base of its shares. */
  listsRead: count,
  coverage: coverageSchema,
  /** Comparison: the share of its audience in yours is multiplied by `scale` (sample mode, 1 otherwise). */
  scale: z.number().positive(),
  /** Comparison: the people who starred it before the main "own" repository, among those who starred both. */
  starredBefore: z.object({ before: count, both: count, own: reportRepoSchema.nullable() }),
  /** New stargazers per month (the active stars of an "own" repository; the stars read of a comparison one). */
  months: z.array(curvePointSchema),
  /** Fewer than 30 people: the people instead of the charts. */
  people: z.array(reportPersonSchema).nullable(),
  /**
   * « Ceux qui starrent aussi X, comparés au reste » ("own" only): X has the
   * largest intersection with the repository; the index is hidden when a
   * group has fewer than 30. Null without a comparison repository, or
   * without a fact `roles` (`rolesFactOf`).
   */
  distinguish: z
    .object({
      compare: reportRepoSchema,
      withBase: count,
      withoutBase: count,
      rows: z.array(distinguishRowSchema),
    })
    .nullable(),
  /**
   * Cohorts: the last 4 quarters of the first star on this repository (all
   * of them for `all`), the enriched people of each; `byRole` = the 4 most
   * frequent values of the fact `roles`, then « Autres » (removed and
   * unknown values included), a person counting in each of its values; null
   * without a fact `roles`.
   */
  cohorts: cohortsViewSchema,
  /** The dominant language of the public repositories (known from the sync, no enrichment needed). */
  languages: z.object({ base: count, top: z.array(z.object({ language: z.string(), count })) }),
});
export type RepoAudienceView = z.infer<typeof repoAudienceViewSchema>;

// ---------------------------------------------------------------------------
// Overlap and top of the repositories
// ---------------------------------------------------------------------------

/**
 * `GET /api/projects/:slug/reports/overlap?repos=<ids>&selected=<id|all>` (v17,
 * fiche 18): the pivot is always the project's own repository (not a parameter);
 * `repos` lists 0 to 11 comparison repositories (12 repositories total with the
 * pivot); `selected` optional, among the chosen comparison repositories or `'all'`.
 * A repository listed twice is refused (`validation`).
 */
export const overlapQuerySchema = z
  .strictObject({
    repos: z
      .string()
      .max(200)
      .transform((value) => (value === '' ? [] : value.split(',').map((part) => Number(part))))
      .pipe(
        z
          .array(z.number().int().positive().max(2_147_483_647))
          .max(OVERLAP_REPOS_MAX - 1)
          .refine((ids) => new Set(ids).size === ids.length, 'each repository at most once'),
      )
      .default([]),
    selected: z.union([z.literal('all'), id]).optional(),
  })
  .refine(
    (query) =>
      query.selected === undefined ||
      (query.selected === 'all' ? query.repos.length > 0 : query.repos.includes(query.selected)),
    { message: 'a chosen comparison repository', path: ['selected'] },
  );
export type OverlapQuery = z.infer<typeof overlapQuerySchema>;

/** The order of the stars of an intersection (fiche 18: exclusive categories, « même semaine » first). */
export const starOrderKinds = [
  'other_first',
  'pivot_first',
  'same_week',
  'pivot_last',
  'pivot_middle',
  'pivot_same_week',
  'all_same_week',
] as const;
export type StarOrderKind = (typeof starOrderKinds)[number];

/**
 * The roles of a group of the overlap: the bars of the fact `roles` (same
 * rule as `factDistributionBars`). provisional decision of 2026-11-23: null
 * without a fact `roles`.
 */
const overlapRolesSchema = z.object({ base: count, bars: z.array(factBarSchema) }).nullable();

export const overlapViewSchema = z.object({
  computedAt: datetime,
  pivot: reportRepoSchema,
  repos: z.array(
    reportRepoSchema.extend({
      /** The public star count (comparison: the denominator of the share of its audience, suspects included). */
      publicStars: count.nullable(),
      /** Its people in the base of the overlap. */
      audience: count,
    }),
  ),
  coverage: coverageSchema,
  /**
   * The base of the overlap: the audience (suspects excluded); with a
   * comparison repository among those chosen, only the people whose list is
   * read (`complete` or `capped`), "own" × "own" cells included.
   */
  base: count,
  /** The base within the pivot repository. */
  pivotBase: count,
  scale: z.number().positive(),
  /** UpSet: the people of the base in exactly each combination (ids of the repositories), observed ones only. */
  upset: z.array(z.object({ repos: z.array(z.number().int()), count })),
  /** The pivot with each other repository, then all of them (3 or more chosen). */
  intersections: z.array(
    z.object({
      /** An id of `repos`, or `all`. */
      with: z.union([z.number().int(), z.literal('all')]),
      count,
      order: z.array(z.object({ kind: z.enum(starOrderKinds), other: z.number().int().nullable(), count })),
    }),
  ),
  /** Row × column: people of the row who also starred the column; comparison × comparison is not measurable (null). */
  matrix: z.array(
    z.object({ row: z.number().int(), cells: z.array(z.object({ col: z.number().int(), count: count.nullable() })) }),
  ),
  /** The selected intersection: its roles against the rest of the pivot, and its people. */
  selection: z
    .object({
      with: z.union([z.number().int(), z.literal('all')]),
      total: count,
      enriched: count,
      roles: overlapRolesSchema,
      rest: z.object({ total: count, enriched: count, roles: overlapRolesSchema }),
      people: z.array(
        reportPersonSchema.extend({
          /** The date of the star of each repository of the intersection (pivot first). */
          stars: z.array(z.object({ repo: z.number().int(), at: datetime })),
        }),
      ),
    })
    .nullable(),
});
export type OverlapView = z.infer<typeof overlapViewSchema>;

/** `GET /api/reports/top-repos`: from `audience_repo_counts` (at least 3 people), with its date. */
export const topReposViewSchema = z.object({
  /** The date of the last refresh of the view, null before the first. */
  computedAt: datetime.nullable(),
  listsRead: count,
  repos: z.array(
    z.object({
      githubId: z.number().int(),
      fullName: z.string(),
      topics: z.array(z.string()),
      count,
      /** The id of the followed comparison repository (« Comparé »), null otherwise. */
      followed: z.number().int().nullable(),
    }),
  ),
});
export type TopReposView = z.infer<typeof topReposViewSchema>;

// ---------------------------------------------------------------------------
// Geography
// ---------------------------------------------------------------------------

/**
 * `GET /api/projects/:slug/reports/geo?filter=<json>` (fiche 18, #128, #129):
 * the audience of the project's own repository, filtered by the global
 * dashboard filter. Strict object: legacy `repo` and `role` parameters are
 * rejected with `validation`.
 */
export const geoQuerySchema = z.strictObject({
  filter: dashboardFilterParamSchema.optional(),
});
export type GeoQuery = z.infer<typeof geoQuerySchema>;

export const geoViewSchema = z.object({
  computedAt: datetime,
  /** The audience of the filter (suspects excluded), and the people whose location gives a country. */
  base: count,
  located: count,
  countries: z.array(z.object({ code: z.string(), count, cities: z.array(z.object({ city: z.string(), count })) })),
});
export type GeoView = z.infer<typeof geoViewSchema>;

/**
 * The regions of the geography (maquette V1-Geo), by country code of the
 * normaliser of the location (fiche 12). A code of no region is left out of
 * the bar of the regions, never of the countries.
 */
export const geoRegions = ['europe', 'north_america', 'asia', 'latin_america', 'africa', 'oceania'] as const;
export type GeoRegion = (typeof geoRegions)[number];

const REGION_COUNTRIES: Readonly<Record<GeoRegion, readonly string[]>> = {
  europe: [
    'GB',
    'IE',
    'FR',
    'DE',
    'NL',
    'BE',
    'CH',
    'AT',
    'ES',
    'PT',
    'IT',
    'SE',
    'NO',
    'DK',
    'FI',
    'IS',
    'PL',
    'CZ',
    'SK',
    'HU',
    'RO',
    'BG',
    'GR',
    'HR',
    'RS',
    'SI',
    'EE',
    'LV',
    'LT',
    'UA',
    'BY',
    'RU',
    'LU',
    'CY',
    'MT',
  ],
  north_america: ['US', 'CA'],
  latin_america: ['MX', 'BR', 'AR', 'CL', 'CO', 'PE', 'UY', 'VE'],
  asia: [
    'TR',
    'IL',
    'AE',
    'SA',
    'IR',
    'PK',
    'BD',
    'LK',
    'NP',
    'IN',
    'CN',
    'HK',
    'TW',
    'JP',
    'KR',
    'SG',
    'MY',
    'ID',
    'VN',
    'TH',
    'PH',
  ],
  africa: ['EG', 'MA', 'TN', 'DZ', 'NG', 'KE', 'ZA', 'GH', 'ET'],
  oceania: ['AU', 'NZ'],
};

const regionByCountry = new Map<string, GeoRegion>(
  geoRegions.flatMap((region) => REGION_COUNTRIES[region].map((code) => [code, region] as const)),
);

/** The region of a country code, or null. */
export function regionOf(code: string): GeoRegion | null {
  return regionByCountry.get(code) ?? null;
}

// ---------------------------------------------------------------------------
// Banner of the alerts
// ---------------------------------------------------------------------------

/** `GET /api/alerts` (fiche 18): the unresolved alerts, shown as a banner to every member. */
export const alertBannerViewSchema = z.object({
  alerts: z.array(
    z.object({
      kind: z.enum(alertKinds),
      key: z.string(),
      detail: z.record(z.string(), z.json()),
      firstAt: datetime,
      lastAt: datetime,
    }),
  ),
});
export type AlertBannerView = z.infer<typeof alertBannerViewSchema>;
