import { z } from 'zod';

/**
 * Login by email and one-time code (fiche 10, model §2.1 and §5): the rules,
 * the role matrix and the REST contract shared by the api and the console.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Durations and limits of the login (model §2.1, §5; fiche 10). */
export const authRules = {
  /** A code is valid 10 minutes, 5 attempts. */
  codeTtlMs: 10 * MINUTE_MS,
  codeMaxAttempts: 5,
  /** A link of `gitaudience login-link` is valid 15 minutes, once. */
  linkTtlMs: 15 * MINUTE_MS,
  /** A session lives 30 days, extended at each use. */
  sessionTtlMs: 30 * DAY_MS,
  /** An invitation is valid 7 days. */
  invitationTtlMs: 7 * DAY_MS,
  /** Code requests: 3 per address per 15 minutes, 20 per IP per hour (sliding windows, any address). */
  codeRequestsPerAddress: { limit: 3, windowMs: 15 * MINUTE_MS },
  codeRequestsPerIp: { limit: 20, windowMs: 60 * MINUTE_MS },
  /** Failed verifications, any address (#83, the minimum of the v1): 10 per hour per address + IP, 50 per day per address over all IPs. */
  verifyFailuresPerAddressAndIp: { limit: 10, windowMs: 60 * MINUTE_MS },
  verifyFailuresPerAddress: { limit: 50, windowMs: DAY_MS },
  /** `maintenance.purge` (fiche 03, #83): codes and links 24 h after expiry, sessions at expiry, invitations 30 days after expiry. */
  purge: { loginCodesAfterMs: DAY_MS, invitationsAfterMs: 30 * DAY_MS, cron: '0 3 * * *' },
} as const;

export const memberRoles = ['owner', 'member'] as const;
export type MemberRole = (typeof memberRoles)[number];

export const memberLocales = ['en', 'fr', 'de', 'es', 'pt-BR', 'zh-CN'] as const;
export type MemberLocale = (typeof memberLocales)[number];

/** Strict case-sensitive allowlist check for canonical member locales (#152). */
export function isMemberLocale(value: unknown): value is MemberLocale {
  return typeof value === 'string' && (memberLocales as readonly string[]).includes(value);
}

/** Exact BCP 47 primary-language-subtag mapping (#152): never prefix/startsWith matching. */
const PRIMARY_SUBTAG_TO_LOCALE: Readonly<Record<string, MemberLocale>> = {
  en: 'en',
  fr: 'fr',
  de: 'de',
  es: 'es',
  pt: 'pt-BR',
  zh: 'zh-CN',
};

/**
 * Matches a single BCP 47 language tag (e.g. `fr-FR`, `pt_BR`, `zh-Hans-CN`) to one of the 6 supported
 * member locales using exact primary-subtag matching, or `null` when unsupported (#152).
 */
export function matchMemberLocale(tag: string): MemberLocale | null {
  const normalized = tag.trim().toLowerCase().replaceAll('_', '-');
  if (normalized === '') return null;
  const primary = normalized.split('-', 1)[0] ?? '';
  if (Object.hasOwn(PRIMARY_SUBTAG_TO_LOCALE, primary)) {
    return PRIMARY_SUBTAG_TO_LOCALE[primary] ?? null;
  }
  return null;
}

/**
 * Actions of the role matrix (model §2.1, #70, #73), one per row:
 * - `read`: see the reports, the list, the profiles, the notes and the emails; search by email;
 * - `annotate`: notes and labels;
 * - `export`: export the list as CSV, emails included;
 * - `review`: validate, hide or correct a "to review"; set or remove a correction;
 * - `curate`: mark suspect or not suspect, enrich a person again;
 * - `configure`: publish the configuration, requalify, draw again, launch after calibration;
 * - `administer`: create or revoke a token, invite, manage the repositories, the App and `source_url`;
 * - `exclude`: delete and exclude a person.
 *
 * Two more actions, outside the rows: `public` (routes open without a
 * session: login, `GET /health`, `GET /robots.txt`) and `self` (a member's
 * own session and language: who am I, log out, choose the language), which
 * every member may do.
 */
export const roleActions = {
  read: ['owner', 'member'],
  annotate: ['owner', 'member'],
  export: ['owner', 'member'],
  review: ['owner'],
  curate: ['owner'],
  configure: ['owner'],
  administer: ['owner'],
  exclude: ['owner'],
  self: ['owner', 'member'],
} as const satisfies Record<string, readonly MemberRole[]>;

export type MemberAction = keyof typeof roleActions;
export type RouteActionName = 'public' | MemberAction;

/** Whether a role may perform an action of the matrix (`public` needs no role). */
export function roleAllows(role: MemberRole, action: MemberAction): boolean {
  const allowed: readonly MemberRole[] = roleActions[action];
  return allowed.includes(role);
}

/** An address as stored: trimmed, in lower case (model §2: `CHECK (email = lower(email))`). */
export const emailSchema = z
  .string()
  .trim()
  .max(320)
  .transform((value) => value.toLowerCase())
  .pipe(z.email());

/** `POST /api/auth/code`: the address, and the language of the console for the email. */
export const codeRequestSchema = z.object({
  email: emailSchema,
  locale: z.enum(memberLocales).optional(),
});
export type CodeRequest = z.infer<typeof codeRequestSchema>;

/** `POST /api/auth/verify`: the address and the 6-digit code. */
export const codeVerifySchema = z.object({
  email: emailSchema,
  code: z
    .string()
    .trim()
    .regex(/^\d{6}$/),
});
export type CodeVerify = z.infer<typeof codeVerifySchema>;

/** The connected member, as `GET /api/auth/me` and `POST /api/auth/verify` return it. */
export const memberViewSchema = z.object({
  id: z.number().int(),
  email: z.string(),
  role: z.enum(memberRoles),
  isRoot: z.boolean(),
  locale: z.enum(memberLocales).nullable(),
});
export type MemberView = z.infer<typeof memberViewSchema>;

/** `PUT /api/auth/me/locale`: the language of the interface chosen by the member (null: the browser's). */
export const localeChangeSchema = z.object({
  locale: z.enum(memberLocales).nullable(),
});

/** `POST /api/members/invitations` (owner): address, role, and the language of the console for the email. */
export const invitationCreateSchema = z.object({
  email: emailSchema,
  role: z.enum(memberRoles),
  locale: z.enum(memberLocales).optional(),
});
export type InvitationCreate = z.infer<typeof invitationCreateSchema>;

export const invitationViewSchema = z.object({
  id: z.number().int(),
  email: z.string(),
  role: z.enum(memberRoles),
  expiresAt: z.iso.datetime(),
});
export type InvitationView = z.infer<typeof invitationViewSchema>;

/** `GET /api/auth/invitation?token=`: the address the link of an invitation fills in. */
export const invitationPreviewSchema = z.object({ email: z.string() });

/** An active member as Réglages › Membres lists it (fiche 22). */
export const memberListItemSchema = z.object({
  id: z.number().int(),
  email: z.string(),
  role: z.enum(memberRoles),
  isRoot: z.boolean(),
  /** Its MCP tokens not revoked: the removal revokes them (#88). */
  activeTokens: z.number().int().min(0),
  /** Its `agent` tokens not revoked: the demotion revokes them (#89). */
  activeAgentTokens: z.number().int().min(0),
});

/** `GET /api/members` (`read`): the active members, then the pending invitations (fiche 22). */
export const memberListViewSchema = z.object({
  members: z.array(memberListItemSchema),
  invitations: z.array(invitationViewSchema),
});
export type MemberListView = z.infer<typeof memberListViewSchema>;

/** `PATCH /api/members/:id` (owner): the new role. */
export const roleChangeSchema = z.object({ role: z.enum(memberRoles) });

/** Name of the session cookie (HttpOnly, Secure, SameSite=Lax). */
export const SESSION_COOKIE = 'gitaudience_session';
