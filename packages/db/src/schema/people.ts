import {
  enrichStates,
  factScopes,
  factTypes,
  type GithubRepoSummary,
  lockStatuses,
  pendingReasons,
  personEventKinds,
  profileLevels,
  reviewStates,
  skipReasons,
} from '@gitaudience/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  type PgTableExtraConfigValue,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { factsInAudience, inAudience } from '../people/audience.js';
import { apiTokens, members } from './access.js';
import { bytea } from './bytea.js';
import { inList } from './checks.js';
import { targetProfiles, targetProfileVersions } from './profiles.js';
import { configVersions, projects } from './projects.js';

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

const timestamptz = () => timestamp({ withTimezone: true });

/**
 * `people` (model §2.2, v17): scoped per project (`project_id`). The state
 * columns (`enrich_state`, `pending_reason`, `queue_at`, `skip_reason`,
 * `current_enrichment_id`, `enrichment_counted`) are written by
 * `applyPersonEvent` only (§1.9), except `queue_at` in the insertion of the
 * row by the sync; `enrich_state`, `pending_reason` and `enrichment_counted`
 * start from their column defaults. `processed` is a stored generated column
 * used by the 500-person limit counter (fiche 25, #118).
 */
export const people = pgTable(
  'people',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    githubId: bigint({ mode: 'number' }).notNull(),
    login: text().notNull(),
    // Current public profile.
    name: text(),
    bio: text(),
    company: text(),
    blog: text(),
    location: text(),
    twitter: text(),
    followers: integer().notNull().default(0),
    publicRepos: integer().notNull().default(0),
    githubCreatedAt: timestamptz(),
    languages: text().array().notNull().default(sql`'{}'`),
    orgs: text().array().notNull().default(sql`'{}'`),
    /** When `orgs` was read by `people.orgs` (REST, #101); null: never, or the login changed since. */
    orgsReadAt: timestamptz(),
    /** Public repositories the account owns, without forks, 20 at most (`githubRepoSummarySchema`, #144): `people.repos` only. */
    repos: jsonb().$type<GithubRepoSummary[]>().notNull().default(sql`'[]'`),
    /** When `repos` was read by `people.repos` (REST, #144); null: never, or the login changed since. */
    reposReadAt: timestamptz(),
    /** Public on the profile; the source of `person_emails.from_github`, never read by the search (#109). */
    email: text(),
    countryCode: text(),
    city: text(),
    locationState: text(),
    companyKey: text(),
    suspectAuto: boolean().notNull().default(false),
    suspectOverride: boolean(),
    suspectEffective: boolean().notNull().generatedAlwaysAs(sql`coalesce(suspect_override, suspect_auto)`),
    suspectReasons: text().array().notNull().default(sql`'{}'`),
    inAudience: boolean().notNull().default(false),
    firstStarredAt: timestamptz().notNull(),
    goneAt: timestamptz(),
    profileUpdatedAt: timestamptz(),
    enrichState: text().notNull().default('pending'),
    pendingReason: text().default('new'),
    queueRank: smallint().generatedAlwaysAs(
      sql`CASE pending_reason WHEN 'new' THEN 0 WHEN 'relaunch' THEN 1 WHEN 'profile_changed' THEN 2 WHEN 'requalify' THEN 3 END`,
    ),
    queueAt: timestamptz().notNull(),
    skipReason: text(),
    /** Composite FK `(current_enrichment_id, id) → enrichments (id, person_id) ON DELETE SET NULL (current_enrichment_id)`. */
    currentEnrichmentId: bigint({ mode: 'number' }),
    /** Written by `applyPersonEvent` only (T01.3): true from E5–E9 & E15 override_set, false again only on E22 (#118). */
    enrichmentCounted: boolean().notNull().default(false),
    /** Stored generated column for the 500-person limit counter (fiche 25, #118). */
    processed: boolean()
      .notNull()
      .generatedAlwaysAs(
        sql`enrichment_counted OR enrich_state <> 'pending' OR current_enrichment_id IS NOT NULL OR overrides <> '{}'::jsonb`,
      ),
    overrides: jsonb().notNull().default(sql`'{}'`),
    calibration: boolean().notNull().default(false),
    searchTsv: tsvector().generatedAlwaysAs(
      sql`to_tsvector('simple'::regconfig, coalesce(login, '') || ' ' || coalesce(name, '') || ' ' || coalesce(bio, '') || ' ' || coalesce(company, ''))`,
    ),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    uniqueIndex('people_project_github_id_key').on(t.projectId, t.githubId),
    unique('people_id_project_id_key').on(t.id, t.projectId),
    index('people_current_enrichment_id').on(t.currentEnrichmentId),
    // ON DELETE SET NULL (current_enrichment_id) in the migration (drizzle-kit has no column list).
    foreignKey({
      name: 'people_current_enrichment_fk',
      columns: [t.currentEnrichmentId, t.id],
      foreignColumns: [enrichments.id, enrichments.personId],
    }).onDelete('set null'),
    // Order of next_people (model §4.2).
    index('people_queue')
      .on(t.projectId, t.calibration.desc().nullsFirst(), t.queueRank, t.queueAt.desc().nullsFirst(), t.id)
      .where(sql`enrich_state = 'pending' AND ${inAudience(t)}`),
    // Fixed 500-person window in `free`/`unknown` (model §2.5, fiche 25): INCLUDE (id) written by hand in the migration.
    index('people_free_window')
      .on(t.projectId, t.firstStarredAt.desc().nullsFirst(), t.githubId.desc().nullsFirst())
      .where(sql`in_audience AND gone_at IS NULL AND NOT suspect_auto`),
    // Bounded 500-person counter + E22 trim selection (model §2.5, fiche 25): INCLUDE (id) written by hand in the migration.
    index('people_counted')
      .on(t.projectId, t.firstStarredAt.desc().nullsFirst(), t.githubId.desc().nullsFirst())
      .where(sql`processed`),
    // Order of `people.orgs` (model §3, #101).
    index('people_orgs_unread')
      .on(
        t.projectId,
        t.calibration.desc().nullsFirst(),
        sql`(enrich_state = 'pending') DESC`,
        t.suspectEffective,
        t.queueAt.desc().nullsFirst(),
        t.id,
      )
      .where(sql`orgs_read_at IS NULL AND in_audience AND gone_at IS NULL`),
    index('people_orgs_stale')
      .on(t.projectId, t.orgsReadAt, t.id)
      .where(sql`orgs_read_at IS NOT NULL AND in_audience AND gone_at IS NULL`),
    // Order of `people.repos` (model §3, #144).
    index('people_repos_unread')
      .on(
        t.projectId,
        t.calibration.desc().nullsFirst(),
        sql`(enrich_state = 'pending') DESC`,
        t.suspectEffective,
        t.queueAt.desc().nullsFirst(),
        t.id,
      )
      .where(sql`repos_read_at IS NULL AND in_audience AND gone_at IS NULL`),
    index('people_repos_stale')
      .on(t.projectId, t.reposReadAt, t.id)
      .where(sql`repos_read_at IS NOT NULL AND in_audience AND gone_at IS NULL`),
    // Screen Enrichissement (fiche 14): calibration people, most recent first.
    index('people_calibration')
      .on(t.projectId, t.firstStarredAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`calibration`),
    index('people_search_tsv').using('gin', t.searchTsv),
    index('people_search_trgm').using('gin', sql`lower(${t.login} || ' ' || coalesce(${t.name}, '')) gin_trgm_ops`),
    check('people_email_lower', sql`${t.email} = lower(${t.email})`),
    check('people_enrich_state_check', inList(t.enrichState, enrichStates)),
    check('people_pending_reason_check', inList(t.pendingReason, pendingReasons)),
    check('people_pending_reason_iff_pending', sql`(${t.enrichState} = 'pending') = (${t.pendingReason} IS NOT NULL)`),
    check('people_skip_reason_check', inList(t.skipReason, skipReasons)),
    check('people_skip_reason_iff_skipped', sql`(${t.enrichState} = 'skipped') = (${t.skipReason} IS NOT NULL)`),
    check('people_repos_check', sql`jsonb_typeof(${t.repos}) = 'array'`),
  ],
);

/**
 * `enrichments` (model §2.3, v17): scoped per project (`project_id`).
 * Composite FKs ensure person, token and config_version belong to the same
 * project; `payload` and `crawl_dossier` use LZ4 compression in the migration.
 */
export const enrichments = pgTable(
  'enrichments',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer().notNull(),
    personId: integer().notNull(),
    lockId: uuid().notNull(),
    tokenId: integer(),
    createdAt: timestamptz().notNull(),
    configVersion: integer().notNull(),
    profileVersions: jsonb().notNull(),
    modelDeclared: text(),
    payload: jsonb().notNull(),
    crawlDossier: jsonb().notNull(),
    agentReview: text(),
    serverReview: text(),
    reviewState: text().notNull(),
    reviewedBy: integer().references(() => members.id),
    reviewedAt: timestamptz(),
  },
  (t) => [
    foreignKey({
      name: 'enrichments_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    // ON DELETE SET NULL (token_id) in the migration (drizzle-kit has no column list).
    foreignKey({
      name: 'enrichments_token_project_fk',
      columns: [t.tokenId, t.projectId],
      foreignColumns: [apiTokens.id, apiTokens.projectId],
    }).onDelete('set null'),
    foreignKey({
      name: 'enrichments_config_version_fk',
      columns: [t.projectId, t.configVersion],
      foreignColumns: [configVersions.projectId, configVersions.version],
    }).onDelete('cascade'),
    index('enrichments_person_id_created_at').on(t.personId, t.createdAt.desc().nullsFirst()),
    uniqueIndex('enrichments_lock_id_key').on(t.lockId),
    index('enrichments_to_review')
      .on(t.projectId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`review_state = 'to_review'`),
    index('enrichments_recent')
      .on(t.projectId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`review_state <> 'hidden'`),
    index('enrichments_project_config_version').on(t.projectId, t.configVersion),
    index('enrichments_reviewed_by').on(t.reviewedBy),
    index('enrichments_token_id').on(t.tokenId),
    unique('enrichments_id_person_id_key').on(t.id, t.personId),
    check('enrichments_review_state_check', inList(t.reviewState, reviewStates)),
    check('enrichments_profile_versions_check', sql`jsonb_typeof(${t.profileVersions}) = 'object'`),
  ],
);

/**
 * `locks` (model §2.3, D2, v17): one row per person, scoped per project.
 * Intra-project FKs (`person_id`, `token_id`, `config_version`) cascade on delete.
 */
export const locks = pgTable(
  'locks',
  {
    personId: integer().primaryKey(),
    projectId: integer().notNull(),
    lockId: uuid().notNull(),
    tokenId: integer().notNull(),
    createdAt: timestamptz().notNull(),
    expiresAt: timestamptz().notNull(),
    refusals: smallint().notNull().default(0),
    status: text().notNull(),
    configVersion: integer(),
    profileVersions: jsonb().notNull(),
    crawlCapabilityHash: bytea().notNull(),
    decideCapabilityHash: bytea().notNull(),
    toolsSeen: smallint().notNull().default(0),
    mcpServerNameRevision: integer().notNull(),
  },
  (t) => [
    foreignKey({
      name: 'locks_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'locks_token_project_fk',
      columns: [t.tokenId, t.projectId],
      foreignColumns: [apiTokens.id, apiTokens.projectId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'locks_config_version_fk',
      columns: [t.projectId, t.configVersion],
      foreignColumns: [configVersions.projectId, configVersions.version],
    }).onDelete('cascade'),
    uniqueIndex('locks_lock_id_key').on(t.lockId),
    unique('locks_person_id_lock_id_key').on(t.personId, t.lockId),
    index('locks_token_id').on(t.tokenId),
    index('locks_project_config_version').on(t.projectId, t.configVersion),
    index('locks_project_status_expires_at').on(t.projectId, t.status, t.expiresAt),
    check('locks_status_check', inList(t.status, lockStatuses)),
    check('locks_refusals_range', sql`${t.refusals} BETWEEN 0 AND 3`),
    check('locks_profile_versions_check', sql`jsonb_typeof(${t.profileVersions}) = 'object'`),
    check('locks_crawl_capability_hash_length', sql`octet_length(${t.crawlCapabilityHash}) = 32`),
    check('locks_decide_capability_hash_length', sql`octet_length(${t.decideCapabilityHash}) = 32`),
    check('locks_tools_seen_range', sql`${t.toolsSeen} BETWEEN 0 AND 7`),
  ],
);

/**
 * `lock_dossiers` (model §2.3): the dossier saved by the crawler, tied to its
 * lock by `(person_id, lock_id)`. `crawl_dossier` uses LZ4 compression in the migration.
 */
export const lockDossiers = pgTable(
  'lock_dossiers',
  {
    personId: integer()
      .primaryKey()
      .references(() => people.id, { onDelete: 'cascade' }),
    lockId: uuid().notNull(),
    crawlDossier: jsonb().notNull(),
    savedAt: timestamptz().notNull(),
  },
  (t) => [
    uniqueIndex('lock_dossiers_lock_id_key').on(t.lockId),
    foreignKey({
      name: 'lock_dossiers_lock_fk',
      columns: [t.personId, t.lockId],
      foreignColumns: [locks.personId, locks.lockId],
    }).onDelete('cascade'),
  ],
);

/** `person_events` (model §2.3): no `project_id` column, cascades via `person_id`. */
export const personEvents = pgTable(
  'person_events',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    personId: integer()
      .notNull()
      .references(() => people.id, { onDelete: 'cascade' }),
    at: timestamptz().notNull(),
    kind: text().notNull(),
    actor: integer().references(() => members.id),
    detail: jsonb().notNull().default(sql`'{}'`),
  },
  (t) => [
    index('person_events_person_id_at').on(t.personId, t.at.desc().nullsFirst()),
    index('person_events_actor').on(t.actor),
    check('person_events_kind_check', inList(t.kind, personEventKinds)),
  ],
);

/**
 * `person_facts` (model §2.3, D5, P16, v17): scoped per project (`project_id`).
 * `shown` is a stored generated column mirrored in the 500-person limit counter (#118).
 */
export const personFacts = pgTable(
  'person_facts',
  {
    personId: integer().primaryKey(),
    projectId: integer().notNull(),
    inAudience: boolean().notNull(),
    suspectEffective: boolean().notNull(),
    gone: boolean().notNull(),
    firstStarredAt: timestamptz().notNull(),
    countryCode: text(),
    employerKey: text(),
    employerName: text(),
    facts: jsonb().notNull().default(sql`'{}'`),
    lastCompareStarredAt: timestamptz(),
    companyFactsPending: boolean().notNull().default(false),
    enrichState: text().notNull(),
    configVersion: integer(),
    enrichedAt: timestamptz(),
    /** Stored generated column for the 500-person limit counter (fiche 25, #118). */
    shown: boolean()
      .notNull()
      .generatedAlwaysAs(
        sql`enrich_state <> 'pending' OR enriched_at IS NOT NULL OR facts <> '{}'::jsonb OR employer_key IS NOT NULL`,
      ),
  },
  (t) => [
    foreignKey({
      name: 'person_facts_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    index('person_facts_list')
      .on(t.projectId, t.firstStarredAt.desc().nullsFirst(), t.personId.desc().nullsFirst())
      .where(factsInAudience(t)),
    index('person_facts_shown').on(t.projectId, t.personId).where(sql`shown`),
    index('person_facts_project_employer_key').on(t.projectId, t.employerKey),
    index('person_facts_project_country_code').on(t.projectId, t.countryCode),
    index('person_facts_project_last_compare_starred_at')
      .on(t.projectId, t.lastCompareStarredAt)
      .where(sql`last_compare_starred_at IS NOT NULL`),
    check('person_facts_enrich_state_check', inList(t.enrichState, enrichStates)),
    check('person_facts_facts_check', sql`jsonb_typeof(${t.facts}) = 'object'`),
  ],
);

/**
 * `person_fact_values` (model §2.3, v17): scoped per project (`project_id`).
 * `person_fact_values_company` carries `INCLUDE (employer_key, value_norm, value_display)` in the migration.
 */
export const personFactValues = pgTable(
  'person_fact_values',
  {
    personId: integer().notNull(),
    projectId: integer().notNull(),
    factKey: text().notNull(),
    factType: text().notNull(),
    scope: text().notNull(),
    valueNorm: text().notNull(),
    valueDisplay: text().notNull(),
    position: smallint().notNull().default(0),
    employerKey: text(),
  },
  (t) => [
    primaryKey({ name: 'person_fact_values_pkey', columns: [t.personId, t.factKey, t.valueNorm] }),
    foreignKey({
      name: 'person_fact_values_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    index('person_fact_values_project_fact_key_value_norm').on(t.projectId, t.factKey, t.valueNorm, t.personId),
    // INCLUDE (employer_key, value_norm, value_display) written by hand in the migration.
    index('person_fact_values_company').on(t.projectId, t.factKey, t.personId).where(sql`scope = 'company'`),
    // Created in init.sql after the btree_gin and pg_trgm extensions (#129, #137).
    index('person_fact_values_text_trgm')
      .using('gin', t.projectId, t.factKey, sql`${t.valueNorm} gin_trgm_ops`)
      .where(sql`fact_type = 'text' AND value_norm <> 'unknown'`),
    check('person_fact_values_fact_type_check', inList(t.factType, factTypes)),
    check('person_fact_values_scope_check', inList(t.scope, factScopes)),
    check('person_fact_values_employer_key_company', sql`${t.scope} = 'company' OR ${t.employerKey} IS NULL`),
  ],
);

/** `person_profile_scores.effective_source` (model §2.3, #107). */
export const profileScoreSources = ['agent', 'override'] as const;

/**
 * `person_profile_scores` (model §2.3, v17): scoped per project (`project_id`).
 * Composite FKs enforce same project across person and profile, and same person
 * across enrichment (`ON DELETE SET NULL (enrichment_id)` in the migration).
 */
export const personProfileScores = pgTable(
  'person_profile_scores',
  {
    personId: integer().notNull(),
    projectId: integer().notNull(),
    profileId: integer().notNull(),
    profileVersion: integer().notNull(),
    enrichmentId: bigint({ mode: 'number' }),
    level: text(),
    effectiveLevel: text().notNull(),
    effectiveLevelRank: smallint().generatedAlwaysAs(
      sql`CASE effective_level WHEN 'high' THEN 3 WHEN 'medium' THEN 2 WHEN 'low' THEN 1 ELSE 0 END`,
    ),
    effectiveSource: text().notNull(),
    reason: text(),
    scoredAt: timestamptz(),
  },
  (t) => [
    primaryKey({ name: 'person_profile_scores_pkey', columns: [t.personId, t.profileId] }),
    foreignKey({
      name: 'person_profile_scores_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    index('person_profile_scores_rank').on(
      t.profileId,
      t.effectiveLevelRank.desc().nullsFirst(),
      t.scoredAt.desc().nullsLast(),
      t.personId.desc().nullsFirst(),
    ),
    index('person_profile_scores_profile_id_profile_version').on(t.profileId, t.profileVersion),
    index('person_profile_scores_enrichment_id').on(t.enrichmentId),
    foreignKey({
      name: 'person_profile_scores_profile_version_fk',
      columns: [t.profileId, t.profileVersion],
      foreignColumns: [targetProfileVersions.profileId, targetProfileVersions.version],
    }).onDelete('cascade'),
    foreignKey({
      name: 'person_profile_scores_profile_project_fk',
      columns: [t.profileId, t.projectId],
      foreignColumns: [targetProfiles.id, targetProfiles.projectId],
    }).onDelete('cascade'),
    // ON DELETE SET NULL (enrichment_id) in the migration (drizzle-kit has no column list).
    foreignKey({
      name: 'person_profile_scores_enrichment_fk',
      columns: [t.enrichmentId, t.personId],
      foreignColumns: [enrichments.id, enrichments.personId],
    }).onDelete('set null'),
    check('person_profile_scores_level_check', inList(t.level, profileLevels)),
    check('person_profile_scores_effective_level_check', inList(t.effectiveLevel, profileLevels)),
    check('person_profile_scores_effective_source_check', inList(t.effectiveSource, profileScoreSources)),
  ],
);

/**
 * `person_emails` (model §2.3, v17): scoped per project (`project_id`).
 * `ON DELETE SET NULL (enrichment_id)` written by hand in the migration.
 */
export const personEmails = pgTable(
  'person_emails',
  {
    personId: integer().notNull(),
    projectId: integer().notNull(),
    emailNorm: text().notNull(),
    fromGithub: boolean().notNull().default(false),
    crawlSourceUrl: text(),
    enrichmentId: bigint({ mode: 'number' }),
    removedBy: integer().references(() => members.id, { onDelete: 'set null' }),
    removedAt: timestamptz(),
    firstSeenAt: timestamptz().notNull(),
  },
  (t) => [
    primaryKey({ name: 'person_emails_pkey', columns: [t.personId, t.emailNorm] }),
    foreignKey({
      name: 'person_emails_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    index('person_emails_project_email_norm').on(t.projectId, t.emailNorm),
    index('person_emails_enrichment_id').on(t.enrichmentId),
    index('person_emails_removed_by').on(t.removedBy),
    // ON DELETE SET NULL (enrichment_id) in the migration.
    foreignKey({
      name: 'person_emails_enrichment_fk',
      columns: [t.enrichmentId, t.personId],
      foreignColumns: [enrichments.id, enrichments.personId],
    }).onDelete('set null'),
    check('person_emails_email_norm_lower', sql`${t.emailNorm} = lower(${t.emailNorm})`),
    check(
      'person_emails_origin',
      sql`${t.fromGithub} OR ${t.crawlSourceUrl} IS NOT NULL OR ${t.removedAt} IS NOT NULL`,
    ),
  ],
);

/** `person_labels` (model §2.3, fiche 19, v17): scoped per project (`project_id`). */
export const personLabels = pgTable(
  'person_labels',
  {
    personId: integer().notNull(),
    projectId: integer().notNull(),
    label: text().notNull(),
  },
  (t) => [
    primaryKey({ name: 'person_labels_pkey', columns: [t.personId, t.label] }),
    foreignKey({
      name: 'person_labels_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    index('person_labels_project_label').on(t.projectId, t.label),
    check('person_labels_label_length', sql`char_length(${t.label}) BETWEEN 1 AND 40`),
  ],
);

/** `labels` (model §2.3, fiche 19, v17): one row per label text per project. */
export const labels = pgTable(
  'labels',
  {
    id: text().primaryKey(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    label: text().notNull(),
  },
  (t) => [
    uniqueIndex('labels_project_label_key').on(t.projectId, t.label),
    check('labels_label_length', sql`char_length(${t.label}) BETWEEN 1 AND 40`),
  ],
);

/** Notes visible to the team (model §2.3, fiche 20); no `project_id`, cascades via `person_id`. */
export const personNotes = pgTable(
  'person_notes',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    personId: integer()
      .notNull()
      .references((): AnyPgColumn => people.id, { onDelete: 'cascade' }),
    body: text().notNull(),
    updatedBy: integer()
      .notNull()
      .references(() => members.id),
    updatedAt: timestamptz().notNull(),
  },
  (t) => [index('person_notes_person_id').on(t.personId), index('person_notes_updated_by').on(t.updatedBy)],
);

/** `saved_filters` (model §2.3, fiche 19, v17): scoped per project (`project_id`). */
export const savedFilters = pgTable(
  'saved_filters',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text().notNull(),
    filter: jsonb().notNull(),
    createdBy: integer()
      .notNull()
      .references(() => members.id),
  },
  (t) => [
    index('saved_filters_project_id').on(t.projectId),
    index('saved_filters_created_by').on(t.createdBy),
    check('saved_filters_filter_object', sql`jsonb_typeof(${t.filter}) = 'object'`),
  ],
);
