import { describe, expect, it } from 'vitest';
import {
  compareStrictSemver,
  detectBrowserUpdateLocale,
  isAllowedUpdateUrl,
  isPlainUpdateText,
  isStrictSemver,
  normalizeUpdateCheck,
  parseStrictSemver,
  safeUpdateUrl,
  UPDATES_MAX_RELEASES,
  UPDATES_UPGRADE_URL,
  type UpdateCheckResponse,
  type UpdateRelease,
  updateCheckRequestSchema,
  updateCheckResponseSchema,
} from './updates.js';

function makeRelease(overrides: Partial<UpdateRelease> = {}): UpdateRelease {
  return {
    version: '1.4.0',
    released_at: '2026-12-03',
    security: false,
    security_note: '',
    summary: 'Six-language console and improved settings.',
    highlights: ['Interface in six languages', 'Dedicated Profiles tab'],
    before_upgrade: [],
    changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.4.0',
    ...overrides,
  };
}

function makeResponse(overrides: Partial<UpdateCheckResponse> = {}): UpdateCheckResponse {
  return {
    current: '1.2.0',
    latest: '1.4.0',
    update_available: true,
    behind: 1,
    security: false,
    upgrade_url: UPDATES_UPGRADE_URL,
    releases: [makeRelease()],
    ...overrides,
  };
}

describe('T26.16 /v1/updates shared schemas, SemVer, URL allowlist and defensive normalization (fiche 26, #153)', () => {
  it('T26.16 enforces strict SemVer without leading zeros and numeric comparison (1.10.0 > 1.9.0)', () => {
    expect(parseStrictSemver('0.0.0')).toEqual({ major: 0, minor: 0, patch: 0, canonical: '0.0.0' });
    expect(parseStrictSemver('1.10.2')).toEqual({ major: 1, minor: 10, patch: 2, canonical: '1.10.2' });
    for (const bad of ['', 'v1.0.0', '1.0', '01.0.0', '1.02.0', '1.0.03', '1.0.0-rc.1', '1.0.0+sha', '1000000.0.0']) {
      expect(isStrictSemver(bad), bad).toBe(false);
      expect(parseStrictSemver(bad), bad).toBeNull();
    }
    const v19 = parseStrictSemver('1.9.0');
    const v110 = parseStrictSemver('1.10.0');
    const v20 = parseStrictSemver('2.0.0');
    expect(v19).not.toBeNull();
    expect(v110).not.toBeNull();
    expect(v20).not.toBeNull();
    if (v19 && v110 && v20) {
      expect(compareStrictSemver(v110, v19)).toBe(1);
      expect(compareStrictSemver(v19, v110)).toBe(-1);
      expect(compareStrictSemver(v20, v110)).toBe(1);
      expect(compareStrictSemver(v19, v19)).toBe(0);
    }
  });

  it('T26.16 enforces strict URL allowlist on changelog_url and upgrade_url', () => {
    for (const ok of [
      UPDATES_UPGRADE_URL,
      'https://github.com/NOTIFUSE/GitAudience/releases/tag/v1.4.0',
      'https://github.com/Notifuse/gitaudience',
      'https://github.com/Notifuse/gitaudience/releases/tag/v1.4.0',
      'https://github.com/Notifuse/gitaudience/blob/main/CHANGELOG.md#140',
      'https://gitaudience.com/docs/upgrade',
      'https://www.gitaudience.com/changelog',
      'https://docs.gitaudience.com/upgrade',
    ]) {
      expect(isAllowedUpdateUrl(ok), ok).toBe(true);
      expect(safeUpdateUrl(ok), ok).toBe(ok);
    }
    for (const bad of [
      '',
      'http://github.com/Notifuse/gitaudience/releases',
      'https://github.com/Notifuse/gitaudience-evil/releases',
      'https://github.com/other/repo',
      'https://github.com/acme-example/gitaudience/releases/tag/v1.4.0',
      'https://github.com/Notifuse/another-repo',
      'https://github.com/Notifuse/gitaudience.git',
      'https://github.com/Notifuse/gitaudience/../other',
      'https://evil.example/upgrade',
      'https://user:pass@github.com/Notifuse/gitaudience/releases',
      'javascript:alert(1)',
      'data:text/html,hi',
    ]) {
      expect(isAllowedUpdateUrl(bad), bad).toBe(false);
      expect(safeUpdateUrl(bad), bad).toBeNull();
      expect(updateCheckResponseSchema.safeParse(makeResponse({ upgrade_url: bad })).success, bad).toBe(false);
      expect(
        updateCheckResponseSchema.safeParse(makeResponse({ releases: [makeRelease({ changelog_url: bad })] })).success,
        bad,
      ).toBe(false);
    }
  });

  it('T26.16 rejects control and BiDi characters in plain text fields and validates request payload', () => {
    expect(isPlainUpdateText('Normal summary text', 400)).toBe(true);
    for (const bad of [
      '',
      ' leading',
      'trailing ',
      'line\nbreak',
      'tab\there',
      'bidi\u202Eoverride',
      'bidi\u2066isolate',
      'sep\u2028line',
    ]) {
      expect(isPlainUpdateText(bad, 400), JSON.stringify(bad)).toBe(false);
    }
    expect(
      updateCheckResponseSchema.safeParse(makeResponse({ releases: [makeRelease({ summary: 'bad\u202Etext' })] }))
        .success,
    ).toBe(false);
    expect(
      updateCheckRequestSchema.safeParse({ version: '1.2.0', locale: 'pt-BR', timezone: 'America/Sao_Paulo' }).success,
    ).toBe(true);
    expect(updateCheckRequestSchema.safeParse({ version: '1.2.0', locale: 'en', timezone: '' }).success).toBe(true);
    expect(updateCheckRequestSchema.safeParse({ version: '01.2.0', locale: 'en', timezone: '' }).success).toBe(false);
  });

  it('T26.16 strips unknown keys for forward compatibility and normalizes defensively', () => {
    const rawWithExtras: unknown = {
      ...makeResponse({
        behind: 99,
        security: false,
        update_available: false,
      }),
      releases: [
        // Duplicate & unsorted & older-or-equal versions + future unknown field
        { ...makeRelease({ version: '1.1.0' }), future_field: 'ignored' },
        { ...makeRelease({ version: '1.2.0' }), future_field: 'ignored' },
        {
          ...makeRelease({
            version: '1.9.0',
            security: true,
            security_note: '', // Tolerated on client so security alert is never dropped
          }),
          extra_release_meta: 42,
        },
        { ...makeRelease({ version: '1.10.0' }), extra_release_meta: 43 },
        { ...makeRelease({ version: '1.10.0', summary: 'Duplicate ignored' }) },
      ],
      future_root_flag: true,
    };

    const normalized = normalizeUpdateCheck(rawWithExtras, '1.2.0');
    expect(normalized).not.toBeNull();
    expect(normalized?.current).toBe('1.2.0');
    expect(normalized?.latest).toBe('1.10.0');
    expect(normalized?.behind).toBe(2);
    expect(normalized?.update_available).toBe(true);
    expect(normalized?.security).toBe(true);
    expect(normalized?.releases.map((r) => r.version)).toEqual(['1.10.0', '1.9.0']);
    expect('future_root_flag' in (normalized ?? {})).toBe(false);
    expect('extra_release_meta' in (normalized?.releases[0] ?? {})).toBe(false);
  });

  it('T26.16 handles empty catalog, non-semver installed version, and 50-release cap preserving security and behind', () => {
    const empty = normalizeUpdateCheck(
      makeResponse({ current: '1.4.0', latest: '1.4.0', update_available: false, behind: 0, releases: [] }),
      '1.4.0',
    );
    expect(empty).toEqual({
      current: '1.4.0',
      latest: '1.4.0',
      update_available: false,
      behind: 0,
      security: false,
      upgrade_url: UPDATES_UPGRADE_URL,
      releases: [],
    });

    // Non-semver installed version (e.g. dev/rc build) returns null
    expect(normalizeUpdateCheck(makeResponse(), '1.4.0-rc.1')).toBeNull();

    // When 50 releases returned and server reports behind=62 & security=true (older than the 50), both are preserved
    const fifty = Array.from({ length: UPDATES_MAX_RELEASES }, (_, idx) =>
      makeRelease({ version: `1.${62 - idx}.0`, security: false, security_note: '' }),
    );
    const capped = normalizeUpdateCheck(
      makeResponse({ current: '1.0.0', latest: '1.62.0', behind: 62, security: true, releases: fifty }),
      '1.0.0',
    );
    expect(capped?.releases).toHaveLength(UPDATES_MAX_RELEASES);
    expect(capped?.behind).toBe(62);
    expect(capped?.security).toBe(true);
    expect(capped?.latest).toBe('1.62.0');
  });

  it('T26.16 maps browser BCP 47 preferences to the 6 console locales with exact primary subtag matching', () => {
    expect(detectBrowserUpdateLocale(['fr-CA', 'en-US'])).toBe('fr');
    expect(detectBrowserUpdateLocale(['de-AT'])).toBe('de');
    expect(detectBrowserUpdateLocale(['es-419'])).toBe('es');
    expect(detectBrowserUpdateLocale(['pt-PT'])).toBe('pt-BR');
    expect(detectBrowserUpdateLocale(['zh-Hant-TW'])).toBe('zh-CN');
    expect(detectBrowserUpdateLocale(['ja-JP', 'en-GB', 'fr-FR'])).toBe('en');
    expect(detectBrowserUpdateLocale(['ja-JP', 'fr-FR'])).toBe('fr');
    expect(detectBrowserUpdateLocale(['ja-JP'])).toBe('en');
    expect(detectBrowserUpdateLocale([])).toBe('en');
    expect(detectBrowserUpdateLocale(undefined)).toBe('en');
  });
});
