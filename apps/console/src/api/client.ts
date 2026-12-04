import { type ErrorCode, errorCatalog, type Locale } from '@gitaudience/shared';

/**
 * Transport of the REST API of the instance (same origin, session cookie)
 * and its refusals; endpoints live in `v17.ts`, every answer parsed by its
 * schema in `@gitaudience/shared`.
 */

/**
 * A refusal of the API: the code of the catalog (model §4.9), or
 * `unexpected` for an answer outside it; `check` names the check of a
 * `validation` when the API gives one (`details.check`, fiche 16).
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | 'unexpected',
    readonly check: string | null = null,
    /** `details` of the answer as received (e.g. `profiles` of `profile_without_facts`, `issues` of an import). */
    readonly details: unknown = undefined,
  ) {
    super(`api answered ${status} ${code}`);
    this.name = 'ApiError';
  }
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(errorCatalog, value);
}

/** The error of a refused answer, from its body `{ code, message }`. */
export function apiErrorOf(status: number, body: unknown): ApiError {
  const code = typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined;
  const details = typeof body === 'object' && body !== null && 'details' in body ? body.details : undefined;
  const check = typeof details === 'object' && details !== null && 'check' in details ? details.check : undefined;
  return new ApiError(
    status,
    isErrorCode(code) ? code : 'unexpected',
    typeof check === 'string' ? check : null,
    details,
  );
}

/** The message of a refusal in the language of the interface: the catalog of packages/shared, never a text of the answer. */
export function errorMessage(error: unknown, locale: Locale): string | null {
  if (!(error instanceof ApiError) || error.code === 'unexpected') return null;
  return errorCatalog[error.code].message[locale];
}

function parseJson(text: string): unknown {
  try {
    return text === '' ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `signal`: the request is abandoned with it (a report left, or asked again with other parameters). */
export async function fetchJson(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal === undefined ? {} : { signal }),
  });
  const parsed = parseJson(await response.text());
  if (!response.ok) throw apiErrorOf(response.status, parsed);
  return parsed;
}
