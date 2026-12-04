import 'reflect-metadata';
import { fileURLToPath } from 'node:url';
import { apiEnvSchema, demoApiEnvSchema, isDemoModeEnv, parseEnv } from '@gitaudience/shared';
import type { INestApplication, ModuleMetadata } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { Logger } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { AppModule, type McpOptions } from '../app.module.js';
import type { Clock } from '../infra/clock/clock.js';
import { consoleDirectory, consoleFiles } from '../infra/http/console.js';
import { jsonBody, jsonBodyError } from '../infra/http/json-body.js';
import type { IdGenerator } from '../infra/ids.js';
import type { JobRegistry } from '../infra/jobs/registry.js';
import { createLogger } from '../infra/logging/logger.js';
import type { Mailer } from '../infra/mail/mail.module.js';
import type { CheckEndpoint } from '../projects/check-endpoints.js';
import { assertDemoDatabaseGuard, realSleep, waitForImageMigration } from './wait-for-migration.js';

export interface BootstrapApiOptions {
  source: Record<string, string | undefined>;
  /** Overrides PORT (tests listen on 0). */
  port?: number;
  sleep?: (ms: number) => Promise<void>;
  clock?: Clock;
  /** The lock ids and calibration seeds (tests: a deterministic sequence). */
  ids?: IdGenerator;
  jobRegistry?: JobRegistry;
  imports?: ModuleMetadata['imports'];
  /** Replaces the SMTP mailer (tests). */
  mailer?: Mailer;
  /** Where the logs of Nest go instead of stdout (tests). */
  logDestination?: DestinationStream;
  /** The built console; by default the `console` directory next to `dist` in the image (Dockerfile). */
  consoleDir?: string | null;
  /** Tools of /mcp (tests only). */
  mcp?: McpOptions;
  /** Replaces the hardcoded `check` service endpoint (tests and `test/dev/cli.ts` ONLY; never passed by `cli.ts`). */
  checkEndpoint?: CheckEndpoint;
}

/** In the image, `/app/dist/entrypoints/api.js` and the console in `/app/console` (Dockerfile). */
const IMAGE_CONSOLE_DIR = fileURLToPath(new URL('../../console', import.meta.url));

/**
 * Start-up of the api: validated environment (refuses to start when a
 * variable is missing, T00.1), wait for the last migration (T00.4), then Nest.
 */
export async function bootstrapApi(options: BootstrapApiOptions): Promise<INestApplication> {
  const demoMode = isDemoModeEnv(options.source);
  const env = demoMode ? parseEnv(demoApiEnvSchema, options.source) : parseEnv(apiEnvSchema, options.source);
  // Remove the master from the source; application services retain only derived keys (#157).
  delete options.source.SECRET_KEY;
  const log = createLogger(env.LOG_LEVEL, 'gitaudience-api');
  await waitForImageMigration(env.DATABASE_URL, {
    sleep: options.sleep ?? realSleep,
    profile: 'api',
    readOnly: demoMode,
    onWait: (expectedTag) => log.info({ expectedTag }, 'waiting for migrate'),
  });
  if (demoMode) await assertDemoDatabaseGuard(env.DATABASE_URL);
  const consoleDir = consoleDirectory(options.consoleDir === undefined ? IMAGE_CONSOLE_DIR : options.consoleDir);
  const app = await NestFactory.create(
    AppModule.register({
      kind: 'api',
      env,
      demoMode,
      consoleDir,
      ...(options.mailer === undefined ? {} : { mailer: options.mailer }),
      ...(options.logDestination === undefined ? {} : { logDestination: options.logDestination }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.ids === undefined ? {} : { ids: options.ids }),
      ...(options.jobRegistry === undefined ? {} : { jobRegistry: options.jobRegistry }),
      ...(options.imports === undefined ? {} : { imports: options.imports }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
      ...(options.checkEndpoint === undefined ? {} : { checkEndpoint: options.checkEndpoint }),
    }),
    // The JSON parser is mounted below: its errors answer with the catalogue (T00.17).
    { bufferLogs: true, bodyParser: false },
  );
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  if (demoMode) {
    // Default X-Robots-Tag: noindex on every response in demo mode (fiche 23, T23.21);
    // removed selectively by RobotsController, consoleFiles (under /assets/) and NotFoundFilter (indexable pages).
    app.use((_request: Request, response: Response, next: NextFunction) => {
      response.setHeader('X-Robots-Tag', 'noindex');
      next();
    });
  }
  app.use(jsonBody(), jsonBodyError);
  // The console has the origin of the api (fiche 00): its files before the routes, `index.html` by NotFoundFilter.
  if (consoleDir !== null) app.use(consoleFiles(consoleDir, demoMode));
  await app.listen(options.port ?? env.PORT);
  return app;
}
