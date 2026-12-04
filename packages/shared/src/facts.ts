import type { FactScope, FactType } from './config.js';
import { type EmployerRef, employerKey } from './employer.js';
import type { ProfileLevel, StoredFactValue, StoredPayload } from './enrichment.js';
import { UNKNOWN_VALUE, valueNorm } from './norm.js';
import { factOverrideOf, type Overrides, PROFILE_OVERRIDE_PREFIX, type ProfileOverride } from './overrides.js';

/**
 * The projection of the effective values of a person (model §2.3, §4.2,
 * §4.6, #106, #107): one pure function, shared by `applyPersonEvent`
 * (`lifecycle`), the rebuild of the projections and `checkInvariants`
 * (fiche 23). From the current enrichment, the corrections of the owner
 * and the decisions on the company facts, it gives the rows of
 * `person_fact_values`, `person_facts.facts`,
 * `person_facts.company_facts_pending`, the effective employer and the
 * rows of `person_profile_scores`. The addresses of `person_emails` are
 * `dossierEmails` (`enrichment.ts`): their rows depend on what is stored
 * (an address removed is never created again).
 */

/** A fact of a configuration as the projection reads it: type, scope and the labels of its options. */
export interface ProjectionFact {
  key: string;
  type: FactType;
  scope: FactScope;
  options?: readonly { key: string; label: string }[] | undefined;
}

/** The current enrichment of a person (`people.current_enrichment_id`), read with the configuration of its version. */
export interface CurrentEnrichment {
  id: number;
  /** `enrichments.created_at`: the moment of the scores of the agent (`scored_at`). */
  createdAt: Date;
  payload: StoredPayload;
  /** `enrichments.profile_versions`: `{ profile_id: version }` of the snapshot of its lock. */
  profileVersions: Readonly<Record<string, number>>;
  /** The facts of the configuration of its version (`config_versions`). */
  facts: readonly ProjectionFact[];
}

export interface ProjectionInput {
  current: CurrentEnrichment | null;
  /**
   * The facts of the published configuration: the type, the scope and the
   * labels of a corrected fact absent from the configuration of the
   * current enrichment (or without a current enrichment). A correction of a
   * fact known to neither has no row.
   */
  publishedFacts: readonly ProjectionFact[];
  overrides: Overrides;
  /**
   * The key function of the employers (`employerKey` of the current
   * EMPLOYER_KEY_VERSION by default): `recomputeEmployerKeys` and its test
   * (T17.9) pass the function of another version.
   */
  keyOf?: (employer: EmployerRef | null) => string | null;
}

/** A row of `person_fact_values` (model §2.3). */
export interface FactValueRow {
  factKey: string;
  factType: FactType;
  scope: FactScope;
  /** `'unknown'`, an option key, `'true'` / `'false'`, or the `valueNorm` of a text. */
  valueNorm: string;
  valueDisplay: string;
  /** Order in a `multi` or a `list`; 0 otherwise. */
  position: number;
  /** For a `company` value only: the employer it was given for; null without a known employer (never eligible). */
  employerKey: string | null;
}

/** A row of `person_profile_scores` (model §2.3). */
export interface ProfileScoreRow {
  profileId: number;
  /** The version of the effective source: the correction's, otherwise the current enrichment's. */
  profileVersion: number;
  /** Null for a correction set before any score of the agent. */
  enrichmentId: number | null;
  /** The score of the agent, null without one. */
  level: ProfileLevel | null;
  effectiveLevel: ProfileLevel;
  effectiveSource: 'agent' | 'override';
  reason: string | null;
  /** Null for a correction without a score of the agent. */
  scoredAt: Date | null;
}

/** The effective employer: the correction, otherwise the employer of the current enrichment. */
export interface EffectiveEmployer {
  name: string;
  domain: string | null;
  /** `person_facts.employer_key`: null when neither a usable domain nor a name key is left. */
  key: string | null;
  origin: 'agent' | 'override';
  /** The `source_id` the agent cited (origin `agent`). */
  sourceId?: string;
}

/** A bare effective value (`person_facts.facts`): a boolean, a text or an option key, a list, or `'unknown'`. */
export type EffectiveFactValue = boolean | string | string[];

export interface PersonProjection {
  employer: EffectiveEmployer | null;
  /** The rows of `person_fact_values`, each `(fact_key, value_norm)` once, sorted by that key (binary order). */
  factValues: FactValueRow[];
  /** `person_facts.facts`: the bare effective value of each fact with a row. */
  facts: Record<string, EffectiveFactValue>;
  /** `person_facts.company_facts_pending` (model §4.6). */
  companyFactsPending: boolean;
  /** The rows of `person_profile_scores`, sorted by profile id. */
  profileScores: ProfileScoreRow[];
  /**
   * For each `company` fact with rows: the identity of the employer its
   * values were given for (after the decisions), null when not known; what a
   * decision names in `from_employers`, and what the fiche compares when no
   * key exists (revue de l'étape 9).
   */
  companyEmployers: Record<string, EmployerRef | null>;
}

const UNKNOWN_ROW = { valueNorm: UNKNOWN_VALUE, valueDisplay: UNKNOWN_VALUE, position: 0 };

/** A text of a value as displayed: spaces reduced, edges removed. */
function displayText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function optionLabel(fact: ProjectionFact, key: string): string {
  return fact.options?.find((option) => option.key === key)?.label ?? key;
}

type Value = Pick<FactValueRow, 'valueNorm' | 'valueDisplay' | 'position'>;

/** The values of one fact from a text, a list or a boolean; `unknown` when nothing is left. */
function valuesOf(fact: ProjectionFact, raw: boolean | string | readonly string[]): Value[] {
  const texts = (items: readonly string[]): Value[] => {
    const seen = new Set<string>();
    const values: Value[] = [];
    for (const item of items) {
      const norm = fact.type === 'multi' || fact.type === 'choice' ? item : valueNorm(item);
      if (norm === '' || norm === UNKNOWN_VALUE || seen.has(norm)) continue;
      seen.add(norm);
      const display = fact.type === 'multi' || fact.type === 'choice' ? optionLabel(fact, item) : displayText(item);
      values.push({ valueNorm: norm, valueDisplay: display, position: values.length });
    }
    return values;
  };
  let values: Value[] = [];
  switch (fact.type) {
    case 'bool':
      values = typeof raw === 'boolean' ? [{ valueNorm: String(raw), valueDisplay: String(raw), position: 0 }] : [];
      break;
    case 'text':
    case 'choice':
      values = typeof raw === 'string' && raw !== UNKNOWN_VALUE ? texts([raw]) : [];
      break;
    case 'multi':
    case 'list':
      values = Array.isArray(raw) ? texts(raw) : [];
      break;
  }
  return values.length === 0 ? [UNKNOWN_ROW] : values;
}

/** A value of the payload as a raw value of its type. */
function payloadRaw(value: StoredFactValue): boolean | string | string[] {
  if ('values' in value) return value.values.map((item) => ('key' in item ? item.key : item.value));
  return value.value;
}

function rows(fact: ProjectionFact, values: Value[], employer: string | null): FactValueRow[] {
  return values.map((value) => ({
    factKey: fact.key,
    factType: fact.type,
    scope: fact.scope,
    ...value,
    employerKey: fact.scope === 'company' ? employer : null,
  }));
}

/** The effective employer (model §4.6): the correction `employer`, otherwise `payload.employer`. */
export function effectiveEmployer(
  current: { payload: Pick<StoredPayload, 'employer'> } | null,
  overrides: Overrides,
  keyOf: (employer: EmployerRef | null) => string | null = employerKey,
): EffectiveEmployer | null {
  const corrected = overrides.employer;
  if (corrected !== undefined) {
    const ref: EmployerRef = { name: corrected.value.name, domain: corrected.value.domain };
    return { ...ref, key: keyOf(ref), origin: 'override' };
  }
  const agent = current?.payload.employer;
  if (agent === undefined || agent === UNKNOWN_VALUE) return null;
  const ref: EmployerRef = { name: agent.name, domain: agent.domain };
  return { ...ref, key: keyOf(ref), origin: 'agent', sourceId: agent.source };
}

/**
 * The decisions of the owner on the company facts (`overrides.company_facts`,
 * model §4.6), replayed in their order on the company rows: `confirm` gives
 * the values of the earlier employer to the new one; `clear` makes each
 * company fact concerned a single row `unknown` (searched, value erased).
 * A decision concerns only the values observed when it was taken
 * (`observedAt` ≤ its `at`: the creation of the enrichment, or the moment of
 * the correction): back at a former employer, a newer observation stays.
 * Provisional decision of 2026-11-23: the row `unknown` of a `clear` keeps
 * the employer of the decision (`to_employer_key`), and every decision
 * applies to the values of the agent and to the corrections alike.
 */
function replayDecisions(
  byFact: Map<string, ObservedRows>,
  overrides: Overrides,
  keyOf: (employer: EmployerRef | null) => string | null,
): void {
  for (const entry of overrides.company_facts ?? []) {
    const decidedAt = new Date(entry.at).getTime();
    // The keys, computed now, of the identities of the values the decision concerned.
    const keys = new Set(entry.from_employers.flatMap((employer) => keyOf(employer) ?? []));
    for (const [key, observed] of byFact) {
      const first = observed.rows[0];
      if (first === undefined || first.scope !== 'company') continue;
      if (observed.observedAt.getTime() > decidedAt) continue;
      // The values of the identities of the decision (revue de l'étape 9): a value with a key by the key of one of
      // them computed now (a key split by a new key function keeps them all); a value without a key (the key
      // function gave its employer none; model §4.6, T17.9, T20.12) by its identity.
      const keyed = observed.rows.some((row) => row.employerKey !== null);
      const identity = observed.employer;
      const fromEmployer = keyed
        ? observed.rows.some((row) => row.employerKey !== null && keys.has(row.employerKey))
        : identity !== null && entry.from_employers.some((employer) => sameEmployer(identity, employer));
      if (!fromEmployer) continue;
      if (entry.decision === 'confirm') {
        if (entry.to_employer === null) continue;
        const to = entry.to_employer_key;
        // The rows of one fact come from one employer: all move to the new one.
        const rows = observed.rows.map((row) => ({ ...row, employerKey: to }));
        byFact.set(key, { ...observed, rows, employer: entry.to_employer });
      } else {
        byFact.set(key, {
          ...observed,
          rows: [{ ...first, ...UNKNOWN_ROW, employerKey: entry.to_employer_key }],
          employer: entry.to_employer,
        });
      }
    }
  }
}

/** The rows of one fact, with the moment they were observed and the identity of the employer they come from. */
interface ObservedRows {
  rows: FactValueRow[];
  observedAt: Date;
  /** For a `company` fact: the employer of the payload, or of the correction; null when not known. */
  employer: EmployerRef | null;
}

function sameEmployer(a: EmployerRef, b: EmployerRef): boolean {
  return a.name === b.name && a.domain === b.domain;
}

/** The bare value of the rows of one fact (`person_facts.facts`). */
function bareValue(fact: Pick<ProjectionFact, 'type'>, factRows: readonly FactValueRow[]): EffectiveFactValue {
  const known = factRows.filter((row) => row.valueNorm !== UNKNOWN_VALUE).sort((a, b) => a.position - b.position);
  const [first] = known;
  if (first === undefined) return UNKNOWN_VALUE;
  switch (fact.type) {
    case 'bool':
      return first.valueNorm === 'true';
    case 'text':
      return first.valueDisplay;
    case 'choice':
      return first.valueNorm;
    case 'multi':
      return known.map((row) => row.valueNorm);
    case 'list':
      return known.map((row) => row.valueDisplay);
  }
}

function compareBinary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The profile id of a key `profiles.<id>`. */
function profileIdOf(key: string): number | null {
  if (!key.startsWith(PROFILE_OVERRIDE_PREFIX)) return null;
  const id = Number(key.slice(PROFILE_OVERRIDE_PREFIX.length));
  return Number.isInteger(id) && id > 0 ? id : null;
}

function profileScores(current: CurrentEnrichment | null, overrides: Overrides): ProfileScoreRow[] {
  const scores = new Map<number, ProfileScoreRow>();
  if (current !== null) {
    for (const [key, score] of Object.entries(current.payload.profile_scores)) {
      const id = Number(key);
      const version = Object.hasOwn(current.profileVersions, key) ? current.profileVersions[key] : undefined;
      // A score without its version in the snapshot cannot point to its profile version: it has no row.
      if (!Number.isInteger(id) || id <= 0 || version === undefined) continue;
      scores.set(id, {
        profileId: id,
        profileVersion: version,
        enrichmentId: current.id,
        level: score.level,
        effectiveLevel: score.level,
        effectiveSource: 'agent',
        reason: score.reason ?? null,
        scoredAt: current.createdAt,
      });
    }
  }
  for (const [key, entry] of Object.entries(overrides)) {
    const id = profileIdOf(key);
    if (id === null || entry === undefined) continue;
    // `overridesSchema` parsed each `profiles.<id>` entry with the schema of a profile correction.
    const correction = entry as ProfileOverride;
    const agent = scores.get(id);
    scores.set(id, {
      profileId: id,
      profileVersion: correction.profile_version,
      enrichmentId: agent?.enrichmentId ?? null,
      level: agent?.level ?? null,
      effectiveLevel: correction.level,
      effectiveSource: 'override',
      reason: correction.reason,
      scoredAt: agent?.scoredAt ?? null,
    });
  }
  return [...scores.values()].sort((a, b) => a.profileId - b.profileId);
}

/**
 * `person_facts.company_facts_pending` (model §4.6), derived from the rows
 * of `person_fact_values`: a known `company` value has a non-null
 * `employer_key` other than the current employer of the person. Defined
 * once, for the projection and for `recomputeEmployerKeys`.
 */
export function companyFactsPendingOf(
  rows: readonly { scope: string; valueNorm: string; employerKey: string | null }[],
  currentKey: string | null,
): boolean {
  return rows.some(
    (row) =>
      row.scope === 'company' &&
      row.valueNorm !== UNKNOWN_VALUE &&
      row.employerKey !== null &&
      row.employerKey !== currentKey,
  );
}

/**
 * The projection of a person (model §2.3, §4.6): the facts of the
 * configuration of the current enrichment have their rows (the value of the
 * agent, or the correction of the owner); a corrected fact outside that
 * configuration has the rows of its correction; any other fact has no row
 * (`not_searched`). A `company` value carries the employer it was given
 * for: the employer of the payload for the agent, the `employer_key` of the
 * correction otherwise; the decisions `company_facts` are then replayed.
 */
export function projectPerson(input: ProjectionInput): PersonProjection {
  const { current, overrides } = input;
  const keyOf = input.keyOf ?? employerKey;
  const employer = effectiveEmployer(current, overrides, keyOf);
  const agentIdentity: EmployerRef | null =
    current === null || current.payload.employer === UNKNOWN_VALUE
      ? null
      : { name: current.payload.employer.name, domain: current.payload.employer.domain };
  const agentEmployer = agentIdentity === null ? null : keyOf(agentIdentity);

  const definitions = new Map<string, ProjectionFact>();
  for (const fact of current?.facts ?? []) definitions.set(fact.key, fact);
  const correctionDefinitions = new Map<string, ProjectionFact>(definitions);
  for (const fact of input.publishedFacts) correctionDefinitions.set(fact.key, fact);

  const byFact = new Map<string, ObservedRows>();
  for (const fact of current?.facts ?? []) {
    if (factOverrideOf(overrides, fact.key) !== undefined) continue;
    const value =
      current !== null && Object.hasOwn(current.payload.facts, fact.key) ? current.payload.facts[fact.key] : undefined;
    if (value === undefined || current === null) continue;
    byFact.set(fact.key, {
      rows: rows(fact, valuesOf(fact, payloadRaw(value)), agentEmployer),
      observedAt: current.createdAt,
      employer: agentIdentity,
    });
  }
  for (const [key, fact] of correctionDefinitions) {
    const correction = factOverrideOf(overrides, key);
    if (correction === undefined) continue;
    byFact.set(key, {
      rows: rows(fact, valuesOf(fact, correction.value), correction.employer_key ?? null),
      observedAt: new Date(correction.at),
      employer: correction.employer ?? null,
    });
  }
  replayDecisions(byFact, overrides, keyOf);

  const facts: Record<string, EffectiveFactValue> = {};
  const factValues: FactValueRow[] = [];
  const companyEmployers: Record<string, EmployerRef | null> = {};
  for (const [key, { rows: factRows, employer: identity }] of byFact) {
    const first = factRows[0];
    if (first === undefined) continue;
    facts[key] = bareValue({ type: first.factType }, factRows);
    factValues.push(...factRows);
    if (first.scope === 'company') companyEmployers[key] = identity;
  }
  factValues.sort((a, b) => compareBinary(a.factKey, b.factKey) || compareBinary(a.valueNorm, b.valueNorm));

  const currentKey = employer?.key ?? null;
  const companyFactsPending = companyFactsPendingOf(factValues, currentKey);

  return {
    employer,
    factValues,
    facts,
    companyFactsPending,
    profileScores: profileScores(current, overrides),
    companyEmployers,
  };
}

// ---------------------------------------------------------------------------
// The state of a fact, as the list, the export and the MCP read it.

export const factStates = ['known', 'unknown', 'not_searched'] as const;
export type FactState = (typeof factStates)[number];

/** A row of `person_fact_values` as the readers get it. */
export type StoredFactValueRow = Pick<
  FactValueRow,
  'valueNorm' | 'valueDisplay' | 'position' | 'scope' | 'employerKey'
>;

export interface FactReading {
  state: FactState;
  /** The known eligible values, in the order of `position`. */
  values: StoredFactValueRow[];
}

/**
 * The state of one fact of a person (model §4.1, §4.6, fiche 19): no row
 * is `not_searched`; known values that count are `known`; otherwise
 * `unknown`. A `company` value counts only when its `employer_key` is the
 * current `employer_key` of the person (the single rule of eligibility):
 * the values of an earlier employer without a decision read `unknown`.
 */
export function readFact(factRows: readonly StoredFactValueRow[], personEmployerKey: string | null): FactReading {
  if (factRows.length === 0) return { state: 'not_searched', values: [] };
  const values = factRows
    .filter(
      (row) =>
        row.valueNorm !== UNKNOWN_VALUE &&
        (row.scope === 'person' || (row.employerKey !== null && row.employerKey === personEmployerKey)),
    )
    .sort((a, b) => a.position - b.position);
  return values.length === 0 ? { state: 'unknown', values: [] } : { state: 'known', values };
}

/**
 * The value of a known fact as `FactPublic.value` gives it (model §4.1):
 * `bool` a boolean, `text` the text, `choice` the option key, `multi` the
 * option keys and `list` the texts, in the order of `position`.
 */
export function publicFactValue(type: FactType, values: readonly StoredFactValueRow[]): boolean | string | string[] {
  switch (type) {
    case 'bool':
      return values[0]?.valueNorm === 'true';
    case 'text':
      return values[0]?.valueDisplay ?? '';
    case 'choice':
      return values[0]?.valueNorm ?? '';
    case 'multi':
      return values.map((value) => value.valueNorm);
    case 'list':
      return values.map((value) => value.valueDisplay);
  }
}
