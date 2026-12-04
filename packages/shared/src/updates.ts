import { z } from 'zod';
import { type MemberLocale, memberLocales } from './auth.js';

/**
 * Browser-side update check against `POST check.gitaudience.com/v1/updates`
 * (fiche 22, fiche 26, #153, adapted from Notifuse's `updates.notifuse.com`):
 * - Strict SemVer without leading zeros (`MAJOR.MINOR.PATCH`).
 * - Strict URL allowlist on `changelog_url` and `upgrade_url` (`github.com/Notifuse/gitaudience`
 *   or official GitAudience hosts) to prevent phishing via non-dismissible security alerts.
 * - Stripping zod schemas (`z.object`, never `strictObject`) on the response for forward compatibility.
 * - Defensive normalization filtering strictly newer releases, deduplicating, sorting descending,
 *   and preserving `behind` / `security` when the shared 50-release cap is hit.
 */

export const UPDATES_UPGRADE_URL = 'https://github.com/Notifuse/gitaudience#updating';
export const UPDATES_MAX_RELEASES = 50;
export const UPDATES_MAX_BODY_BYTES = 4 * 1024;
export const UPDATES_LOCALES = memberLocales;

export const updateCheckBounds = {
  summaryMax: 400,
  securityNoteMax: 400,
  highlightMax: 240,
  highlightsMaxCount: 10,
  beforeUpgradeMax: 400,
  beforeUpgradeMaxCount: 10,
  urlMax: 2048,
  timezoneMax: 64,
} as const;

const STRICT_SEMVER_PATTERN = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIMEZONE_PATTERN = /^[A-Za-z0-9_+\-/.]{1,64}$/;
const ALLOWED_UPDATE_HOSTS = new Set(['gitaudience.com', 'www.gitaudience.com', 'docs.gitaudience.com']);

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly canonical: string;
}

/** Parses strict `MAJOR.MINOR.PATCH` without leading zeros or suffixes (`1.0.0-rc.1` -> null). */
export function parseStrictSemver(value: string): ParsedSemver | null {
  if (!STRICT_SEMVER_PATTERN.test(value)) return null;
  const parts = value.split('.');
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  const patch = Number(parts[2]);
  return { major, minor, patch, canonical: `${major}.${minor}.${patch}` };
}

/** Whether `value` is a strict `MAJOR.MINOR.PATCH` version string without leading zeros. */
export function isStrictSemver(value: string): boolean {
  return STRICT_SEMVER_PATTERN.test(value);
}

/** Numeric SemVer comparison (`1.10.0 > 1.9.0`): returns -1, 0 or 1. */
export function compareStrictSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return 0;
}

/** Single-line plain text without C0/C1 control characters, Unicode line breaks, or BiDi control characters. */
export function isPlainUpdateText(value: string, max: number): boolean {
  if (value.trim() !== value || value.length === 0 || value.length > max) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return false;
    }
  }
  return true;
}

function isIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Strict URL allowlist for `changelog_url` and `upgrade_url` (fiche 04 threat 25, fiche 26, #153):
 * strict `https://` without credentials, only on `github.com/Notifuse/gitaudience` or an official GitAudience host.
 */
export function isAllowedUpdateUrl(raw: string): boolean {
  if (raw.length === 0 || raw.length > updateCheckBounds.urlMax || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase();
  if (ALLOWED_UPDATE_HOSTS.has(host)) return true;
  if (host === 'github.com') {
    const path = url.pathname.toLowerCase();
    return path === '/notifuse/gitaudience' || path.startsWith('/notifuse/gitaudience/');
  }
  return false;
}

/** Returns `raw` when it passes `isAllowedUpdateUrl`, else `null`. */
export function safeUpdateUrl(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  return isAllowedUpdateUrl(raw) ? raw : null;
}

const strictSemverSchema = z.string().refine(isStrictSemver, 'strict MAJOR.MINOR.PATCH without leading zeros');

const allowedUpdateUrlSchema = z
  .string()
  .max(updateCheckBounds.urlMax)
  .refine(isAllowedUpdateUrl, 'allowed https:// GitAudience or official GitHub repository URL');

function plainTextSchema(max: number) {
  return z
    .string()
    .max(max)
    .refine(
      (value) => isPlainUpdateText(value, max),
      `plain text of 1 to ${max} characters without control/BiDi chars`,
    );
}

/** Body sent by the console to `POST <check>/v1/updates` (fiche 26, #153). */
export const updateCheckRequestSchema = z.strictObject({
  version: strictSemverSchema,
  locale: z.enum(memberLocales),
  timezone: z
    .string()
    .max(updateCheckBounds.timezoneMax)
    .refine((value) => value === '' || TIMEZONE_PATTERN.test(value)),
});
export type UpdateCheckRequest = z.infer<typeof updateCheckRequestSchema>;

/**
 * One release entry returned by `POST /v1/updates` (stripping `z.object` for forward compatibility).
 * Tolerates `security: true` with an empty `security_note` on the client so security alerts are never dropped.
 */
export const updateReleaseSchema = z.object({
  version: strictSemverSchema,
  released_at: z.string().refine(isIsoCalendarDate, 'valid YYYY-MM-DD date'),
  security: z.boolean(),
  security_note: z
    .string()
    .max(updateCheckBounds.securityNoteMax)
    .refine(
      (value) => value === '' || isPlainUpdateText(value, updateCheckBounds.securityNoteMax),
      'empty or plain text without control/BiDi chars',
    ),
  summary: plainTextSchema(updateCheckBounds.summaryMax),
  highlights: z.array(plainTextSchema(updateCheckBounds.highlightMax)).max(updateCheckBounds.highlightsMaxCount),
  before_upgrade: z
    .array(plainTextSchema(updateCheckBounds.beforeUpgradeMax))
    .max(updateCheckBounds.beforeUpgradeMaxCount),
  changelog_url: allowedUpdateUrlSchema,
});
export type UpdateRelease = z.infer<typeof updateReleaseSchema>;

/**
 * Raw response schema of `POST /v1/updates` (`z.object`, stripping unknown keys for forward compatibility).
 * Use `normalizeUpdateCheck(raw, installedVersion)` before consuming in the UI.
 */
export const updateCheckResponseSchema = z.object({
  current: strictSemverSchema,
  latest: strictSemverSchema,
  update_available: z.boolean(),
  behind: z.number().int().min(0),
  security: z.boolean(),
  upgrade_url: allowedUpdateUrlSchema,
  releases: z.array(updateReleaseSchema).max(UPDATES_MAX_RELEASES),
});
export type UpdateCheckResponse = z.infer<typeof updateCheckResponseSchema>;

/**
 * Parses and defensively normalizes an answer of `POST /v1/updates` (or a cached entry)
 * against the actually installed `installedVersion` (fiche 26, #153, T26.16):
 * - Drops releases <= `installedVersion`, deduplicates by version, sorts newest first.
 * - Recomputes `behind`, `security`, `update_available` and `latest` consistently, preserving
 *   `behind` and `security` from the server when the shared `UPDATES_MAX_RELEASES` cap is reached.
 * - Returns `null` if `installedVersion` is not strict SemVer or if validation fails.
 */
export function normalizeUpdateCheck(raw: unknown, installedVersion: string): UpdateCheckResponse | null {
  const installed = parseStrictSemver(installedVersion);
  if (installed === null) return null;
  const parsed = updateCheckResponseSchema.safeParse(raw);
  if (!parsed.success) return null;

  const byVersion = new Map<string, { release: UpdateRelease; semver: ParsedSemver }>();
  for (const release of parsed.data.releases) {
    const semver = parseStrictSemver(release.version);
    if (semver === null) continue;
    if (compareStrictSemver(semver, installed) <= 0) continue;
    if (!byVersion.has(semver.canonical)) {
      byVersion.set(semver.canonical, { release, semver });
    }
  }

  const ordered = [...byVersion.values()]
    .sort((a, b) => compareStrictSemver(b.semver, a.semver))
    .map((entry) => entry.release);

  const capped = ordered.length >= UPDATES_MAX_RELEASES;
  const behind = capped ? Math.max(ordered.length, parsed.data.behind) : ordered.length;
  const security = ordered.some((release) => release.security) || (capped && parsed.data.security);
  const latest = ordered[0]?.version ?? installed.canonical;

  return {
    current: installed.canonical,
    latest,
    update_available: behind > 0,
    behind,
    security,
    upgrade_url: parsed.data.upgrade_url,
    releases: ordered,
  };
}

/**
 * Maps browser BCP 47 language preferences (`navigator.languages` / `navigator.language`)
 * to GitAudience's 6 console locales (`#152`, `#153`, exact primary subtag match, fallback `en`).
 */
export function detectBrowserUpdateLocale(languages: readonly string[] | undefined): MemberLocale {
  if (languages === undefined || languages.length === 0) return 'en';
  for (const raw of languages) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().replace(/_/g, '-').toLowerCase();
    if (normalized === '') continue;
    const primary = normalized.split('-')[0];
    if (primary === 'en') return 'en';
    if (primary === 'fr') return 'fr';
    if (primary === 'de') return 'de';
    if (primary === 'es') return 'es';
    if (primary === 'pt') return 'pt-BR';
    if (primary === 'zh') return 'zh-CN';
  }
  return 'en';
}
