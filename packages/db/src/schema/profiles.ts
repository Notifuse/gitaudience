import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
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
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { members } from './members.js';
import { projects } from './projects.js';

const timestamptz = () => timestamp({ withTimezone: true });

/**
 * The foreign keys checked at the COMMIT (`DEFERRABLE INITIALLY DEFERRED`,
 * written by hand in the migration: drizzle-kit does not write it). A
 * deletion of all the data (`fixtures`) does not order the tables by them.
 */
export const deferredForeignKeys: readonly string[] = [
  'target_profiles_current_version_fk',
  'projects_config_version_fk',
];

/**
 * `target_profiles` (model §2.7, v17): scoped per project (`project_id`).
 * At most 5 active profiles per project (`archived_at` null), checked by
 * `config` under `SELECT … FROM projects WHERE id = $project FOR UPDATE`.
 * `UNIQUE (id, project_id)` is referenced by `person_profile_scores`.
 */
export const targetProfiles = pgTable(
  'target_profiles',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    currentVersion: integer().notNull(),
    currentName: text().notNull(),
    displayOrder: smallint().notNull(),
    archivedAt: timestamptz(),
    createdAt: timestamptz().notNull().defaultNow(),
  },
  (t) => [
    unique('target_profiles_id_project_id_key').on(t.id, t.projectId),
    index('target_profiles_project_id').on(t.projectId),
    // DEFERRABLE INITIALLY DEFERRED in the migration (see deferredForeignKeys).
    foreignKey({
      name: 'target_profiles_current_version_fk',
      columns: [t.id, t.currentVersion],
      foreignColumns: [targetProfileVersions.profileId, targetProfileVersions.version],
    }),
    // One name per active profile per project, case ignored.
    uniqueIndex('target_profiles_active_name_key')
      .on(t.projectId, sql`lower(${t.currentName})`)
      .where(sql`archived_at IS NULL`),
    check('target_profiles_current_name_length', sql`char_length(${t.currentName}) BETWEEN 1 AND 80`),
  ],
);

/**
 * `target_profile_versions` (model §2.7): one version per publication of a
 * profile. Cascades via `profile_id → target_profiles(id)`.
 */
export const targetProfileVersions = pgTable(
  'target_profile_versions',
  {
    profileId: integer()
      .notNull()
      .references((): AnyPgColumn => targetProfiles.id, { onDelete: 'cascade' }),
    version: integer().notNull(),
    name: text().notNull(),
    description: text().notNull(),
    focus: jsonb().notNull(),
    publishedBy: integer().references(() => members.id, { onDelete: 'set null' }),
    publishedAt: timestamptz().notNull(),
  },
  (t) => [
    primaryKey({ name: 'target_profile_versions_pkey', columns: [t.profileId, t.version] }),
    index('target_profile_versions_published_by').on(t.publishedBy),
    check(
      'target_profile_versions_focus_check',
      sql`CASE WHEN jsonb_typeof(${t.focus}) = 'array' THEN jsonb_array_length(${t.focus}) BETWEEN 1 AND 20 ELSE false END`,
    ),
  ],
);
