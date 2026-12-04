import { z } from 'zod';
import { SINGLE_LINE } from './config.js';
import { profileLevels } from './enrichment.js';
import { configKeySchema } from './keys.js';
import { enrichStates } from './lifecycle.js';
import { activeProfilesSchemaFor, allowedValues, type OutputContext, personFactsSchemaFor } from './mcp-read.js';
import { isPgText, UNKNOWN_VALUE, valueNorm } from './norm.js';
import { reviewFilters } from './review-queue.js';

/**
 * The list of the stargazers (fiche 19, model §6, §6 bis, v16 #106, #107,
 * #109): its filter (also the JSON of `saved_filters`, model §2.3), its
 * query, its sort, its page of people, the saved filters and the actions
 * in bulk.
 */

/** `LIMIT 50 OFFSET (page - 1) * 50` (model §6 bis, #75); optional `page_size` 10 | 25 | 50 (#150). */
export const PEOPLE_PAGE_SIZE = 50;
export const peoplePageSizes = [10, 25, 50] as const;
export type PeoplePageSize = (typeof peoplePageSizes)[number];
/** The export reads by the key, 5,000 rows per short query (model §7). */
export const EXPORT_PAGE_SIZE = 5000;
/** A search of the list (`q`), as long as the search of the screen Entreprises. */
export const SEARCH_MAX = 200;
/** At most this many facts and profiles in one filter (fiche 19). */
export const FILTER_FACTS_MAX = 30;
export const FILTER_PROFILES_MAX = 5;

const id = z.number().int().positive().max(2_147_483_647);

/** A text of a filter or a search that reaches PostgreSQL: no U+0000 nor lone surrogate (`isPgText`). */
const pgText = (min: number, max: number) =>
  z.string().min(min).max(max).refine(isPgText, 'no U+0000 nor lone surrogate');

/** A list of values of a filter: one at least, each at most once. */
function values<T extends z.ZodType<string>>(schema: T, max: number) {
  return z
    .array(schema)
    .min(1)
    .max(max)
    .refine((list) => new Set(list).size === list.length, 'each value at most once');
}

/**
 * A label of the team (`person_labels.label`, model §2.3): one line, from 1
 * to 40 characters once the spaces at both ends are removed.
 */
export const labelTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(SINGLE_LINE, 'one line, without control characters')
  .refine(isPgText, 'no U+0000 nor lone surrogate');

const country = z.union([z.string().regex(/^[A-Z]{2}$/), z.literal(UNKNOWN_VALUE)]);

export const repoFilterModes = ['any', 'all', 'none', 'exact'] as const;
export type RepoFilterMode = (typeof repoFilterModes)[number];
export const suspectFilters = ['exclude', 'only'] as const;
export type SuspectFilter = (typeof suspectFilters)[number];
/** The minimum level of a filter on a target profile (fiche 19): `high`, `medium` or better, `low` or better. */
export const profileFilterLevels = ['high', 'medium', 'low'] as const;

/** An object indexed by keys: a key `__proto__` is refused (zod would drop it silently). */
function keyedRecord<K extends z.ZodType<string>, V extends z.ZodType>(key: K, value: V) {
  return z
    .unknown()
    .refine((raw) => typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, '__proto__'), 'reserved key')
    .pipe(z.record(key, value));
}

/** Counts Unicode alphanumeric characters after `valueNorm` (same rule as `textSearch`, #98, #129). */
export function countAlphanumerics(text: string): number {
  return valueNorm(text).match(/[\p{L}\p{N}]/gu)?.length ?? 0;
}

/**
 * `FactFilter` (fiche 19, #106, #129): at least one criterion, combined with
 * OR for one fact. `values` (1 to 50 distinct texts): `'true'` / `'false'`
 * for a `bool`, option keys of a `choice` or a `multi` (at least one), a
 * value of a `list` (compared after `valueNorm`), refused on `text`; `range`
 * a slice of a `choice` `ordered`; `contains` (1 to 120 characters, ≥ 3
 * alphanumeric characters after `valueNorm`, `text` only); `known: true`
 * (all 5 types); `unknown: true`; `not_searched: true`.
 */
export const factFilterSchema = z
  .strictObject({
    values: values(pgText(1, 120), 50).optional(),
    range: z
      .strictObject({ from: pgText(1, 80).optional(), to: pgText(1, 80).optional() })
      .refine((range) => range.from !== undefined || range.to !== undefined, 'at least one bound')
      .optional(),
    contains: pgText(1, 120)
      .transform((s) => s.trim())
      .refine((s) => countAlphanumerics(s) >= 3, 'at least 3 alphanumeric characters')
      .optional(),
    known: z.literal(true).optional(),
    unknown: z.literal(true).optional(),
    not_searched: z.literal(true).optional(),
  })
  .refine(
    (filter) =>
      filter.values !== undefined ||
      filter.range !== undefined ||
      filter.contains !== undefined ||
      filter.known === true ||
      filter.unknown === true ||
      filter.not_searched === true,
    'at least one criterion',
  );
export type FactFilter = z.infer<typeof factFilterSchema>;

const profileIdKey = z.string().regex(/^[1-9][0-9]{0,9}$/, 'a profile id');

/** The slices of a dedicated target profile page (fiche 18, #150). */
export const profileSlices = ['high_medium', 'high', 'medium', 'stale', 'all'] as const;
export type ProfileSlice = (typeof profileSlices)[number];
export const profileSliceSchema = z.enum(profileSlices);

/**
 * A filter on a target profile (fiche 19, #107, #150):
 * - `min` (`high`, `medium`, `low`) or exact `levels` (`high`, `medium`, `low`, `unknown`), mutually exclusive;
 * - `fresh_only` (current profile version) or `stale_only` (older profile version), mutually exclusive;
 * - at least one of `min`, `levels`, or `stale_only: true`.
 */
export const profileFilterSchema = z
  .strictObject({
    min: z.enum(profileFilterLevels).optional(),
    levels: z
      .array(z.enum(profileLevels))
      .min(1)
      .max(profileLevels.length)
      .refine((list) => new Set(list).size === list.length, 'each level at most once')
      .optional(),
    fresh_only: z.boolean().optional(),
    stale_only: z.boolean().optional(),
  })
  .refine(
    (criterion) => criterion.min !== undefined || criterion.levels !== undefined || criterion.stale_only === true,
    'at least one profile criterion',
  )
  .refine(
    (criterion) => !(criterion.min !== undefined && criterion.levels !== undefined),
    'min and levels are mutually exclusive',
  )
  .refine(
    (criterion) => !(criterion.fresh_only === true && criterion.stale_only === true),
    'fresh_only and stale_only are mutually exclusive',
  );
export type ProfileFilter = z.infer<typeof profileFilterSchema>;

const levelOrder = new Map<string, number>(profileLevels.map((level, index) => [level, index]));

/** Canonical form of a profile filter criterion: `levels` sorted in fixed order, false booleans omitted (#150). */
export function canonicalProfileFilter(criterion: ProfileFilter): ProfileFilter {
  const out: ProfileFilter = {};
  if (criterion.min !== undefined) out.min = criterion.min;
  if (criterion.levels !== undefined) {
    out.levels = [...criterion.levels].sort((a, b) => (levelOrder.get(a) ?? 0) - (levelOrder.get(b) ?? 0));
  }
  if (criterion.fresh_only === true) out.fresh_only = true;
  if (criterion.stale_only === true) out.stale_only = true;
  return out;
}

/**
 * Canonical profile criterion of a slice on the profile page for reports and companies (#150):
 * `high_medium`, `high` and `medium` exclude stale scores (`fresh_only: true`) to match the counters;
 * `stale` targets stale scores only; `all` targets every scored person (stale included).
 */
export function profileSliceReportFilter(slice: ProfileSlice): ProfileFilter {
  switch (slice) {
    case 'high_medium':
      return { min: 'medium', fresh_only: true };
    case 'high':
      return { min: 'high', fresh_only: true };
    case 'medium':
      return { levels: ['medium'], fresh_only: true };
    case 'stale':
      return { stale_only: true };
    case 'all':
      return { levels: ['high', 'medium', 'low', 'unknown'] };
  }
}

/**
 * Canonical profile criterion of a slice on the profile page for the people shortlist and export (#150):
 * `all` omits the profile criterion so the full audience is listed sorted by the profile (unscored at the bottom).
 */
export function profileSliceListFilter(slice: ProfileSlice): ProfileFilter | undefined {
  return slice === 'all' ? undefined : profileSliceReportFilter(slice);
}

/**
 * `peopleFilterSchema` (fiche 19, v16): every part is optional, combined
 * with AND; by default, the audience without the suspects. The keys of the
 * facts and of the profiles are checked against the published configuration
 * and the active profiles by `peopleFilterIssues`. The v15 criteria
 * (`roles`, `tags`, `fits`, `seniorities`, `employments`, `employer_sizes`,
 * `industries`, `signals`, `company_fields`) are gone.
 */
export const peopleFilterSchema = z.strictObject({
  /**
   * The followed repositories (ids of `repos`): « Au moins un de », « Tous »,
   * « Aucun de », « Exactement cette combinaison ». A comparison repository
   * counts the lists read only (#96 (8)).
   */
  repos: z
    .strictObject({ mode: z.enum(repoFilterModes), ids: z.array(id).min(1).max(20) })
    .refine((repos) => new Set(repos.ids).size === repos.ids.length, 'each repository at most once')
    .optional(),
  /** Labels of the team: the people who carry one of them at least. */
  labels: values(labelTextSchema, 20).optional(),
  countries: values(country, 250).optional(),
  states: values(z.enum(enrichStates), enrichStates.length).optional(),
  /** `true`: `last_compare_starred_at >= now − 30 days`; `false`: null or older (model §4.6). */
  recent_alternative_star: z.boolean().optional(),
  facts: keyedRecord(configKeySchema, factFilterSchema)
    .refine((facts) => Object.keys(facts).length <= FILTER_FACTS_MAX, 'at most 30 facts')
    .optional(),
  profiles: keyedRecord(profileIdKey, profileFilterSchema)
    .refine((profiles) => Object.keys(profiles).length <= FILTER_PROFILES_MAX, 'at most 5 profiles')
    .optional(),
  /** « Suspects exclus » (the audience, by default) or « Suspects seulement ». */
  suspects: z.enum(suspectFilters).optional(),
});
export type PeopleFilter = z.infer<typeof peopleFilterSchema>;

/** The published configuration and the active profiles a filter is checked against. */
export interface PeopleFilterContext {
  facts: readonly {
    key: string;
    type: string;
    scope: string;
    ordered?: boolean | undefined;
    options?: readonly { key: string }[] | undefined;
    /**
     * The options of an older published version removed since (`choice`,
     * `multi`): a value of the filter of a request may name one (« (retirée) »);
     * a bound of a range never does.
     */
    removedOptions?: readonly { key: string }[] | undefined;
  }[];
  activeProfileIds: readonly number[];
}

/**
 * The refusals `validation` of a filter of the list (fiche 19): an unknown
 * fact, a criterion that does not go with the type (`values` of a `text`,
 * `range` outside a `choice` `ordered`, an unknown option key, a bound of a
 * range that is not an option), an unknown or archived profile.
 */
export function peopleFilterIssues(
  filter: PeopleFilter,
  context: PeopleFilterContext,
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const facts = new Map(context.facts.map((fact) => [fact.key, fact]));
  for (const [key, criterion] of Object.entries(filter.facts ?? {})) {
    const fact = facts.get(key);
    if (fact === undefined) {
      issues.push({ path: `facts.${key}`, message: 'not a fact of the published configuration' });
      continue;
    }
    const published = allowedValues(fact);
    const allowed =
      published === null ? null : [...published, ...(fact.removedOptions ?? []).map((option) => option.key)];
    if (
      criterion.values !== undefined &&
      allowed !== null &&
      criterion.values.some((value) => !allowed.includes(value))
    ) {
      issues.push({ path: `facts.${key}.values`, message: 'not a value of this fact' });
    }
    if (criterion.range !== undefined) {
      // The bounds: published options only, `from` not after `to`, so that `rangeKeys` is never empty.
      const options = (fact.options ?? []).map((option) => option.key);
      const { from, to } = criterion.range;
      if (fact.type !== 'choice' || fact.ordered !== true) {
        issues.push({ path: `facts.${key}.range`, message: 'only for an ordered choice' });
      } else if ([from, to].some((bound) => bound !== undefined && !options.includes(bound))) {
        issues.push({ path: `facts.${key}.range`, message: 'not an option of this fact' });
      } else if (from !== undefined && to !== undefined && options.indexOf(from) > options.indexOf(to)) {
        issues.push({ path: `facts.${key}.range`, message: 'from after to' });
      }
    }
    if (criterion.contains !== undefined) {
      if (fact.type !== 'text') {
        issues.push({ path: `facts.${key}.contains`, message: 'only for a text fact' });
      } else if (countAlphanumerics(criterion.contains) < 3) {
        issues.push({ path: `facts.${key}.contains`, message: 'at least 3 alphanumeric characters' });
      }
    }
  }
  const active = new Set(context.activeProfileIds.map(String));
  for (const profileId of Object.keys(filter.profiles ?? {})) {
    if (!active.has(profileId)) issues.push({ path: `profiles.${profileId}`, message: 'not an active profile' });
  }
  return issues;
}

/**
 * The option keys of a slice of an ordered `choice` (fiche 19): from `from`
 * to `to`, both included, in the order of the published configuration; the
 * api turns a `range` into a list of keys before the query.
 */
export function rangeKeys(options: readonly { key: string }[], range: { from?: string; to?: string }): string[] {
  const keys = options.map((option) => option.key);
  const start = range.from === undefined ? 0 : keys.indexOf(range.from);
  const end = range.to === undefined ? keys.length - 1 : keys.indexOf(range.to);
  return start < 0 || end < 0 ? [] : keys.slice(start, end + 1);
}

/**
 * The condition of a filter and a search once resolved against the
 * published configuration, the active profiles and the followed
 * repositories (fiche 19): what `packages/db/src/people/read.ts` reads. An
 * action in bulk on « tous les résultats » carries it in its job, fixed
 * when it is sent: a publication never stops it (fiche 03).
 */
const followedRepoSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('own'), repoId: z.number().int() }),
  z.strictObject({ kind: z.literal('compare'), githubRepoId: z.number().int().nullable() }),
]);
export type FollowedRepo = z.infer<typeof followedRepoSchema>;

export const peopleWhereSchema = z.strictObject({
  /**
   * The audience (suspects excluded, by default), or the suspects of the audience only; `anyone` for the queue
   * « À revoir » (`review`), which has no filter of audience (fiche 15).
   */
  population: z.enum(['audience', 'suspects', 'anyone']),
  /** The people of the queue « À revoir » of this filter of reasons: an enrichment `to_review` (fiche 15, T15.23). */
  review: z.enum(reviewFilters).optional(),
  repos: z
    .strictObject({
      mode: z.enum(repoFilterModes),
      chosen: z.array(followedRepoSchema),
      /** `exact` only: the other followed repositories (no star on them). */
      others: z.array(followedRepoSchema),
      /** The starred list read is required (a comparison repository, #96 (8)). */
      listRead: z.boolean(),
    })
    .optional(),
  /** Labels by their text (a text that holds an address removed is never one of them, review of step 8). */
  labels: z.array(z.string()).optional(),
  /** Labels by the identifier of their row `labels` (`LABEL_ID_PATTERN`). */
  labelIds: z.array(z.string()).optional(),
  /** ISO-2 codes, `unknown` for a person without a country. */
  countries: z.array(z.string()).optional(),
  states: z.array(z.enum(enrichStates)).optional(),
  /** `last_compare_starred_at >= since` (true), or null or older (false) (model §4.6). */
  recentAlternativeStar: z.strictObject({ value: z.boolean(), since: z.iso.datetime() }).optional(),
  /** The criteria on one fact, OR between them: values (option keys, `true`/`false`, `valueNorm`), known, contains (normalised by `valueNorm`), unknown, not searched. */
  facts: z
    .array(
      z.strictObject({
        fact: z.string(),
        scope: z.enum(['person', 'company']),
        values: z.array(z.string()),
        known: z.boolean().default(false),
        contains: z.string().nullable().default(null),
        unknown: z.boolean(),
        notSearched: z.boolean(),
      }),
    )
    .optional(),
  /**
   * A score filter on a target profile (#107, #150): `minRank` (3 high, 2 medium, 1 low) or exact `ranks` (0..3),
   * up to date only when `freshVersion`, stale only when `staleVersion`. `ranks` and `staleVersion` default to
   * `null` for backward compatibility with older serialized `people.bulk` jobs.
   */
  profiles: z
    .array(
      z.strictObject({
        profileId: z.number().int(),
        minRank: z
          .union([z.literal(1), z.literal(2), z.literal(3)])
          .nullable()
          .default(null),
        ranks: z
          .array(z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]))
          .nullable()
          .default(null),
        freshVersion: z.number().int().nullable(),
        staleVersion: z.number().int().nullable().default(null),
      }),
    )
    .optional(),
  search: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('none') }),
    z.strictObject({ kind: z.literal('email'), email: z.string() }),
    z.strictObject({ kind: z.literal('text'), words: z.array(z.string()), contains: z.string().nullable() }),
  ]),
  /** The second segment of the sort by a profile: no score for this profile. */
  unscoredFor: z.number().int().optional(),
});
export type PeopleWhere = z.infer<typeof peopleWhereSchema>;
export type PeopleSearch = PeopleWhere['search'];
export type FactCondition = NonNullable<PeopleWhere['facts']>[number];
export type ProfileCondition = NonNullable<PeopleWhere['profiles']>[number];
export type RepoCondition = NonNullable<PeopleWhere['repos']>;

/** `filter` of a query string: the JSON of a filter (`GET /api/people?filter=…`). */
const filterParam = z
  .string()
  .max(20_000)
  .transform((text, ctx) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'filter is not JSON' });
      return z.NEVER;
    }
  })
  .pipe(peopleFilterSchema);

/** The sort of the list (fiche 19, #107): the first star (by default), or the score of an active profile. */
export const PEOPLE_SORT_PATTERN = /^(first_star|profile:[1-9][0-9]{0,9})$/;
export const peopleSortSchema = z
  .string()
  .regex(PEOPLE_SORT_PATTERN, 'first_star or profile:<id>')
  .transform((sort) =>
    sort === 'first_star'
      ? ({ kind: 'first_star' } as const)
      : ({ kind: 'profile', profileId: Number(sort.slice('profile:'.length)) } as const),
  );
export type PeopleSort = z.output<typeof peopleSortSchema>;

/**
 * `GET /api/people?filter=&q=&sort=&page=` (model §6 bis): `page` an
 * integer ≥ 1, 1 by default, otherwise `validation`; `q` a search (with
 * `@`: the exact email, case ignored); an unknown parameter is refused.
 */
export const peopleListQuerySchema = z.strictObject({
  filter: filterParam.optional(),
  q: pgText(0, SEARCH_MAX).optional(),
  sort: peopleSortSchema.default({ kind: 'first_star' }),
  page: z
    .string()
    .regex(/^[0-9]{1,9}$/, 'an integer')
    .transform(Number)
    .pipe(z.number().int().min(1))
    .default(1),
  page_size: z
    .union([
      z.literal(10),
      z.literal(25),
      z.literal(50),
      z
        .string()
        .regex(/^(10|25|50)$/, '10, 25 or 50')
        .transform(Number)
        .pipe(z.union([z.literal(10), z.literal(25), z.literal(50)])),
    ])
    .optional(),
});
export type PeopleListQuery = z.infer<typeof peopleListQuerySchema>;

/**
 * `GET /api/export.csv?filter=&q=&sort=&emails=` (model §7): the list
 * shown, filters and sort applied; `emails=true` adds the column `Emails`.
 * Any other parameter (`lang` among them) is ignored (#87).
 */
export const exportQuerySchema = z.object({
  filter: filterParam.optional(),
  q: pgText(0, SEARCH_MAX).optional(),
  sort: peopleSortSchema.default({ kind: 'first_star' }),
  emails: z.enum(['true', 'false']).default('false'),
});
export type ExportQuery = z.infer<typeof exportQuerySchema>;

const datetime = z.iso.datetime({ offset: true });

/** A `person` fact of a person of the list (fiche 19): its state, its value for `known` only, and whether its option was removed. */
export const listFactSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('known'),
    value: z.union([z.boolean(), z.string(), z.array(z.string())]),
    /** An option removed from the published configuration (« (retiré) »). */
    removed: z.boolean().optional(),
  }),
  z.object({ state: z.literal('unknown') }),
  z.object({ state: z.literal('not_searched') }),
]);
export type ListFact = z.infer<typeof listFactSchema>;

/** Score of a person on an active target profile in the REST list (fiche 19, #150; never in MCP `PersonPublic`). */
export const personListProfileScoreSchema = z.object({
  level: z.enum(profileLevels),
  stale: z.boolean(),
  reason: z.string().nullable(),
  source: z.enum(['agent', 'override']),
});
export type PersonListProfileScore = z.infer<typeof personListProfileScoreSchema>;

/**
 * `PersonListItem` (fiche 19, v16, #150): what a member sees of a person in the
 * list, emails included (addresses not removed, in the order of display),
 * the `person` facts of the published configuration, the scores of the
 * active profiles scored (with effective `reason` and `source`); never `orgs` (#77) nor a `company` fact.
 */
export const personListItemSchema = z.object({
  personId: z.number().int(),
  githubId: z.number().int(),
  login: z.string(),
  name: z.string().nullable(),
  emails: z.array(z.string()),
  employerName: z.string().nullable(),
  countryCode: z.string().nullable(),
  /** The followed repositories (ids of `repos`) the person starred: active stars ("own"), list read (comparison). */
  repos: z.array(z.number().int()),
  followers: z.number().int(),
  enrichState: z.enum(enrichStates),
  suspect: z.boolean(),
  firstStarredAt: datetime,
  labels: z.array(z.string()),
  facts: z.record(z.string(), listFactSchema),
  profiles: z.record(z.string(), personListProfileScoreSchema),
});
export type PersonListItem = z.infer<typeof personListItemSchema>;

/** The answer of `GET /api/people` (model §6 bis): `pages` = 0 without a result. */
export const personListViewSchema = z.object({
  items: z.array(personListItemSchema),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
  pages: z.number().int(),
});
export type PersonListView = z.infer<typeof personListViewSchema>;

/**
 * `PersonListItem` against the published configuration (decision 22): the
 * schema itself refuses a `company` fact, a fact outside the published
 * configuration and a profile that is not active.
 */
export function personListItemSchemaFor(context: OutputContext) {
  return personListItemSchema.extend({
    facts: personFactsSchemaFor(context, listFactSchema, false),
    profiles: activeProfilesSchemaFor(context, personListProfileScoreSchema),
  });
}

/** The answer of `GET /api/people` against the published configuration (decision 22). */
export function personListViewSchemaFor(context: OutputContext) {
  return personListViewSchema.extend({ items: z.array(personListItemSchemaFor(context)) });
}

/**
 * `GET /api/people/labels`: the labels set on one person at least, in
 * binary order. `label` is shown (an address removed by an owner masked,
 * E21); `value` is what a filter `labels` takes to find its people: the
 * text of the label, or, for a masked label, the identifier of its row
 * `labels` (a UUID drawn when the label was first set, never derived from
 * its text, review of step 8).
 */
export const labelListViewSchema = z.object({ items: z.array(z.object({ label: z.string(), value: z.string() })) });
export type LabelListView = z.infer<typeof labelListViewSchema>;

/** The identifier of a label (`labels.id`): a value of a filter `labels` of this form names it by its row. */
export const LABEL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `POST /api/saved-filters` (« Enregistrer le segment »): a name and the filter shown. */
export const savedFilterInputSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(SINGLE_LINE, 'one line, without control characters')
    .refine(isPgText, 'no U+0000 nor lone surrogate'),
  filter: peopleFilterSchema,
});
export type SavedFilterInput = z.infer<typeof savedFilterInputSchema>;

/**
 * What makes a saved filter invalid now (fiche 19, #98, #106): a followed
 * repository, a fact, an option, a profile (archived or unknown) that no
 * longer exists, a JSON the filter schema no longer reads, or (E21, model
 * §6 bis) an address removed from a person written in its name or its
 * values (`removed_email`, key `''`: the address is never named).
 */
export const savedFilterProblemKinds = ['repo', 'fact', 'option', 'profile', 'unreadable', 'removed_email'] as const;
export type SavedFilterProblemKind = (typeof savedFilterProblemKinds)[number];
export const savedFilterProblemSchema = z.object({ kind: z.enum(savedFilterProblemKinds), key: z.string() });
export type SavedFilterProblem = z.infer<typeof savedFilterProblemSchema>;

/**
 * A saved filter as it is shown (fiche 19, model §6 bis): the shape of
 * `peopleFilterSchema` without its bounds of input, since a text masked
 * (`[email removed]`, E21) is not a value one would type.
 */
export const peopleFilterViewSchema = z.object({
  repos: z.object({ mode: z.enum(repoFilterModes), ids: z.array(z.number().int()) }).optional(),
  labels: z.array(z.string()).optional(),
  countries: z.array(z.string()).optional(),
  states: z.array(z.enum(enrichStates)).optional(),
  recent_alternative_star: z.boolean().optional(),
  facts: z
    .record(
      z.string(),
      z.object({
        values: z.array(z.string()).optional(),
        range: z.object({ from: z.string().optional(), to: z.string().optional() }).optional(),
        contains: z.string().optional(),
        known: z.literal(true).optional(),
        unknown: z.literal(true).optional(),
        not_searched: z.literal(true).optional(),
      }),
    )
    .optional(),
  profiles: z
    .record(
      z.string(),
      z.object({
        min: z.enum(profileFilterLevels).optional(),
        levels: z.array(z.enum(profileLevels)).optional(),
        fresh_only: z.boolean().optional(),
        stale_only: z.boolean().optional(),
      }),
    )
    .optional(),
  suspects: z.enum(suspectFilters).optional(),
});
export type PeopleFilterView = z.infer<typeof peopleFilterViewSchema>;

/** A saved filter of the list (« Segments »), with its count now and what makes it invalid (flagged, not refused). */
export const savedFilterViewSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  /** Null when its JSON no longer reads (`unreadable`); masked where it holds an address removed. */
  filter: peopleFilterViewSchema.nullable(),
  /** The people of the filter now; null when the filter cannot be applied. */
  count: z.number().int().nullable(),
  problems: z.array(savedFilterProblemSchema),
});
export type SavedFilterView = z.infer<typeof savedFilterViewSchema>;

/** Counts of the 3 built-in segments (v16: « Adéquation forte » removed, #107), in one query on `person_facts`. */
export const builtInSegmentCountsSchema = z.object({
  all: z.number().int().nonnegative(),
  toReview: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
});
export type BuiltInSegmentCounts = z.infer<typeof builtInSegmentCountsSchema>;
export const savedFilterListViewSchema = z.object({
  items: z.array(savedFilterViewSchema),
  builtinCounts: builtInSegmentCountsSchema,
});
export type SavedFilterListView = z.infer<typeof savedFilterListViewSchema>;

/**
 * The problems of a saved filter now (fiche 16: « signalé dans la liste,
 * pas rejeté »), in the order of the filter, each once: a followed
 * repository removed, a fact removed, an option removed (`<fact>.<option>`,
 * a bound of a range included), a profile archived or unknown. A criterion
 * that no longer goes with the type of its fact counts as the fact.
 */
export function savedFilterProblems(
  filter: PeopleFilter,
  context: PeopleFilterContext,
  repoIds?: ReadonlySet<number>,
): SavedFilterProblem[] {
  const problems: SavedFilterProblem[] = [];
  const seen = new Set<string>();
  const add = (kind: SavedFilterProblemKind, key: string) => {
    if (seen.has(`${kind}:${key}`)) return;
    seen.add(`${kind}:${key}`);
    problems.push({ kind, key });
  };
  if (repoIds !== undefined) {
    for (const repoId of filter.repos?.ids ?? []) if (!repoIds.has(repoId)) add('repo', String(repoId));
  }
  const facts = new Map(context.facts.map((fact) => [fact.key, fact]));
  for (const [key, criterion] of Object.entries(filter.facts ?? {})) {
    const fact = facts.get(key);
    if (fact === undefined) {
      add('fact', key);
      continue;
    }
    const allowed = allowedValues(fact);
    const isOption = fact.type === 'choice' || fact.type === 'multi';
    for (const value of criterion.values ?? []) {
      if (allowed === null || allowed.includes(value)) continue;
      if (isOption) add('option', `${key}.${value}`);
      else add('fact', key);
    }
    if (criterion.range !== undefined) {
      if (fact.type !== 'choice' || fact.ordered !== true) add('fact', key);
      else {
        for (const bound of [criterion.range.from, criterion.range.to]) {
          if (bound !== undefined && allowed !== null && !allowed.includes(bound)) add('option', `${key}.${bound}`);
        }
      }
    }
    if (criterion.contains !== undefined) {
      if (fact.type !== 'text' || countAlphanumerics(criterion.contains) < 3) add('fact', key);
    }
  }
  const active = new Set(context.activeProfileIds.map(String));
  for (const profileId of Object.keys(filter.profiles ?? {})) if (!active.has(profileId)) add('profile', profileId);
  return problems;
}

/**
 * The people an action in bulk aims at (fiche 19): those of a page (one
 * transaction, at most a page), or « tous les résultats » of a filter and
 * a search (PeopleModule creates the pass `bulk` and sends `people.bulk`).
 */
export const bulkTargetSchema = z.union([
  z.strictObject({
    person_ids: z
      .array(id)
      .min(1)
      .max(PEOPLE_PAGE_SIZE)
      .refine((ids) => new Set(ids).size === ids.length, 'each id at most once'),
  }),
  z.strictObject({
    all: z.literal(true),
    filter: peopleFilterSchema.default({}),
    q: pgText(0, SEARCH_MAX).optional(),
  }),
]);
export type BulkTarget = z.infer<typeof bulkTargetSchema>;

/** `POST /api/people/bulk/label` (« Ajouter une étiquette », every member). */
export const bulkLabelInputSchema = z.strictObject({ target: bulkTargetSchema, label: labelTextSchema });
export type BulkLabelInput = z.infer<typeof bulkLabelInputSchema>;
/** `POST /api/people/bulk/suspect` (owner): E16. */
export const bulkActionInputSchema = z.strictObject({ target: bulkTargetSchema });
export type BulkActionInput = z.infer<typeof bulkActionInputSchema>;

/**
 * « Relancer » and « Relancer tout » of the screen « À revoir » (fiche 15, T15.23): every case of the queue of a
 * filter of reasons, as `GET /api/review?filter=` counts them (without a filter of audience). Relaunch only.
 */
export const reviewBulkTargetSchema = z.strictObject({ review: z.enum(reviewFilters) });
export const bulkRelaunchTargetSchema = z.union([bulkTargetSchema, reviewBulkTargetSchema]);
export type BulkRelaunchTarget = z.infer<typeof bulkRelaunchTargetSchema>;
/** `POST /api/people/bulk/relaunch` (owner): E14, on a page, every result of the list or the queue « À revoir ». */
export const bulkRelaunchInputSchema = z.strictObject({ target: bulkRelaunchTargetSchema });
export type BulkRelaunchInput = z.infer<typeof bulkRelaunchInputSchema>;

/**
 * The answer of an action in bulk: on a page, done (`updated` people, 200);
 * on every result, the pass `bulk` (202), `expected` its slices of 1,000.
 */
export const bulkActionViewSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('page'), updated: z.number().int() }),
  z.object({ mode: z.literal('all'), runId: z.number().int(), expected: z.number().int() }),
]);
export type BulkActionView = z.infer<typeof bulkActionViewSchema>;

/** `GET /api/people/bulk/{runId}`: the progress of a pass `bulk` (« progression affichée »). */
export const bulkRunViewSchema = z.object({
  runId: z.number().int(),
  status: z.enum(['running', 'complete', 'incomplete', 'failed']),
  expected: z.number().int().nullable(),
  done: z.number().int(),
});
export type BulkRunView = z.infer<typeof bulkRunViewSchema>;
