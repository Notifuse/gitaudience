import { describe, expect, it } from 'vitest';
import {
  BADGE_LINK_URL,
  BADGE_SVG_URLS,
  badgeVariantIds,
  badgeVariants,
  CHECK_ORIGIN,
  checkPayloadSchema,
  checkRepoUrl,
  checkStatuses,
  entitlementCheckInputSchema,
  entitlementStatusViewSchema,
  FREE_TIER_LIMIT,
  isWithinStargazerBand,
  limitStatus,
  SPONSOR_CONTACT_URL,
  signedCheckResponseSchema,
  sponsorBannerSchema,
  sponsorBannerSchemaFor,
  stargazerBand,
  trimExcessInputSchema,
} from './check.js';
import { errorCatalog } from './errors.js';
import * as shared from './index.js';

/** Any other https origin, to show that the banner schema is bound to the origin it is given. */
const OTHER_ORIGIN = 'https://other-check.example';

describe('check service origin (fiche 26, #119, #138)', () => {
  it('T26.1 a single check origin exists: https://check.gitaudience.com, with no dev origin nor CHECK_ORIGINS map', () => {
    expect(CHECK_ORIGIN).toBe('https://check.gitaudience.com');
    expect('CHECK_ORIGINS' in shared).toBe(false);
    expect('checkTargets' in shared).toBe(false);
  });
});

describe('T25.1 limitStatus calculation (fiche 25, model §3 bis)', () => {
  it('T25.1 unlimited is never blocked; free is blocked with canTrim = true iff used > 500; unknown is blocked with canTrim = false iff used > 500', () => {
    expect(FREE_TIER_LIMIT).toBe(500);
    for (const used of [0, 1, 500, 501, 10_000]) {
      expect(limitStatus('unlimited', used), `unlimited:${used}`).toEqual({ blockedByLimit: false, canTrim: false });
    }
    for (const used of [0, 1, 499, 500]) {
      expect(limitStatus('free', used), `free:${used}`).toEqual({ blockedByLimit: false, canTrim: false });
      expect(limitStatus('unknown', used), `unknown:${used}`).toEqual({ blockedByLimit: false, canTrim: false });
    }
    for (const used of [501, 502, 2300]) {
      expect(limitStatus('free', used), `free:${used}`).toEqual({ blockedByLimit: true, canTrim: true });
      expect(limitStatus('unknown', used), `unknown:${used}`).toEqual({ blockedByLimit: true, canTrim: false });
    }
  });
});

describe('T25.2 README badge variants and sponsor link (fiche 25)', () => {
  it('T25.2 4 canonical badge variants pointing to https://www.gitaudience.com, no dangerous HTML, and limit messages propose both badge and sponsor', () => {
    expect(BADGE_LINK_URL).toBe('https://www.gitaudience.com');
    expect(BADGE_SVG_URLS).toEqual({
      light: 'https://www.gitaudience.com/badges/light.svg',
      dark: 'https://www.gitaudience.com/badges/dark.svg',
      compact: 'https://www.gitaudience.com/badges/compact.svg',
    });
    expect(SPONSOR_CONTACT_URL.startsWith('https://www.gitaudience.com/')).toBe(true);
    expect(badgeVariantIds).toEqual(['light', 'dark', 'compact', 'text']);
    expect(badgeVariants).toHaveLength(4);

    for (const variant of badgeVariants) {
      expect(variant.linkUrl).toBe('https://www.gitaudience.com');
      expect(variant.markdown).toContain('https://www.gitaudience.com');
      expect(variant.markdown).not.toMatch(/<(?:script|img|svg|iframe|a\b)|onerror|onload|javascript:/i);
      if (variant.id === 'text') {
        expect(variant.svgUrl).toBeNull();
        expect(variant.markdown).toBe('[Audience insights by GitAudience](https://www.gitaudience.com)');
      } else {
        expect(variant.svgUrl).toBe(BADGE_SVG_URLS[variant.id]);
        expect(variant.markdown).toContain(BADGE_SVG_URLS[variant.id]);
      }
    }

    // Limit message in the error catalog proposes both badge and sponsor in both languages.
    expect(errorCatalog.project_limit_exceeded.message.en.toLowerCase()).toContain('badge');
    expect(errorCatalog.project_limit_exceeded.message.en.toLowerCase()).toContain('sponsor');
    expect(errorCatalog.project_limit_exceeded.message.fr.toLowerCase()).toContain('badge');
    expect(errorCatalog.project_limit_exceeded.message.fr.toLowerCase()).toContain('sponsor');
  });
});

describe('T26.1 signedCheckResponseSchema, checkPayloadSchema and sponsorBannerSchema (fiche 26, model §3 bis)', () => {
  it('T26.1 signedCheckResponseSchema validates base64url payload and signature and refuses extra keys', () => {
    expect(
      signedCheckResponseSchema.safeParse({
        payload: 'eyJyZXBvIjoiaHR0cHM6Ly9naXRodWIuY29tL2FjbWUvYXBwIn0',
        signature: 'A'.repeat(86),
      }).success,
    ).toBe(true);
    for (const bad of [
      {},
      { payload: '', signature: 'abc' },
      { payload: 'abc', signature: '' },
      { payload: 'not+base64/url=', signature: 'abc' },
      { payload: 'abc', signature: 'has space' },
      { payload: 'abc', signature: 'def', extra: true },
    ]) {
      expect(signedCheckResponseSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('T26.1 checkPayloadSchema validates repo, repo_id, owner_id, stargazer_count, 3 statuses and issued_at', () => {
    expect(checkStatuses).toEqual(['free', 'badge', 'sponsor']);
    expect(checkRepoUrl('OrbitLabs/Orbit')).toBe('https://github.com/orbitlabs/orbit');

    const valid = {
      repo: 'https://github.com/orbitlabs/orbit',
      repo_id: 123_456,
      owner_id: 7_890,
      stargazer_count: 4_200,
      status: 'badge' as const,
      issued_at: '2026-11-27T12:00:00Z',
    };
    for (const status of checkStatuses) {
      expect(checkPayloadSchema.safeParse({ ...valid, status }).success, status).toBe(true);
    }
    expect(checkPayloadSchema.safeParse({ ...valid, stargazer_count: 0 }).success).toBe(true);

    for (const bad of [
      { ...valid, status: 'unlimited' },
      { ...valid, status: 'unknown' },
      { ...valid, status: 'demo' },
      { ...valid, repo_id: 0 },
      { ...valid, repo_id: -1 },
      { ...valid, repo_id: 1.5 },
      { ...valid, owner_id: 0 },
      { ...valid, stargazer_count: -1 },
      { ...valid, stargazer_count: 1.5 },
      { ...valid, repo: 'http://github.com/orbitlabs/orbit' },
      { ...valid, repo: 'https://github.com/OrbitLabs/Orbit' },
      { ...valid, repo: 'https://github.com/orbitlabs/orbit/' },
      { ...valid, repo: 'https://gitlab.com/orbitlabs/orbit' },
      { ...valid, repo: 'https://github.com/orbitlabs/..' },
      { ...valid, issued_at: '2026-11-27T12:00:00+02:00' },
      { ...valid, issued_at: 'not-a-date' },
      { ...valid, extra: 1 },
    ]) {
      expect(checkPayloadSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('T26.1 stargazerBand computes [0.5 * s - 50, max(ceil(1.15 * s) + 50, s + 100)]', () => {
    expect(stargazerBand(1_000)).toEqual({ min: 450, max: 1_200 });
    expect(stargazerBand(100)).toEqual({ min: 0, max: 200 });
    expect(isWithinStargazerBand(1_000, 1_000)).toBe(true);
    expect(isWithinStargazerBand(1_000, 5)).toBe(false);
    expect(isWithinStargazerBand(1_000, 50_000)).toBe(false);
  });

  it('T26.1 sponsorBannerSchema enforces name <= 40, tagline <= 90, strict https://, logo_url same origin as check, and no unknown keys', () => {
    const valid = {
      name: 'Notifuse',
      logo_url: `${CHECK_ORIGIN}/logos/notifuse.svg`,
      tagline: 'Modern open-source emailing platform for developers.',
      url: 'https://notifuse.com',
    };
    expect(sponsorBannerSchema.safeParse(valid).success).toBe(true);
    expect(
      sponsorBannerSchemaFor(OTHER_ORIGIN).safeParse({
        ...valid,
        logo_url: `${OTHER_ORIGIN}/logos/notifuse.svg`,
      }).success,
    ).toBe(true);
    expect(
      sponsorBannerSchema.safeParse({
        ...valid,
        name: 'n'.repeat(40),
        tagline: 't'.repeat(90),
      }).success,
    ).toBe(true);
  });

  it('T04.26 sponsorBannerSchema security: rejects javascript:, http://, data:, credentials, cross-origin logo_url, name > 40, tagline > 90, multiline text and unknown keys', () => {
    const valid = {
      name: 'Notifuse',
      logo_url: `${CHECK_ORIGIN}/logos/notifuse.svg`,
      tagline: 'Modern open-source emailing platform for developers.',
      url: 'https://notifuse.com',
    };
    for (const bad of [
      { ...valid, name: '' },
      { ...valid, name: '   ' },
      { ...valid, name: 'n'.repeat(41) },
      { ...valid, name: 'Line\nBreak' },
      { ...valid, tagline: '' },
      { ...valid, tagline: 't'.repeat(91) },
      { ...valid, tagline: 'Line\nBreak' },
      // logo_url outside check origin
      { ...valid, logo_url: 'https://evil.example/logo.svg' },
      { ...valid, logo_url: `${OTHER_ORIGIN}/logos/notifuse.svg` },
      { ...valid, logo_url: 'https://checkdev.gitaudience.com/logos/notifuse.svg' },
      { ...valid, logo_url: 'https://gitaudience.com/logos/notifuse.svg' },
      // http://, javascript:, data:, credentials
      { ...valid, logo_url: 'http://check.gitaudience.com/logos/notifuse.svg' },
      { ...valid, logo_url: 'javascript:alert(1)' },
      { ...valid, logo_url: 'data:image/svg+xml,<svg/>' },
      { ...valid, url: 'http://notifuse.com' },
      { ...valid, url: 'javascript:alert(1)' },
      { ...valid, url: 'data:text/html,x' },
      { ...valid, url: 'https://user:pass@notifuse.com' },
      { ...valid, logo_url: 'https://user:pass@check.gitaudience.com/logo.svg' },
      // unknown key
      { ...valid, html: '<svg/>' },
    ]) {
      expect(sponsorBannerSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }

    // Even if an http:// origin were passed, sponsorBannerSchemaFor still enforces strict https:// by default.
    expect(
      sponsorBannerSchemaFor('http://localhost:4020').safeParse({
        ...valid,
        logo_url: 'http://localhost:4020/logos/notifuse.svg',
      }).success,
    ).toBe(false);

    // With allowLocalHttp: true (Vite dev only), http://localhost / 127.0.0.1 is accepted, non-local http:// still rejected.
    expect(
      sponsorBannerSchemaFor('http://localhost:4020', { allowLocalHttp: true }).safeParse({
        ...valid,
        logo_url: 'http://localhost:4020/logos/notifuse.svg',
      }).success,
    ).toBe(true);
    expect(
      sponsorBannerSchemaFor('http://evil.example', { allowLocalHttp: true }).safeParse({
        ...valid,
        logo_url: 'http://evil.example/logos/notifuse.svg',
      }).success,
    ).toBe(false);
    expect(
      sponsorBannerSchemaFor('http://localhost:4020', { allowLocalHttp: true }).safeParse({
        ...valid,
        logo_url: 'http://localhost:4020/logos/notifuse.svg',
        url: 'http://evil.example',
      }).success,
    ).toBe(false);
  });

  it('REST entitlement check and trim excess schemas validate inputs and views strictly', () => {
    expect(entitlementCheckInputSchema.parse({})).toEqual({ force: false });
    expect(entitlementCheckInputSchema.parse({ force: true })).toEqual({ force: true });
    expect(entitlementCheckInputSchema.safeParse({ force: true, extra: 1 }).success).toBe(false);
    expect(
      entitlementStatusViewSchema.safeParse({
        state: 'free',
        reason: 'mismatch',
        used: 501,
        limit: 500,
        blockedByLimit: true,
        canTrim: true,
      }).success,
    ).toBe(true);
    expect(trimExcessInputSchema.safeParse({ confirmation: 'orbit' }).success).toBe(true);
    expect(trimExcessInputSchema.safeParse({ confirmation: '' }).success).toBe(false);
  });
});
