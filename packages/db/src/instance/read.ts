import { type FixtureMarker, fixtureMarkerSchema } from '@gitaudience/shared';
import { eq } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { instanceSettings } from '../schema/index.js';

/** Reads of InstanceModule (fiche 22, model §2.1): instance-level settings. */

export interface InstanceSettingsRow {
  name: string | null;
  githubPointsPerHour: number | null;
  repoCountsRefreshedAt: Date | null;
  fixture: FixtureMarker | null;
}

/** The row of `instance_settings` (defaults when missing: after a deletion by `fixtures`). */
export async function readInstanceSettings(db: Executor): Promise<InstanceSettingsRow> {
  const [row] = await db
    .select({
      name: instanceSettings.name,
      githubPointsPerHour: instanceSettings.githubPointsPerHour,
      repoCountsRefreshedAt: instanceSettings.repoCountsRefreshedAt,
      fixture: instanceSettings.fixture,
    })
    .from(instanceSettings)
    .where(eq(instanceSettings.id, true));
  if (row === undefined) {
    return {
      name: null,
      githubPointsPerHour: null,
      repoCountsRefreshedAt: null,
      fixture: null,
    };
  }
  return {
    ...row,
    fixture: row.fixture === null ? null : fixtureMarkerSchema.parse(row.fixture),
  };
}
