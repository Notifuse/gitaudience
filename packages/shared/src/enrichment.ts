import { z } from 'zod';
import { jsonBytes, SINGLE_LINE, type StoredFact } from './config.js';
import {
  hasEmailAddress,
  isDossierUrl,
  isPgText,
  ONE_LINE_PATTERN,
  UNKNOWN_VALUE,
  urlNorm,
  valueNorm,
} from './norm.js';

/**
 * The payload of an enrichment and the dossier of the crawler (model §4.4,
 * #106 to #109). Two schemas for the payload (P18):
 * `buildPayloadSchema(config, profiles)`, strict, generated from the
 * published configuration and the target profiles of the snapshot of the
 * lock, for the writes; `storedPayloadSchema`, static, the same shape and
 * types without bounds, to read back an enrichment of any version. The
 * dossier has a strict schema for `save_dossier` and for the
 * `crawl_dossier` of the fallback (`crawlDossierSchema`, its checks against
 * the lock apart: `crawlDossierContextIssues`) and a static one to read it
 * back (`storedCrawlDossierSchema`).
 */

/** The level of a person for a target profile (model §4.4, #107), from the best. */
export const profileLevels = ['high', 'medium', 'low', 'unknown'] as const;
export type ProfileLevel = (typeof profileLevels)[number];

/** `person_profile_scores.effective_level_rank` (model §2.3): 3, 2, 1, 0. */
export const profileLevelRank: Readonly<Record<ProfileLevel, number>> = { high: 3, medium: 2, low: 1, unknown: 0 };

/** The confidence the evaluation agent gives to its payload. */
export const confidences = ['high', 'medium', 'low'] as const;
export type Confidence = (typeof confidences)[number];

/** A flag of the agent (model §4.4): free, on this pattern, without a comma (`agent_review`, model §2.3). */
export const FLAG_PATTERN = /^[a-z0-9_]{1,40}$/;
/**
 * The flags the consigne of the decider names (#145: `identity_uncertain` for
 * a possible namesake or a page naming someone else, `employer_unconfirmed`
 * for a declared employer that nothing confirms; #148: `company_account` for
 * the account of a company whose page names its founder, owner or director,
 * enriched as that person and always sent to review); any other flag of the
 * pattern is accepted.
 */
export const suggestedFlags = [
  'identity_uncertain',
  'employer_unconfirmed',
  'company_account',
  'sensitive_content',
  'non_factual',
] as const;

/** Bounds of the payload (model §4.4). */
export const payloadBounds = {
  employerNameMax: 120,
  domainMax: 253,
  textMax: 120,
  multiMax: 10,
  listMax: 5,
  listItemMax: 80,
  reasonMax: 200,
  summaryMax: 300,
  flagsMax: 5,
} as const;

/** Bounds of the dossier of the crawler (model §4.4, #108). */
export const dossierBounds = {
  /** The JSON of the dossier, in UTF-8 bytes. */
  bytesMax: 10 * 1024,
  pagesMax: 5,
  sourcesMax: 8,
  notesMax: 3000,
  emailsMax: 10,
  emailMax: 254,
  publicAccountsMax: 10,
  matchedOnMin: 2,
  matchedOnMax: 5,
  /** The web searches noted in the dossier (#145). */
  searchesMax: 3,
  /** A query, in UTF-16 code units after NFC (#145). */
  searchQueryMax: 160,
} as const;

/** `source_id` (model §4.4): `s` and the rank of the source in `sources[]`, 1 to 8. */
export const SOURCE_ID_PATTERN = /^s[1-8]$/;
export const sourceIdSchema = z
  .string()
  .regex(SOURCE_ID_PATTERN, 'the source_id of a source of the dossier (s1 to s8)');

/** The `source_id` of the source of rank `index` (from 0) in `sources[]`: deterministic. */
export function sourceIdAt(index: number): string {
  return `s${index + 1}`;
}

// ---------------------------------------------------------------------------
// Payload: the schema of the writes, generated.

/** A fact of a configuration as the payload reads it (a fact of `Config` or of `StoredConfig`). */
export type PayloadFact = Pick<StoredFact, 'key' | 'type' | 'scope' | 'description'> & {
  options?: readonly { key: string }[] | undefined;
};

/** A target profile of the snapshot of a lock (`locks.profile_versions`), as the payload reads it. */
export interface PayloadProfile {
  id: number;
  /** Given to the agent as the description of its score in the JSON Schema. */
  description?: string;
  /**
   * The references the profile cites (`target_profile_versions.focus`, model
   * §2.7), always given: a `high` or a `medium` needs one of them established.
   */
  focus: readonly { fact_key: string; option_key?: string | undefined }[];
}

const NOT_ONLY_SPACES = 'at least one character other than spaces';
const NOT_UNKNOWN = 'an unknown value is written {"value": "unknown"}';

/**
 * A text value of a fact (model §4.4): one line, without a control
 * character nor U+2028 / U+2029 (the pattern is `SINGLE_LINE`, the same as
 * the control of the server), at least one character other than spaces, and
 * never a text whose `valueNorm` is `unknown`.
 */
function factText(max: number) {
  return z
    .string()
    .min(1)
    .max(max)
    .regex(SINGLE_LINE, 'one line, without control characters')
    .refine((text) => valueNorm(text) !== '', NOT_ONLY_SPACES)
    .refine((text) => valueNorm(text) !== UNKNOWN_VALUE, NOT_UNKNOWN);
}

/** `{value: 'unknown'}`: any fact may be unknown (model §4.4). */
const unknownFactValue = z.strictObject({ value: z.literal(UNKNOWN_VALUE) });

/** An enum of the keys; nothing is accepted when there is none. */
function keyEnum(keys: readonly string[]): z.ZodType<string> {
  const [first, ...rest] = keys;
  return first === undefined ? z.never() : z.enum([first, ...rest]);
}

/**
 * The value of one fact, by its type (model §4.4): every asserted value
 * cites the `source_id` of a source of the dossier, `false` too (« `false`
 * seulement si c'est écrit »); any fact may be `{value: 'unknown'}`. A
 * `multi` has 1 to 10 distinct option keys, a `list` 1 to 5 values
 * distinct after `valueNorm`. The description of the fact is the
 * description of its JSON Schema (T16.3).
 */
export function factValueSchema(fact: PayloadFact): z.ZodType {
  const source = sourceIdSchema;
  const schema = (() => {
    switch (fact.type) {
      case 'bool':
        return z.discriminatedUnion('value', [
          z.strictObject({ value: z.literal(true), source }),
          z.strictObject({ value: z.literal(false), source }),
          unknownFactValue,
        ]);
      case 'text':
        return z.union([z.strictObject({ value: factText(payloadBounds.textMax), source }), unknownFactValue]);
      case 'choice':
        return z.union([
          z.strictObject({ value: keyEnum((fact.options ?? []).map((option) => option.key)), source }),
          unknownFactValue,
        ]);
      case 'multi':
        return z.union([
          z.strictObject({
            values: z
              .array(z.strictObject({ key: keyEnum((fact.options ?? []).map((option) => option.key)), source }))
              .min(1)
              .max(payloadBounds.multiMax)
              .refine((items) => new Set(items.map((item) => item.key)).size === items.length, 'distinct keys'),
          }),
          unknownFactValue,
        ]);
      case 'list':
        return z.union([
          z.strictObject({
            values: z
              .array(z.strictObject({ value: factText(payloadBounds.listItemMax), source }))
              .min(1)
              .max(payloadBounds.listMax)
              .refine(
                (items) => new Set(items.map((item) => valueNorm(item.value))).size === items.length,
                'distinct values, case and spaces ignored',
              ),
          }),
          unknownFactValue,
        ]);
    }
  })();
  return fact.description === '' ? schema : schema.describe(fact.description);
}

const reasonSchema = z
  .string()
  .min(1)
  .max(payloadBounds.reasonMax)
  .refine((text) => text.trim() !== '', NOT_ONLY_SPACES);

/**
 * The score of a target profile (model §4.4, #107): `high` and `medium`
 * need a `reason` (1 to 200 characters, citing the facts of the profile
 * that support it), `low` and `unknown` may have one. A discriminated union,
 * so that the rule is visible in the JSON Schema given to the agent.
 */
export const profileScoreSchema = z.discriminatedUnion('level', [
  z.strictObject({ level: z.literal('high'), reason: reasonSchema }),
  z.strictObject({ level: z.literal('medium'), reason: reasonSchema }),
  z.strictObject({ level: z.literal('low'), reason: reasonSchema.optional() }),
  z.strictObject({ level: z.literal('unknown'), reason: reasonSchema.optional() }),
]);

/**
 * A host name (model §4.4: `employer.domain`): labels of letters, digits and
 * `-`, at least one dot, 253 characters at most; written without
 * look-ahead so that it reads the same with and without the u flag (#87).
 */
export const HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * The employer (model §4.4): `{name, domain, source}` or `'unknown'`. The
 * name follows the rule of one line too (provisional decision of
 * 2026-11-23, the model gives only its length: the name becomes the
 * company name of the screens and of the CSV).
 */
export const employerValueSchema = z.union([
  z.strictObject({
    name: z
      .string()
      .min(1)
      .max(payloadBounds.employerNameMax)
      .regex(SINGLE_LINE, 'one line, without control characters')
      .refine((text) => text.trim() !== '', NOT_ONLY_SPACES),
    domain: z.string().max(payloadBounds.domainMax).regex(HOSTNAME_PATTERN, 'a host name').nullable(),
    source: sourceIdSchema,
  }),
  z.literal(UNKNOWN_VALUE),
]);

const summarySchema = z.string().min(1).max(payloadBounds.summaryMax);
const flagsSchema = z.array(z.string().regex(FLAG_PATTERN, 'a flag: a-z, 0-9 and _')).max(payloadBounds.flagsMax);

/**
 * The strict schema of a payload (model §4.4, fiche 16): `facts` holds
 * exactly the facts of the configuration (an empty object without fact),
 * each a union by its type; `profile_scores` exactly the profiles of the
 * snapshot (an empty object without profile), keyed by their id. No key
 * outside the payload, at any level. Whether each `source` is a source of
 * the dossier is checked apart (`payloadSourceIssues`): the schema is
 * cached by version, the dossier is the lock's.
 */
export function buildPayloadSchema(config: { facts: readonly PayloadFact[] }, profiles: readonly PayloadProfile[]) {
  const facts = z.strictObject(Object.fromEntries(config.facts.map((fact) => [fact.key, factValueSchema(fact)])));
  const scores = z.strictObject(
    Object.fromEntries(
      profiles.map((profile) => [
        String(profile.id),
        profile.description === undefined || profile.description === ''
          ? profileScoreSchema
          : profileScoreSchema.describe(profile.description),
      ]),
    ),
  );
  return z
    .strictObject({
      employer: employerValueSchema,
      facts,
      profile_scores: scores,
      summary: summarySchema,
      flags: flagsSchema,
      confidence: z.enum(confidences),
    })
    .superRefine((payload, context) => {
      for (const profile of profiles) {
        const id = String(profile.id);
        const level = Object.hasOwn(payload.profile_scores, id) ? payload.profile_scores[id]?.level : undefined;
        if (level !== 'high' && level !== 'medium') continue;
        if (!profile.focus.some((ref) => established(payload.facts, ref))) {
          context.addIssue({
            code: 'custom',
            path: ['profile_scores', id, 'level'],
            message: `${FOCUS_NOT_ESTABLISHED}: high and medium need a fact of the focus established, otherwise unknown`,
            params: { check: FOCUS_NOT_ESTABLISHED },
          });
        }
      }
    });
}

/** Name of the check of a score against the focus of its profile (model §4.4). */
export const FOCUS_NOT_ESTABLISHED = 'focus_not_established';

/**
 * Whether a reference of the focus is established in the payload (decision
 * 21): a fact cited whole, when its value is anything but `{value:
 * 'unknown'}`; an option, when its fact has that option (the value of a
 * `choice`, one of the keys of a `multi`).
 */
function established(
  facts: Readonly<Record<string, unknown>>,
  ref: { fact_key: string; option_key?: string | undefined },
): boolean {
  if (!Object.hasOwn(facts, ref.fact_key)) return false;
  const value: unknown = facts[ref.fact_key];
  if (typeof value !== 'object' || value === null) return false;
  if ('value' in value && value.value === UNKNOWN_VALUE) return false;
  if (ref.option_key === undefined) return true;
  if ('value' in value) return value.value === ref.option_key;
  if ('values' in value && Array.isArray(value.values)) {
    return value.values.some(
      (item: unknown) => typeof item === 'object' && item !== null && 'key' in item && item.key === ref.option_key,
    );
  }
  return false;
}

export type PayloadSchema = ReturnType<typeof buildPayloadSchema>;

/** The JSON Schema of a payload, as `get_instructions` gives it (`payload_json_schema`, a text, #93). */
export function payloadJsonSchema(schema: PayloadSchema): string {
  return JSON.stringify(z.toJSONSchema(schema, { io: 'input' }));
}

interface CachedPayloadSchema {
  content: string;
  schema: PayloadSchema;
  json: string | null;
}

/** The cache keeps the most recent keys only (a version and a revision each). */
export const PAYLOAD_SCHEMA_CACHE_MAX = 16;

/** In the order of use, the least recent first (a `Map` keeps the order of insertion). */
const payloadSchemas = new Map<string, CachedPayloadSchema>();

/** What a payload schema depends on: the facts (key, type, description, option keys) and the profiles. */
function schemaContent(config: { facts: readonly PayloadFact[] }, profiles: readonly PayloadProfile[]): string {
  return JSON.stringify([
    config.facts.map((fact) => [
      fact.key,
      fact.type,
      fact.description,
      fact.options?.map((option) => option.key) ?? null,
    ]),
    profiles.map((profile) => [profile.id, profile.description ?? '', profile.focus]),
  ]);
}

export interface PayloadSchemaKey {
  /** Project identifier (v17, model §4.4, T16.2): avoids collisions across projects sharing config_version 1. */
  projectId?: number;
  configVersion: number;
  /**
   * What identifies the profiles of the schema: `profiles_revision` for
   * `get_instructions`, the snapshot `{id: version}` of the lock for
   * `save_enrichment`, as a text.
   */
  profilesRevision: string | number;
}

/**
 * `buildPayloadSchema`, built once per `(project_id, config_version,
 * snapshotKey)` (model §4.4, T16.2), the `PAYLOAD_SCHEMA_CACHE_MAX` most
 * recently used only. A key that holds other content than the cached one (all
 * the data deleted and generated again, fiche 23) is built again.
 */
export function payloadSchemaFor(
  key: PayloadSchemaKey,
  config: { facts: readonly PayloadFact[] },
  profiles: readonly PayloadProfile[],
): { schema: PayloadSchema; jsonSchema: () => string } {
  const id =
    key.projectId === undefined
      ? `${key.configVersion}:${key.profilesRevision}`
      : `${key.projectId}:${key.configVersion}:${key.profilesRevision}`;
  const content = schemaContent(config, profiles);
  let entry = payloadSchemas.get(id);
  if (entry === undefined || entry.content !== content) {
    entry = { content, schema: buildPayloadSchema(config, profiles), json: null };
  }
  // Used now: moved to the end, the least recent dropped beyond the bound.
  payloadSchemas.delete(id);
  payloadSchemas.set(id, entry);
  while (payloadSchemas.size > PAYLOAD_SCHEMA_CACHE_MAX) {
    const oldest = payloadSchemas.keys().next();
    if (oldest.done === true) break;
    payloadSchemas.delete(oldest.value);
  }
  const cached = entry;
  return {
    schema: cached.schema,
    jsonSchema: () => {
      cached.json ??= payloadJsonSchema(cached.schema);
      return cached.json;
    },
  };
}

// ---------------------------------------------------------------------------
// Payload: the schema of the reads, static.

/**
 * A value of a fact as it is read back (model §4.4, P18): the same shapes,
 * without bounds nor configuration (a fact or an option removed since reads
 * the same).
 */
export const storedFactValueSchema = z.union([
  z.object({ value: z.literal(UNKNOWN_VALUE) }),
  z.object({ value: z.union([z.boolean(), z.string()]), source: z.string() }),
  z.object({ values: z.array(z.object({ key: z.string(), source: z.string() })) }),
  z.object({ values: z.array(z.object({ value: z.string(), source: z.string() })) }),
]);
export type StoredFactValue = z.infer<typeof storedFactValueSchema>;

export const storedEmployerValueSchema = z.union([
  z.literal(UNKNOWN_VALUE),
  z.object({ name: z.string(), domain: z.string().nullable(), source: z.string() }),
]);
export type StoredEmployerValue = z.infer<typeof storedEmployerValueSchema>;

export const storedProfileScoreSchema = z.object({
  level: z.enum(profileLevels),
  reason: z.string().optional(),
});
export type StoredProfileScore = z.infer<typeof storedProfileScoreSchema>;

/**
 * `storedPayloadSchema` (model §4.4, P18): reads back the payload of an
 * enrichment of any version of the v16 configuration, never rewritten. The
 * keys of `facts` and of `profile_scores` are free (a fact or a profile
 * removed since reads the same); no bound of number nor of length.
 */
export const storedPayloadSchema = z.object({
  employer: storedEmployerValueSchema,
  facts: z.record(z.string(), storedFactValueSchema),
  profile_scores: z.record(z.string(), storedProfileScoreSchema),
  summary: z.string(),
  flags: z.array(z.string()),
  confidence: z.enum(confidences),
});
export type StoredPayload = z.infer<typeof storedPayloadSchema>;

/** Every `source` a payload cites (employer, every fact value, each item of a `multi` and a `list`), with its place. */
export function citedSources(payload: StoredPayload): Array<{ source: string; place: string }> {
  const cited: Array<{ source: string; place: string }> = [];
  if (payload.employer !== UNKNOWN_VALUE) cited.push({ source: payload.employer.source, place: 'employer' });
  for (const [key, value] of Object.entries(payload.facts)) {
    if ('source' in value) cited.push({ source: value.source, place: `facts.${key}` });
    if ('values' in value) for (const item of value.values) cited.push({ source: item.source, place: `facts.${key}` });
  }
  return cited;
}

/**
 * `source_id` unknown (model §4.5): every source the payload cites is a
 * source of the dossier. The issues are those of a refusal `validation`,
 * with the path in the payload.
 */
export function payloadSourceIssues(
  payload: StoredPayload,
  dossier: { sources: readonly { source_id: string }[] },
): Array<{ path: string; message: string }> {
  const known = new Set(dossier.sources.map((source) => source.source_id));
  const issues: Array<{ path: string; message: string }> = [];
  if (payload.employer !== UNKNOWN_VALUE && !known.has(payload.employer.source)) {
    issues.push({ path: 'employer.source', message: 'not a source_id of the dossier' });
  }
  for (const [key, value] of Object.entries(payload.facts)) {
    if ('source' in value && !known.has(value.source)) {
      issues.push({ path: `facts.${key}.source`, message: 'not a source_id of the dossier' });
    }
    if ('values' in value) {
      value.values.forEach((item, index) => {
        if (!known.has(item.source)) {
          issues.push({ path: `facts.${key}.values.${index}.source`, message: 'not a source_id of the dossier' });
        }
      });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Dossier of the crawler.

/** Where a source comes from (model §4.4): a page read, the GitHub profile, a search result. */
export const sourceKinds = ['page', 'github_profile', 'search_snippet'] as const;
export type SourceKind = (typeof sourceKinds)[number];

/** The hints of a `search_snippet` (model §4.4): what the result shares with the person. */
export const matchHints = ['name', 'employer', 'location', 'github_link', 'email_domain'] as const;
export type MatchHint = (typeof matchHints)[number];

/** Why an `image_url` was removed from a source (model §4.4): an invalid address, or a source `github_profile`. */
export const imageRejections = ['invalid', 'github_profile'] as const;
export type ImageRejection = (typeof imageRejections)[number];

export const publicAccountTypes = ['x', 'mastodon', 'bluesky', 'linkedin', 'blog', 'other'] as const;
export type PublicAccountType = (typeof publicAccountTypes)[number];

/** A search result may only be a LinkedIn profile (model §4.4), and only with `subagents.web_search`. */
export const SEARCH_SNIPPET_URL_PATTERN = /^https:\/\/([a-z0-9-]+\.)?linkedin\.com\/in\//;

const dossierUrlSchema = z
  .string()
  .max(2048)
  .refine(isDossierUrl, 'an http(s) URL of 2,048 characters at most, without credentials');

/**
 * An address the dossier keeps (model §4.4): 254 characters at most, a
 * local part, an at sign and a domain with a dot. Loose on purpose: the
 * letters of any script are kept.
 */
const emailSchema = z
  .string()
  .max(dossierBounds.emailMax)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'an email address');

const sourceInputSchema = z.strictObject({
  source_id: z.string(),
  url: dossierUrlSchema,
  kind: z.enum(sourceKinds),
  notes: z.string().max(dossierBounds.notesMax),
  /**
   * Kept only if valid and not on a `github_profile`; otherwise removed,
   * never refused. `null` is read as absent (#147): optional, `string | null`
   * in the published input schema.
   */
  image_url: z.string().nullable().optional(),
  matched_on: z.array(z.enum(matchHints)).min(dossierBounds.matchedOnMin).max(dossierBounds.matchedOnMax).optional(),
});

const dossierEmailSchema = z.strictObject({ email: emailSchema, source_url: dossierUrlSchema });

/**
 * A query of a web search (model §4.4, #145): a text PostgreSQL takes, kept
 * in NFC, then 1 to 160 characters on one line (`ONE_LINE_PATTERN`: no
 * control, line separator nor bidirectional control), at least one
 * character other than spaces.
 */
const searchQuerySchema = z
  .string()
  .refine(isPgText, 'a well-formed text, without U+0000')
  .transform((query) => query.normalize('NFC'))
  .pipe(
    z
      .string()
      .min(1)
      .max(dossierBounds.searchQueryMax)
      .regex(ONE_LINE_PATTERN, 'one line, without control nor bidirectional characters')
      .refine((query) => query.trim() !== '', NOT_ONLY_SPACES),
  );

/** A web search of the crawler (model §4.4, #145): its query, and whether a page opened from its results was attempted. */
const searchSchema = z.strictObject({ query: searchQuerySchema, used: z.boolean() });
const publicAccountSchema = z.strictObject({
  type: z.enum(publicAccountTypes),
  url: dossierUrlSchema,
  source_url: dossierUrlSchema,
});

/** A source once the dossier is accepted: its `image_url` kept, or removed with the reason. */
export interface DossierSource {
  source_id: string;
  url: string;
  kind: SourceKind;
  notes: string;
  image_url?: string;
  image_rejected?: ImageRejection;
  matched_on?: MatchHint[];
}

function addIssue(context: z.core.$RefinementCtx, path: PropertyKey[], message: string): void {
  context.addIssue({ code: 'custom', path, message });
}

/**
 * The dossier of the crawler (model §4.4, #108), as `save_dossier` and
 * the fallback of `save_enrichment` accept it: 10 KB of UTF-8 JSON at most,
 * 5 pages attempted and 5 visited, 3 web searches (#145: required, queries
 * distinct after `valueNorm`, `used` only with a page attempted), 8
 * sources, 10 emails, 10 public accounts; every URL `http(s)`, 2,048
 * characters at most, without credentials. Each source has the `source_id` of its rank (`s1`…), an
 * `url_norm` of its own (a duplicate is refused), a `kind` whose
 * provenance holds: `page` read (its URL among `pages_visited`),
 * `search_snippet` a LinkedIn profile with 2 to 5 distinct `matched_on`
 * (provisional decision of 2026-11-23: `matched_on` is refused on another
 * kind). An `image_url` that is invalid, or on a source `github_profile`,
 * is not refused: it is removed and the source keeps the reason
 * (`image_rejected`); an `image_url` null is read as absent (#147). The
 * checks against the lock (`github_url`, `subagents.web_search`, the
 * `source_url` of the emails and accounts) are `crawlDossierContextIssues`.
 */
export const crawlDossierSchema = z
  .strictObject({
    pages_attempted: z.array(dossierUrlSchema).max(dossierBounds.pagesMax),
    pages_visited: z.array(dossierUrlSchema).max(dossierBounds.pagesMax),
    /** Required (#145): every web search made, `[]` without any. */
    searches: z.array(searchSchema).max(dossierBounds.searchesMax),
    sources: z.array(sourceInputSchema).max(dossierBounds.sourcesMax),
    emails: z.array(dossierEmailSchema).max(dossierBounds.emailsMax),
    emails_truncated: z.boolean(),
    public_accounts: z.array(publicAccountSchema).max(dossierBounds.publicAccountsMax),
  })
  .superRefine((dossier, context) => {
    if (jsonBytes(dossier) > dossierBounds.bytesMax) addIssue(context, [], 'the dossier is larger than 10 KB');
    const queries = new Set<string>();
    dossier.searches.forEach((search, index) => {
      const norm = valueNorm(search.query);
      if (queries.has(norm)) addIssue(context, ['searches', index, 'query'], 'the same query as another search');
      queries.add(norm);
      if (search.used && dossier.pages_attempted.length === 0) {
        addIssue(
          context,
          ['searches', index, 'used'],
          'used is true only when a page opened from its results is in pages_attempted',
        );
      }
    });
    const visited = new Set(dossier.pages_visited.map(urlNorm));
    const seen = new Set<string | null>();
    dossier.sources.forEach((source, index) => {
      if (source.source_id !== sourceIdAt(index)) {
        addIssue(context, ['sources', index, 'source_id'], `the source_id of this source is ${sourceIdAt(index)}`);
      }
      const norm = urlNorm(source.url);
      if (seen.has(norm)) addIssue(context, ['sources', index, 'url'], 'the same URL as another source');
      seen.add(norm);
      if (source.kind === 'page' && !visited.has(norm)) {
        addIssue(context, ['sources', index, 'url'], 'a source of kind page is a URL of pages_visited');
      }
      if (source.kind === 'search_snippet') {
        if (!SEARCH_SNIPPET_URL_PATTERN.test(source.url)) {
          addIssue(context, ['sources', index, 'url'], 'a search_snippet is a LinkedIn profile');
        }
        if (source.matched_on === undefined) {
          addIssue(context, ['sources', index, 'matched_on'], 'required for a search_snippet');
        } else if (new Set(source.matched_on).size !== source.matched_on.length) {
          addIssue(context, ['sources', index, 'matched_on'], 'distinct hints');
        }
      } else if (source.matched_on !== undefined) {
        addIssue(context, ['sources', index, 'matched_on'], 'only for a search_snippet');
      }
    });
  })
  .transform((dossier) => ({ ...dossier, sources: dossier.sources.map(cleanSource) }));
export type CrawlDossierInput = z.input<typeof crawlDossierSchema>;
export type CrawlDossier = z.output<typeof crawlDossierSchema>;

/** A source with its `image_url` kept, or removed with its reason (model §4.4). */
function cleanSource(source: z.output<typeof sourceInputSchema>): DossierSource {
  const { image_url: image, matched_on: matchedOn, ...rest } = source;
  const cleaned: DossierSource = { ...rest };
  if (matchedOn !== undefined) cleaned.matched_on = matchedOn;
  // `null` is read as absent, even on a `github_profile` (#147): not stored, no `image_rejected`.
  if (image === undefined || image === null) return cleaned;
  if (source.kind === 'github_profile') return { ...cleaned, image_rejected: 'github_profile' };
  if (!isDossierUrl(image)) return { ...cleaned, image_rejected: 'invalid' };
  return { ...cleaned, image_url: image };
}

/** What a dossier is checked against: the lock of the person and the configuration (model §4.4). */
export interface DossierContext {
  /** `https://github.com/<login>` of the person of the lock. */
  githubUrl: string;
  /** `subagents.web_search` of the published configuration (always false in v1). */
  webSearch: boolean;
  /** The `lock_id` of the lock: never in a query (#145). */
  lockId: string;
  /**
   * The `crawl_capability` received by `save_dossier`: never in a query
   * (#145). Absent in the fallback, where `save_enrichment` does not receive
   * it and the base keeps only its hash.
   */
  capability?: string;
}

/** Why a declared query is refused against its lock (#145), or null; never the query itself. */
function queryIssue(query: string, context: DossierContext): string | null {
  const lower = query.toLowerCase();
  if (lower.includes(context.lockId.toLowerCase())) return 'a search never contains the lock_id or the capability';
  if (context.capability !== undefined && lower.includes(context.capability.toLowerCase()))
    return 'a search never contains the lock_id or the capability';
  if (hasEmailAddress(query)) return 'a search never contains an email address';
  if (query.includes('://')) return 'a search never contains an address';
  return null;
}

/**
 * The checks of a dossier against its lock (model §4.4, fiche 14): a source
 * `github_profile` is the `github_url` of the lock; a `search_snippet` only
 * with `subagents.web_search`; the `source_url` of an email or of a public
 * account is the URL of a source or the `github_url` (compared by
 * `url_norm`); a query of `searches` holds neither the `lock_id`, nor the
 * capability given (whatever the case), nor an email address, nor `://`
 * (#145). Issues of a refusal `validation`, with their path, never the
 * value checked.
 */
export function crawlDossierContextIssues(
  dossier: Pick<CrawlDossier, 'sources' | 'emails' | 'public_accounts' | 'searches'>,
  context: DossierContext,
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  dossier.searches.forEach((search, index) => {
    const issue = queryIssue(search.query, context);
    if (issue !== null) issues.push({ path: `searches.${index}.query`, message: issue });
  });
  const github = urlNorm(context.githubUrl);
  const sources = new Set(dossier.sources.map((source) => urlNorm(source.url)));
  sources.add(github);
  dossier.sources.forEach((source, index) => {
    if (source.kind === 'github_profile' && urlNorm(source.url) !== github) {
      issues.push({ path: `sources.${index}.url`, message: 'a source github_profile is the github_url of the person' });
    }
    if (source.kind === 'search_snippet' && !context.webSearch) {
      issues.push({ path: `sources.${index}.kind`, message: 'search_snippet is not allowed: web_search is off' });
    }
  });
  dossier.emails.forEach((email, index) => {
    if (!sources.has(urlNorm(email.source_url))) {
      issues.push({ path: `emails.${index}.source_url`, message: 'the URL of a source, or the github_url' });
    }
  });
  dossier.public_accounts.forEach((account, index) => {
    if (!sources.has(urlNorm(account.source_url))) {
      issues.push({ path: `public_accounts.${index}.source_url`, message: 'the URL of a source, or the github_url' });
    }
  });
  return issues;
}

export type DossierCheck =
  | { success: true; data: CrawlDossier }
  | { success: false; issues: Array<{ path: string; message: string }> };

/** `details.issues` of a refusal `validation` holds 20 issues at most (model §4.2, control 6). */
export const ISSUES_MAX = 20;

/**
 * A message of an issue that repeats nothing sent (model §4.2, §4.9): the
 * standard issues of zod get a message of their own (the message of zod
 * may quote an unknown key or a value); a custom issue keeps its message,
 * written by these schemas without the value checked.
 */
function issueMessage(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case 'invalid_type':
      return `expected ${issue.expected}`;
    case 'too_big':
      return `too big: at most ${String(issue.maximum)}`;
    case 'too_small':
      return `too small: at least ${String(issue.minimum)}`;
    case 'invalid_format':
      return issue.format === 'regex' && issue.message !== '' && !issue.message.startsWith('Invalid')
        ? issue.message
        : `invalid format (${issue.format})`;
    case 'not_multiple_of':
      return 'not an allowed number';
    case 'unrecognized_keys':
      return issue.keys.length === 1 ? 'an unknown key' : `${issue.keys.length} unknown keys`;
    case 'invalid_key':
      return 'an invalid key';
    case 'invalid_union':
    case 'invalid_value':
      return 'not an allowed value';
    case 'invalid_element':
      return 'an invalid element';
    case 'custom':
      return issue.message;
  }
}

/**
 * The schemas a value stands for (model §4.9): the wrappers opened (optional,
 * default, pipe, lazy…), the branches of a union or an intersection kept
 * side by side, since the issue does not say which one it went through.
 */
function concreteSchemas(schema: z.core.$ZodType, seen = new Set<z.core.$ZodType>()): z.core.$ZodTypes[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  // Every schema built by zod is one of `$ZodTypes`: the union lets `def.type` narrow the definition.
  const typed = schema as z.core.$ZodTypes;
  const def = typed._zod.def;
  switch (def.type) {
    case 'optional':
    case 'nullable':
    case 'default':
    case 'prefault':
    case 'catch':
    case 'readonly':
    case 'nonoptional':
    case 'success':
      return concreteSchemas(def.innerType, seen);
    case 'pipe':
      return [...concreteSchemas(def.in, seen), ...concreteSchemas(def.out, seen)];
    case 'lazy':
      return concreteSchemas(def.getter(), seen);
    case 'union':
      return def.options.flatMap((option) => concreteSchemas(option, seen));
    case 'intersection':
      return [...concreteSchemas(def.left, seen), ...concreteSchemas(def.right, seen)];
    default:
      return [typed];
  }
}

/**
 * One segment of an issue path read against the schema: a key of the schema
 * or the index of an array is kept, a key of a record (or of a `catchall`)
 * was chosen by the caller and becomes `*`; null when no schema has such a
 * segment (below a value of any shape: nothing more is named).
 */
function pathSegment(
  schemas: readonly z.core.$ZodTypes[],
  segment: PropertyKey,
): { text: string; next: z.core.$ZodTypes[] } | null {
  let masked = false;
  let known = false;
  const next: z.core.$ZodTypes[] = [];
  for (const schema of schemas) {
    const def = schema._zod.def;
    if (def.type === 'object') {
      if (typeof segment === 'string' && Object.hasOwn(def.shape, segment)) {
        const child = def.shape[segment];
        if (child !== undefined) {
          known = true;
          next.push(...concreteSchemas(child));
        }
      } else if (def.catchall !== undefined && def.catchall._zod.def.type !== 'never') {
        masked = true;
        next.push(...concreteSchemas(def.catchall));
      }
    } else if (def.type === 'record') {
      masked = true;
      next.push(...concreteSchemas(def.valueType));
    } else if (def.type === 'array' && typeof segment === 'number') {
      known = true;
      next.push(...concreteSchemas(def.element));
    } else if (def.type === 'tuple' && typeof segment === 'number') {
      const item = def.items[segment] ?? def.rest;
      if (item !== null && item !== undefined) {
        known = true;
        next.push(...concreteSchemas(item));
      }
    }
  }
  if (masked) return { text: '*', next };
  return known ? { text: String(segment), next } : null;
}

/**
 * The path of an issue (model §4.9): the keys of the schema and the indexes
 * of the arrays; never a key or an id sent by the caller (the key of a
 * record becomes `*`, the key refused by `invalid_key` is dropped), nothing
 * below a value of any shape.
 */
function issuePath(issue: z.core.$ZodIssue, schema: z.core.$ZodType): string {
  const path = issue.code === 'invalid_key' || issue.code === 'invalid_element' ? issue.path.slice(0, -1) : issue.path;
  const texts: string[] = [];
  let schemas = concreteSchemas(schema);
  for (const segment of path) {
    const read = pathSegment(schemas, segment);
    if (read === null) break;
    texts.push(read.text);
    schemas = read.next;
  }
  return texts.join('.');
}

/**
 * The issues of a zod error, as a refusal `validation` gives them (model
 * §4.2, §4.9): a path read against the schema that refused the value and a
 * message, never the value sent, an unknown key nor a key of a record; 20
 * at most.
 */
export function validationIssues(error: z.ZodError, schema: z.core.$ZodType): Array<{ path: string; message: string }> {
  return error.issues
    .slice(0, ISSUES_MAX)
    .map((issue) => ({ path: issuePath(issue, schema), message: issueMessage(issue) }));
}

export type PayloadCheck =
  | { success: true; data: StoredPayload }
  | { success: false; issues: Array<{ path: string; message: string }> };

/**
 * The payload of `save_enrichment`, checked inside the tool (model §4.2,
 * control 6, after the controls 1 to 5 ter; its refusal is counted in
 * `locks.refusals`): any JSON value reaches it (the input of the tool takes
 * any value), then the schema generated for the snapshot of the lock, then
 * the `source_id` of the dossier (`payloadSourceIssues`). The issues are
 * those of `details.issues`, 20 at most.
 */
export function checkPayload(
  value: unknown,
  schema: PayloadSchema,
  dossier: { sources: readonly { source_id: string }[] },
): PayloadCheck {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return { success: false, issues: validationIssues(parsed.error, schema) };
  const payload = storedPayloadSchema.parse(parsed.data);
  const issues = payloadSourceIssues(payload, dossier);
  return issues.length === 0
    ? { success: true, data: payload }
    : { success: false, issues: issues.slice(0, ISSUES_MAX) };
}

/** A dossier sent by the crawler or by the fallback, checked by its schema and against its lock. */
export function checkCrawlDossier(value: unknown, context: DossierContext): DossierCheck {
  const parsed = crawlDossierSchema.safeParse(value);
  if (!parsed.success) return { success: false, issues: validationIssues(parsed.error, crawlDossierSchema) };
  const issues = crawlDossierContextIssues(parsed.data, context);
  return issues.length === 0
    ? { success: true, data: parsed.data }
    : { success: false, issues: issues.slice(0, ISSUES_MAX) };
}

/**
 * A dossier as it is read back (`lock_dossiers.crawl_dossier`,
 * `enrichments.crawl_dossier`): the same shape, without bounds.
 */
export const storedCrawlDossierSchema = z.object({
  pages_attempted: z.array(z.string()),
  pages_visited: z.array(z.string()),
  sources: z.array(
    z.object({
      source_id: z.string(),
      url: z.string(),
      kind: z.enum(sourceKinds),
      notes: z.string(),
      image_url: z.string().optional(),
      image_rejected: z.enum(imageRejections).optional(),
      matched_on: z.array(z.enum(matchHints)).optional(),
    }),
  ),
  emails: z.array(z.object({ email: z.string(), source_url: z.string() })),
  emails_truncated: z.boolean(),
  public_accounts: z.array(z.object({ type: z.enum(publicAccountTypes), url: z.string(), source_url: z.string() })),
  /** The web searches (#145); absent from a dossier stored before #145, never filled with `[]`. */
  searches: z.array(z.object({ query: z.string(), used: z.boolean() })).optional(),
});
export type StoredCrawlDossier = z.infer<typeof storedCrawlDossierSchema>;

/** The answer of `save_dossier` (model §4.1): numbers only, never an address. */
export function dossierAck(dossier: StoredCrawlDossier) {
  return {
    pages_attempted: dossier.pages_attempted.length,
    pages_visited: dossier.pages_visited.length,
    sources: dossier.sources.length,
    emails: dossier.emails.length,
    public_accounts: dossier.public_accounts.length,
    images_rejected: dossier.sources.filter((source) => source.image_rejected !== undefined).length,
    searches: dossier.searches?.length ?? 0,
  };
}

/**
 * The dossier as the decider reads it (`get_dossier`, model §4.1; the view
 * of the fallback): without `emails` nor `image_url`; `emails_truncated`
 * kept. `image_rejected` is left out too: it says nothing about the person;
 * and `searches` (#145): the decider judges on the sources.
 */
export function dossierForDecider(dossier: StoredCrawlDossier) {
  return {
    pages_attempted: dossier.pages_attempted,
    pages_visited: dossier.pages_visited,
    sources: dossier.sources.map((source) => ({
      source_id: source.source_id,
      url: source.url,
      kind: source.kind,
      notes: source.notes,
      ...(source.matched_on === undefined ? {} : { matched_on: source.matched_on }),
    })),
    emails_truncated: dossier.emails_truncated,
    public_accounts: dossier.public_accounts,
  };
}

/**
 * The addresses of a dossier as `person_emails` keeps them (model §2.3):
 * lowercase (`email_norm`), each once, with the page of its first mention.
 */
export function dossierEmails(
  dossier: Pick<StoredCrawlDossier, 'emails'>,
): Array<{ emailNorm: string; sourceUrl: string }> {
  const seen = new Set<string>();
  const emails: Array<{ emailNorm: string; sourceUrl: string }> = [];
  for (const item of dossier.emails) {
    const emailNorm = item.email.trim().toLowerCase();
    if (seen.has(emailNorm)) continue;
    seen.add(emailNorm);
    emails.push({ emailNorm, sourceUrl: item.source_url });
  }
  return emails;
}
