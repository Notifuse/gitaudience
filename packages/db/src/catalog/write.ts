import { starredRules } from '@gitaudience/shared';
import { sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { githubRepos } from '../schema/index.js';

/**
 * The shared write `catalog` (model §2.6; owner: Sync; granted to Github):
 * `github_repos`, every repository seen.
 */

export interface RepoMetadata {
  githubId: number;
  fullName: string;
  description: string | null;
  /** Absent when the source does not give them (the granted repositories of an installation): the stored ones stay. */
  topics?: readonly string[];
  stargazerCount: number;
}

/**
 * The metadata of one repository read now (`github.repo_lookup`, model §3:
 * "complète ou corrige … github_repos"): created, or updated in any case.
 * Returns the id of its `github_repos` row.
 */
export async function upsertRepoMetadata(tx: Executor, repo: RepoMetadata, now: Date): Promise<number> {
  const values = {
    fullName: repo.fullName,
    description: repo.description,
    ...(repo.topics === undefined ? {} : { topics: [...new Set(repo.topics)].sort() }),
    stargazerCount: repo.stargazerCount,
    metaUpdatedAt: now,
  };
  const [row] = await tx
    .insert(githubRepos)
    .values({ githubId: repo.githubId, topics: [], ...values })
    .onConflictDoUpdate({ target: githubRepos.githubId, set: values })
    .returning({ id: githubRepos.id });
  if (row === undefined) throw new Error('github_repos: upsert returned no row');
  return row.id;
}

/** A repository as a starred list gives it (fiche 13). */
export interface ListedRepo {
  githubId: number;
  fullName: string;
  description: string | null;
  stargazerCount: number;
  topics: readonly string[];
}

/** One per `github_id`, sorted by it (AGENTS.md §10). */
function sortedRepos(repos: readonly ListedRepo[]): ListedRepo[] {
  const byId = new Map<number, ListedRepo>();
  for (const repo of repos) if (!byId.has(repo.githubId)) byId.set(repo.githubId, repo);
  return [...byId.values()].sort((a, b) => a.githubId - b.githubId);
}

/**
 * The repositories of a starred list (model §3, fiche 13), in the caller's
 * transaction, one statement each: those absent are created (`INSERT … ON
 * CONFLICT DO NOTHING`, without lock on the others; the lot deduplicated and
 * sorted by `github_id`), then the metadata are rewritten only where
 * `meta_updated_at` is older than 7 days (rows locked in the order of their
 * id, `FOR NO KEY UPDATE`: two lists that share a repository never deadlock,
 * the second sees the first's update and writes nothing, and the stars that
 * reference the row in other lots do not wait). Returns the `github_repos` id of
 * each `github_id`, and how many rows got new metadata.
 */
export async function upsertListedRepos(
  tx: Executor,
  repos: readonly ListedRepo[],
  now: Date,
): Promise<{ ids: Map<number, number>; metaUpdated: number }> {
  return upsertListedRepoGroups(tx, [repos], now);
}

/**
 * The repositories of several starred lists at once (fiche 23: the generator
 * writes its passes by lots), with the same effect as `upsertListedRepos`
 * called for each list in turn: each list deduplicated and sorted by
 * `github_id`, the values of the sequence taken in the order of the lists
 * (the rows of `github_repos` get the same ids, the sequence takes the same
 * values, a repository absent takes the metadata of the first list that
 * holds it), the rows inserted in the order of `github_id` for the whole lot
 * (AGENTS.md §10: no deadlock with another lot), then the stale metadata
 * rewritten once, with the values of the first list that holds the
 * repository (those that follow saw it fresh).
 */
export async function upsertListedRepoGroups(
  tx: Executor,
  groups: readonly (readonly ListedRepo[])[],
  now: Date,
): Promise<{ ids: Map<number, number>; metaUpdated: number }> {
  const listed = groups.flatMap((group) => sortedRepos(group));
  if (listed.length === 0) return { ids: new Map(), metaUpdated: 0 };
  const json = (repos: readonly ListedRepo[]) =>
    JSON.stringify(
      repos.map((repo, ord) => ({
        ord,
        github_id: repo.githubId,
        full_name: repo.fullName,
        description: repo.description,
        stargazer_count: repo.stargazerCount,
        topics: [...new Set(repo.topics)].sort(),
      })),
    );
  const nowIso = now.toISOString();
  // The ids taken from the sequence as separate statements would take them, one per row of each list in the
  // order of the lists (a row that conflicts consumes its value too); the n values come in increasing order
  // within the session, the k-th going to the k-th row. The rows are then inserted in the order of
  // `github_id` (AGENTS.md §10): two transactions that insert the same repositories never wait for each other in
  // opposite orders (no deadlock). The first row of each `github_id` keeps the metadata of the first list.
  // OVERRIDING SYSTEM VALUE: the identity column gets the value taken just above from its own sequence.
  await tx.execute(sql`
    WITH v AS (
      SELECT * FROM jsonb_to_recordset(${json(listed)}::jsonb) AS v(ord int, github_id bigint, full_name text,
        description text, topics text[], stargazer_count int)
    ), taken AS (
      SELECT nextval(pg_get_serial_sequence('github_repos', 'id')) AS id
      FROM generate_series(1, ${listed.length}::int)
    ), numbered AS (
      SELECT v.*, t.id
      FROM (SELECT v.*, row_number() OVER (ORDER BY v.ord) AS rank FROM v) AS v
      JOIN (SELECT taken.id, row_number() OVER (ORDER BY taken.id) AS rank FROM taken) AS t USING (rank)
    ), firsts AS (
      SELECT DISTINCT ON (github_id) * FROM numbered ORDER BY github_id, ord
    )
    INSERT INTO github_repos (id, github_id, full_name, description, topics, stargazer_count, meta_updated_at)
    OVERRIDING SYSTEM VALUE
    SELECT f.id, f.github_id, f.full_name, f.description, f.topics, f.stargazer_count, ${nowIso}::timestamptz
    FROM firsts f
    ORDER BY f.github_id
    ON CONFLICT (github_id) DO NOTHING
  `);
  const first = sortedRepos(listed);
  const rows = json(first);
  const stale = new Date(now.getTime() - starredRules.metaStaleMs).toISOString();
  // The stale metadata rewritten and the ids read in one statement (the ids do not change).
  const { rows: found } = await tx.execute<{ id: number; github_id: string; updated: number }>(sql`
    WITH updated AS (
    UPDATE github_repos g
    SET full_name = v.full_name, description = v.description, topics = v.topics,
        stargazer_count = v.stargazer_count, meta_updated_at = ${nowIso}::timestamptz
    FROM (SELECT id FROM github_repos
          WHERE github_id IN (SELECT (e ->> 'github_id')::bigint FROM jsonb_array_elements(${rows}::jsonb) AS e)
            AND meta_updated_at < ${stale}::timestamptz
          ORDER BY id FOR NO KEY UPDATE) AS l,
      jsonb_to_recordset(${rows}::jsonb) AS v(github_id bigint, full_name text, description text, topics text[],
        stargazer_count int)
    WHERE g.id = l.id AND g.github_id = v.github_id AND g.meta_updated_at < ${stale}::timestamptz
    RETURNING g.id
    )
    SELECT id, github_id::text AS github_id, (SELECT count(*)::int FROM updated) AS updated FROM github_repos
    WHERE github_id = ANY(${sql.param(first.map((repo) => repo.githubId))}::bigint[])
  `);
  return {
    ids: new Map(found.map((row) => [Number(row.github_id), row.id])),
    metaUpdated: found[0]?.updated ?? 0,
  };
}
