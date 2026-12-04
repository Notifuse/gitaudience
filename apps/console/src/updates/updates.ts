import {
  compareStrictSemver,
  detectBrowserUpdateLocale,
  isStrictSemver,
  type MemberLocale,
  normalizeUpdateCheck,
  parseStrictSemver,
  type UpdateCheckResponse,
} from '@gitaudience/shared';
import { browserTimeZone, resolveCheckOrigin } from '../sponsor/sponsor.js';

/**
 * Browser-side update-check client against `POST <check-origin>/v1/updates`
 * (fiche 22, fiche 26, #153, T26.16–T26.17):
 * - Same origin resolution as `/v1/sponsor` (`resolveCheckOrigin`, no CSP expansion).
 * - Never sends cookies or `Authorization` (`credentials: 'omit'`).
 * - Skips silently if `installedVersion` is not strict SemVer `MAJOR.MINOR.PATCH`.
 * - Caches valid responses for 24 h and silent failures for 6 h in `localStorage`
 *   (`gitaudience.updateCheck`), revalidating schema & clamping timestamps on read.
 * - Deduplicates concurrent in-flight POST requests by `(origin, version, locale)`.
 */

export const UPDATES_TIMEOUT_MS = 5_000;
export const UPDATES_CACHE_TTL_MS = 24 * 60 * 60_000;
export const UPDATES_FAILURE_RETRY_MS = 6 * 60 * 60_000;
export const UPDATES_FUTURE_SKEW_MS = 60_000;

export const UPDATES_CACHE_KEY = 'gitaudience.updateCheck';
export const UPDATES_IGNORED_KEY = 'gitaudience.updateCheck.ignored';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface CachedUpdateEntry {
  at: number;
  version: string;
  locale: string;
  /** `null` records a recent failed check. */
  response: unknown;
}

export type RememberedUpdateCheck = { kind: 'answer'; response: UpdateCheckResponse } | { kind: 'failed' } | null;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Browser language mapped to GitAudience's 6 console locales (`#152`, `#153`). */
export function browserUpdateLocale(languages?: readonly string[]): MemberLocale {
  if (languages !== undefined) return detectBrowserUpdateLocale(languages);
  if (typeof navigator === 'undefined') return 'en';
  const list = navigator.languages && navigator.languages.length > 0 ? navigator.languages : [navigator.language];
  return detectBrowserUpdateLocale(list);
}

/** Browser IANA timezone, or `""` when unavailable. */
export function browserUpdateTimeZone(): string {
  const tz = browserTimeZone();
  return tz === 'UTC' && typeof Intl === 'undefined' ? '' : tz;
}

/** Builds `POST <origin>/v1/updates`. */
export function updatesRequestUrl(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/v1/updates`;
}

/**
 * Reads the cached answer or recent failure for `(version, locale)` from `localStorage`.
 * Rejects tampered/future-dated entries (`at > now + 60s`), expired entries, and
 * payloads that no longer pass `normalizeUpdateCheck`.
 */
export function readUpdatesCache(
  version: string,
  locale: MemberLocale,
  now = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): RememberedUpdateCheck {
  if (storage === null || !isStrictSemver(version)) return null;
  try {
    const raw = storage.getItem(UPDATES_CACHE_KEY);
    if (raw === null) return null;
    const cached = JSON.parse(raw) as Partial<CachedUpdateEntry>;
    if (
      cached === null ||
      typeof cached !== 'object' ||
      cached.version !== version ||
      cached.locale !== locale ||
      typeof cached.at !== 'number' ||
      !Number.isFinite(cached.at)
    ) {
      return null;
    }
    if (cached.at > now + UPDATES_FUTURE_SKEW_MS) return null;
    const age = Math.max(0, now - cached.at);
    if (cached.response === null) {
      return age <= UPDATES_FAILURE_RETRY_MS ? { kind: 'failed' } : null;
    }
    if (age > UPDATES_CACHE_TTL_MS) return null;
    const normalized = normalizeUpdateCheck(cached.response, version);
    return normalized === null ? null : { kind: 'answer', response: normalized };
  } catch {
    return null;
  }
}

export function writeUpdatesCache(
  version: string,
  locale: MemberLocale,
  response: UpdateCheckResponse | null,
  now = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): void {
  if (storage === null) return;
  try {
    const entry: CachedUpdateEntry = { at: now, version, locale, response };
    storage.setItem(UPDATES_CACHE_KEY, JSON.stringify(entry));
  } catch {
    // Storage unavailable or full: silently fall back to uncached checks.
  }
}

export function readIgnoredVersion(storage: StorageLike | null = defaultStorage()): string | null {
  if (storage === null) return null;
  try {
    const value = storage.getItem(UPDATES_IGNORED_KEY);
    return value !== null && isStrictSemver(value) ? value : null;
  } catch {
    return null;
  }
}

export function writeIgnoredVersion(version: string, storage: StorageLike | null = defaultStorage()): void {
  if (storage === null || !isStrictSemver(version)) return;
  try {
    storage.setItem(UPDATES_IGNORED_KEY, version);
  } catch {
    // Ignoring then lasts only until the page reloads.
  }
}

/**
 * Whether the update card is currently dismissed in this browser (fiche 26, #153):
 * - A security release (`data.security === true`) is NEVER dismissed.
 * - Any release strictly newer than `ignoredVersion` makes the widget reappear.
 */
export function isUpdateDismissed(data: UpdateCheckResponse | null, ignoredVersion: string | null): boolean {
  if (data === null || !data.update_available || data.security || ignoredVersion === null) return false;
  const latest = parseStrictSemver(data.latest);
  const ignored = parseStrictSemver(ignoredVersion);
  if (latest === null || ignored === null) return false;
  return compareStrictSemver(latest, ignored) <= 0;
}

const inFlight = new Map<string, Promise<UpdateCheckResponse | null>>();

export function clearInFlightUpdates(): void {
  inFlight.clear();
}

export interface FetchUpdatesOptions {
  version: string;
  origin?: string;
  locale?: MemberLocale;
  timezone?: string;
  isDev?: boolean;
  now?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  storage?: StorageLike | null;
}

/**
 * Checks for newer releases via `POST <origin>/v1/updates`, with `localStorage`
 * caching, in-flight deduplication and silent error handling.
 */
export async function fetchUpdates(options: FetchUpdatesOptions): Promise<UpdateCheckResponse | null> {
  const { version } = options;
  if (!isStrictSemver(version)) return null;

  const isDev = options.isDev ?? import.meta.env.DEV;
  const origin = options.origin ?? resolveCheckOrigin({ isDev });
  const locale = options.locale ?? browserUpdateLocale();
  const timezone = options.timezone ?? browserUpdateTimeZone();
  const now = options.now ?? Date.now();
  const storage = options.storage !== undefined ? options.storage : defaultStorage();

  const remembered = readUpdatesCache(version, locale, now, storage);
  if (remembered?.kind === 'answer') return remembered.response;
  if (remembered?.kind === 'failed') return null;

  const key = `${origin}|${version}|${locale}`;
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;

  const requestPromise = (async (): Promise<UpdateCheckResponse | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? UPDATES_TIMEOUT_MS);
    const doFetch = options.fetchImpl ?? fetch;

    let normalized: UpdateCheckResponse | null = null;
    try {
      const response = await doFetch(updatesRequestUrl(origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version, locale, timezone }),
        credentials: 'omit',
        mode: 'cors',
        signal: controller.signal,
      });
      if (response.ok) {
        const json: unknown = await response.json();
        normalized = normalizeUpdateCheck(json, version);
      }
    } catch {
      normalized = null;
    } finally {
      clearTimeout(timer);
    }

    writeUpdatesCache(version, locale, normalized, now, storage);
    return normalized;
  })();

  inFlight.set(key, requestPromise);
  try {
    return await requestPromise;
  } finally {
    if (inFlight.get(key) === requestPromise) {
      inFlight.delete(key);
    }
  }
}
