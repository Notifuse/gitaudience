import type {
  EmployerCorrection,
  FactCorrectionValue,
  PersonFact,
  ProfileOverrideInput,
  StoredFact,
} from '@gitaudience/shared';
import { ApiError } from '../api/client.js';

/**
 * The window « Corriger » of the fiche (fiche 20), without React: the value
 * it starts from, and why the api refused it.
 */

export const UNKNOWN = 'unknown';

/** The body of `PUT /api/people/:id/overrides/:field` the window sends (fiche 20). */
export type CorrectionBody = { value: FactCorrectionValue } | { value: EmployerCorrection } | ProfileOverrideInput;

/**
 * The value the window starts from: the effective value of the fact, its
 * values « à confirmer » left out, and, for a `choice` or a `multi`, only the
 * options of the published configuration (an option removed has no box: it
 * would be sent without being seen, and refused).
 */
export function initialCorrection(fact: StoredFact, current: PersonFact): string | boolean | string[] {
  const published = new Set((fact.options ?? []).map((option) => option.key));
  const values = (current.values ?? [])
    .filter((value) => !value.pending)
    .filter((value) => (fact.type === 'choice' || fact.type === 'multi' ? published.has(String(value.value)) : true));
  if (current.state === 'unknown') return UNKNOWN;
  if (current.state !== 'known' || values.length === 0) return fact.type === 'multi' ? [] : UNKNOWN;
  if (fact.type === 'multi' || fact.type === 'list') return values.map((value) => String(value.value));
  return values[0]?.value ?? UNKNOWN;
}

/**
 * Why a correction was refused (`validation`, `details.path` of the api):
 * the fact is no longer published (`field`, E-SG-12), the value does not
 * follow the fact (`value`), a `company` fact without an effective employer
 * (`employer`); anything else: the message of the catalogue.
 */
export function correctionRefusal(error: unknown): 'field' | 'value' | 'employer' | 'other' {
  if (!(error instanceof ApiError) || error.code !== 'validation') return 'other';
  const details = error.details;
  const path = typeof details === 'object' && details !== null && 'path' in details ? details.path : undefined;
  return path === 'field' || path === 'value' || path === 'employer' ? path : 'other';
}
