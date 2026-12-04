import { migrationsDir } from '@gitaudience/db/migrations-dir';
import { runMigrate } from '@gitaudience/db/migrator';
import { InvalidEnvError } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { apiSource, smtpRequiredVariables, workerSource } from '@test/support/env.js';
import { createEmptyDatabase, createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { fixedNow, realSleep, silentLog } from '@test/support/runtime.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CryptoModule } from '../crypto/crypto.module.js';
import { GithubClientModule } from '../github-client/github-client.module.js';
import { bossOptions } from '../infra/jobs/boss.js';
import { JobQueue } from '../infra/jobs/job-queue.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { ENV, SECRET_KEY } from '../infra/tokens.js';
import { SyncModule } from '../sync/sync.module.js';
import { bootstrapApi } from './api.js';
import { bootstrapWorker } from './worker.js';

let db: TestDatabase;
const apps: INestApplicationContext[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
afterAll(async () => {
  await db.drop();
});

async function startApi(source: Record<string, string | undefined> = apiSource(db)) {
  const app = await bootstrapApi({ source, port: 0 });
  apps.push(app);
  return app;
}

async function startWorker(source: Record<string, string | undefined> = workerSource(db)) {
  const app = await bootstrapWorker({ source });
  apps.push(app);
  return app;
}

function moduleNames(app: INestApplicationContext): string[] {
  return [...app.get(ModulesContainer).values()].map((module) => module.metatype.name);
}

describe('start-up of the api and the worker', () => {
  const apiRequired = ['DATABASE_URL', 'PUBLIC_URL', 'ROOT_EMAIL', 'SECRET_KEY', ...smtpRequiredVariables];
  const notBase64Secret = 'not-32-bytes-of-base64';

  it.each(apiRequired)('T00.1 the api refuses to start without %s', async (variable) => {
    const start = bootstrapApi({ source: apiSource(db, { [variable]: undefined }), port: 0 });
    await expect(start).rejects.toBeInstanceOf(InvalidEnvError);
    await expect(start).rejects.toMatchObject({ variables: [variable] });
  });

  it('T00.1 the api refuses a SECRET_KEY that is not 32 bytes in base64, without printing it', async () => {
    const start = bootstrapApi({ source: apiSource(db, { SECRET_KEY: notBase64Secret }), port: 0 });
    await expect(start).rejects.toMatchObject({ variables: ['SECRET_KEY'] });
    await expect(start).rejects.not.toThrow(notBase64Secret);
  });

  it.each([
    ['SMTP_USERNAME', 'SMTP_PASSWORD'],
    ['SMTP_PASSWORD', 'SMTP_USERNAME'],
  ])('T00.1 the api refuses %s without %s', async (given, missing) => {
    const start = bootstrapApi({
      source: apiSource(db, { [missing]: undefined, [given]: 'only-one-smtp-credential' }),
      port: 0,
    });
    await expect(start).rejects.toMatchObject({ variables: [missing] });
    await expect(start).rejects.not.toThrow('only-one-smtp-credential');
  });

  it('T00.1 the api starts with the shared SECRET_KEY', async () => {
    const app = await startApi(apiSource(db));
    expect(app.get(JobQueue)).toBeInstanceOf(JobQueue);
  });

  it('T00.1 the api starts without SMTP credentials, PORT, TRUST_PROXY, SMTP_FROM_NAME or SMTP_USE_TLS, with their defaults', async () => {
    const app = await startApi(
      apiSource(db, {
        SMTP_USERNAME: undefined,
        SMTP_PASSWORD: '',
        TRUST_PROXY: undefined,
        SMTP_FROM_NAME: undefined,
        SMTP_USE_TLS: undefined,
      }),
    );
    const env = app.get<Record<string, unknown>>(ENV);
    expect(env).toMatchObject({ PORT: 3000, TRUST_PROXY: 0, SMTP_FROM_NAME: 'GitAudience', SMTP_USE_TLS: true });
    expect(env.SMTP_USERNAME).toBeUndefined();
    expect(env.SMTP_PASSWORD).toBeUndefined();
  });

  it('T00.2 the worker refuses to start without SECRET_KEY', async () => {
    const start = bootstrapWorker({ source: workerSource(db, { SECRET_KEY: undefined }) });
    await expect(start).rejects.toBeInstanceOf(InvalidEnvError);
    await expect(start).rejects.toMatchObject({ variables: ['SECRET_KEY'] });
  });

  it('T00.2 the worker refuses a SECRET_KEY that is not 32 bytes in base64, without printing it', async () => {
    const start = bootstrapWorker({ source: workerSource(db, { SECRET_KEY: notBase64Secret }) });
    await expect(start).rejects.toMatchObject({ variables: ['SECRET_KEY'] });
    await expect(start).rejects.not.toThrow(notBase64Secret);
  });

  it.each(smtpRequiredVariables)('T00.2 the worker refuses to start without %s', async (variable) => {
    const start = bootstrapWorker({ source: workerSource(db, { [variable]: undefined }) });
    await expect(start).rejects.toMatchObject({ variables: [variable] });
  });

  it('T00.2 the worker refuses SMTP_USERNAME without SMTP_PASSWORD, and starts without both', async () => {
    const start = bootstrapWorker({ source: workerSource(db, { SMTP_PASSWORD: undefined }) });
    await expect(start).rejects.toMatchObject({ variables: ['SMTP_PASSWORD'] });
    const app = await startWorker(workerSource(db, { SMTP_USERNAME: undefined, SMTP_PASSWORD: undefined }));
    expect(app.get(JobWorker)).toBeInstanceOf(JobWorker);
  });

  it('T00.2 the worker starts with the shared SECRET_KEY', async () => {
    const app = await startWorker(workerSource(db));
    expect(app.get(JobWorker)).toBeInstanceOf(JobWorker);
  });

  it.each(['api', 'worker'] as const)(
    'T00.4 the %s waits as long as the last migration of its image is not applied',
    async (kind) => {
      const empty = await createEmptyDatabase();
      try {
        const events: string[] = [];
        const sleep = async (): Promise<void> => {
          events.push('wait');
          if (events.length === 2) {
            await runMigrate({
              connectionString: empty.url('migrate'),
              migrationsDir,
              now: fixedNow(),
              sleep: realSleep,
              log: silentLog,
            });
            events.push('migrated');
          }
        };
        const app =
          kind === 'api'
            ? await bootstrapApi({ source: apiSource(empty), port: 0, sleep })
            : await bootstrapWorker({ source: workerSource(empty), sleep });
        events.push('started');
        await app.close();
        expect(events).toEqual(['wait', 'wait', 'migrated', 'started']);
      } finally {
        await empty.drop();
      }
    },
  );

  it('T00.6 the api declares no pg-boss schedule', async () => {
    // A worker started earlier in this file declares maintenance.purge: start from no schedule at all.
    await db.pool('superuser').query('DELETE FROM pgboss.schedule');
    const app = await startApi();
    expect(bossOptions('api', 'postgres://x').schedule).toBe(false);
    expect(bossOptions('api', 'postgres://x').supervise).toBe(false);
    expect(() => app.get(JobWorker)).toThrow();
    const { rows } = await db.pool('superuser').query('SELECT count(*)::int AS n FROM pgboss.schedule');
    expect(rows[0].n).toBe(0);
  });

  it('T04.6 both entrypoints erase the master from source and global ENV', async () => {
    const apiEnv: Record<string, string | undefined> = apiSource(db);
    const api = await startApi(apiEnv);
    expect(apiEnv.SECRET_KEY).toBeUndefined();
    expect(api.get<Record<string, unknown>>(ENV)).not.toHaveProperty('SECRET_KEY');
    const workerEnv: Record<string, string | undefined> = workerSource(db);
    const worker = await startWorker(workerEnv);
    expect(workerEnv.SECRET_KEY).toBeUndefined();
    expect(worker.get<Record<string, unknown>>(ENV)).not.toHaveProperty('SECRET_KEY');
    expect(worker.get<string>(SECRET_KEY)).toBe(workerSource(db).SECRET_KEY);
  });

  it('T01.4 the module graph of the api has neither CryptoModule, nor GithubClient, nor SyncModule', async () => {
    const api = moduleNames(await startApi());
    for (const name of [CryptoModule.name, GithubClientModule.name, SyncModule.name]) {
      expect(api).not.toContain(name);
    }
    const worker = moduleNames(await startWorker());
    for (const name of [CryptoModule.name, GithubClientModule.name, SyncModule.name]) {
      expect(worker).toContain(name);
    }
  });
});
