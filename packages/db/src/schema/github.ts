import { alertKinds, githubAppStatuses, githubOwnerTypes, repositorySelections } from '@gitaudience/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { githubRepos } from './catalog.js';
import { inList } from './checks.js';
import { projects } from './projects.js';

export { githubRepos } from './catalog.js';

const timestamptz = () => timestamp({ withTimezone: true });

/**
 * `github_apps` (model §2.1, fiche 11, v17 #116): multi-row table, one private
 * GitHub App per owner account (`owner_github_id`, partial unique index).
 * `owner_github_id` is null only while `status = 'exchanging'`. Secrets are
 * AES-256-GCM encrypted with `SECRET_KEY` (worker only).
 */
export const githubApps = pgTable(
  'github_apps',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    ownerGithubId: bigint({ mode: 'number' }),
    ownerLogin: text().notNull(),
    ownerType: text().notNull(),
    status: text().notNull(),
    exchangeStartedAt: timestamptz(),
    appId: bigint({ mode: 'number' }),
    slug: text(),
    clientId: text(),
    clientSecret: text(),
    privateKey: text(),
    webhookSecret: text(),
    adminToken: text(),
    permissions: jsonb(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('github_apps_owner_github_id_key').on(t.ownerGithubId).where(sql`owner_github_id IS NOT NULL`),
    uniqueIndex('github_apps_exchanging_owner_login_key')
      .on(sql`lower(${t.ownerLogin})`)
      .where(sql`status = 'exchanging'`),
    uniqueIndex('github_apps_app_id_key').on(t.appId).where(sql`app_id IS NOT NULL`),
    check('github_apps_owner_type_check', inList(t.ownerType, githubOwnerTypes)),
    check('github_apps_status_check', inList(t.status, githubAppStatuses)),
    check('github_apps_exchange_started_at', sql`(${t.status} = 'exchanging') = (${t.exchangeStartedAt} IS NOT NULL)`),
    check(
      'github_apps_ready_complete',
      sql`${t.status} <> 'ready' OR (${t.ownerGithubId} IS NOT NULL AND ${t.appId} IS NOT NULL AND ${t.slug} IS NOT NULL AND ${t.privateKey} IS NOT NULL)`,
    ),
  ],
);

/**
 * `github_installations` (model §2.1, v17 #116): installations of each GitHub
 * App, rewritten by `github.installation_refresh`. `repositories` holds
 * `GrantedRepo[]` (`githubId`, `ownerId`, `fullName`, `description`,
 * `stargazerCount`, `isPrivate`).
 */
export const githubInstallations = pgTable(
  'github_installations',
  {
    installationId: bigint({ mode: 'number' }).primaryKey(),
    githubAppId: integer()
      .notNull()
      .references(() => githubApps.id, { onDelete: 'cascade' }),
    accountGithubId: bigint({ mode: 'number' }).notNull(),
    accountLogin: text().notNull(),
    repositorySelection: text().notNull(),
    suspendedAt: timestamptz(),
    repositories: jsonb().notNull().default(sql`'[]'::jsonb`),
  },
  (t) => [
    index('github_installations_github_app_id').on(t.githubAppId),
    index('github_installations_account_github_id').on(t.accountGithubId),
    check('github_installations_selection_check', inList(t.repositorySelection, repositorySelections)),
  ],
);

/**
 * `compare_repos` (model §2.2, v17): competitor / comparison repositories
 * tracked by a project. `github_id` and `github_repo_id` stay null until
 * `github.repo_lookup` answers (unless already known in `github_repos`).
 */
export const compareRepos = pgTable(
  'compare_repos',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    githubId: bigint({ mode: 'number' }),
    githubRepoId: integer().references((): AnyPgColumn => githubRepos.id),
    fullName: text().notNull(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    index('compare_repos_project_id').on(t.projectId),
    index('compare_repos_github_repo_id').on(t.githubRepoId),
    uniqueIndex('compare_repos_project_lower_full_name_key').on(t.projectId, sql`lower(${t.fullName})`),
    uniqueIndex('compare_repos_project_github_id_key').on(t.projectId, t.githubId).where(sql`github_id IS NOT NULL`),
    uniqueIndex('compare_repos_project_github_repo_id_key')
      .on(t.projectId, t.githubRepoId)
      .where(sql`github_repo_id IS NOT NULL`),
  ],
);

/**
 * `alerts` (model §2.2, v17): scoped either to a project (`project_id`) OR to
 * a GitHub App (`github_app_id`), never both nor neither (XOR CHECK).
 */
export const alerts = pgTable(
  'alerts',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer().references(() => projects.id, { onDelete: 'cascade' }),
    githubAppId: integer().references(() => githubApps.id, { onDelete: 'cascade' }),
    kind: text().notNull(),
    key: text().notNull(),
    detail: jsonb().notNull().default(sql`'{}'::jsonb`),
    firstAt: timestamptz().notNull(),
    lastAt: timestamptz().notNull(),
    resolvedAt: timestamptz(),
  },
  (t) => [
    index('alerts_project_id').on(t.projectId),
    index('alerts_github_app_id').on(t.githubAppId),
    uniqueIndex('alerts_open_scope_kind_key')
      .on(sql`coalesce(${t.projectId}, 0)`, sql`coalesce(${t.githubAppId}, 0)`, t.kind, t.key)
      .where(sql`resolved_at IS NULL`),
    check('alerts_scope_xor', sql`(${t.projectId} IS NULL) <> (${t.githubAppId} IS NULL)`),
    check('alerts_kind_check', inList(t.kind, alertKinds)),
  ],
);
