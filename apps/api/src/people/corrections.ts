import {
  COMPANY_FACTS_OVERRIDE,
  type CompanyFactsEntry,
  companyFactsInputSchema,
  DomainError,
  EMPLOYER_OVERRIDE,
  type EmployerCorrection,
  type EmployerRef,
  effectiveEmployer,
  employerCorrectionSchema,
  FACT_OVERRIDE_PREFIX,
  type FactOverride,
  factCorrectionValueSchema,
  type Overrides,
  overrideKind,
  type PersonProjection,
  PROFILE_OVERRIDE_PREFIX,
  profileOverrideInputSchema,
  type StoredPayload,
  UNKNOWN_VALUE,
  valueOverrideInputSchema,
} from '@gitaudience/shared';
import { parseInput } from '../infra/http/parse-input.js';
import type { ListContext } from './list-context.js';

/**
 * The corrections of the owner (fiche 20, « Corrections (v16) », model
 * §4.2, §4.6, §4.8): the entry of `people.overrides` a `PUT` writes, from
 * its body, the published configuration, the active profiles and the
 * current enrichment of the person. `by` and `at` are set by the server.
 * Every refusal is `validation`, before any write.
 */

export interface CorrectionInput {
  field: string;
  body: unknown;
  overrides: Overrides;
  /** The payload of the current enrichment, or null. */
  current: { payload: Pick<StoredPayload, 'employer'> } | null;
  context: ListContext;
  /** The projection of the person before the correction (its values, their employers and identities). */
  projection: Pick<PersonProjection, 'employer' | 'factValues' | 'companyEmployers'>;
  actor: number;
  now: Date;
}

const refuse = (path: string): never => {
  throw new DomainError('validation', { path });
};

function identity(employer: EmployerRef): EmployerCorrection {
  return { name: employer.name, domain: employer.domain };
}

/**
 * The keys of the earlier employers of the values « à confirmer » of the
 * projection: a known `company` value whose key is not the one of the
 * effective employer (model §4.6).
 */
function pendingKeys(projection: CorrectionInput['projection']): string[] {
  const current = projection.employer?.key ?? null;
  return [
    ...new Set(
      projection.factValues.flatMap((row) =>
        row.scope === 'company' &&
        row.valueNorm !== UNKNOWN_VALUE &&
        row.employerKey !== null &&
        row.employerKey !== current
          ? [row.employerKey]
          : [],
      ),
    ),
  ];
}

/**
 * The identities of the earlier employer of a decision (fiche 20: the
 * server sets them): every distinct identity of the values « à confirmer »
 * the decision concerns, in the binary order of their facts (revue de
 * l'étape 9: a key split by a new key function keeps them all); none found
 * is refused (`validation`).
 */
function fromIdentities(projection: CorrectionInput['projection'], fromKey: string): EmployerCorrection[] {
  const facts = [
    ...new Set(
      projection.factValues
        .filter((row) => row.scope === 'company' && row.valueNorm !== UNKNOWN_VALUE && row.employerKey === fromKey)
        .map((row) => row.factKey),
    ),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const found: EmployerCorrection[] = [];
  for (const fact of facts) {
    const employer = projection.companyEmployers[fact];
    if (employer === null || employer === undefined) continue;
    if (!found.some((item) => item.name === employer.name && item.domain === employer.domain)) {
      found.push(identity(employer));
    }
  }
  if (found.length === 0) return refuse('from_employer_key');
  return found;
}

/** The new `people.overrides` after the `PUT` of a correction (fiche 20). */
export function setCorrection(input: CorrectionInput): Overrides {
  const { field, body, overrides, context, actor } = input;
  const at = input.now.toISOString();
  const kind = overrideKind(field);
  if (kind === null || field.length > 100) return refuse('field');
  switch (kind) {
    case 'employer': {
      const { value } = parseInput(valueOverrideInputSchema, body);
      const parsed = employerCorrectionSchema.safeParse(value);
      if (!parsed.success) return refuse('value');
      return { ...overrides, [EMPLOYER_OVERRIDE]: { value: parsed.data, by: actor, at } };
    }
    case 'fact': {
      const key = field.slice(FACT_OVERRIDE_PREFIX.length);
      const fact = context.facts.find((item) => item.key === key);
      if (fact === undefined) return refuse('field');
      const { value } = parseInput(valueOverrideInputSchema, body);
      const parsed = factCorrectionValueSchema(fact).safeParse(value);
      if (!parsed.success) return refuse('value');
      const entry: FactOverride = { value: parsed.data, by: actor, at };
      if (fact.scope === 'company') {
        // The effective employer when the correction is set: its identity, and its key when the function gives one.
        const employer = effectiveEmployer(input.current, overrides);
        if (employer === null) return refuse('employer');
        entry.employer = identity(employer);
        if (employer.key !== null) entry.employer_key = employer.key;
      }
      return { ...overrides, [field]: entry };
    }
    case 'profile': {
      const id = Number(field.slice(PROFILE_OVERRIDE_PREFIX.length));
      const profile = context.profiles.find((item) => item.id === id);
      if (profile === undefined) return refuse('field');
      const parsed = parseInput(profileOverrideInputSchema, body);
      return {
        ...overrides,
        [field]: {
          level: parsed.level,
          reason: parsed.reason ?? null,
          profile_version: profile.version,
          by: actor,
          at,
        },
      };
    }
    case 'company_facts': {
      const parsed = parseInput(companyFactsInputSchema, body);
      if (!pendingKeys(input.projection).includes(parsed.from_employer_key)) return refuse('from_employer_key');
      const employer = effectiveEmployer(input.current, overrides);
      if (parsed.decision === 'confirm' && employer === null) return refuse('decision');
      const entry: CompanyFactsEntry = {
        decision: parsed.decision,
        from_employer_key: parsed.from_employer_key,
        from_employers: fromIdentities(input.projection, parsed.from_employer_key),
        to_employer_key: employer?.key ?? null,
        to_employer: employer === null ? null : identity(employer),
        by: actor,
        at,
      };
      return { ...overrides, [COMPANY_FACTS_OVERRIDE]: [...(overrides.company_facts ?? []), entry] };
    }
  }
}

/**
 * The new `people.overrides` after the `DELETE` of a correction (fiche
 * 20): `employer`, `facts.<key>` and `profiles.<id>` only; a decision
 * `company_facts` is never removed; an absent correction is refused.
 */
export function removeCorrection(overrides: Overrides, field: string): Overrides {
  const kind = overrideKind(field);
  if (kind === null || kind === 'company_facts') return refuse('field');
  if (!Object.hasOwn(overrides, field)) return refuse('field');
  const next: Record<string, unknown> = { ...overrides };
  delete next[field];
  // The same entries, one less: still `Overrides`.
  return next as Overrides;
}
