import type { TestProject } from 'vitest/node';
import { migrationsDir } from '../../../packages/db/src/migrations-dir.js';
import { runMigrate } from '../../../packages/db/src/migrator/index.js';
import { databaseUrl, type PostgresInfo, startPostgres, TEMPLATE_DATABASE } from './container.js';

/**
 * One Postgres 18 container per Vitest run, started with the roles script of
 * deploy/; the `gitaudience` database is migrated once and used as template.
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const container = await startPostgres();
  const info: PostgresInfo = { host: container.getHost(), port: container.getPort() };
  const silent = { info: () => undefined, warn: () => undefined };
  await runMigrate({
    connectionString: databaseUrl(info, 'migrate', TEMPLATE_DATABASE),
    migrationsDir,
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: silent,
  });
  project.provide('postgres', info);
  return async () => {
    await container.stop();
  };
}
