import { sql } from 'drizzle-orm';
import { boolean, check, integer, jsonb, pgTable, smallint, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Single-row table (model §2, §2.1, conventions): `id boolean PRIMARY KEY
 * DEFAULT true CHECK (id)`. In v17, `instance_settings` is the ONLY single-row
 * table; all project-level settings moved to `projects`. Created by the first
 * migrate (`recomputeEmployerKeys`) and re-created by any write that finds it
 * missing (after a deletion of all data by `fixtures`).
 */
export const instanceSettings = pgTable(
  'instance_settings',
  {
    id: boolean('id').primaryKey().default(true),
    /** Optional display name of the instance (model §2.1). */
    name: text(),
    /**
     * Cap on GitHub points per hour applied per installation budget (model
     * §2.1, §3, P12); null means GitHub's own limit.
     */
    githubPointsPerHour: integer(),
    /** Time of the last `REFRESH MATERIALIZED VIEW CONCURRENTLY audience_repo_counts` (model §2.4). */
    repoCountsRefreshedAt: timestamp({ withTimezone: true }),
    /**
     * Marker of fictitious data (model §2.1, §8 bis; fiche 23):
     * `{scenario, seed, now, stage, generator_version, sample?}` validated by
     * `fixtureMarkerSchema`. Null on a real instance.
     */
    fixture: jsonb(),
    /**
     * EMPLOYER_KEY_VERSION with which every `person_facts.employer_key` was
     * computed (model §2.1, §4.6); null until `migrate` sets it.
     */
    employerKeyVersion: smallint(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('instance_settings_single_row', sql`${table.id}`),
    check(
      'instance_settings_github_points_per_hour_check',
      sql`${table.githubPointsPerHour} IS NULL OR ${table.githubPointsPerHour} > 0`,
    ),
  ],
);

/** Tables of one row (model §2, conventions; v17: `instance_settings` only). */
export const singleRowTables = [instanceSettings];
