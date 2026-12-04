import { sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { instanceSettings } from '../schema/index.js';

/**
 * Writes of ReportsModule (model §2.6): the refresh of the materialized view
 * `audience_repo_counts` (D4) and its date
 * (`instance_settings.repo_counts_refreshed_at`, #91 (3)), by
 * `views.refresh_repo_counts` (fiche 03) and by the generator at the end of
 * a generation (fiche 23, step 9).
 */

/**
 * `REFRESH MATERIALIZED VIEW CONCURRENTLY audience_repo_counts` (model
 * §2.4), in the caller's transaction: the limits of the role are lifted for
 * this transaction only (model §8: `statement_timeout = 0`, `work_mem =
 * 256MB`); readers keep the previous content until it ends (unique index on
 * `repo_id`; the worker role has the `MAINTAIN` privilege). The same
 * transaction writes `repo_counts_refreshed_at` = `now`, the row created
 * when it is missing (model §2.1).
 */
export async function refreshRepoCounts(tx: Executor, now: Date): Promise<void> {
  await tx.execute(sql`SET LOCAL statement_timeout = 0`);
  await tx.execute(sql`SET LOCAL work_mem = '256MB'`);
  await tx.execute(sql`REFRESH MATERIALIZED VIEW CONCURRENTLY audience_repo_counts`);
  await tx
    .insert(instanceSettings)
    .values({ id: true, repoCountsRefreshedAt: now, createdAt: now })
    .onConflictDoUpdate({ target: instanceSettings.id, set: { repoCountsRefreshedAt: now } });
}
