import { eq, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { companies, projects } from '../schema/index.js';
import { companyRecomputation } from './read.js';

/**
 * Writes of CompaniesModule (model §2.6: `companies`, owner Companies),
 * scoped per project.
 */

export interface CompanyRecomputeResult {
  companies: number;
  deleted: number;
}

/**
 * Full recomputation of `companies` for one project (model §4.6, P17, fiche
 * 17), in the caller's transaction: serializes concurrent recomputations of
 * the same project with a per-project transaction advisory lock without
 * blocking other projects or readers, upserts by `(project_id, key)`, and
 * deletes empty companies of that project from the same snapshot.
 */
export async function recomputeCompanies(tx: Executor, projectId: number, now: Date): Promise<CompanyRecomputeResult> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`companies_recompute:${projectId}`}, 0))`);
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('key share');
  if (project === undefined) return { companies: 0, deleted: 0 };
  const { rows } = await tx.execute<{ companies: number; deleted: number }>(sql`
    WITH upserted AS (
      INSERT INTO ${companies} (project_id, domain, name_key, name, facts, profile_scores, person_count, enriched_count, computed_at)
      SELECT ${projectId}, r.domain, r.name_key, r.name, r.facts, r.profile_scores, r.person_count, r.enriched_count,
             ${now.toISOString()}::timestamptz
      FROM (${companyRecomputation(projectId)}) AS r
      ORDER BY r.key COLLATE "C"
      ON CONFLICT (project_id, key) DO UPDATE SET
        name = EXCLUDED.name,
        facts = EXCLUDED.facts,
        profile_scores = EXCLUDED.profile_scores,
        person_count = EXCLUDED.person_count,
        enriched_count = EXCLUDED.enriched_count,
        computed_at = EXCLUDED.computed_at
      RETURNING key
    ),
    deleted AS (
      DELETE FROM ${companies} AS c
      WHERE c.project_id = ${projectId} AND NOT EXISTS (SELECT 1 FROM upserted AS u WHERE u.key = c.key)
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM upserted)::int AS companies, (SELECT count(*) FROM deleted)::int AS deleted`);
  const row = rows[0];
  return { companies: row?.companies ?? 0, deleted: row?.deleted ?? 0 };
}
