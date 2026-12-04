import { z } from 'zod';
import { parseRepoFullName } from './github.js';
import { syncRunStatuses } from './sync.js';

const TRIM_CONFIRMATION_MAX = 48;

function isSingleLineText(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

/**
 * Free-tier limit (500), README badges, sponsorship, signed Ed25519 check
 * responses and browser Sponsor banner (v17, model §3 bis, fiches 25 & 26,
 * #118, #119, #120, #121). Pure schemas and constants only: cryptographic
 * verification (`node:crypto`) lives in `apps/api`.
 */

/** Free tier cap per project (model §3 bis, fiche 25, #118). */
export const FREE_TIER_LIMIT = 500;

/**
 * The single hardcoded `check` service origin (fiche 26, #119, #138). No other
 * origin exists in the image: local development and tests use `test/fake-check`,
 * injected through `checkEndpoint` by test code only.
 */
export const CHECK_ORIGIN = 'https://check.gitaudience.com';

/** Status values signed by `check.gitaudience.com` (`checkPayloadSchema`, model §3 bis). */
export const checkStatuses = ['free', 'badge', 'sponsor'] as const;
export type CheckStatus = (typeof checkStatuses)[number];

/** In-memory computed entitlement states (never stored in Postgres, model §3 bis, fiche 25). */
export const entitlementStates = ['unlimited', 'free', 'unknown'] as const;
export type EntitlementState = (typeof entitlementStates)[number];

/** In-memory entitlement reasons (model §3 bis, fiche 25). */
export const entitlementReasons = ['badge', 'sponsor', 'demo', 'mismatch'] as const;
export type EntitlementReason = (typeof entitlementReasons)[number];

/**
 * Blocking and trim eligibility from `(state, used)` (fiche 25, T25.1):
 * - `unlimited`: never blocked, never trimmable;
 * - `free`: blocked and trimmable iff `used > 500`;
 * - `unknown`: blocked iff `used > 500`, never trimmable (`503 entitlement_check_unavailable`).
 */
export function limitStatus(state: EntitlementState, used: number): { blockedByLimit: boolean; canTrim: boolean } {
  if (state === 'unlimited') return { blockedByLimit: false, canTrim: false };
  const over = used > FREE_TIER_LIMIT;
  return { blockedByLimit: over, canTrim: state === 'free' && over };
}

/** Normalized repository URL sent to and signed by `check.gitaudience.com` (model §3 bis). */
export function checkRepoUrl(fullName: string): string {
  return `https://github.com/${fullName.toLowerCase()}`;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * Signed envelope returned by `GET /v1/check` (model §3 bis, fiche 26, T26.1):
 * `payload` is base64url UTF-8 JSON; `signature` is base64url Ed25519 (64 bytes).
 */
export const signedCheckResponseSchema = z.strictObject({
  payload: z.string().min(1).max(4096).regex(BASE64URL_PATTERN, 'base64url encoded payload'),
  signature: z.string().min(1).max(256).regex(BASE64URL_PATTERN, 'base64url encoded signature'),
});
export type SignedCheckResponse = z.infer<typeof signedCheckResponseSchema>;

function isNormalizedGithubRepoUrl(value: string): boolean {
  if (!value.startsWith('https://github.com/')) return false;
  const rest = value.slice('https://github.com/'.length);
  const parsed = parseRepoFullName(rest);
  return parsed !== null && rest === parsed.toLowerCase();
}

/**
 * Decoded JSON payload of `GET /v1/check` (model §3 bis, fiche 26, T26.1):
 * normalized `repo`, positive integer `repo_id` and `owner_id`, non-negative
 * integer `stargazer_count`, `status` in `free | badge | sponsor`, and UTC
 * ISO-8601 `issued_at`.
 */
export const checkPayloadSchema = z.strictObject({
  repo: z.string().max(300).refine(isNormalizedGithubRepoUrl, 'normalized https://github.com/<owner>/<name>'),
  repo_id: z.number().int().positive(),
  owner_id: z.number().int().positive(),
  stargazer_count: z.number().int().min(0),
  status: z.enum(checkStatuses),
  issued_at: z.iso.datetime(),
});
export type CheckPayload = z.infer<typeof checkPayloadSchema>;

/**
 * Acceptable band of `localStarCount` against `stargazer_count` signed by
 * `check` (model §3 bis, fiche 26, T26.13):
 * `[0.5 * s - 50, max(ceil(1.15 * s) + 50, s + 100)]`.
 */
export function stargazerBand(stargazerCount: number): { min: number; max: number } {
  return {
    min: 0.5 * stargazerCount - 50,
    max: Math.max(Math.ceil(1.15 * stargazerCount) + 50, stargazerCount + 100),
  };
}

/** Whether `localStarCount` lies inside the acceptable band for `stargazerCount`. */
export function isWithinStargazerBand(localStarCount: number, stargazerCount: number): boolean {
  const band = stargazerBand(stargazerCount);
  return localStarCount >= band.min && localStarCount <= band.max;
}

/** Bounds of the browser Sponsor banner response (fiche 26, T26.1, T04.26). */
export const sponsorBannerBounds = {
  nameMax: 40,
  taglineMax: 90,
  urlMax: 2048,
} as const;

const LOCAL_HTTP_HOSTS = new Set(['localhost', '127.0.0.1']);

function parseBannerUrl(value: string, allowLocalHttp: boolean): URL | null {
  if (value.length > sponsorBannerBounds.urlMax || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return url;
  if (allowLocalHttp && url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname)) return url;
  return null;
}

const strictHttpsUrlSchema = z
  .string()
  .max(sponsorBannerBounds.urlMax)
  .refine((value) => parseBannerUrl(value, false) !== null, 'strict https:// URL without credentials');

function bannerText(max: number) {
  return z.string().refine(isSingleLineText, 'one line, without control characters').trim().min(1).max(max);
}

/**
 * Browser Sponsor banner schema bound to the active `check` origin
 * (fiche 26, fiche 04 threat 25, T26.1, T04.26): strict `https://` for `url`
 * and `logo_url`, `logo_url` on the exact same origin as `checkOrigin`,
 * `name` <= 40 chars, `tagline` <= 90 chars, no unknown keys.
 *
 * `allowLocalHttp` (default `false`) allows `http://localhost:*` /
 * `http://127.0.0.1:*` for `logo_url` in Vite `make dev` only; `url` remains
 * strict `https://` (or local `http://` when `allowLocalHttp` is true) and
 * any non-local `http://` is always rejected.
 */
export function sponsorBannerSchemaFor(checkOrigin: string, options?: { allowLocalHttp?: boolean }) {
  const allowLocalHttp = options?.allowLocalHttp === true;
  const expected = parseBannerUrl(checkOrigin, allowLocalHttp)?.origin ?? null;
  const targetUrlSchema = allowLocalHttp
    ? z
        .string()
        .max(sponsorBannerBounds.urlMax)
        .refine(
          (value) => parseBannerUrl(value, true) !== null,
          'https:// URL (or local http:// in dev) without credentials',
        )
    : strictHttpsUrlSchema;
  return z.strictObject({
    name: bannerText(sponsorBannerBounds.nameMax),
    logo_url: targetUrlSchema.refine((value) => {
      if (expected === null) return false;
      const parsed = parseBannerUrl(value, allowLocalHttp);
      return parsed !== null && parsed.origin === expected;
    }, 'logo_url must be https:// on the same origin as the check service'),
    tagline: bannerText(sponsorBannerBounds.taglineMax),
    url: targetUrlSchema,
  });
}

/** Default Sponsor banner schema targeting production `https://check.gitaudience.com`. */
export const sponsorBannerSchema = sponsorBannerSchemaFor(CHECK_ORIGIN);
export type SponsorBanner = z.infer<typeof sponsorBannerSchema>;

/** Canonical target URL of all README badges (fiche 25, T25.2). */
export const BADGE_LINK_URL = 'https://www.gitaudience.com';

/**
 * External URLs on `gitaudience.com` confirmed for merge to `main` (T26.15).
 */
export const EXTERNAL_VALUES_PROVISIONAL = false as const;

/** Canonical SVG URLs for the 3 graphical README badge variants (fiche 25). */
export const BADGE_SVG_URLS = {
  light: 'https://www.gitaudience.com/badges/light.svg',
  dark: 'https://www.gitaudience.com/badges/dark.svg',
  compact: 'https://www.gitaudience.com/badges/compact.svg',
} as const;

/** Sponsor contact form URL on `gitaudience.com` (fiche 25 & 26). */
export const SPONSOR_CONTACT_URL = 'https://www.gitaudience.com/contact?topic=sponsor';

export const badgeVariantIds = ['light', 'dark', 'compact', 'text'] as const;
export type BadgeVariantId = (typeof badgeVariantIds)[number];

export interface BadgeVariant {
  readonly id: BadgeVariantId;
  readonly svgUrl: string | null;
  readonly linkUrl: typeof BADGE_LINK_URL;
  readonly markdown: string;
}

const BADGE_ALT = 'Audience insights by GitAudience';

/** The 4 README badge variants (fiche 25, T25.2): 3 SVG badges + 1 plain Markdown link, zero HTML. */
export const badgeVariants: readonly BadgeVariant[] = [
  {
    id: 'light',
    svgUrl: BADGE_SVG_URLS.light,
    linkUrl: BADGE_LINK_URL,
    markdown: `[![${BADGE_ALT}](${BADGE_SVG_URLS.light})](${BADGE_LINK_URL})`,
  },
  {
    id: 'dark',
    svgUrl: BADGE_SVG_URLS.dark,
    linkUrl: BADGE_LINK_URL,
    markdown: `[![${BADGE_ALT}](${BADGE_SVG_URLS.dark})](${BADGE_LINK_URL})`,
  },
  {
    id: 'compact',
    svgUrl: BADGE_SVG_URLS.compact,
    linkUrl: BADGE_LINK_URL,
    markdown: `[![${BADGE_ALT}](${BADGE_SVG_URLS.compact})](${BADGE_LINK_URL})`,
  },
  {
    id: 'text',
    svgUrl: null,
    linkUrl: BADGE_LINK_URL,
    markdown: `[${BADGE_ALT}](${BADGE_LINK_URL})`,
  },
] as const;

/** `POST /api/projects/:slug/entitlement/check` (fiche 25 & 26). */
export const entitlementCheckInputSchema = z.strictObject({
  force: z.boolean().default(false),
});
export type EntitlementCheckInput = z.infer<typeof entitlementCheckInputSchema>;

/** Entitlement status returned by `GET /api/projects/:slug` and `POST /api/projects/:slug/entitlement/check`. */
export const entitlementStatusViewSchema = z.strictObject({
  state: z.enum(entitlementStates),
  reason: z.enum(entitlementReasons).nullable(),
  used: z.number().int().min(0),
  limit: z.literal(FREE_TIER_LIMIT),
  blockedByLimit: z.boolean(),
  canTrim: z.boolean(),
});
export type EntitlementStatusView = z.infer<typeof entitlementStatusViewSchema>;

/** `POST /api/projects/:slug/enrichment/trim` (owner, `configure`, fiche 25). */
export const trimExcessInputSchema = z.strictObject({
  confirmation: z.string().min(1).max(TRIM_CONFIRMATION_MAX),
});
export type TrimExcessInput = z.infer<typeof trimExcessInputSchema>;

/** `POST /api/projects/:slug/enrichment/trim` response (202 new, 200 already running, fiche 25). */
export const trimExcessViewSchema = z.strictObject({
  runId: z.number().int().positive(),
  expected: z.number().int().min(0),
});
export type TrimExcessView = z.infer<typeof trimExcessViewSchema>;

/** `GET /api/projects/:slug/enrichment/trim/:runId` response (fiche 25). */
export const trimRunViewSchema = z.strictObject({
  runId: z.number().int().positive(),
  status: z.enum(syncRunStatuses),
  expected: z.number().int().min(0),
  done: z.number().int().min(0),
  error: z.string().nullable(),
});
export type TrimRunView = z.infer<typeof trimRunViewSchema>;
