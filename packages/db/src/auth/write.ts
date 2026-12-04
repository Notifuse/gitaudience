import type { MemberLocale, MemberRole } from '@gitaudience/shared';
import { and, desc, eq, gt, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { apiTokens, invitations, loginCodes, members, projects, sessions } from '../schema/index.js';
import { type ApiTokenRow, findValidInvitation, type InvitationRow, type MemberRow } from './read.js';

/**
 * Writes of AuthModule (model §2.6): members, invitations, sessions,
 * login_codes, api_tokens. Every function takes the executor first and `now` as a
 * parameter (model §1.10). Codes and links are stored as an HMAC, sessions
 * and invitations as a hash: no secret is ever written in clear.
 */

export type LoginCodeRow = typeof loginCodes.$inferSelect;

/**
 * The member `ROOT_EMAIL`, at every start of the api (model §2.1, P27):
 * `is_root` set to false on any other row, which stays owner; then the
 * address inserted, or set back to an active owner with `is_root`. Run twice,
 * it changes nothing (T10.5).
 */
export async function upsertRootMember(tx: Executor, email: string, now: Date): Promise<MemberRow> {
  await tx
    .update(members)
    .set({ isRoot: false })
    .where(and(eq(members.isRoot, true), ne(members.email, email)));
  const [row] = await tx
    .insert(members)
    .values({ email, role: 'owner', isRoot: true, status: 'active', createdAt: now })
    .onConflictDoUpdate({
      target: members.email,
      set: { role: 'owner', isRoot: true, status: 'active' },
      setWhere: sql`NOT (${members.role} = 'owner' AND ${members.isRoot} AND ${members.status} = 'active')`,
    })
    .returning();
  if (row !== undefined) return row;
  // Already the active root owner: nothing was written.
  const [existing] = await tx.select().from(members).where(eq(members.email, email));
  if (existing === undefined) throw new Error('upsertRootMember: the root member is missing');
  return existing;
}

export interface NewLoginSecret {
  email: string;
  secretHmac: string;
  expiresAt: Date;
  ip: string | null;
}

/**
 * A new code for an address: its previous unconsumed codes are deleted first
 * (one valid code at a time). Two requests for the same address are
 * serialized by a transaction-level advisory lock on the address.
 */
export async function replaceLoginCode(tx: Executor, code: NewLoginSecret): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`login_code:${code.email}`}, 0))`);
  await tx
    .delete(loginCodes)
    .where(and(eq(loginCodes.email, code.email), eq(loginCodes.kind, 'code'), isNull(loginCodes.consumedAt)));
  await tx.insert(loginCodes).values({ ...code, kind: 'code' });
}

/** The token of a `gitaudience login-link` link (fiche 10, 15 minutes, single use). */
export async function insertLoginLink(tx: Executor, link: NewLoginSecret): Promise<void> {
  await tx.insert(loginCodes).values({ ...link, kind: 'link' });
}

/**
 * One verification of a code (fiche 10, #83): a single statement, the same
 * for any address, counts one attempt on the latest code of the address
 * (`kind = code`) that is unconsumed, unexpired at `now` and under
 * `maxAttempts`, and returns it, locked until the end of the transaction.
 * Null when the address has no such code (nothing is written). The right
 * code counts an attempt too; concurrent verifications are serialized on
 * the row, and the conditions are checked again after the wait.
 */
export async function countLoginCodeAttempt(
  tx: Executor,
  email: string,
  now: Date,
  maxAttempts: number,
): Promise<Pick<LoginCodeRow, 'id' | 'secretHmac'> | null> {
  const latest = tx
    .select({ id: loginCodes.id })
    .from(loginCodes)
    .where(and(eq(loginCodes.email, email), eq(loginCodes.kind, 'code'), isNull(loginCodes.consumedAt)))
    .orderBy(desc(loginCodes.id))
    .limit(1);
  const [row] = await tx
    .update(loginCodes)
    .set({ attempts: sql`${loginCodes.attempts} + 1` })
    .where(
      and(
        eq(loginCodes.id, sql`(${latest})`),
        eq(loginCodes.kind, 'code'),
        isNull(loginCodes.consumedAt),
        gt(loginCodes.expiresAt, now),
        lt(loginCodes.attempts, maxAttempts),
      ),
    )
    .returning({ id: loginCodes.id, secretHmac: loginCodes.secretHmac });
  return row ?? null;
}

/** An unconsumed link by its HMAC, locked until the end of the transaction. */
export async function lockLoginLink(tx: Executor, secretHmac: string): Promise<LoginCodeRow | null> {
  const [row] = await tx
    .select()
    .from(loginCodes)
    .where(and(eq(loginCodes.kind, 'link'), eq(loginCodes.secretHmac, secretHmac), isNull(loginCodes.consumedAt)))
    .for('update');
  return row ?? null;
}

export async function consumeLoginCode(tx: Executor, id: number, now: Date): Promise<void> {
  await tx.update(loginCodes).set({ consumedAt: now }).where(eq(loginCodes.id, id));
}

/** After a login, no other code of the address stays valid (a code left by two concurrent requests). */
export async function discardLoginCodes(tx: Executor, email: string): Promise<void> {
  await tx
    .delete(loginCodes)
    .where(and(eq(loginCodes.email, email), eq(loginCodes.kind, 'code'), isNull(loginCodes.consumedAt)));
}

/** Revokes every pending invitation of an address (accepted, replaced, or the member removed). */
async function revokePendingInvitations(tx: Executor, email: string, now: Date): Promise<void> {
  await tx
    .update(invitations)
    .set({ revokedAt: now })
    .where(and(eq(invitations.email, email), isNull(invitations.acceptedAt), isNull(invitations.revokedAt)));
}

/**
 * The first login of an invited address (fiche 10): the latest valid
 * invitation is accepted and the member created with its role (or set back
 * to active with that role, if it had been removed); the other pending
 * invitations of the address are revoked. Null without a valid invitation.
 */
export async function acceptInvitation(tx: Executor, email: string, now: Date): Promise<MemberRow | null> {
  const invitation: InvitationRow | null = await findValidInvitation(tx, email, now);
  if (invitation === null) return null;
  const [accepted] = await tx
    .update(invitations)
    .set({ acceptedAt: now })
    .where(and(eq(invitations.id, invitation.id), isNull(invitations.acceptedAt), isNull(invitations.revokedAt)))
    .returning({ id: invitations.id });
  if (accepted === undefined) return null;
  // An older invitation of the address must not let it in again later (after a removal).
  await revokePendingInvitations(tx, email, now);
  const [member] = await tx
    .insert(members)
    .values({ email, role: invitation.role, status: 'active', createdAt: now })
    .onConflictDoUpdate({ target: members.email, set: { role: invitation.role, status: 'active' } })
    .returning();
  if (member === undefined) throw new Error('acceptInvitation: no member row');
  return member;
}

export async function recordLogin(tx: Executor, memberId: number, now: Date): Promise<void> {
  await tx.update(members).set({ lastLoginAt: now }).where(eq(members.id, memberId));
}

/** A session for a member: the hash of its token, valid until `expiresAt`. */
export async function createSession(
  tx: Executor,
  session: { tokenHash: string; memberId: number; expiresAt: Date },
  now: Date,
): Promise<void> {
  await tx.insert(sessions).values({ ...session, createdAt: now, lastSeenAt: now });
}

/**
 * A request with a session cookie (fiche 10): the session, if it exists and
 * has not expired at `now` and its member is active, is extended (sliding 30
 * days); its member is returned with the role read now. Null otherwise.
 */
export async function touchSession(
  tx: Executor,
  tokenHash: string,
  now: Date,
  expiresAt: Date,
): Promise<MemberRow | null> {
  const [row] = await tx
    .update(sessions)
    .set({ lastSeenAt: now, expiresAt })
    .from(members)
    .where(
      and(
        eq(sessions.tokenHash, tokenHash),
        gt(sessions.expiresAt, now),
        eq(members.id, sessions.memberId),
        eq(members.status, 'active'),
      ),
    )
    .returning({
      id: members.id,
      email: members.email,
      role: members.role,
      isRoot: members.isRoot,
      locale: members.locale,
      status: members.status,
      createdAt: members.createdAt,
      lastLoginAt: members.lastLoginAt,
    });
  return row ?? null;
}

export async function deleteSession(tx: Executor, tokenHash: string): Promise<void> {
  await tx.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

export async function setMemberLocale(tx: Executor, memberId: number, locale: MemberLocale | null): Promise<void> {
  await tx.update(members).set({ locale }).where(eq(members.id, memberId));
}

/** A member locked until the end of the transaction (role change, removal). */
export async function lockMember(tx: Executor, memberId: number): Promise<MemberRow | null> {
  const [row] = await tx.select().from(members).where(eq(members.id, memberId)).for('update');
  return row ?? null;
}

/**
 * The role of a member; the caller has checked it is not the root member
 * being demoted, and holds its row (`lockMember`, FOR UPDATE) in a READ
 * COMMITTED transaction. Any write of `role = member` revokes, here, the
 * active `agent` tokens the member created (#89; a token already revoked
 * keeps its date, `read` tokens stay): a member never holds an agent token,
 * whatever its previous role. A token whose creation waited on the row is
 * refused (`createApiToken`), one created before is seen and revoked here.
 * Back to owner, nothing is given back.
 */
export async function setMemberRole(tx: Executor, memberId: number, role: MemberRole, now: Date): Promise<void> {
  await tx.update(members).set({ role }).where(eq(members.id, memberId));
  if (role !== 'member') return;
  await tx
    .update(apiTokens)
    .set({ revokedAt: now })
    .where(and(eq(apiTokens.createdBy, memberId), eq(apiTokens.scope, 'agent'), isNull(apiTokens.revokedAt)));
}

/**
 * Removes a member (`status = removed`, never deleted), deletes its sessions
 * (fiche 10), revokes the pending invitations of its address, so that an
 * invitation sent earlier cannot bring it back, and revokes the MCP tokens it
 * created (#88; a token already revoked keeps its date). The caller holds
 * the row of the member (`lockMember`, FOR UPDATE) in a READ COMMITTED
 * transaction: a token whose creation waited on that row is refused
 * (`createApiToken`), one created before is seen and revoked here.
 */
export async function removeMember(tx: Executor, memberId: number, now: Date): Promise<void> {
  const [removed] = await tx
    .update(members)
    .set({ status: 'removed' })
    .where(eq(members.id, memberId))
    .returning({ email: members.email });
  await tx.delete(sessions).where(eq(sessions.memberId, memberId));
  if (removed !== undefined) await revokePendingInvitations(tx, removed.email, now);
  await tx
    .update(apiTokens)
    .set({ revokedAt: now })
    .where(and(eq(apiTokens.createdBy, memberId), isNull(apiTokens.revokedAt)));
}

/** A new invitation for an address replaces its pending ones (one valid invitation at a time). */
export async function createInvitation(
  tx: Executor,
  invitation: { email: string; role: MemberRole; invitedBy: number; tokenHash: string; expiresAt: Date },
  now: Date,
): Promise<InvitationRow> {
  await revokePendingInvitations(tx, invitation.email, now);
  const [row] = await tx.insert(invitations).values(invitation).returning();
  if (row === undefined) throw new Error('createInvitation: no row');
  return row;
}

/** Revokes a pending invitation; false if none was pending with this id. */
export async function revokeInvitation(tx: Executor, id: number, now: Date): Promise<boolean> {
  const rows = await tx
    .update(invitations)
    .set({ revokedAt: now })
    .where(and(eq(invitations.id, id), isNull(invitations.acceptedAt), isNull(invitations.revokedAt)))
    .returning({ id: invitations.id });
  return rows.length > 0;
}

export interface NewApiToken {
  projectId: number;
  name: string;
  /** The visible beginning of the token (`ga_live_` and 4 characters). */
  prefix: string;
  /** The SHA-256 of the token: the token itself is never written. */
  hash: string;
  scope: 'agent' | 'read';
  createdBy: number;
}

/** A created token, or why its creator may not create one now (#88, #89). */
export type CreateApiTokenResult = { row: ApiTokenRow } | { refusal: 'unauthenticated' | 'forbidden_role' };

/**
 * A new MCP token (fiche 22), created at `now`. The row of the creator,
 * selected by its id only, is read FOR SHARE: the lock conflicts with the
 * FOR UPDATE of a removal or a role change (`lockMember`), whereas the
 * FOR KEY SHARE of the foreign key does not, so they are ordered. Then, in
 * this order: a creator that is not active is refused `unauthenticated`
 * (#88), one that is not an owner `forbidden_role` (#89): a removed member
 * never keeps a token, a demoted one never an agent token. Run it in a
 * READ COMMITTED transaction.
 */
export async function createApiToken(tx: Executor, token: NewApiToken, now: Date): Promise<CreateApiTokenResult> {
  const [creator] = await tx
    .select({ status: members.status, role: members.role })
    .from(members)
    .where(eq(members.id, token.createdBy))
    .for('share');
  if (creator?.status !== 'active') return { refusal: 'unauthenticated' };
  if (creator.role !== 'owner') return { refusal: 'forbidden_role' };
  const [row] = await tx
    .insert(apiTokens)
    .values({ ...token, createdAt: now })
    .returning();
  if (row === undefined) throw new Error('createApiToken: no row');
  return { row };
}

/**
 * Revokes a token (`revoked_at`, never deleted: `locks.token_id` points to
 * it); a token already revoked keeps its first date. False when no token
 * has this id.
 */
/**
 * The time of the last accepted `/mcp` request of a token (#88, model §4.1):
 * one conditional statement, written at the first use and then at most once a
 * minute, never for a revoked token; written at once when the MCP server of
 * its project was renamed since its last use (#131, step 3 of MCP agent).
 * True when it wrote.
 */
export async function touchApiToken(db: Executor, id: number, now: Date): Promise<boolean> {
  const minuteBefore = new Date(now.getTime() - 60_000);
  const rows = await db
    .update(apiTokens)
    .set({ lastUsedAt: now })
    .where(
      and(
        eq(apiTokens.id, id),
        isNull(apiTokens.revokedAt),
        or(
          isNull(apiTokens.lastUsedAt),
          lte(apiTokens.lastUsedAt, minuteBefore),
          sql`exists (select 1 from ${projects} where ${projects.id} = ${apiTokens.projectId} and ${projects.mcpServerNameChangedAt} >= ${apiTokens.lastUsedAt})`,
        ),
      ),
    )
    .returning({ id: apiTokens.id });
  return rows.length > 0;
}

export async function revokeApiToken(tx: Executor, projectId: number, id: number, now: Date): Promise<boolean> {
  const rows = await tx
    .update(apiTokens)
    .set({ revokedAt: sql`coalesce(${apiTokens.revokedAt}, ${now.toISOString()}::timestamptz)` })
    .where(and(eq(apiTokens.projectId, projectId), eq(apiTokens.id, id)))
    .returning({ id: apiTokens.id });
  return rows.length > 0;
}

export interface PurgeRules {
  /** Codes and links are deleted this long after their expiry. */
  loginCodesAfterMs: number;
  /** Invitations (accepted, revoked or not) are deleted this long after their expiry. */
  invitationsAfterMs: number;
}

export interface PurgeCounts {
  loginCodes: number;
  sessions: number;
  invitations: number;
}

/**
 * `maintenance.purge` (fiche 03, #83), in the caller's transaction: the
 * `login_codes` (codes and links, consumed or not) expired for more than
 * `loginCodesAfterMs`, the expired sessions (the rule of `touchSession`,
 * which needs `expires_at > now`), and the invitations expired for more than
 * `invitationsAfterMs`. Members are never touched. Each deletion uses the
 * index on `expires_at` of its table.
 */
export async function purgeExpiredLogins(tx: Executor, now: Date, rules: PurgeRules): Promise<PurgeCounts> {
  const codes = await tx
    .delete(loginCodes)
    .where(lt(loginCodes.expiresAt, new Date(now.getTime() - rules.loginCodesAfterMs)))
    .returning({ id: loginCodes.id });
  const expiredSessions = await tx.delete(sessions).where(lte(sessions.expiresAt, now)).returning({ id: sessions.id });
  const oldInvitations = await tx
    .delete(invitations)
    .where(lt(invitations.expiresAt, new Date(now.getTime() - rules.invitationsAfterMs)))
    .returning({ id: invitations.id });
  return { loginCodes: codes.length, sessions: expiredSessions.length, invitations: oldInvitations.length };
}
