import { CHECK_ORIGIN, type SponsorBanner, sponsorBannerSchemaFor } from '@gitaudience/shared';

/**
 * Browser-side Sponsor banner client (fiche 26, T04.26, T26.7–T26.9):
 * - Origin resolved from `VITE_DEV_CHECK_URL` in dev (`http://localhost:4020` default),
 *   else from `<meta name="gitaudience-check-origin">` injected by the server when it equals `CHECK_ORIGIN`,
 *   else `CHECK_ORIGIN` (`https://check.gitaudience.com`).
 * - Requests `GET <origin>/v1/sponsor?tz=<IANA>&lang=<en|fr>` with `credentials: 'omit'`,
 *   3 s timeout, 15 min in-memory cache per session.
 * - `lang` is derived strictly from `navigator.language` (independent of console UI locale, T26.9).
 * - Any error, timeout or schema mismatch yields `null` so the UI renders the local Notifuse fallback silently.
 */

export const SPONSOR_TIMEOUT_MS = 3_000;
export const SPONSOR_CACHE_TTL_MS = 15 * 60_000;
export const SPONSOR_META_NAME = 'gitaudience-check-origin';
export const DEFAULT_DEV_CHECK_ORIGIN = 'http://localhost:4020';

export const NOTIFUSE_FALLBACK_URL = 'https://notifuse.com';

export type SponsorLang = 'en' | 'fr';

/** Maps `navigator.language` to `fr` or `en`, independent of the console UI language switch (T26.9). */
export function browserSponsorLang(navigatorLanguage: string | undefined): SponsorLang {
  if (typeof navigatorLanguage !== 'string') return 'en';
  return /^fr\b/i.test(navigatorLanguage.trim()) ? 'fr' : 'en';
}

/** Browser IANA timezone, falling back to `UTC` if unavailable. */
export function browserTimeZone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz.trim() !== '' ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Resolves the active `check` service origin in the browser (fiche 26). */
export function resolveCheckOrigin(options?: {
  isDev?: boolean;
  devUrl?: string | undefined;
  metaContent?: string | null | undefined;
}): string {
  const isDev = options?.isDev ?? import.meta.env.DEV;
  if (isDev) {
    const raw = (options?.devUrl ?? import.meta.env.VITE_DEV_CHECK_URL ?? DEFAULT_DEV_CHECK_ORIGIN).trim();
    return raw.replace(/\/+$/, '') || DEFAULT_DEV_CHECK_ORIGIN;
  }
  const meta =
    options?.metaContent !== undefined
      ? options.metaContent
      : typeof document === 'undefined'
        ? null
        : (document.querySelector(`meta[name="${SPONSOR_META_NAME}"]`)?.getAttribute('content') ?? null);
  if (meta !== null && meta.trim() !== '') {
    try {
      const parsed = new URL(meta.trim());
      // Only the single hardcoded check origin is accepted (#138).
      if (parsed.origin === CHECK_ORIGIN) return parsed.origin;
    } catch {
      // Ignore invalid meta tag and fall back to prod origin.
    }
  }
  return CHECK_ORIGIN;
}

/**
 * Validates a Sponsor banner JSON payload against `sponsorBannerSchemaFor(origin)`
 * (fiche 26, T04.26). In Vite DEV only, allows `http://localhost:*` /
 * `http://127.0.0.1:*` for same-origin `fake-check` while keeping production
 * strictly `https://`.
 */
export function parseSponsorBanner(
  raw: unknown,
  checkOrigin: string,
  isDev = import.meta.env.DEV,
): SponsorBanner | null {
  const parsed = sponsorBannerSchemaFor(checkOrigin, { allowLocalHttp: isDev }).safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Builds `GET <origin>/v1/sponsor?tz=<IANA>&lang=<en|fr>`. */
export function sponsorRequestUrl(origin: string, tz: string, lang: SponsorLang): string {
  const params = new URLSearchParams({ tz, lang });
  return `${origin.replace(/\/+$/, '')}/v1/sponsor?${params.toString()}`;
}

interface CacheEntry {
  banner: SponsorBanner | null;
  expiresAt: number;
}

const sessionCache = new Map<string, CacheEntry>();

export function clearSponsorCache(): void {
  sessionCache.clear();
}

export async function fetchSponsorBanner(options?: {
  origin?: string;
  tz?: string;
  lang?: SponsorLang;
  isDev?: boolean;
  now?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<SponsorBanner | null> {
  const isDev = options?.isDev ?? import.meta.env.DEV;
  const origin = options?.origin ?? resolveCheckOrigin({ isDev });
  const tz = options?.tz ?? browserTimeZone();
  const lang = options?.lang ?? browserSponsorLang(typeof navigator === 'undefined' ? undefined : navigator.language);
  const now = options?.now ?? Date.now();
  const key = `${origin}|${tz}|${lang}`;

  const cached = sessionCache.get(key);
  if (cached !== undefined && now < cached.expiresAt) return cached.banner;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? SPONSOR_TIMEOUT_MS);
  const doFetch = options?.fetchImpl ?? fetch;

  let banner: SponsorBanner | null = null;
  try {
    const response = await doFetch(sponsorRequestUrl(origin, tz, lang), {
      method: 'GET',
      credentials: 'omit',
      mode: 'cors',
      signal: controller.signal,
    });
    if (response.ok) {
      const json: unknown = await response.json();
      banner = parseSponsorBanner(json, origin, isDev);
    }
  } catch {
    banner = null;
  } finally {
    clearTimeout(timer);
  }

  sessionCache.set(key, { banner, expiresAt: now + SPONSOR_CACHE_TTL_MS });
  return banner;
}
