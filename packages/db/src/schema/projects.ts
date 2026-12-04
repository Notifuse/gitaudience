import {
  agentClients,
  DEFAULT_AGENT_CLIENT,
  enrichmentPhases,
  PROJECT_MCP_SERVER_NAME_PATTERN,
  PROJECT_ONBOARDING_START,
  PROJECT_SLUG_PATTERN,
} from '@gitaudience/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { githubRepos } from './catalog.js';
import { inList, matches } from './checks.js';
import { members } from './members.js';

const timestamptz = () => timestamp({ withTimezone: true });

/** `projects.subagent_mode` (model §2.1, #108). */
export const subagentModes = ['tools', 'fallback'] as const;

/**
 * `projects` (model §2.1, fiche 24, #115, #117, #123): one row per public
 * GitHub repository tracked by the instance. Holds project-level settings,
 * onboarding progress (`2..9`), configuration draft/version pointers, MCP
 * server name and subagent verification state, and highlighted reports.
 * Never carries `github_app_id`, `repo_github_id`, `fixture_sample`, nor any
 * `entitlement_*` column (#116, #119, T02.12).
 */
export const projects = pgTable(
  'projects',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    /** URL slug `/p/<slug>/…` (1..48 chars; 6 reserved slugs checked by zod). */
    slug: text().notNull().unique('projects_slug_key'),
    /** Technical catalog row of the project's public repository (`github_repos.id`). */
    githubRepoId: integer()
      .notNull()
      .references(() => githubRepos.id),
    /** GitHub owner numeric id; joined to `github_apps.owner_github_id` (not a FK, tolerates disconnection). */
    repoOwnerGithubId: bigint({ mode: 'number' }).notNull(),
    repoOwnerLogin: text().notNull(),
    repoFullName: text().notNull(),
    /** Public stargazer count written by `github.repo_lookup` on creation and after each closed pass. */
    stargazerCountApi: integer(),
    /** Onboarding steps 2..8 on `/p/<slug>/onboarding`; 9 = done (`ONBOARDING_DONE = 9`). */
    onboardingStep: smallint().notNull().default(PROJECT_ONBOARDING_START),
    /** 1 to 3 cumulative AI goals in canonical order, set at step 2; null between step 1 and step 2. */
    aiGoals: text().array(),
    /** Currently published configuration version; deferred FK `(id, config_version) → config_versions`. */
    configVersion: integer(),
    configDraft: jsonb(),
    configDraftRevision: integer().notNull().default(0),
    profilesRevision: integer().notNull().default(0),
    enrichmentPhase: text().notNull().default('calibration'),
    calibrationSeed: text(),
    enrichmentOpenedAt: timestamptz(),
    /** MCP server name (<= 56 chars, no `__`), unique case-insensitively across projects. */
    mcpServerName: text().notNull(),
    /** Selected MCP client for agent file generation and setup instructions (`claude`, `codex`, `agy`, #125). */
    agentClient: text().notNull().default(DEFAULT_AGENT_CLIENT),
    mcpServerNameChangedAt: timestamptz(),
    mcpServerNameRevision: integer().notNull().default(0),
    subagentToolsCheckedAt: timestamptz(),
    subagentMode: text(),
    subagentToolsMissingAt: timestamptz(),
    highlightedReports: jsonb(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('projects_github_repo_id_key').on(t.githubRepoId),
    index('projects_repo_owner_github_id').on(t.repoOwnerGithubId),
    uniqueIndex('projects_lower_repo_full_name_key').on(sql`lower(${t.repoFullName})`),
    uniqueIndex('projects_lower_mcp_server_name_key').on(sql`lower(${t.mcpServerName})`),
    // DEFERRABLE INITIALLY DEFERRED in the migration (see deferredForeignKeys).
    foreignKey({
      name: 'projects_config_version_fk',
      columns: [t.id, t.configVersion],
      foreignColumns: [configVersions.projectId, configVersions.version],
    }),
    check('projects_slug_check', matches(t.slug, PROJECT_SLUG_PATTERN)),
    check('projects_onboarding_step_check', sql`${t.onboardingStep} BETWEEN 2 AND 9`),
    check(
      'projects_ai_goals_check',
      sql`${t.aiGoals} IS NULL OR ${t.aiGoals} IN (ARRAY['customers'], ARRAY['traction'], ARRAY['community'], ARRAY['customers', 'traction'], ARRAY['customers', 'community'], ARRAY['traction', 'community'], ARRAY['customers', 'traction', 'community'])`,
    ),
    check('projects_enrichment_phase_check', inList(t.enrichmentPhase, enrichmentPhases)),
    check(
      'projects_mcp_server_name_check',
      sql`${matches(t.mcpServerName, PROJECT_MCP_SERVER_NAME_PATTERN)} AND position('__' in ${t.mcpServerName}) = 0`,
    ),
    check('projects_agent_client_check', inList(t.agentClient, agentClients)),
    check('projects_subagent_mode_check', inList(t.subagentMode, subagentModes)),
    check(
      'projects_config_draft_alternatives_check',
      sql`${t.configDraft} IS NULL OR (jsonb_typeof(${t.configDraft}->'alternatives') = 'array') IS TRUE`,
    ),
  ],
);

/**
 * `config_versions` (model §2.1): one row per published configuration of a
 * project; the current one is pointed to by `projects.config_version`.
 */
export const configVersions = pgTable(
  'config_versions',
  {
    projectId: integer()
      .notNull()
      .references((): AnyPgColumn => projects.id, { onDelete: 'cascade' }),
    version: integer().notNull(),
    config: jsonb().notNull(),
    publishedAt: timestamptz().notNull(),
    publishedBy: integer()
      .notNull()
      .references(() => members.id),
  },
  (t) => [
    primaryKey({ name: 'config_versions_pkey', columns: [t.projectId, t.version] }),
    index('config_versions_published_by').on(t.publishedBy),
    check('config_versions_alternatives_check', sql`(jsonb_typeof(${t.config}->'alternatives') = 'array') IS TRUE`),
  ],
);
