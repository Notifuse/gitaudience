import { CHECK_ORIGIN } from '@gitaudience/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  browserSponsorLang,
  clearSponsorCache,
  fetchSponsorBanner,
  parseSponsorBanner,
  resolveCheckOrigin,
  SPONSOR_CACHE_TTL_MS,
  sponsorRequestUrl,
} from './sponsor.js';

describe('Sponsor banner client (fiche 26, T04.26, T26.7–T26.9)', () => {
  afterEach(() => {
    clearSponsorCache();
    vi.restoreAllMocks();
  });

  it('T26.9 derives lang strictly from navigator.language (independent of UI language)', () => {
    expect(browserSponsorLang('fr-FR')).toBe('fr');
    expect(browserSponsorLang('fr')).toBe('fr');
    expect(browserSponsorLang('FR-CA')).toBe('fr');
    expect(browserSponsorLang('en-US')).toBe('en');
    expect(browserSponsorLang('de-DE')).toBe('en');
    expect(browserSponsorLang(undefined)).toBe('en');
  });

  it('resolves check origin from meta tag in production and VITE_DEV_CHECK_URL in dev', () => {
    expect(resolveCheckOrigin({ isDev: false, metaContent: 'https://check.gitaudience.com' })).toBe(
      'https://check.gitaudience.com',
    );
    expect(resolveCheckOrigin({ isDev: false, metaContent: 'http://evil.example' })).toBe(CHECK_ORIGIN);
    // Only the single check origin is accepted from the meta tag (#138).
    expect(resolveCheckOrigin({ isDev: false, metaContent: 'https://checkdev.gitaudience.com' })).toBe(CHECK_ORIGIN);
    expect(resolveCheckOrigin({ isDev: false, metaContent: 'https://evil.example' })).toBe(CHECK_ORIGIN);
    expect(resolveCheckOrigin({ isDev: false, metaContent: null })).toBe(CHECK_ORIGIN);
    expect(resolveCheckOrigin({ isDev: true, devUrl: 'http://localhost:4020/' })).toBe('http://localhost:4020');
  });

  it('T04.26 rejects cross-origin logo_url, non-https URLs, or oversized text in production', () => {
    const valid = {
      name: 'Acme Cloud',
      logo_url: 'https://check.gitaudience.com/logos/acme.svg',
      tagline: 'Fast CI for open source teams',
      url: 'https://acme.example',
    };
    expect(parseSponsorBanner(valid, CHECK_ORIGIN, false)).toEqual(valid);
    expect(
      parseSponsorBanner({ ...valid, logo_url: 'https://cdn.other.example/acme.svg' }, CHECK_ORIGIN, false),
    ).toBeNull();
    expect(parseSponsorBanner({ ...valid, url: 'javascript:alert(1)' }, CHECK_ORIGIN, false)).toBeNull();
    expect(parseSponsorBanner({ ...valid, name: 'x'.repeat(41) }, CHECK_ORIGIN, false)).toBeNull();
    expect(parseSponsorBanner({ ...valid, tagline: 'x'.repeat(91) }, CHECK_ORIGIN, false)).toBeNull();
  });

  it('T26.7 sends credentials: omit, caches for 15 minutes, and falls back to null on error or timeout', async () => {
    const valid = {
      name: 'Acme',
      logo_url: 'https://check.gitaudience.com/logos/acme.png',
      tagline: 'Developer infrastructure',
      url: 'https://acme.example',
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify(valid), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      );

    const first = await fetchSponsorBanner({
      origin: CHECK_ORIGIN,
      tz: 'Europe/Paris',
      lang: 'fr',
      isDev: false,
      now: 1000,
      fetchImpl: fetchMock,
    });
    expect(first).toEqual(valid);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      sponsorRequestUrl(CHECK_ORIGIN, 'Europe/Paris', 'fr'),
      expect.objectContaining({ method: 'GET', credentials: 'omit', mode: 'cors' }),
    );

    // Cached within 15 minutes
    const second = await fetchSponsorBanner({
      origin: CHECK_ORIGIN,
      tz: 'Europe/Paris',
      lang: 'fr',
      isDev: false,
      now: 1000 + SPONSOR_CACHE_TTL_MS - 1,
      fetchImpl: fetchMock,
    });
    expect(second).toEqual(valid);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // T26.8 network failure yields null cleanly
    const failingFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error('network down'));
    const failed = await fetchSponsorBanner({
      origin: CHECK_ORIGIN,
      tz: 'America/New_York',
      lang: 'en',
      isDev: false,
      now: 2000,
      fetchImpl: failingFetch,
    });
    expect(failed).toBeNull();
  });
});
