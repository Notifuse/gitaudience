import 'reflect-metadata';
import { demoWorkerEnvSchema, isDemoModeEnv, parseEnv, workerEnvSchema } from '@gitaudience/shared';
import type { INestApplicationContext, ModuleMetadata } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { AppModule } from '../app.module.js';
import type { Clock } from '../infra/clock/clock.js';
import type { IdGenerator } from '../infra/ids.js';
import type { JobRegistry } from '../infra/jobs/registry.js';
import { createLogger } from '../infra/logging/logger.js';
import type { Mailer } from '../infra/mail/mail.module.js';
import type { CheckEndpoint } from '../projects/check-endpoints.js';
import { assertDemoDatabaseGuard, realSleep, waitForImageMigration } from './wait-for-migration.js';

export interface BootstrapWorkerOptions {
  source: Record<string, string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  clock?: Clock;
  /** The lock ids and calibration seeds (tests: a deterministic sequence). */
  ids?: IdGenerator;
  jobRegistry?: JobRegistry;
  imports?: ModuleMetadata['imports'];
  /** Where the logs of Nest go instead of stdout (tests: T11.1 reads them). */
  logDestination?: DestinationStream;
  /** Replaces the SMTP mailer of the alert emails (tests). */
  mailer?: Mailer;
  /** The delay of the requests to GitHub (tests only make it shorter, #90 (8)). */
  githubRequestTimeoutMs?: number;
  /** Replaces the hardcoded `check` service endpoint (tests and `test/dev/cli.ts` ONLY; never passed by `cli.ts`). */
  checkEndpoint?: CheckEndpoint;
}

/** Start-up of the worker: refuses to start without SECRET_KEY (T00.2), waits for migrate (T00.4). */
export async function bootstrapWorker(options: BootstrapWorkerOptions): Promise<INestApplicationContext> {
  const demoMode = isDemoModeEnv(options.source);
  const env = demoMode ? parseEnv(demoWorkerEnvSchema, options.source) : parseEnv(workerEnvSchema, options.source);
  // Remove the master key from the source; only CryptoModule retains the encryption key.
  delete options.source.SECRET_KEY;
  const log = createLogger(env.LOG_LEVEL, 'gitaudience-worker');
  await waitForImageMigration(env.DATABASE_URL, {
    sleep: options.sleep ?? realSleep,
    profile: 'worker',
    readOnly: false,
    onWait: (expectedTag) => log.info({ expectedTag }, 'waiting for migrate'),
  });
  if (demoMode) await assertDemoDatabaseGuard(env.DATABASE_URL, 'worker');
  const app = await NestFactory.createApplicationContext(
    AppModule.register({
      kind: 'worker',
      env,
      demoMode,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.ids === undefined ? {} : { ids: options.ids }),
      ...(options.jobRegistry === undefined ? {} : { jobRegistry: options.jobRegistry }),
      ...(options.imports === undefined ? {} : { imports: options.imports }),
      ...(options.logDestination === undefined ? {} : { logDestination: options.logDestination }),
      ...(options.mailer === undefined ? {} : { mailer: options.mailer }),
      ...(options.githubRequestTimeoutMs === undefined
        ? {}
        : { githubRequestTimeoutMs: options.githubRequestTimeoutMs }),
      ...(options.checkEndpoint === undefined ? {} : { checkEndpoint: options.checkEndpoint }),
    }),
    { bufferLogs: true },
  );
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  await app.init();
  return app;
}
