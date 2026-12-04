import { CHECK_ORIGIN, type UpdateCheckResponse } from '@gitaudience/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  browserUpdateLocale,
  clearInFlightUpdates,
  fetchUpdates,
  isUpdateDismissed,
  readIgnoredVersion,
  readUpdatesCache,
  type StorageLike,
  UPDATES_CACHE_KEY,
  UPDATES_CACHE_TTL_MS,
  UPDATES_FAILURE_RETRY_MS,
  UPDATES_FUTURE_SKEW_MS,
  UPDATES_IGNORED_KEY,
  updatesRequestUrl,
  writeIgnoredVersion,
  writeUpdatesCache,
} from './updates.js';

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { store: Map<string, string> } {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
  };
}

function throwingStorage(): StorageLike {
  return {
    getItem: () => {
      throw new Error('storage blocked');
    },
    setItem: () => {
      throw new Error('storage full');
    },
  };
}

function sampleResponse(overrides: Partial<UpdateCheckResponse> = {}): UpdateCheckResponse {
  return {
    current: '1.2.0',
    latest: '1.4.0',
    update_available: true,
    behind: 2,
    security: false,
    upgrade_url: 'https://github.com/Notifuse/gitaudience#updating',
    releases: [
      {
        version: '1.4.0',
        released_at: '2026-12-03',
        security: false,
        security_note: '',
        summary: 'Updates widget.',
        highlights: ['Added check-for-updates widget.'],
        before_upgrade: ['Run `gitaudience migrate` before starting the new image.'],
        changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.4.0',
      },
      {
        version: '1.3.0',
        released_at: '2026-11-20',
        security: false,
        security_note: '',
        summary: 'Six languages.',
        highlights: ['Added 6 console languages.'],
        before_upgrade: [],
        changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.3.0',
      },
    ],
    ...overrides,
  };
}

describe('updates browser client (fiche 22, fiche 26, #153, T26.16)', () => {
  beforeEach(() => {
    clearInFlightUpdates();
  });

  it('T26.16 maps browser languages to the 6 console locales with English fallback', () => {
    expect(browserUpdateLocale(['fr-FR', 'en-US'])).toBe('fr');
    expect(browserUpdateLocale(['pt-BR'])).toBe('pt-BR');
    expect(browserUpdateLocale(['zh-Hans-CN'])).toBe('zh-CN');
    expect(browserUpdateLocale(['de-AT'])).toBe('de');
    expect(browserUpdateLocale(['es-MX'])).toBe('es');
    expect(browserUpdateLocale(['ja-JP'])).toBe('en');
    expect(browserUpdateLocale([])).toBe('en');
  });

  it('T26.16 skips silently without calling fetch when installed version is not strict SemVer', async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const storage = memoryStorage();

    for (const invalid of ['0.0.0-dev', '1.0.0-rc.1', 'v1.2.0', '01.2.0', 'dev', '']) {
      const result = await fetchUpdates({
        version: invalid,
        origin: CHECK_ORIGIN,
        locale: 'fr',
        timezone: 'Europe/Paris',
        fetchImpl: fetchSpy,
        storage,
      });
      expect(result).toBeNull();
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(storage.store.size).toBe(0);
  });

  it('T26.16 POSTs to /v1/updates with credentials: omit, deduplicates in-flight calls and caches 24 h', async () => {
    const now = 1_700_000_000_000;
    const storage = memoryStorage();
    const payload = sampleResponse();
    let resolveFetch: ((res: Response) => void) | undefined;

    const fetchSpy = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const p1 = fetchUpdates({
      version: '1.2.0',
      origin: CHECK_ORIGIN,
      locale: 'fr',
      timezone: 'Europe/Paris',
      now,
      fetchImpl: fetchSpy,
      storage,
    });
    const p2 = fetchUpdates({
      version: '1.2.0',
      origin: CHECK_ORIGIN,
      locale: 'fr',
      timezone: 'Europe/Paris',
      now,
      fetchImpl: fetchSpy,
      storage,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      updatesRequestUrl(CHECK_ORIGIN),
      expect.objectContaining({
        method: 'POST',
        credentials: 'omit',
        mode: 'cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: '1.2.0', locale: 'fr', timezone: 'Europe/Paris' }),
      }),
    );

    resolveFetch?.(
      new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(payload);
    expect(r2).toEqual(payload);

    // Within 24 h: served from cache without calling fetch again.
    const cached = await fetchUpdates({
      version: '1.2.0',
      origin: CHECK_ORIGIN,
      locale: 'fr',
      timezone: 'Europe/Paris',
      now: now + UPDATES_CACHE_TTL_MS - 1_000,
      fetchImpl: fetchSpy,
      storage,
    });
    expect(cached).toEqual(payload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Invalidated when version or locale changes, or after 24 h.
    expect(readUpdatesCache('1.2.1', 'fr', now + 1_000, storage)).toBeNull();
    expect(readUpdatesCache('1.2.0', 'en', now + 1_000, storage)).toBeNull();
    expect(readUpdatesCache('1.2.0', 'fr', now + UPDATES_CACHE_TTL_MS + 1, storage)).toBeNull();
  });

  it('T26.16 caches silent failures for 6 h and retries afterwards', async () => {
    const now = 1_700_000_000_000;
    const storage = memoryStorage();
    const fetchSpy = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('network down'));

    const failed = await fetchUpdates({
      version: '1.2.0',
      origin: CHECK_ORIGIN,
      locale: 'en',
      timezone: 'UTC',
      now,
      fetchImpl: fetchSpy,
      storage,
    });
    expect(failed).toBeNull();
    expect(readUpdatesCache('1.2.0', 'en', now + UPDATES_FAILURE_RETRY_MS - 1_000, storage)).toEqual({
      kind: 'failed',
    });

    // Within 6 h retry backoff: no second network request.
    const stillSilent = await fetchUpdates({
      version: '1.2.0',
      origin: CHECK_ORIGIN,
      locale: 'en',
      timezone: 'UTC',
      now: now + UPDATES_FAILURE_RETRY_MS - 1_000,
      fetchImpl: fetchSpy,
      storage,
    });
    expect(stillSilent).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // After 6 h: retries and stores the valid answer.
    const answer = sampleResponse();
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const recovered = await fetchUpdates({
      version: '1.2.0',
      origin: CHECK_ORIGIN,
      locale: 'en',
      timezone: 'UTC',
      now: now + UPDATES_FAILURE_RETRY_MS + 1_000,
      fetchImpl: fetchSpy,
      storage,
    });
    expect(recovered).toEqual(answer);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('T26.16 rejects tampered future timestamps, invalid JSON and blocked localStorage cleanly', () => {
    const now = 1_700_000_000_000;
    const storage = memoryStorage();
    const payload = sampleResponse();

    // Future-dated cache beyond 60 s skew is rejected.
    writeUpdatesCache('1.2.0', 'en', payload, now + UPDATES_FUTURE_SKEW_MS + 1_000, storage);
    expect(readUpdatesCache('1.2.0', 'en', now, storage)).toBeNull();

    // Slight clock jitter within 60 s is clamped cleanly to age 0.
    writeUpdatesCache('1.2.0', 'en', payload, now + 10_000, storage);
    expect(readUpdatesCache('1.2.0', 'en', now, storage)).toEqual({ kind: 'answer', response: payload });

    // Corrupted JSON or invalid schema in storage is ignored.
    storage.store.set(UPDATES_CACHE_KEY, '{not-json');
    expect(readUpdatesCache('1.2.0', 'en', now, storage)).toBeNull();
    storage.store.set(UPDATES_CACHE_KEY, JSON.stringify({ at: now, version: '1.2.0', locale: 'en', response: {} }));
    expect(readUpdatesCache('1.2.0', 'en', now, storage)).toBeNull();

    // Throwing localStorage never propagates.
    const broken = throwingStorage();
    expect(() => writeUpdatesCache('1.2.0', 'en', payload, now, broken)).not.toThrow();
    expect(readUpdatesCache('1.2.0', 'en', now, broken)).toBeNull();
    expect(() => writeIgnoredVersion('1.4.0', broken)).not.toThrow();
    expect(readIgnoredVersion(broken)).toBeNull();
  });

  it('T26.16 handles ignored versions: collapses until a newer release arrives, never dismisses security fixes', () => {
    const storage = memoryStorage();
    writeIgnoredVersion('1.4.0', storage);
    expect(readIgnoredVersion(storage)).toBe('1.4.0');
    storage.store.set(UPDATES_IGNORED_KEY, 'not-semver');
    expect(readIgnoredVersion(storage)).toBeNull();

    const normal = sampleResponse({ latest: '1.4.0', security: false });
    expect(isUpdateDismissed(normal, null)).toBe(false);
    expect(isUpdateDismissed(normal, '1.4.0')).toBe(true);
    expect(isUpdateDismissed(normal, '1.5.0')).toBe(true);
    // Strictly newer release makes the widget reappear.
    expect(isUpdateDismissed(normal, '1.3.0')).toBe(false);

    // Security update is NEVER dismissible, even if the exact latest version was ignored.
    const security = sampleResponse({ latest: '1.4.0', security: true });
    expect(isUpdateDismissed(security, '1.4.0')).toBe(false);
    expect(isUpdateDismissed(security, '1.5.0')).toBe(false);
  });
});
