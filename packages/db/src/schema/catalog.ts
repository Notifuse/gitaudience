import { sql } from 'drizzle-orm';
import { bigint, boolean, index, integer, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

const timestamptz = () => timestamp({ withTimezone: true });

/**
 * `github_repos` (model §2.2): shared technical catalog of public GitHub
 * repositories (project repos, comparison repos, and repos seen in starred
 * lists), written by the shared write `catalog`.
 */
export const githubRepos = pgTable(
  'github_repos',
  {
    id: integer().primaryKey().generatedAlwaysAsIdentity(),
    githubId: bigint({ mode: 'number' }).notNull(),
    fullName: text().notNull(),
    description: text(),
    topics: text().array().notNull().default(sql`'{}'`),
    stargazerCount: integer().notNull().default(0),
    isHidden: boolean().notNull().default(false),
    metaUpdatedAt: timestamptz().notNull(),
  },
  (t) => [
    uniqueIndex('github_repos_github_id_key').on(t.githubId),
    // Lookup by name when a comparison repository is added (model §2.5).
    index('github_repos_lower_full_name').on(sql`lower(${t.fullName})`),
  ],
);
