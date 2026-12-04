import { z } from 'zod';
import { configBounds, type FactType, factTypes, type StoredFact } from './config.js';
import { type ProfileLevel, profileLevelRank, profileLevels } from './enrichment.js';
import { CONFIG_KEY_PATTERN } from './keys.js';
import { UNKNOWN_VALUE, valueNorm } from './norm.js';
import { profileSlices } from './people.js';
import { dashboardFilterParamSchema } from './reports.js';

/**
 * The screen Entreprises of the v16 (fiche 17, model §4.6, maquette
 * V1-Companies): the companies of the audience recomputed from
 * `person_facts` and `person_fact_values` (`companies`), their facts voted
 * by their people in `done` (`companies.facts`, #106), their scores by
 * target profile (`companies.profile_scores`, #107), their best stargazer
 * (computed at read time), and the filters `fact.<key>` of the list. No
 * size, industry nor company field of the v15: they are facts.
 */

export const COMPANIES_PAGE_SIZE = 50;
/** The stargazers of a company shown in its panel, then « et {n} autres » (fiche 17). */
export const COMPANY_PEOPLE_SHOWN = 10;
/** The values of a `multi` or `list` fact kept by the vote, each with its count (model §4.6). */
export const COMPANY_FACT_TOP_VALUES = 5;
/** A filter on a `text` or `list` fact offers its most frequent values (fiche 17). */
export const COMPANY_FACT_FILTER_VALUES = 20;
/** A card « par {fait} » shows this many values, then « {n} autres » (fiche 17). */
export const COMPANY_FACT_CARD_VALUES = 7;

const repoId = z.coerce.number().int().positive().max(2_147_483_647);
const count = z.number().int().min(0);
const datetime = z.iso.datetime({ offset: true });

// ---------------------------------------------------------------------------
// companies.facts and companies.profile_scores (stored JSON, model §4.6)
// ---------------------------------------------------------------------------

/**
 * A fact of `companies.facts` as the recomputation stores it (model §4.6):
 * `{type, value}` for `choice`, `bool` and `text` (`value`: the option key,
 * `'true'` or `'false'`, the `value_display` kept), `{type, values}` for
 * `multi` and `list` (5 at most, each with its people), with `voters` (people
 * in `done` of the company) and `known` (people with a known eligible value).
 * A fact without a known value is absent. (Review of step 6) A `text` and
 * each value of a `list` carry their `valueNorm` too (`norm`, the
 * `value_norm` voted): the filters `fact.<key>` match on it, by the GIN
 * index of `companies.facts`, never by reading every form in TypeScript.
 */
const votes = { voters: count, known: count };
const topValues = <T extends z.ZodType>(value: T) => z.array(value).min(1).max(COMPANY_FACT_TOP_VALUES);
export const storedCompanyFactSchema = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['choice', 'bool']), value: z.string(), ...votes }),
  z.object({ type: z.literal('text'), value: z.string(), norm: z.string(), ...votes }),
  z.object({ type: z.literal('multi'), values: topValues(z.object({ value: z.string(), count })), ...votes }),
  z.object({
    type: z.literal('list'),
    values: topValues(z.object({ value: z.string(), norm: z.string(), count })),
    ...votes,
  }),
]);
export type StoredCompanyFact = z.infer<typeof storedCompanyFactSchema>;

/** `companies.facts`: key of a `company` fact → its vote; the recomputation votes by key, whatever the configuration. */
export const storedCompanyFactsSchema = z.record(z.string(), storedCompanyFactSchema);
export type StoredCompanyFacts = z.infer<typeof storedCompanyFactsSchema>;

/** `effective_level_rank` (model §2.3): 3 high, 2 medium, 1 low, 0 unknown. */
const levelRank = z.number().int().min(0).max(3);

/**
 * `companies.profile_scores` (model §4.6, #107): `{profile_id: {best_rank,
 * high_count, medium_count}}`, on the active profiles, the people in `done`
 * and the up-to-date scores only; a profile without an up-to-date score in
 * the company is absent.
 */
export const storedProfileScoresSchema = z.record(
  z.string().regex(/^[1-9][0-9]{0,9}$/),
  z.object({ best_rank: levelRank, high_count: count, medium_count: count }),
);
export type StoredProfileScores = z.infer<typeof storedProfileScoresSchema>;

/** The level of an `effective_level_rank` (the inverse of `profileLevelRank`). */
export function levelOfRank(rank: number): ProfileLevel {
  return profileLevels.find((level) => profileLevelRank[level] === rank) ?? 'unknown';
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/**
 * An option of a `choice` or `multi` fact as the screens show it (model §6,
 * #86, #106): the label of the published configuration; an option it no
 * longer has (`removed`) keeps the label of the most recent version that has
 * it, otherwise its key, and is shown « {label} (retiré) ».
 */
export const valueLabelSchema = z.object({ key: z.string(), label: z.string(), removed: z.boolean() });
export type ValueLabel = z.infer<typeof valueLabelSchema>;

/** The facts of a configuration a label is looked up in. */
export interface LabelledConfig {
  facts: readonly { key: string; options?: readonly { key: string; label: string }[] | undefined }[];
}

function optionOf(config: LabelledConfig, factKey: string, optionKey: string): { label: string } | undefined {
  return config.facts.find((fact) => fact.key === factKey)?.options?.find((option) => option.key === optionKey);
}

/**
 * The label of an option (model §6, #86): the published configuration's; for
 * an option it does not have, the label of the most recent version that has
 * it, otherwise the key, marked removed. `published` is null before the
 * first publication; `older` are the other versions, the latest first.
 */
export function valueLabelOf(
  published: LabelledConfig | null,
  older: readonly LabelledConfig[],
  factKey: string,
  optionKey: string,
): ValueLabel {
  const current = published === null ? undefined : optionOf(published, factKey, optionKey);
  if (current !== undefined) return { key: optionKey, label: current.label, removed: false };
  for (const config of older) {
    const found = optionOf(config, factKey, optionKey);
    if (found !== undefined) return { key: optionKey, label: found.label, removed: true };
  }
  return { key: optionKey, label: optionKey, removed: true };
}

// ---------------------------------------------------------------------------
// Facts of a company (view)
// ---------------------------------------------------------------------------

const votesShape = votes;

/**
 * The vote of a `company` fact of the published configuration for a company
 * (fiche 17): `choice` an option, `multi` its options in the order of the
 * vote with their people, `bool` yes or no, `text` the value kept, `list` its
 * values in the order of the vote with their people; with `voters` and
 * `known` (« valeur la plus fréquente parmi {n} stargazers enrichis »).
 */
export const companyFactValueSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('choice'), value: valueLabelSchema, ...votesShape }),
  z.object({ type: z.literal('multi'), values: z.array(z.object({ value: valueLabelSchema, count })), ...votesShape }),
  z.object({ type: z.literal('bool'), value: z.boolean(), ...votesShape }),
  z.object({ type: z.literal('text'), value: z.string(), ...votesShape }),
  z.object({ type: z.literal('list'), values: z.array(z.object({ value: z.string(), count })), ...votesShape }),
]);
export type CompanyFactValue = z.infer<typeof companyFactValueSchema>;

/** One entry per `company` fact of the published configuration, in its order; `value` null when the fact is absent. */
export const companyFactEntrySchema = z.object({ key: z.string(), value: companyFactValueSchema.nullable() });
export type CompanyFactEntry = z.infer<typeof companyFactEntrySchema>;

type PublishedFact = Pick<StoredFact, 'key' | 'type' | 'scope'> & LabelledConfig['facts'][number];

function factValueOf(
  fact: PublishedFact,
  stored: StoredCompanyFact | undefined,
  published: LabelledConfig,
  older: readonly LabelledConfig[],
): CompanyFactValue | null {
  // The type of a key never changes (model §4.8): a stored type that differs is not shown.
  if (stored === undefined || stored.type !== fact.type) return null;
  const votes = { voters: stored.voters, known: stored.known };
  if ('value' in stored) {
    switch (stored.type) {
      case 'choice':
        return { type: 'choice', value: valueLabelOf(published, older, fact.key, stored.value), ...votes };
      case 'bool':
        if (stored.value !== 'true' && stored.value !== 'false') return null;
        return { type: 'bool', value: stored.value === 'true', ...votes };
      case 'text':
        return { type: 'text', value: stored.value, ...votes };
    }
  }
  if (stored.type === 'multi') {
    const values = stored.values.map((entry) => ({
      value: valueLabelOf(published, older, fact.key, entry.value),
      count: entry.count,
    }));
    return { type: 'multi', values, ...votes };
  }
  return { type: 'list', values: stored.values.map((entry) => ({ value: entry.value, count: entry.count })), ...votes };
}

/**
 * The facts of a company as the screen shows them (fiche 17, T17.16): the
 * `company` facts of the published configuration only, in its order; a key
 * of `companies.facts` absent from it is not shown; a removed option keeps
 * its last label, marked removed.
 */
export function companyFactEntries(
  published: { facts: readonly PublishedFact[] },
  older: readonly LabelledConfig[],
  stored: StoredCompanyFacts,
): CompanyFactEntry[] {
  return published.facts
    .filter((fact) => fact.scope === 'company')
    .map((fact) => ({
      key: fact.key,
      value: factValueOf(fact, Object.hasOwn(stored, fact.key) ? stored[fact.key] : undefined, published, older),
    }));
}

// ---------------------------------------------------------------------------
// Scores by profile and best stargazer (#107)
// ---------------------------------------------------------------------------

/** An active target profile as the screen orders them (`display_order`). */
export interface ActiveProfile {
  id: number;
  name: string;
  displayOrder: number;
}

function byDisplayOrder(a: ActiveProfile, b: ActiveProfile): number {
  return a.displayOrder - b.displayOrder || a.id - b.id;
}

/** The scores of a company for an active profile (panel): its best level, and its people at `high` and `medium`. */
export const companyProfileScoreSchema = z.object({
  profileId: z.number().int().positive(),
  name: z.string(),
  bestLevel: z.enum(profileLevels),
  highCount: count,
  mediumCount: count,
});
export type CompanyProfileScore = z.infer<typeof companyProfileScoreSchema>;

/** `companies.profile_scores` for the panel: the active profiles that have an entry, in `display_order`. */
export function companyProfileScores(
  stored: StoredProfileScores,
  active: readonly ActiveProfile[],
): CompanyProfileScore[] {
  return [...active].sort(byDisplayOrder).flatMap((profile) => {
    const key = String(profile.id);
    if (!Object.hasOwn(stored, key)) return [];
    const scores = stored[key];
    if (scores === undefined) return [];
    return [
      {
        profileId: profile.id,
        name: profile.name,
        bestLevel: levelOfRank(scores.best_rank),
        highCount: scores.high_count,
        mediumCount: scores.medium_count,
      },
    ];
  });
}

/** The profile and level a person is shown with: « {profil} : {niveau} » (`stale` set when filtered by profile, #150). */
export const shownProfileSchema = z.object({
  profileId: z.number().int().positive(),
  name: z.string(),
  level: z.enum(profileLevels),
  stale: z.boolean().optional(),
});
export type ShownProfile = z.infer<typeof shownProfileSchema>;

/**
 * The profile a best stargazer is shown with (fiche 17): among its
 * up-to-date scores on active profiles, the highest level, the first profile
 * in `display_order` at that level; null without such a score (the
 * fallback: shown without level nor profile).
 */
export function shownProfileOf(
  scores: readonly { profileId: number; level: ProfileLevel }[],
  active: readonly ActiveProfile[],
): ShownProfile | null {
  let best: ShownProfile | null = null;
  for (const profile of [...active].sort(byDisplayOrder)) {
    const score = scores.find((candidate) => candidate.profileId === profile.id);
    if (score === undefined) continue;
    if (best === null || profileLevelRank[score.level] > profileLevelRank[best.level]) {
      best = { profileId: profile.id, name: profile.name, level: score.level };
    }
  }
  return best;
}

/**
 * The best stargazer of a company in the audience shown (#95, #16 amended by
 * #107): « nom (sinon @login) · {profil} : {niveau} »; `profile` null in the
 * fallback (no active profile, or no up-to-date score in the company).
 */
export const bestStargazerSchema = z.object({
  personId: z.number().int(),
  login: z.string(),
  name: z.string().nullable(),
  profile: shownProfileSchema.nullable(),
});
export type BestStargazer = z.infer<typeof bestStargazerSchema>;

/**
 * A stargazer of the panel (no email): the people in `done` in the order of
 * the best stargazer, then the others. provisional decision of 2026-11-23:
 * a person carries its state `done` and, when done, its shown profile (same
 * rule as the best stargazer); no role (fiche 17: no grouping by role).
 */
export const companyPersonSchema = bestStargazerSchema.extend({
  done: z.boolean(),
  /** The followed repositories (ids of `repos`) the person starred: active stars ("own"), starred list (comparison). */
  repos: z.array(z.number().int()),
});
export type CompanyPerson = z.infer<typeof companyPersonSchema>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

const FACT_PREFIX = 'fact.';

/**
 * A text of the query that reaches PostgreSQL: never U+0000 nor a lone
 * UTF-16 surrogate, which it refuses (`22021`), the same rule as the texts
 * of the configuration (second review of step 6).
 */
const queryText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((text) => !text.includes('\u0000') && text.isWellFormed(), 'no U+0000 nor lone surrogate');

const strictPositiveInt32 = z.union([
  z.number().int().positive().max(2_147_483_647),
  z
    .string()
    .regex(/^[1-9][0-9]{0,9}$/, 'a positive integer')
    .transform(Number)
    .pipe(z.number().int().positive().max(2_147_483_647)),
]);

/** Named validation check for `GET /api/projects/:slug/companies?profile=` when archived, missing, or another project (#150). */
export const COMPANY_PROFILE_NOT_ACTIVE = 'profile_not_active';

/**
 * `GET /api/companies?q=&repo=&fact.<key>=<value>&profile=&profile_slice=&people_filter=&min=1|2&page=`:
 * `q` searches the name or the domain (case ignored); `repo` limits the audience
 * to one followed repository; `fact.<key>` filters by a `company` fact of the
 * published configuration (`resolveCompanyFactFilters`); `profile` / `profile_slice`
 * and `people_filter` filter and sort by an active target profile and person filter (#150);
 * `min` is the least number of stargazers (or matching stargazers when `profile` is set).
 */
export const companiesQuerySchema = z.preprocess(
  (raw) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const facts: Array<[string, unknown]> = [];
    const rest = new Map<string, unknown>();
    for (const [name, value] of Object.entries(raw)) {
      if (name.startsWith(FACT_PREFIX)) facts.push([name.slice(FACT_PREFIX.length), value]);
      else rest.set(name, value);
    }
    return { ...Object.fromEntries(rest), facts };
  },
  z
    .strictObject({
      q: queryText(200).optional(),
      repo: repoId.optional(),
      profile: strictPositiveInt32.optional(),
      profile_slice: z.enum(profileSlices).optional(),
      people_filter: dashboardFilterParamSchema.optional(),
      facts: z
        // The pattern of the keys of facts (model §4.8); a repeated parameter (an array) is refused.
        .array(z.tuple([z.string().regex(CONFIG_KEY_PATTERN), queryText(200).min(1)]))
        .max(configBounds.factsMax)
        .transform((entries) => entries.map(([key, value]) => ({ key, value }))),
      min: z.coerce.number().int().min(1).max(2).default(1),
      page: z.coerce.number().int().min(1).max(10_000).default(1),
      page_size: z.coerce.number().int().min(1).max(COMPANIES_PAGE_SIZE).optional(),
    })
    .refine((query) => query.profile_slice === undefined || query.profile !== undefined, {
      message: 'profile_slice requires profile',
      path: ['profile_slice'],
    }),
);
export type CompaniesQuery = z.infer<typeof companiesQuerySchema>;

/** `GET /api/companies/{key}?repo=`: the panel of a company, for the audience shown. */
export const companyDetailQuerySchema = z.strictObject({ repo: repoId.optional() });
export type CompanyDetailQuery = z.infer<typeof companyDetailQuerySchema>;

/**
 * A filter `fact.<key>` checked against the published configuration:
 * `unknown` = the fact absent from `companies.facts`; otherwise the value a
 * company's kept value equals (`choice`, `bool`, `text`) or is among
 * (`multi`, `list`): the option key, `'true'` / `'false'`, or the
 * `valueNorm` of the text.
 */
export type CompanyFactFilter =
  | { key: string; type: FactType; match: 'unknown' }
  | { key: string; type: FactType; match: 'value'; value: string };

/**
 * The named checks of a refused filter (`validation`, fiche 17).
 * provisional decision of 2026-11-23: these names; the fiche gives the
 * cases, not the names.
 */
export const companyFactFilterChecks = [
  'fact_not_published',
  'fact_not_company',
  'option_not_published',
  'bool_invalid',
  'value_empty',
] as const;
export type CompanyFactFilterCheck = (typeof companyFactFilterChecks)[number];

export type CompanyFactFiltersResult =
  | { ok: true; filters: CompanyFactFilter[] }
  | { ok: false; key: string; check: CompanyFactFilterCheck };

/**
 * The filters `fact.<key>` of the query against the published facts (fiche
 * 17): a key absent from the published configuration or of scope `person`,
 * an option absent from it, a yes / no value other than `true` / `false`
 * → refused; `unknown` filters by the absence of the fact. A text whose
 * `valueNorm` is `unknown` is that filter too (model §4.4: `unknown` is
 * never a text value).
 */
export function resolveCompanyFactFilters(
  filters: readonly { key: string; value: string }[],
  published: readonly Pick<StoredFact, 'key' | 'type' | 'scope' | 'options'>[],
): CompanyFactFiltersResult {
  const resolved: CompanyFactFilter[] = [];
  for (const { key, value } of filters) {
    const fact = published.find((candidate) => candidate.key === key);
    if (fact === undefined) return { ok: false, key, check: 'fact_not_published' };
    if (fact.scope !== 'company') return { ok: false, key, check: 'fact_not_company' };
    const base = { key, type: fact.type };
    if (value === UNKNOWN_VALUE) {
      resolved.push({ ...base, match: 'unknown' });
      continue;
    }
    switch (fact.type) {
      case 'choice':
      case 'multi':
        if (!(fact.options ?? []).some((option) => option.key === value)) {
          return { ok: false, key, check: 'option_not_published' };
        }
        resolved.push({ ...base, match: 'value', value });
        break;
      case 'bool':
        if (value !== 'true' && value !== 'false') return { ok: false, key, check: 'bool_invalid' };
        resolved.push({ ...base, match: 'value', value });
        break;
      case 'text':
      case 'list': {
        const norm = valueNorm(value);
        if (norm === '') return { ok: false, key, check: 'value_empty' };
        resolved.push(
          norm === UNKNOWN_VALUE ? { ...base, match: 'unknown' } : { ...base, match: 'value', value: norm },
        );
        break;
      }
    }
  }
  return { ok: true, filters: resolved };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const companyBaseShape = {
  key: z.string(),
  name: z.string(),
  domain: z.string().nullable(),
  /** Distinct ISO 3166-1 alpha-2 country codes of its stargazers in the audience shown, most frequent first. */
  countries: z.array(z.string()).default([]),
  /** One entry per `company` fact of the published configuration, in its order. */
  facts: z.array(companyFactEntrySchema),
  /** The stargazers of the company in the audience shown, counted live on `person_facts`. */
  stargazers: count,
  /** The followed repositories its stargazers starred (ids of `repos`). */
  repos: z.array(z.number().int()),
};

export const companyProfileCountsSchema = z.object({
  high: count,
  medium: count,
  matching: count,
});
export type CompanyProfileCounts = z.infer<typeof companyProfileCountsSchema>;

export const companyItemSchema = z.object({
  ...companyBaseShape,
  /** The best stargazer of the audience shown (or of the filtered profile group when `profile` is set). */
  best: bestStargazerSchema.nullable(),
  /** Present only when `GET /companies` is filtered by `profile` (#150). */
  profileCounts: companyProfileCountsSchema.optional(),
});
export type CompanyItem = z.infer<typeof companyItemSchema>;

/** `GET /api/companies`: sorted by stargazers of the audience shown, then by name; pages of 50. */
export const companyListViewSchema = z.object({
  items: z.array(companyItemSchema),
  total: count,
  page: z.number().int().min(1),
  pageSize: z.number().int(),
  pages: count,
});
export type CompanyListView = z.infer<typeof companyListViewSchema>;

/** `GET /api/companies/{key}?repo=`: the panel. */
export const companyDetailViewSchema = z.object({
  ...companyBaseShape,
  /** Its stargazers in `done`: those whose values voted (« parmi {n} stargazers enrichis »). */
  enrichedCount: count,
  /** `companies.computed_at` (« au {date} »). */
  computedAt: datetime,
  /** The scores of the active profiles (`companyProfileScores`). */
  profileScores: z.array(companyProfileScoreSchema),
  /** The first stargazers of the audience shown (at most COMPANY_PEOPLE_SHOWN), then « et {n} autres ». */
  people: z.array(companyPersonSchema),
});
export type CompanyDetailView = z.infer<typeof companyDetailViewSchema>;

/**
 * The filter of a `company` fact (fiche 17): `choice`, `multi`: the options
 * of the published configuration; `bool`: none (yes, no); `text`, `list`:
 * the 20 most frequent values of the companies (`value` = a raw form, the
 * one the most companies keep, reusable as it is as `fact.<key>`: its
 * `valueNorm` is the norm counted, precision 119).
 */
export const companyFactFilterViewSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(factTypes),
  values: z.array(z.object({ value: z.string(), label: z.string() })),
});
export type CompanyFactFilterView = z.infer<typeof companyFactFilterViewSchema>;

/**
 * A card « par {fait} » (fiche 17): every company, without the filters of
 * the screen, by value of a `choice` fact; a removed option is a bar
 * « {label} (retiré) » sorted with the others. `known`: the companies whose
 * fact is known (« connu pour n sur N »). provisional decision of
 * 2026-11-23: every bar is returned, the most companies first, then the
 * binary order of the key; the console shows COMPANY_FACT_CARD_VALUES of
 * them, then « {n} autres ».
 */
export const companyFactCardSchema = z.object({
  key: z.string(),
  label: z.string(),
  known: count,
  bars: z.array(z.object({ value: valueLabelSchema, count })),
});
export type CompanyFactCard = z.infer<typeof companyFactCardSchema>;

/** `GET /api/companies/summary`: the header, the filters and the cards of the screen. */
export const companiesSummaryViewSchema = z.object({
  /** Every company, and `Σ person_count`. */
  companies: count,
  people: count,
  /** The date of the last recomputation, null without a company. */
  computedAt: datetime.nullable(),
  /** One filter per `company` fact of the published configuration, in its order. */
  filters: z.array(companyFactFilterViewSchema),
  /** One card per `company` fact of type `choice`, in the order of the configuration. */
  cards: z.array(companyFactCardSchema),
});
export type CompaniesSummaryView = z.infer<typeof companiesSummaryViewSchema>;
