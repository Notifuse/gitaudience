import { type ConnectionProfile, createDb, profileConnectionString } from '@gitaudience/db';
import { readSeedGuard } from '@gitaudience/db/fixtures/read';
import { migrationsDir } from '@gitaudience/db/migrations-dir';
import { latestMigrationTag, waitForMigration } from '@gitaudience/db/migrator';
import pg from 'pg';

export interface WaitDeps {
  sleep: (ms: number) => Promise<void>;
  profile?: ConnectionProfile;
  readOnly?: boolean;
  onWait: (expectedTag: string) => void;
}

/**
 * Fiche 00: the api and the worker wait, at start-up, until the last
 * migration of their image is applied by `gitaudience migrate`.
 */
export async function waitForImageMigration(connectionString: string, deps: WaitDeps): Promise<void> {
  const expectedTag = await latestMigrationTag(migrationsDir);
  const pool = new pg.Pool({
    connectionString: profileConnectionString(connectionString, deps.profile ?? 'api', deps.readOnly),
    max: 1,
    application_name: 'gitaudience-startup',
  });
  try {
    await waitForMigration(pool, { expectedTag, sleep: deps.sleep, onWait: deps.onWait });
  } finally {
    await pool.end();
  }
}

/**
 * Demo mode start-up guard (fiche 00, fiche 23, model §8 bis): refuses to start
 * unless the database is either empty or marked `fixture.scenario === 'demo'`,
 * and NEVER when `github_apps` contains a row.
 */
export async function assertDemoDatabaseGuard(
  connectionString: string,
  profile: ConnectionProfile = 'api',
): Promise<void> {
  const pool = new pg.Pool({
    connectionString: profileConnectionString(connectionString, profile, profile === 'api'),
    max: 1,
    application_name: 'gitaudience-demo-guard',
  });
  try {
    const guard = await readSeedGuard(createDb(pool));
    if (guard.githubApp) {
      throw new Error('DEMO_MODE=true refused: database contains a GitHub App (github_apps)');
    }
    if (guard.fixture !== null && guard.fixture.scenario !== 'demo') {
      throw new Error(`DEMO_MODE=true refused: database is marked ${guard.fixture.scenario}, expected demo`);
    }
    if (guard.nonEmptyTables.length > 0 && guard.fixture?.scenario !== 'demo') {
      throw new Error(
        `DEMO_MODE=true refused: database is not empty and not marked demo (${guard.nonEmptyTables.join(', ')})`,
      );
    }
  } finally {
    await pool.end();
  }
}

export const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
