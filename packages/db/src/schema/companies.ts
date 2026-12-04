import { sql } from 'drizzle-orm';
import { bigint, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { projects } from './projects.js';

const timestamptz = () => timestamp({ withTimezone: true });

/**
 * `companies` (model §2.3, §4.6, fiche 17, v17): recomputed in full per
 * project by `companies.recompute { project_id }`, one row per
 * `(project_id, employer_key)`.
 */
export const companies = pgTable(
  'companies',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    projectId: integer()
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    domain: text(),
    nameKey: text(),
    key: text().notNull().generatedAlwaysAs(sql`coalesce(domain, 'name:' || name_key)`),
    name: text().notNull(),
    facts: jsonb().notNull().default(sql`'{}'`),
    profileScores: jsonb().notNull().default(sql`'{}'`),
    personCount: integer().notNull(),
    enrichedCount: integer().notNull(),
    computedAt: timestamptz().notNull(),
  },
  (t) => [
    uniqueIndex('companies_project_domain_key').on(t.projectId, t.domain),
    uniqueIndex('companies_project_key_key').on(t.projectId, t.key),
    index('companies_facts').using('gin', sql`${t.facts} jsonb_path_ops`),
    check('companies_domain_or_name_key', sql`(${t.domain} IS NULL) <> (${t.nameKey} IS NULL)`),
    check(
      'companies_counts_check',
      sql`${t.personCount} > 0 AND ${t.enrichedCount} >= 0 AND ${t.enrichedCount} <= ${t.personCount}`,
    ),
  ],
);
