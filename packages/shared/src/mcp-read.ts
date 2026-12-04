import { z } from 'zod';
import type { FactType } from './config.js';
import { profileLevels } from './enrichment.js';
import { publicFactValue, readFact, type StoredFactValueRow } from './facts.js';
import { configKeySchema } from './keys.js';
import { isPgText, UNKNOWN_VALUE } from './norm.js';

/**
 * The tools of the scope `read` (model §4.1, fiche 19, #96, #98, #106,
 * #107): `search_people` and `get_audience_stats`. No email in any input or
 * output (#69): `search_people` never searches by email and returns no
 * email field; it returns neither the `company` facts (fiche 04 threat 19)
 * nor the labels, the notes, the orgs or the dossier, and reads the
 * audience only. Outputs follow the rule of every output schema of /mcp (no
 * passthrough, no record of free values, no unknown), then go through the
 * email filter.
 */

/** At most this many people per call; 20 by default. */
export const SEARCH_PEOPLE_MAX = 50;
export const SEARCH_PEOPLE_DEFAULT = 20;
/** A search (`query`), as long as the search of the list. */
export const SEARCH_QUERY_MAX = 200;

/**
 * The cursor of `search_people` (fiche 19): base64url of `{ t: ISO-8601,
 * id: int32 > 0 }`, the key `(first_starred_at DESC, person_id DESC)` of
 * the last person given.
 */
export const searchCursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, 'a cursor given by search_people');

const cursorContentSchema = z.strictObject({
  t: z.iso.datetime(),
  id: z.number().int().positive().max(2_147_483_647),
});
export type SearchCursor = z.infer<typeof cursorContentSchema>;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

/** The cursor after a person (`next_cursor`). */
export function encodeSearchCursor(cursor: SearchCursor): string {
  return base64url(new TextEncoder().encode(JSON.stringify(cursor)));
}

/** The key a cursor carries, or null when it is not a cursor of `search_people` (`validation`). */
export function decodeSearchCursor(text: string): SearchCursor | null {
  if (!searchCursorSchema.safeParse(text).success) return null;
  try {
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    const json = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    const parsed = cursorContentSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Whether a query names an email (fiche 19, #93): `@`, `＠`, `﹫` or `%40`
 * whatever its case; such a query searches nothing and gives no result.
 */
export function queryNamesEmail(query: string): boolean {
  return /[@＠﹫]|%40/i.test(query);
}

/** An object indexed by keys: a key `__proto__` is refused (zod would drop it silently). */
function keyedRecord<K extends z.ZodType<string>, V extends z.ZodType>(key: K, value: V) {
  return z
    .unknown()
    .refine((raw) => typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, '__proto__'), 'reserved key')
    .pipe(z.record(key, value));
}

const profileIdKey = z.string().regex(/^[1-9][0-9]{0,9}$/, 'a profile id');

/** A criterion on one fact (fiche 19): at least one of `values`, `unknown`, `not_searched`. */
export const searchFactFilterSchema = z
  .strictObject({
    values: z
      .array(z.string().min(1).max(120).refine(isPgText, 'no U+0000 nor lone surrogate'))
      .min(1)
      .max(50)
      .refine((values) => new Set(values).size === values.length, 'each value at most once')
      .optional(),
    unknown: z.boolean().optional(),
    not_searched: z.boolean().optional(),
  })
  .refine(
    (filter) => filter.values !== undefined || filter.unknown === true || filter.not_searched === true,
    'at least one criterion',
  );

const countrySchema = z.union([z.string().regex(/^[A-Z]{2}$/), z.literal(UNKNOWN_VALUE)]);

/**
 * `search_people(query?, filter?, limit?, cursor?)` (fiche 19): the keys of
 * `filter.facts` and `filter.profiles` are checked against the published
 * configuration and the active profiles by `searchFilterIssues`.
 */
export const searchPeopleInputSchema = z.strictObject({
  query: z.string().min(1).max(SEARCH_QUERY_MAX).refine(isPgText, 'no U+0000 nor lone surrogate').optional(),
  filter: z
    .strictObject({
      facts: keyedRecord(configKeySchema, searchFactFilterSchema)
        .refine((facts) => Object.keys(facts).length <= 30, 'at most 30 facts')
        .optional(),
      profiles: keyedRecord(profileIdKey, z.enum(['high', 'medium', 'low']))
        .refine((profiles) => Object.keys(profiles).length <= 5, 'at most 5 profiles')
        .optional(),
      country: countrySchema.optional(),
      recent_alternative_star: z.boolean().optional(),
    })
    .optional(),
  limit: z.number().int().min(1).max(SEARCH_PEOPLE_MAX).default(SEARCH_PEOPLE_DEFAULT),
  cursor: searchCursorSchema.optional(),
});
export type SearchPeopleInput = z.infer<typeof searchPeopleInputSchema>;

/** What a filter of `search_people` is checked against: the published facts and the active profiles. */
export interface SearchFilterContext {
  facts: readonly { key: string; type: string; scope: string; options?: readonly { key: string }[] | undefined }[];
  activeProfileIds: readonly number[];
}

/**
 * The refusals `validation` of a filter of `search_people` (fiche 19): a
 * fact key unknown or of a `company` fact (a filter must not reveal what the
 * output hides, fiche 04 threat 19); a value that does not go with its
 * type (`bool` `true` / `false`, an option key of a `choice` or a `multi`,
 * any text for a `list`, none for a `text`); a profile unknown or archived.
 * A path never names the key or the id sent (model §4.9): its segment is `*`.
 */
export function searchFilterIssues(
  filter: SearchPeopleInput['filter'],
  context: SearchFilterContext,
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const facts = new Map(context.facts.map((fact) => [fact.key, fact]));
  for (const [key, criterion] of Object.entries(filter?.facts ?? {})) {
    const fact = facts.get(key);
    if (fact === undefined) {
      issues.push({ path: 'filter.facts.*', message: 'not a fact of the published configuration' });
      continue;
    }
    if (fact.scope === 'company') {
      issues.push({ path: 'filter.facts.*', message: 'a company fact cannot be filtered here' });
      continue;
    }
    const allowed = allowedValues(fact);
    for (const value of criterion.values ?? []) {
      if (allowed !== null && !allowed.includes(value)) {
        issues.push({ path: 'filter.facts.*.values', message: 'not a value of this fact' });
        break;
      }
    }
  }
  const active = new Set(context.activeProfileIds.map(String));
  for (const id of Object.keys(filter?.profiles ?? {})) {
    if (!active.has(id)) issues.push({ path: 'filter.profiles.*', message: 'not an active profile' });
  }
  return issues;
}

/**
 * The values a criterion `values` takes for a fact (fiche 19): `true` /
 * `false` for a `bool`, the option keys of a `choice` or a `multi`, any text
 * for a `list` (null), none for a `text` (`contains` is not delivered).
 */
export function allowedValues(fact: {
  type: string;
  options?: readonly { key: string }[] | undefined;
}): string[] | null {
  switch (fact.type) {
    case 'bool':
      return ['true', 'false'];
    case 'choice':
    case 'multi':
      return (fact.options ?? []).map((option) => option.key);
    case 'list':
      return null;
    default:
      return [];
  }
}

/**
 * `FactPublic` (model §4.1): the state of a fact, and its value when it is
 * `known` (`bool` a boolean, `text` a text, `choice` an option key, `multi`
 * and `list` a list in the order of `position`); the state is never written
 * in the value.
 */
export const factPublicSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('known'), value: z.union([z.boolean(), z.string(), z.array(z.string())]) }),
  z.object({ state: z.literal('unknown') }),
  z.object({ state: z.literal('not_searched') }),
]);
export type FactPublic = z.infer<typeof factPublicSchema>;

/** The score of a person for an active profile (`PersonPublic.profiles`): effective level, and « à recalculer ». */
export const profileScorePublicSchema = z.object({ level: z.enum(profileLevels), stale: z.boolean() });

/**
 * `PersonPublic` (model §4.1, fiche 19): a person of `search_people`. Its
 * public GitHub profile, its country, its first star, its effective
 * employer, its `person` facts (one key per `person` fact of the published
 * configuration) and its scores (one key per active profile scored). No
 * email, no `company` fact, no label, no note, no orgs, no dossier.
 */
export const personPublicSchema = z.object({
  login: z.string(),
  name: z.string().nullable(),
  bio: z.string().nullable(),
  company: z.string().nullable(),
  location: z.string().nullable(),
  country_code: z.string().nullable(),
  first_starred_at: z.iso.datetime({ offset: true }),
  employer: z.object({ name: z.string(), domain: z.string().nullable() }).nullable(),
  facts: z.record(z.string(), factPublicSchema),
  profiles: z.record(z.string(), profileScorePublicSchema),
});
export type PersonPublic = z.infer<typeof personPublicSchema>;

export const searchPeopleOutputSchema = z.object({
  people: z.array(personPublicSchema),
  /** The people of the filter and the query, every page together. */
  total: z.number().int(),
  /** Null after the last person. */
  next_cursor: z.string().nullable(),
});
export type SearchPeopleOutput = z.infer<typeof searchPeopleOutputSchema>;

/** What an output of the list or of `search_people` is checked against (decision 22): the published configuration and the active profiles. */
export interface OutputContext {
  facts: readonly { key: string; scope: string }[];
  activeProfileIds: readonly number[];
}

/**
 * `facts` of an output, refused by the schema itself outside the `person`
 * facts of the published configuration (a `company` fact or a fact removed:
 * the whole answer is refused, an unexpected error, model §4.1); each key
 * required when `required`.
 */
export function personFactsSchemaFor<V extends z.ZodType>(context: OutputContext, value: V, required: boolean) {
  const keys = context.facts.filter((fact) => fact.scope === 'person').map((fact) => fact.key);
  return z.strictObject(Object.fromEntries(keys.map((key) => [key, required ? value : value.optional()])));
}

/** `profiles` of an output, refused by the schema itself outside the active profiles; each one optional (scored). */
export function activeProfilesSchemaFor<V extends z.ZodType>(context: OutputContext, value: V) {
  return z.strictObject(Object.fromEntries(context.activeProfileIds.map((id) => [String(id), value.optional()])));
}

/**
 * `PersonPublic` against the published configuration (model §4.1, decision
 * 22): the schema the service parses each answer with. One key per `person`
 * fact, none other; one key per active profile scored, none other.
 */
export function personPublicSchemaFor(context: OutputContext) {
  return personPublicSchema.extend({
    facts: personFactsSchemaFor(context, factPublicSchema, true),
    profiles: activeProfilesSchemaFor(context, profileScorePublicSchema),
  });
}

/** `SearchPeopleOutput` against the published configuration (decision 22). */
export function searchPeopleOutputSchemaFor(context: OutputContext) {
  return searchPeopleOutputSchema.extend({ people: z.array(personPublicSchemaFor(context)) });
}

/** `get_audience_stats()`: the figures of the dashboard (fiche 18), computed now. */
export const getAudienceStatsInputSchema = z.strictObject({});

const count = z.number().int().nonnegative();

/**
 * The counts of an active profile (fiche 18, #107): the population is the
 * audience; `high` to `unknown` the scores up to date, `stale` the scores
 * « à recalculer », `unscored` the people without a score; the six add up
 * to the audience.
 */
export const profileCountsSchema = z.object({
  name: z.string(),
  high: count,
  medium: count,
  low: count,
  unknown: count,
  stale: count,
  unscored: count,
});
export type ProfileCounts = z.infer<typeof profileCountsSchema>;

export const getAudienceStatsOutputSchema = z.object({
  computed_at: z.iso.datetime({ offset: true }),
  /** In the audience (an active star on an "own" repository), not gone, suspects included. */
  stargazers: count,
  suspects: count,
  /** The audience: suspects excluded (model §2.4). */
  audience: count,
  /** People of the audience whose first star is less than 30 days old. */
  new_30_days: count,
  enriched: count,
  pending: count,
  to_review: count,
  skipped: count,
  error: count,
  /** People of the audience with an identified employer, and the distinct employers. */
  with_employer: count,
  companies: count,
  /** One key per active profile; empty without one. */
  profiles: z.record(z.string(), profileCountsSchema),
});
export type GetAudienceStatsOutput = z.infer<typeof getAudienceStatsOutputSchema>;

/** A person of the audience as `search_people` reads it, before `PersonPublic`. */
export interface PublicPersonInput {
  login: string;
  name: string | null;
  bio: string | null;
  company: string | null;
  location: string | null;
  country_code: string | null;
  first_starred_at: string;
  employer: { name: string; domain: string | null } | null;
  /** `person_facts.employer_key`. */
  employerKey: string | null;
  /** Its rows of `person_fact_values`, by fact key. */
  factValues: Readonly<Record<string, readonly StoredFactValueRow[]>>;
  /** Its scores by profile id: effective level and « à recalculer ». */
  profileScores: Readonly<Record<string, { level: (typeof profileLevels)[number]; stale: boolean }>>;
}

/** The published configuration and the active profiles `PersonPublic` is built against. */
export interface PublicPersonContext {
  facts: readonly { key: string; type: FactType; scope: string }[];
  activeProfileIds: readonly number[];
}

/**
 * `PersonPublic` of a person (model §4.1, fiche 19, fiche 04 threat 19):
 * one key per `person` fact of the published configuration, in its order
 * (a `company` fact or a fact removed never), its state read by `readFact`
 * and its value for `known` only; one key per active profile scored.
 */
export function buildPersonPublic(person: PublicPersonInput, context: PublicPersonContext): PersonPublic {
  const facts: Record<string, FactPublic> = {};
  for (const fact of context.facts) {
    if (fact.scope !== 'person') continue;
    const rows = Object.hasOwn(person.factValues, fact.key) ? (person.factValues[fact.key] ?? []) : [];
    const reading = readFact(rows, person.employerKey);
    facts[fact.key] =
      reading.state === 'known'
        ? { state: 'known', value: publicFactValue(fact.type, reading.values) }
        : { state: reading.state };
  }
  const profiles: PersonPublic['profiles'] = {};
  for (const id of context.activeProfileIds) {
    const key = String(id);
    const score = Object.hasOwn(person.profileScores, key) ? person.profileScores[key] : undefined;
    if (score !== undefined) profiles[key] = { level: score.level, stale: score.stale };
  }
  return {
    login: person.login,
    name: person.name,
    bio: person.bio,
    company: person.company,
    location: person.location,
    country_code: person.country_code,
    first_starred_at: person.first_starred_at,
    employer: person.employer === null ? null : { name: person.employer.name, domain: person.employer.domain },
    facts,
    profiles,
  };
}
