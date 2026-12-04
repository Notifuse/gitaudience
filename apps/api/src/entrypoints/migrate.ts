import { migrationsDir } from '@gitaudience/db/migrations-dir';
import { runMigrate } from '@gitaudience/db/migrator';
import { migrateEnvSchema, parseEnv } from '@gitaudience/shared';
import { createLogger } from '../infra/logging/logger.js';
import { realSleep } from './wait-for-migration.js';

/** `gitaudience migrate` (model §8): a one-shot step before the api and the worker. */
export async function migrateCommand(
  source: Record<string, string | undefined>,
  options: { adoptInitial?: boolean } = {},
): Promise<void> {
  const env = parseEnv(migrateEnvSchema, source);
  const log = createLogger(env.LOG_LEVEL, 'gitaudience-migrate');
  await runMigrate({
    connectionString: env.DATABASE_URL,
    ...options,
    migrationsDir,
    now: () => new Date(),
    sleep: realSleep,
    log: {
      info: (message, fields) => log.info(fields ?? {}, message),
      warn: (message, fields) => log.warn(fields ?? {}, message),
    },
  });
}
