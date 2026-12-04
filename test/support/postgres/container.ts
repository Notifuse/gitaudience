import { connectionOptions } from '@gitaudience/db';
import 'vitest';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';

/** Postgres major version, fixed everywhere (#76). */
export const POSTGRES_IMAGE = 'postgres:18';

/** Name of the migrated database copied by each test file (CREATE DATABASE … TEMPLATE). */
export const TEMPLATE_DATABASE = 'gitaudience';

const deployDir = fileURLToPath(new URL('../../../deploy/postgres/', import.meta.url));

/** Passwords of the test cluster only. */
export const testPasswords = {
  superuser: 'postgres-test',
  migrate: 'gitaudience-test',
  api: 'gitaudience-test',
  worker: 'gitaudience-test',
} as const;

export interface PostgresInfo {
  host: string;
  port: number;
}

declare module 'vitest' {
  export interface ProvidedContext {
    postgres: PostgresInfo;
  }
}

/**
 * Starts a Postgres 18 container initialised with deploy/postgres/initdb/10-roles.sh
 * and deploy/postgres/roles.sql, exactly as the reference compose does.
 */
export async function startPostgres(testAdministration = true): Promise<StartedPostgreSqlContainer> {
  return (
    new PostgreSqlContainer(POSTGRES_IMAGE)
      // Every Docker container of the project is named gitaudience_… so that it is recognised
      // on a machine shared with other projects (the Ryuk reaper of Testcontainers keeps its own name).
      .withName(`gitaudience_test_${process.pid}_${Date.now()}`)
      .withUsername('postgres')
      .withPassword(testPasswords.migrate)
      .withDatabase('postgres')
      .withEnvironment({
        POSTGRES_PASSWORD: testPasswords.migrate,
        GITAUDIENCE_TEST_ADMIN_PASSWORD: testPasswords.superuser,
      })
      .withCopyFilesToContainer([
        ...(testAdministration
          ? [
              {
                source: fileURLToPath(new URL('./99-test-admin.sh', import.meta.url)),
                target: '/docker-entrypoint-initdb.d/99-test-admin.sh',
                mode: 0o755,
              },
            ]
          : []),
        { source: `${deployDir}harden-existing.sh`, target: '/gitaudience/harden-existing.sh', mode: 0o644 },
        { source: `${deployDir}roles.sql`, target: '/gitaudience/roles.sql', mode: 0o644 },
        { source: `${deployDir}initdb/10-roles.sh`, target: '/docker-entrypoint-initdb.d/10-roles.sh', mode: 0o755 },
      ])
      .withTmpFs(testAdministration ? { '/var/lib/postgresql': 'rw' } : {})
      .withCommand(['postgres', '-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'max_connections=300'])
      .start()
  );
}

export type DbRole = 'superuser' | 'migrate' | 'api' | 'worker';

const roleUsers: Record<DbRole, string> = {
  superuser: 'postgres',
  migrate: 'gitaudience',
  api: 'gitaudience',
  worker: 'gitaudience',
};

export function databaseUrl(info: PostgresInfo, role: DbRole, database: string): string {
  const user = roleUsers[role];
  const password = testPasswords[role];
  const url = new URL(`postgres://${user}:${encodeURIComponent(password)}@${info.host}:${info.port}/${database}`);
  if (role === 'api' || role === 'worker') url.searchParams.set('options', connectionOptions(role));
  return url.toString();
}
