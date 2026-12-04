import { isMemberLocale, type MemberLocale, matchMemberLocale, memberLocales } from '@gitaudience/shared';

export type ConsoleLocale = MemberLocale;

export const supportedLocales: readonly ConsoleLocale[] = memberLocales;

const STORAGE_KEY = 'gitaudience:locale';

/** Strictly resolves any runtime string (e.g. `i18n.locale`) to a supported `ConsoleLocale`, defaulting to `'en'`. */
export function normalizeConsoleLocale(value: string | null | undefined): ConsoleLocale {
  return isMemberLocale(value) ? value : 'en';
}

/** Reads a browser-persisted language choice (used in public demo mode, fiche 23). */
export function readSavedLocale(): ConsoleLocale | null {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return null;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isMemberLocale(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** Persists a language choice in browser storage (used in public demo mode, fiche 23). */
export function saveBrowserLocale(locale: ConsoleLocale): void {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return;
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Storage unavailable (private browsing / restricted context): keep in memory only.
  }
}

/** Browser languages list with fallback to `navigator.language`. */
export function browserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  if (Array.isArray(navigator.languages) && navigator.languages.length > 0) return navigator.languages;
  return typeof navigator.language === 'string' && navigator.language !== '' ? [navigator.language] : [];
}

/**
 * #71, #152: English by default. The browser languages are read in their order of
 * preference: the first entry whose normalized BCP 47 primary language subtag matches
 * one of the 6 supported languages (`en`, `fr`, `de`, `es`, `pt` -> `pt-BR`, `zh` -> `zh-CN`)
 * wins. Uses exact primary subtag matching (never `startsWith`) so ISO 639-3 tags such as
 * `frr`, `est`, `del`, `zha` or `ptp` do not false-match.
 */
export function detectLocale(languages: readonly string[]): ConsoleLocale {
  for (const language of languages) {
    if (typeof language !== 'string') continue;
    const matched = matchMemberLocale(language);
    if (matched !== null) return matched;
  }
  return 'en';
}
