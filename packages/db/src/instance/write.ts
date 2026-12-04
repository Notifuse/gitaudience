import type { Executor } from '../client.js';
import { instanceSettings } from '../schema/index.js';

/**
 * Writes of InstanceModule (model §2.1, §2.6): `instance_settings` columns
 * owned by the instance (`name`, `github_points_per_hour`). The single row is
 * created when a write finds it missing. Every function takes the executor
 * first and `now` as a parameter (model §1.10).
 */

/** Instance display name (optional). */
export async function setInstanceName(tx: Executor, name: string | null, now: Date): Promise<void> {
  await tx
    .insert(instanceSettings)
    .values({ id: true, name, createdAt: now })
    .onConflictDoUpdate({ target: instanceSettings.id, set: { name } });
}

/** Hourly GitHub budget ceiling (`null`: no custom cap, GitHub's own limit only). */
export async function setGithubPointsPerHour(
  tx: Executor,
  githubPointsPerHour: number | null,
  now: Date,
): Promise<void> {
  await tx
    .insert(instanceSettings)
    .values({ id: true, githubPointsPerHour, createdAt: now })
    .onConflictDoUpdate({ target: instanceSettings.id, set: { githubPointsPerHour } });
}
