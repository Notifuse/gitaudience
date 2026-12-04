import { createHash } from 'node:crypto';
import { type TokenScope, tokenScopes } from '@gitaudience/shared';
import { and, asc, count, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { apiTokens, invitations, members } from '../schema/index.js';

/**
 * Reads of the login (fiche 10, model §2.1): members, invitations. Codes and
 * sessions are read under a row lock by `auth/write.ts`, in the transaction
 * that writes them.
 */

export type MemberRow = typeof members.$inferSelect;

/**
 * The stored form of a session or invitation token (model §2.1: "jeton
 * haché"): SHA-256 in hexadecimal. The tokens are 32 random bytes, so a
 * plain hash suffices; the api and the generator of fictitious data
 * (fiche 23) hash the same way.
 */
export function storedTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
export type InvitationRow = typeof invitations.$inferSelect;

/** The member with this address (stored in lower case), whatever its status. */
export async function findMemberByEmail(db: Executor, email: string): Promise<MemberRow | null> {
  const [row] = await db.select().from(members).where(eq(members.email, email));
  return row ?? null;
}

export async function findMemberById(db: Executor, id: number): Promise<MemberRow | null> {
  const [row] = await db.select().from(members).where(eq(members.id, id));
  return row ?? null;
}

/** The most recent valid invitation of an address: neither accepted, nor revoked, nor expired at `now`. */
export async function findValidInvitation(db: Executor, email: string, now: Date): Promise<InvitationRow | null> {
  const [row] = await db
    .select()
    .from(invitations)
    .where(
      and(
        eq(invitations.email, email),
        isNull(invitations.acceptedAt),
        isNull(invitations.revokedAt),
        gt(invitations.expiresAt, now),
      ),
    )
    .orderBy(desc(invitations.id))
    .limit(1);
  return row ?? null;
}

/** A valid invitation by the hash of the token of its link (the link fills in the address). */
export async function findValidInvitationByTokenHash(
  db: Executor,
  tokenHash: string,
  now: Date,
): Promise<InvitationRow | null> {
  const [row] = await db
    .select()
    .from(invitations)
    .where(
      and(
        eq(invitations.tokenHash, tokenHash),
        isNull(invitations.acceptedAt),
        isNull(invitations.revokedAt),
        gt(invitations.expiresAt, now),
      ),
    );
  return row ?? null;
}

/** May this address receive a code: an active member, or a valid invitation (fiche 10)? */
export async function addressMayLogIn(db: Executor, email: string, now: Date): Promise<boolean> {
  const member = await findMemberByEmail(db, email);
  if (member?.status === 'active') return true;
  return (await findValidInvitation(db, email, now)) !== null;
}

/** The active owners and their language: the recipients of an alert email (model §2.2, `mail.send`). */
export async function readActiveOwners(db: Executor): Promise<Array<{ email: string; locale: string | null }>> {
  return db
    .select({ email: members.email, locale: members.locale })
    .from(members)
    .where(and(eq(members.role, 'owner'), eq(members.status, 'active')))
    .orderBy(asc(members.id));
}

/** The active members, the root first, then by address (Réglages › Membres, fiche 22). */
export async function readActiveMembers(db: Executor): Promise<MemberRow[]> {
  return db
    .select()
    .from(members)
    .where(eq(members.status, 'active'))
    .orderBy(desc(members.isRoot), asc(members.email));
}

/** The invitations neither accepted, nor revoked, nor expired at `now`, the newest first (fiche 22). */
export async function readPendingInvitations(db: Executor, now: Date): Promise<InvitationRow[]> {
  return db
    .select()
    .from(invitations)
    .where(and(isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, now)))
    .orderBy(desc(invitations.id));
}

export type ApiTokenRow = typeof apiTokens.$inferSelect;

/** The MCP tokens of a project not revoked, the newest first (Réglages › Projet › Accès MCP, fiche 22). */
export async function readActiveApiTokens(db: Executor, projectId: number): Promise<ApiTokenRow[]> {
  return db
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.projectId, projectId), isNull(apiTokens.revokedAt)))
    .orderBy(desc(apiTokens.id));
}

/** The active MCP tokens of a creator: all of them (removal, #88) and the `agent` ones (demotion, #89). */
export interface ActiveTokenCounts {
  active: number;
  agent: number;
}

/** Réglages › Instance › Membres (fiche 22): the active tokens of each creator across all projects, one grouped query. */
export async function countActiveApiTokensByCreator(db: Executor): Promise<Map<number, ActiveTokenCounts>> {
  const rows = await db
    .select({
      createdBy: apiTokens.createdBy,
      active: count(),
      agent: sql<number>`count(*) FILTER (WHERE ${apiTokens.scope} = 'agent')::int`,
    })
    .from(apiTokens)
    .where(isNull(apiTokens.revokedAt))
    .groupBy(apiTokens.createdBy);
  return new Map(rows.map(({ createdBy, active, agent }) => [createdBy, { active, agent }]));
}

const tokenScopeSchema = z.enum(tokenScopes);

/**
 * The token of a `/mcp` request by the hash of its value (index
 * `api_tokens (hash)`), read at each request: a revoked token is refused
 * from the next request on (model §4.1, T22.3). A scope that is not one of
 * `tokenScopes` (the column is `text`) reads as no token.
 */
export async function findActiveApiToken(
  db: Executor,
  hash: string,
): Promise<{ id: number; projectId: number; scope: TokenScope } | null> {
  const [row] = await db
    .select({ id: apiTokens.id, projectId: apiTokens.projectId, scope: apiTokens.scope })
    .from(apiTokens)
    .where(and(eq(apiTokens.hash, hash), isNull(apiTokens.revokedAt)));
  if (row === undefined) return null;
  const scope = tokenScopeSchema.safeParse(row.scope);
  return scope.success ? { id: row.id, projectId: row.projectId, scope: scope.data } : null;
}
