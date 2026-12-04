import { isStrictSemver, type UpdateCheckResponse } from '@gitaudience/shared';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import {
  browserUpdateLocale,
  fetchUpdates,
  isUpdateDismissed,
  readIgnoredVersion,
  UPDATES_CACHE_TTL_MS,
  writeIgnoredVersion,
} from './updates.js';

export interface UpdateCheckState {
  /** Validated answer when enabled and available; always `null` when `enabled` is false. */
  data: UpdateCheckResponse | null;
  /** Whether at least one strictly newer release is available. */
  available: boolean;
  /** Whether the latest release was ignored in this browser and no missing release is a security fix. */
  dismissed: boolean;
  /** Remember in this browser that the given version should be collapsed into the discreet footer link. */
  ignore: (version: string) => void;
}

/**
 * Fetches missing releases from `POST check.gitaudience.com/v1/updates` only when
 * `GET /api/settings/about` granted `checkForUpdates: true` (`owner` only, never on
 * `/login`, never in `DEMO_MODE`, never when `RELEASE_CHECK_ENABLED=false`) AND
 * `version` is strict SemVer `MAJOR.MINOR.PATCH` (fiche 22, fiche 26, #153).
 *
 * When `enabled` is false, `localStorage` is never read or shown (multi-user browser isolation).
 */
export function useUpdateCheck({
  version,
  enabled,
}: {
  version: string | undefined;
  enabled: boolean;
}): UpdateCheckState {
  const canCheck = enabled && version !== undefined && isStrictSemver(version);
  const locale = browserUpdateLocale();
  const [ignoredVersion, setIgnoredVersion] = useState<string | null>(() => (canCheck ? readIgnoredVersion() : null));

  const query = useQuery({
    queryKey: ['v17', 'updates', version ?? '', locale],
    enabled: canCheck,
    staleTime: UPDATES_CACHE_TTL_MS,
    gcTime: UPDATES_CACHE_TTL_MS,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      if (!canCheck || version === undefined) return null;
      return fetchUpdates({ version, locale });
    },
  });

  const ignore = useCallback((targetVersion: string) => {
    writeIgnoredVersion(targetVersion);
    setIgnoredVersion(targetVersion);
  }, []);

  if (!canCheck) {
    return { data: null, available: false, dismissed: false, ignore };
  }

  const data = query.data ?? null;
  const available = data?.update_available === true;
  const dismissed = isUpdateDismissed(data, ignoredVersion ?? readIgnoredVersion());

  return { data, available, dismissed, ignore };
}
