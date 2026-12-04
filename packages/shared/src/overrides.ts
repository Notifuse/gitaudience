import { z } from 'zod';
import { SINGLE_LINE } from './config.js';
import { EMPLOYER_KEY_MAX } from './employer.js';
import { HOSTNAME_PATTERN, type PayloadFact, payloadBounds, profileLevels } from './enrichment.js';
import { CONFIG_KEY_PATTERN, RESERVED_CONFIG_KEYS } from './keys.js';
import { UNKNOWN_VALUE, valueNorm } from './norm.js';

/**
 * Manual corrections, `people.overrides` (model §4.8, P16, fiche 20, v16
 * #106, #107): an object whose keys are the correctable fields:
 * - `employer`: `{value: {name, domain}, by, at}`;
 * - `facts.<key>`: `{value, by, at}`, plus `employer_key` for a `company`
 *   fact (the effective employer when the correction was set) and
 *   `employer`, the identity `{name, domain}` that key comes from;
 * - `profiles.<profile_id>`: flat `{level, reason, profile_version, by, at}`,
 *   `reason` null or 1 to 200 characters whatever the level (a correction of
 *   the owner need not cite the facts);
 * - `company_facts`: the ordered list of the decisions on the company facts
 *   after a change of employer (model §4.6), each key with the identity of
 *   its employer (every identity of the values concerned, `from_employers`).
 * (v16, model §4.6) Every `employer_key` stored outside the projections
 * keeps the identity `{name, domain}` of the employer it comes from:
 * `recomputeEmployerKeys` computes each key again from it, with the key
 * function of the current version, without guessing anything.
 * `by` is the member, `at` the date, both set by the server. Any other key
 * is refused, the keys of the corrections before the v16 included (`legacy`,
 * `role`, `tags`, `signals.<key>`, `company_fields.<key>`, `fit`…).
 */

export const FACT_OVERRIDE_PREFIX = 'facts.';
export const PROFILE_OVERRIDE_PREFIX = 'profiles.';
export const EMPLOYER_OVERRIDE = 'employer';
export const COMPANY_FACTS_OVERRIDE = 'company_facts';

/** The id of a target profile in a key (`profiles.<id>`): a positive int32 written in decimal. */
const PROFILE_ID_PATTERN = /^[1-9][0-9]{0,9}$/;
const by = z.number().int().positive();
const at = z.iso.datetime({ offset: true });

const oneLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(SINGLE_LINE, 'one line, without control characters')
    .refine((text) => text.trim() !== '', 'at least one character other than spaces');

/** `{name, domain}` as `payload.employer`, without source (fiche 20). */
export const employerCorrectionSchema = z.strictObject({
  name: oneLine(payloadBounds.employerNameMax),
  domain: z.string().max(payloadBounds.domainMax).regex(HOSTNAME_PATTERN, 'a host name').nullable(),
});
export type EmployerCorrection = z.infer<typeof employerCorrectionSchema>;

/**
 * The value of a corrected fact as stored: a boolean, a text or an option
 * key, a list of option keys or of texts, or `'unknown'`. Its type and
 * bounds against the published fact are `factCorrectionValueSchema`; a
 * correction kept after its option was removed reads the same (« (retiré) »).
 */
export const storedFactCorrectionValueSchema = z.union([z.boolean(), z.string(), z.array(z.string())]);
export type FactCorrectionValue = z.infer<typeof storedFactCorrectionValueSchema>;

export const factOverrideSchema = z
  .strictObject({
    value: storedFactCorrectionValueSchema,
    by,
    at,
    /** For a `company` fact only: the effective employer when the correction was set… */
    employer_key: z.string().min(1).optional(),
    /** …and the identity of that employer, from which its key is computed again (model §4.6). */
    employer: employerCorrectionSchema.optional(),
  })
  // A key comes with its employer; an employer without key is one the key function gives no key to.
  .refine((entry) => entry.employer_key === undefined || entry.employer !== undefined, 'employer_key needs employer');
export type FactOverride = z.infer<typeof factOverrideSchema>;

export const profileOverrideSchema = z.strictObject({
  level: z.enum(profileLevels),
  reason: z.string().min(1).max(payloadBounds.reasonMax).nullable(),
  profile_version: z.number().int().positive(),
  by,
  at,
});
export type ProfileOverride = z.infer<typeof profileOverrideSchema>;

export const employerOverrideSchema = z.strictObject({ value: employerCorrectionSchema, by, at });
export type EmployerOverride = z.infer<typeof employerOverrideSchema>;

/** A decision of the owner on the company facts after a change of employer (model §4.6). */
export const companyFactsDecisions = ['confirm', 'clear'] as const;
export type CompanyFactsDecision = (typeof companyFactsDecisions)[number];

export const companyFactsEntrySchema = z
  .strictObject({
    decision: z.enum(companyFactsDecisions),
    /** The key of the earlier employer when the decision was taken (named by the owner). */
    from_employer_key: z.string().min(1),
    /**
     * Every distinct identity of the values the decision concerned (revue de
     * l'étape 9): the decision is replayed on the values of these identities,
     * by the key each one has now, so a key split by a new key function
     * keeps every value concerned (model §4.6).
     */
    from_employers: z.array(employerCorrectionSchema).min(1),
    /** The effective employer when the decision was taken; null for a `clear` without a known employer. */
    to_employer_key: z.string().min(1).nullable(),
    /** Its identity; null for a `clear` without a known employer (then without key). */
    to_employer: employerCorrectionSchema.nullable(),
    by,
    at,
  })
  // A key comes with its employer; an employer without key is one the key function gives no key to.
  .refine((entry) => entry.to_employer_key === null || entry.to_employer !== null, 'to_employer_key needs to_employer');
export type CompanyFactsEntry = z.infer<typeof companyFactsEntrySchema>;

/** The kind of a correctable key, or null when the key is not correctable. */
export function overrideKind(key: string): 'employer' | 'fact' | 'profile' | 'company_facts' | null {
  if (key === EMPLOYER_OVERRIDE) return 'employer';
  if (key === COMPANY_FACTS_OVERRIDE) return 'company_facts';
  if (key.startsWith(FACT_OVERRIDE_PREFIX)) {
    const fact = key.slice(FACT_OVERRIDE_PREFIX.length);
    return CONFIG_KEY_PATTERN.test(fact) && !RESERVED_CONFIG_KEYS.includes(fact) ? 'fact' : null;
  }
  if (key.startsWith(PROFILE_OVERRIDE_PREFIX)) {
    const id = key.slice(PROFILE_OVERRIDE_PREFIX.length);
    return PROFILE_ID_PATTERN.test(id) && Number(id) <= 2_147_483_647 ? 'profile' : null;
  }
  return null;
}

/**
 * A key of `people.overrides` (and `person_events.detail.field` of
 * `overridden` and `override_removed`, model §2.3): one of the four kinds,
 * 1 to 100 characters.
 */
export const overrideKeySchema = z
  .string()
  .min(1)
  .max(100)
  .refine((key) => overrideKind(key) !== null, 'not a correctable field');

const schemas = {
  employer: employerOverrideSchema,
  fact: factOverrideSchema,
  profile: profileOverrideSchema,
  company_facts: z.array(companyFactsEntrySchema),
} as const;

const entriesSchema = z.record(z.string(), z.unknown()).superRefine((value, context) => {
  for (const [key, entry] of Object.entries(value)) {
    const kind = overrideKind(key);
    if (kind === null || key.length > 100) {
      context.addIssue({ code: 'custom', path: [key], message: 'not a correctable field' });
      continue;
    }
    const parsed = schemas[kind].safeParse(entry);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        context.addIssue({ code: 'custom', path: [key, ...issue.path], message: issue.message });
      }
    }
  }
});

/** A correction of each kind, by its key. */
export interface Overrides {
  employer?: EmployerOverride;
  company_facts?: CompanyFactsEntry[];
  [key: `facts.${string}`]: FactOverride | undefined;
  [key: `profiles.${string}`]: ProfileOverride | undefined;
}

/**
 * `overridesSchema` (model §4.8): the whole `people.overrides`. A key
 * `__proto__` is refused (zod would drop it silently).
 */
export const overridesSchema = z
  .unknown()
  .refine(
    (raw) => typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, '__proto__'),
    'not a correctable field',
  )
  .pipe(entriesSchema)
  // Each entry was parsed above by the schema of its kind (`overrideKind`), so the object is `Overrides`.
  .transform((value) => value as Overrides);

/** The correction of a fact in `overrides`, or undefined. */
export function factOverrideOf(overrides: Overrides, key: string): FactOverride | undefined {
  const name = `${FACT_OVERRIDE_PREFIX}${key}` as const;
  return Object.hasOwn(overrides, name) ? overrides[name] : undefined;
}

/** The correction of a profile score in `overrides`, or undefined. */
export function profileOverrideOf(overrides: Overrides, profileId: number | string): ProfileOverride | undefined {
  const name = `${PROFILE_OVERRIDE_PREFIX}${profileId}` as const;
  return Object.hasOwn(overrides, name) ? overrides[name] : undefined;
}

// ---------------------------------------------------------------------------
// Bodies of the routes of the fiche 20 (`PUT /api/people/:id/overrides/:field`).

/** `employer` and `facts.<key>`: `{value}`. The value of a fact is checked against the published fact apart. */
export const valueOverrideInputSchema = z.strictObject({ value: z.unknown() });
/** `profiles.<profile_id>`: `{level, reason?}`, `reason` null or 1 to 200 characters. */
export const profileOverrideInputSchema = z.strictObject({
  level: z.enum(profileLevels),
  reason: z
    .string()
    .min(1)
    .max(payloadBounds.reasonMax)
    .refine((text) => text.trim() !== '', 'at least one character other than spaces')
    .nullable()
    .optional(),
});
export type ProfileOverrideInput = z.infer<typeof profileOverrideInputSchema>;
/** `company_facts`: a decision on the values of an earlier employer. */
export const companyFactsInputSchema = z.strictObject({
  decision: z.enum(companyFactsDecisions),
  // The longest key the key function can give (decision 98): any employer « à confirmer » can be named.
  from_employer_key: z.string().min(1).max(EMPLOYER_KEY_MAX),
});
export type CompanyFactsInput = z.infer<typeof companyFactsInputSchema>;

function factText(max: number) {
  return oneLine(max).refine((text) => valueNorm(text) !== UNKNOWN_VALUE, 'an unknown value is "unknown"');
}

/**
 * The value of a correction of a published fact (fiche 20, model §4.8): the
 * type and the bounds of the payload, without source; `'unknown'` for any
 * type. `bool` true or false; `text` one line of 1 to 120 characters;
 * `choice` an option key; `multi` 1 to 10 distinct option keys; `list` 1 to
 * 5 texts of 1 to 80 characters, distinct after `valueNorm`.
 */
export function factCorrectionValueSchema(fact: PayloadFact): z.ZodType<FactCorrectionValue> {
  const unknown = z.literal(UNKNOWN_VALUE);
  const options = (fact.options ?? []).map((option) => option.key);
  const option = z.string().refine((key) => options.includes(key), 'an option of the fact');
  switch (fact.type) {
    case 'bool':
      return z.union([z.boolean(), unknown]);
    case 'text':
      return z.union([unknown, factText(payloadBounds.textMax)]);
    case 'choice':
      return z.union([unknown, option]);
    case 'multi':
      return z.union([
        unknown,
        z
          .array(option)
          .min(1)
          .max(payloadBounds.multiMax)
          .refine((keys) => new Set(keys).size === keys.length, 'distinct keys'),
      ]);
    case 'list':
      return z.union([
        unknown,
        z
          .array(factText(payloadBounds.listItemMax))
          .min(1)
          .max(payloadBounds.listMax)
          .refine((items) => new Set(items.map(valueNorm)).size === items.length, 'distinct values'),
      ]);
  }
}
