import type { MemberView } from '@gitaudience/shared';
import { type QueryClient, queryOptions } from '@tanstack/react-query';
import { ApiError } from '../api/client.js';
import { api } from '../api/v17.js';
import { activateLocale } from '../i18n/i18n.js';
import {
  browserLanguages,
  type ConsoleLocale,
  detectLocale,
  readSavedLocale,
  saveBrowserLocale,
} from '../i18n/locale.js';

/**
 * The connected member (`GET /api/auth/me`):
 * - `401` means no valid session (handled by the router → `/login`).
 * - `403 demo_read_only` or `503 demo_preparing` means public demo mode
 *   (no session exists, returns `null`).
 */
export const meQuery = queryOptions({
  queryKey: ['auth', 'me'],
  queryFn: async (): Promise<MemberView | null> => {
    try {
      return await api.me();
    } catch (error) {
      if (error instanceof ApiError && (error.code === 'demo_read_only' || error.code === 'demo_preparing')) {
        return null;
      }
      throw error;
    }
  },
  retry: false,
  staleTime: 60_000,
});

let localeChoiceVersion = 0;

/** Monotonic version incremented on every explicit user language switch. */
export function currentLocaleChoiceVersion(): number {
  return localeChoiceVersion;
}

/** True only if no explicit user language switch happened since `versionBefore`. */
export function shouldApplyFetchedLocale(versionBefore: number): boolean {
  return localeChoiceVersion === versionBefore;
}

/** Saves an explicit locale switch to the browser, the `meQuery` cache, and the server without letting stale replies revert it. */
export function persistMemberLocale(queryClient: QueryClient, nextLocale: ConsoleLocale): void {
  localeChoiceVersion += 1;
  const version = localeChoiceVersion;
  saveBrowserLocale(nextLocale);
  const current = queryClient.getQueryData(meQuery.queryKey);
  if (current !== undefined && current !== null) {
    const optimistic: MemberView = { ...current, locale: nextLocale };
    queryClient.setQueryData(meQuery.queryKey, optimistic);
    void api.setLocale(nextLocale).then(
      (updated) => {
        if (localeChoiceVersion === version) {
          queryClient.setQueryData(meQuery.queryKey, updated);
        }
      },
      () => undefined,
    );
  }
}

/** The language of the interface: the member's choice, else the browser choice (#71, #152, fiche 23). */
export function applyMemberLocale(member: Pick<MemberView, 'locale'> | null): void {
  activateLocale(member?.locale ?? readSavedLocale() ?? detectLocale(browserLanguages()));
}
