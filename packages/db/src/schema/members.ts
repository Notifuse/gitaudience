import { memberLocales } from '@gitaudience/shared';
import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { inList } from './checks.js';

export { memberLocales };
export const memberRoles = ['owner', 'member'] as const;
export const memberStatuses = ['active', 'removed'] as const;
export const tokenScopes = ['agent', 'read'] as const;
export const loginCodeKinds = ['code', 'link'] as const;

/** `members` (model §2.1, shared across the instance). Members are never deleted: `status = removed`. */
export const members = pgTable(
  'members',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    email: text().notNull().unique('members_email_key'),
    role: text().notNull(),
    isRoot: boolean().notNull().default(false),
    locale: text(),
    status: text().notNull().default('active'),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    lastLoginAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    check('members_email_lower', sql`${t.email} = lower(${t.email})`),
    check('members_role_check', inList(t.role, memberRoles)),
    check('members_locale_check', inList(t.locale, memberLocales)),
    check('members_status_check', inList(t.status, memberStatuses)),
    // A single root member (ROOT_EMAIL).
    uniqueIndex('members_single_root').on(t.isRoot).where(sql`is_root`),
  ],
);

/**
 * `invitations` (model §2.1, fiche 10, shared across the instance): an owner
 * invites an address with a role; valid 7 days; accepted at first login or revoked.
 */
export const invitations = pgTable(
  'invitations',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    email: text().notNull(),
    role: text().notNull(),
    invitedBy: integer()
      .notNull()
      .references(() => members.id),
    tokenHash: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    acceptedAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    uniqueIndex('invitations_token_hash_key').on(t.tokenHash),
    index('invitations_invited_by').on(t.invitedBy),
    index('invitations_email').on(t.email),
    index('invitations_expires_at').on(t.expiresAt),
    check('invitations_email_lower', sql`${t.email} = lower(${t.email})`),
    check('invitations_role_check', inList(t.role, memberRoles)),
  ],
);

/**
 * `sessions` (model §2.1, fiche 10, shared across the instance): cookie token
 * stored as a hash; valid 30 days, extended on each use.
 */
export const sessions = pgTable(
  'sessions',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    tokenHash: text().notNull(),
    memberId: integer()
      .notNull()
      .references(() => members.id),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    lastSeenAt: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('sessions_token_hash_key').on(t.tokenHash),
    index('sessions_member_id').on(t.memberId),
    index('sessions_expires_at').on(t.expiresAt),
  ],
);

/**
 * `login_codes` (model §2.1, fiche 10, shared across the instance): 6-digit
 * code (`code`, 10 min, 5 attempts) or `gitaudience login-link` (`link`, 15 min).
 */
export const loginCodes = pgTable(
  'login_codes',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    email: text().notNull(),
    kind: text().notNull(),
    secretHmac: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    attempts: integer().notNull().default(0),
    consumedAt: timestamp({ withTimezone: true }),
    ip: text(),
  },
  (t) => [
    index('login_codes_email').on(t.email),
    index('login_codes_link').on(t.secretHmac).where(sql`kind = 'link'`),
    index('login_codes_expires_at').on(t.expiresAt),
    check('login_codes_email_lower', sql`${t.email} = lower(${t.email})`),
    check('login_codes_kind_check', inList(t.kind, loginCodeKinds)),
    check('login_codes_attempts_check', sql`${t.attempts} BETWEEN 0 AND 5`),
  ],
);
