import { starredReadStates, syncRunKinds, syncRunStatuses } from '@gitaudience/shared';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgMaterializedView,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { githubRepos } from './catalog.js';
import { inList } from './checks.js';
import { members } from './members.js';
import { people } from './people.js';
import { projects } from './projects.js';

const timestamptz = () => timestamp({ withTimezone: true });

/**
 * `stars` (model §2.2, v17): stars of a project's people on the project's
 * single public repository (no `repo_id` column). One active star per person
 * (unique partial index `WHERE removed_at IS NULL`).
 */
export const stars = pgTable(
  'stars',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer().notNull(),
    personId: integer().notNull(),
    starredAt: timestamptz().notNull(),
    removedAt: timestamptz(),
  },
  (t) => [
    foreignKey({
      name: 'stars_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    uniqueIndex('stars_active_key').on(t.personId).where(sql`removed_at IS NULL`),
    index('stars_person_id').on(t.personId),
    index('stars_project_id_starred_at').on(t.projectId, t.starredAt),
  ],
);

/**
 * `starred_reads` (model §2.2, v17): reading state of the starred list of a
 * person, scoped per project (`project_id`).
 */
export const starredReads = pgTable(
  'starred_reads',
  {
    personId: integer().primaryKey(),
    projectId: integer().notNull(),
    newestStarredAt: timestamptz(),
    lastIncrementalAt: timestamptz(),
    lastFullAt: timestamptz(),
    totalCount: integer(),
    state: text().notNull().default('pending'),
    lastErrorAt: timestamptz(),
  },
  (t) => [
    foreignKey({
      name: 'starred_reads_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    index('starred_reads_project_state').on(t.projectId, t.state),
    check('starred_reads_state_check', inList(t.state, starredReadStates)),
  ],
);

/**
 * `excluded_people` (model §2.2, D9, v17): scoped per project (`project_id`).
 * `counted` preserves the 500-person limit count across E20 exclusions (reset
 * only in the 1st slice of `enrichment.trim_excess`); `window_starred_at`
 * freezes the 500-person `free_window`.
 */
export const excludedPeople = pgTable(
  'excluded_people',
  {
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    githubId: bigint({ mode: 'number' }).notNull(),
    counted: boolean().notNull().default(false),
    windowStarredAt: timestamptz(),
    excludedAt: timestamptz().notNull(),
    excludedBy: integer().references(() => members.id),
  },
  (t) => [
    primaryKey({ name: 'excluded_people_pkey', columns: [t.projectId, t.githubId] }),
    index('excluded_people_excluded_by').on(t.excludedBy),
    index('excluded_people_counted').on(t.projectId).where(sql`counted`),
    index('excluded_people_window')
      .on(t.projectId, t.windowStarredAt.desc().nullsFirst(), t.githubId.desc().nullsFirst())
      .where(sql`window_starred_at IS NOT NULL`),
  ],
);

/**
 * `sync_runs` (model §2.2, P7, v17): scoped per project (`project_id`), no
 * `repo_id`. At most one `running` pass per `(project_id, kind)` outside `bulk`.
 */
export const syncRuns = pgTable(
  'sync_runs',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text().notNull(),
    startedAt: timestamptz().notNull(),
    finishedAt: timestamptz(),
    status: text().notNull(),
    expected: integer(),
    done: integer().notNull().default(0),
    cost: integer().notNull().default(0),
    detail: jsonb().notNull().default(sql`'{}'::jsonb`),
  },
  (t) => [
    index('sync_runs_project_kind_started_at').on(t.projectId, t.kind, t.startedAt.desc().nullsFirst()),
    uniqueIndex('sync_runs_one_running').on(t.projectId, t.kind).where(sql`status = 'running' AND kind <> 'bulk'`),
    check('sync_runs_kind_check', inList(t.kind, syncRunKinds)),
    check('sync_runs_status_check', inList(t.status, syncRunStatuses)),
    check('sync_runs_finished_iff_closed', sql`(${t.status} = 'running') = (${t.finishedAt} IS NULL)`),
  ],
);

/**
 * `sync_run_lots` (model §2.2, fiche 13): lots of a starred-lists pass;
 * cascades via `run_id → sync_runs(id)`.
 */
export const syncRunLots = pgTable(
  'sync_run_lots',
  {
    runId: integer()
      .notNull()
      .references(() => syncRuns.id, { onDelete: 'cascade' }),
    lot: integer().notNull(),
    firstPersonId: integer().notNull(),
    lastPersonId: integer().notNull(),
    finishedAt: timestamptz(),
    failed: boolean().notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.lot] }),
    check('sync_run_lots_bounds', sql`${t.firstPersonId} <= ${t.lastPersonId}`),
  ],
);

/**
 * `audience_stars` (model §2.2, fiche 13, v17): stars read in the starred
 * lists of a project's audience (3,000 max per person). Index
 * `(repo_id, project_id, person_id)` serves overlap / compare / top in Index
 * Only Scan and satisfies T02.4 on `repo_id` without exception. Autovacuum
 * settings are applied in the migration.
 */
export const audienceStars = pgTable(
  'audience_stars',
  {
    projectId: integer().notNull(),
    personId: integer().notNull(),
    repoId: integer()
      .notNull()
      .references(() => githubRepos.id),
    starredAt: timestamptz().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.personId, t.repoId] }),
    foreignKey({
      name: 'audience_stars_person_project_fk',
      columns: [t.personId, t.projectId],
      foreignColumns: [people.id, people.projectId],
    }).onDelete('cascade'),
    index('audience_stars_repo_id_project_id_person_id').on(t.repoId, t.projectId, t.personId),
  ],
);

/**
 * `audience_repo_counts` (model §2.4, D4, v17): materialized view
 * `(project_id, repo_id, n)`, created in the migration with unique index
 * `(project_id, repo_id)` and index `(project_id, n DESC)`.
 */
export const audienceRepoCounts = pgMaterializedView('audience_repo_counts', {
  projectId: integer().notNull(),
  repoId: integer().notNull(),
  n: integer().notNull(),
}).existing();

/**
 * `sync_seen` (model §2.2): UNLOGGED work table (set in the migration) without
 * foreign key, holding people seen during an `own_repo` pass.
 */
export const syncSeen = pgTable(
  'sync_seen',
  {
    runId: integer().notNull(),
    personId: integer().notNull(),
    starredAt: timestamptz().notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.personId] })],
);
