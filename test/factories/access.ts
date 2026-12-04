import { type Executor, schema } from '@gitaudience/db';
import { sampleCustomersConfig } from '../support/sample-config.js';
import { defineFactory } from './factory.js';
import { ensureDefaultProjectId } from './projects.js';

const publishedAt = new Date('2026-11-01T09:00:00.000Z');

export const memberFactory = defineFactory(schema.members, (n) => ({
  email: `member${n}@example.com`,
  role: 'owner',
}));
export const makeMember = memberFactory.make;

type ApiTokenInsert = typeof schema.apiTokens.$inferInsert;
type ApiTokenRow = typeof schema.apiTokens.$inferSelect;

const apiTokenFactory = defineFactory(schema.apiTokens, (n) => ({
  projectId: 0,
  name: `agent ${n}`,
  prefix: `ga_${n}`,
  hash: `hash-${n}`,
  scope: 'agent',
  createdBy: 0,
}));

export async function makeApiToken(db: Executor, overrides: Partial<ApiTokenInsert> = {}): Promise<ApiTokenRow> {
  const projectId = overrides.projectId ?? (await ensureDefaultProjectId(db));
  const createdBy = overrides.createdBy ?? (await makeMember(db)).id;
  return apiTokenFactory.make(db, { ...overrides, projectId, createdBy });
}

type ConfigVersionInsert = typeof schema.configVersions.$inferInsert;
type ConfigVersionRow = typeof schema.configVersions.$inferSelect;

const configVersionFactory = defineFactory(schema.configVersions, (n) => ({
  projectId: 0,
  version: n,
  config: sampleCustomersConfig(),
  publishedAt,
  publishedBy: 0,
}));

export async function makeConfigVersion(
  db: Executor,
  overrides: Partial<ConfigVersionInsert> = {},
): Promise<ConfigVersionRow> {
  const projectId = overrides.projectId ?? (await ensureDefaultProjectId(db));
  const publishedBy = overrides.publishedBy ?? (await makeMember(db)).id;
  return configVersionFactory.make(db, { ...overrides, projectId, publishedBy });
}

const at = new Date('2026-11-17T09:00:00.000Z');
const DAY_MS = 86_400_000;

type InvitationInsert = typeof schema.invitations.$inferInsert;
type InvitationRow = typeof schema.invitations.$inferSelect;

const invitationFactory = defineFactory(schema.invitations, (n) => ({
  email: `invited${n}@example.com`,
  role: 'member',
  invitedBy: 0,
  tokenHash: `invitation-hash-${n}`,
  expiresAt: new Date(at.getTime() + 7 * DAY_MS),
}));

export async function makeInvitation(db: Executor, overrides: Partial<InvitationInsert> = {}): Promise<InvitationRow> {
  const invitedBy = overrides.invitedBy ?? (await makeMember(db)).id;
  return invitationFactory.make(db, { ...overrides, invitedBy });
}

type SessionInsert = typeof schema.sessions.$inferInsert;
type SessionRow = typeof schema.sessions.$inferSelect;

const sessionFactory = defineFactory(schema.sessions, (n) => ({
  tokenHash: `session-hash-${n}`,
  memberId: 0,
  createdAt: at,
  lastSeenAt: at,
  expiresAt: new Date(at.getTime() + 30 * DAY_MS),
}));

export async function makeSession(db: Executor, overrides: Partial<SessionInsert> = {}): Promise<SessionRow> {
  const memberId = overrides.memberId ?? (await makeMember(db)).id;
  return sessionFactory.make(db, { ...overrides, memberId });
}

export const loginCodeFactory = defineFactory(schema.loginCodes, (n) => ({
  email: `member${n}@example.com`,
  kind: 'code',
  secretHmac: `code-hmac-${n}`,
  expiresAt: new Date(at.getTime() + 10 * 60_000),
}));
export const makeLoginCode = loginCodeFactory.make;

export function resetAccessFactories(): void {
  memberFactory.reset();
  apiTokenFactory.reset();
  configVersionFactory.reset();
  invitationFactory.reset();
  sessionFactory.reset();
  loginCodeFactory.reset();
}
