import { check, index, integer, pgTable, text, timestamp, unique, uniqueIndex } from 'drizzle-orm/pg-core';
import { inList } from './checks.js';
import { members, tokenScopes } from './members.js';
import { projects } from './projects.js';

export {
  invitations,
  loginCodeKinds,
  loginCodes,
  memberLocales,
  memberRoles,
  memberStatuses,
  members,
  sessions,
  tokenScopes,
} from './members.js';

/**
 * `api_tokens` (model §2.1, fiche 22): MCP tokens scoped to a project, stored
 * as a SHA-256 hash; revoked, never deleted (except via project cascade).
 * `UNIQUE (id, project_id)` is referenced by `locks` and `enrichments`.
 */
export const apiTokens = pgTable(
  'api_tokens',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    prefix: text().notNull(),
    hash: text().notNull(),
    scope: text().notNull(),
    createdBy: integer()
      .notNull()
      .references(() => members.id),
    lastUsedAt: timestamp({ withTimezone: true }),
    revokedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('api_tokens_hash_key').on(t.hash),
    unique('api_tokens_id_project_id_key').on(t.id, t.projectId),
    index('api_tokens_project_id').on(t.projectId),
    index('api_tokens_created_by').on(t.createdBy),
    check('api_tokens_scope_check', inList(t.scope, tokenScopes)),
  ],
);
