import { type ApiEnv, CHECK_ORIGIN, type DemoApiEnv, type DemoWorkerEnv, type WorkerEnv } from '@gitaudience/shared';
import { type DynamicModule, Module, type ModuleMetadata, type Type } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import type { DestinationStream } from 'pino';
import { AuthModule } from './auth/auth.module.js';
import { AuthMaintenanceModule } from './auth/maintenance.js';
import { LoginSecrets } from './auth/secrets.js';
import { CompaniesJobsModule } from './companies/companies.jobs.js';
import { CompaniesModule } from './companies/companies.module.js';
import { ConfigModule } from './config/config.module.js';
import { CryptoModule } from './crypto/crypto.module.js';
import { DemoModule } from './demo/demo.module.js';
import { EnrichmentJobsModule } from './enrichment/enrichment.jobs.js';
import { EnrichmentModule } from './enrichment/enrichment.module.js';
import { EnrichmentTools } from './enrichment/enrichment.tools.js';
import { ExportModule } from './export/export.module.js';
import { GithubModule } from './github/github.module.js';
import { GithubJobsModule } from './github/github-jobs.module.js';
import { ManifestState } from './github/manifest-state.js';
import { GithubClientModule } from './github-client/github-client.module.js';
import { HealthModule } from './health/health.js';
import { OriginModule } from './infra/auth/origin.js';
import { type Clock, systemClock } from './infra/clock/clock.js';
import { DbModule } from './infra/db/db.module.js';
import { DomainErrorFilter } from './infra/errors/domain-error.filter.js';
import { CONSOLE_CHECK_ORIGIN, CONSOLE_DIR, NotFoundFilter } from './infra/http/console.js';
import { ID_GENERATOR, type IdGenerator, randomIds } from './infra/ids.js';
import { JobsModule } from './infra/jobs/jobs.module.js';
import type { JobRegistry } from './infra/jobs/registry.js';
import { loggerOptions } from './infra/logging/logger.js';
import { type Mailer, MailModule } from './infra/mail/mail.module.js';
import { MailJobsModule } from './infra/mail/mail-jobs.module.js';
import { McpModule } from './infra/mcp/mcp.module.js';
import type { McpToolProvider } from './infra/mcp/mcp-tool.js';
import { CHECK_ENDPOINT, CLOCK, DEMO_MODE, ENV, GITHUB_REQUEST_TIMEOUT_MS, PROCESS_KIND } from './infra/tokens.js';
import { InstanceModule } from './instance/instance.module.js';
import { PeopleJobsModule } from './people/bulk.jobs.js';
import { PeopleModule } from './people/people.module.js';
import { PeopleTools } from './people/people.tools.js';
import { type CheckEndpoint, HARDCODED_CHECK_ENDPOINT } from './projects/check-endpoints.js';
import { ProjectsModule } from './projects/projects.module.js';
import { ProjectsCoreModule } from './projects/projects-core.module.js';
import { ReportsJobsModule } from './reports/repo-counts.jobs.js';
import { ReportsModule } from './reports/reports.module.js';
import { ReportsTools } from './reports/reports.tools.js';
import { RobotsModule } from './robots/robots.js';
import { SyncModule } from './sync/sync.module.js';

interface CommonOptions {
  clock?: Clock;
  jobRegistry?: JobRegistry;
  /** Where the logs go instead of stdout (tests only: T04.7 reads them). */
  logDestination?: DestinationStream;
  /** Extra modules (tests only: probes). */
  imports?: ModuleMetadata['imports'];
  /** The lock ids and calibration seeds (model §4.2): random by default, a deterministic sequence in tests. */
  ids?: IdGenerator;
  /**
   * Overrides the hardcoded `(origin, Ed25519 public key)` pair of `check`
   * (tests and `test/dev/cli.ts` ONLY; NEVER passed by `apps/api/src/cli.ts`, T01.11).
   */
  checkEndpoint?: CheckEndpoint;
  /** Verified `DEMO_MODE=true` flag (fiche 23, T26.10). */
  demoMode?: boolean;
}

export interface ApiOptions {
  kind: 'api';
  env: ApiEnv | DemoApiEnv;
  /** Replaces the SMTP mailer (tests). */
  mailer?: Mailer;
  /** The built console served by the api (fiche 00), null when absent. */
  consoleDir?: string | null;
  /** Tools of /mcp and their modules instead of the tools of fiche 14 (tests only: probes). */
  mcp?: McpOptions;
}

export interface McpOptions {
  imports?: ModuleMetadata['imports'];
  toolProviders: Type<McpToolProvider>[];
}

export interface WorkerOptions {
  kind: 'worker';
  env: WorkerEnv | DemoWorkerEnv;
  /** Replaces the SMTP mailer of the alert emails (tests). */
  mailer?: Mailer;
  /** The delay of the requests to GitHub (#90 (8): 60 s; tests only make it shorter). */
  githubRequestTimeoutMs?: number;
}

export type AppOptions = (ApiOptions | WorkerOptions) & CommonOptions;

/**
 * Root module of both processes (fiche 01). CryptoModule, GithubClientModule
 * and SyncModule are loaded in the worker only: the api uses only derived signing keys (T01.4). Of AuthModule, the worker loads only its job part
 * (AuthMaintenanceModule): it does not load login services.
 */
function withoutSecretKey(env: ApiEnv | DemoApiEnv | WorkerEnv | DemoWorkerEnv) {
  if ('SECRET_KEY' in env) {
    const { SECRET_KEY: _secretKey, ...rest } = env;
    return rest;
  }
  return env;
}

@Module({})
export class AppModule {
  static register(options: AppOptions): DynamicModule {
    const { kind, env } = options;
    const demoMode = options.demoMode === true;
    const checkEndpoint = options.checkEndpoint ?? HARDCODED_CHECK_ENDPOINT;
    const workerOnly =
      options.kind === 'worker'
        ? demoMode
          ? [ProjectsCoreModule, DemoModule]
          : [
              // `kind: 'worker'`: the env was parsed by the worker's schema (bootstrapWorker), which requires SECRET_KEY.
              CryptoModule.register((options.env as WorkerEnv).SECRET_KEY),
              ProjectsCoreModule,
              GithubClientModule,
              GithubJobsModule,
              SyncModule,
              ReportsJobsModule,
              AuthMaintenanceModule,
              EnrichmentJobsModule,
              CompaniesJobsModule,
              PeopleJobsModule,
              MailJobsModule.register(options.mailer === undefined ? {} : { mailer: options.mailer }),
            ]
        : [];
    const apiOnly =
      options.kind === 'api'
        ? [
            OriginModule,
            ...(demoMode ? [] : [MailModule.register(options.mailer === undefined ? {} : { mailer: options.mailer })]),
            AuthModule,
            GithubModule,
            ConfigModule,
            InstanceModule,
            ProjectsModule,
            HealthModule,
            RobotsModule,
            EnrichmentModule,
            CompaniesModule,
            ReportsModule,
            PeopleModule,
            ExportModule,
            // /mcp behind the token guard of AuthModule (model §4.1, fiche 22): the agent tools of fiche 14 and the
            // read tools of fiche 19 (`search_people`, `get_audience_stats`).
            McpModule.register({
              imports: [
                AuthModule,
                InstanceModule,
                ProjectsCoreModule,
                ...(options.mcp?.imports ?? [EnrichmentModule, PeopleModule, ReportsModule]),
              ],
              toolProviders: options.mcp?.toolProviders ?? [EnrichmentTools, PeopleTools, ReportsTools],
            }),
          ]
        : [];
    const workerProviders =
      options.kind === 'worker' && options.githubRequestTimeoutMs !== undefined
        ? [{ provide: GITHUB_REQUEST_TIMEOUT_MS, useValue: options.githubRequestTimeoutMs }]
        : [];
    const apiProviders =
      options.kind === 'api'
        ? [
            {
              provide: LoginSecrets,
              useValue: new LoginSecrets('SECRET_KEY' in env ? env.SECRET_KEY : Buffer.alloc(32).toString('base64')),
            },
            {
              provide: ManifestState,
              useValue: new ManifestState('SECRET_KEY' in env ? env.SECRET_KEY : Buffer.alloc(32).toString('base64')),
            },
            { provide: CONSOLE_DIR, useValue: options.consoleDir ?? null },
            { provide: CONSOLE_CHECK_ORIGIN, useValue: CHECK_ORIGIN },
            { provide: APP_FILTER, useClass: NotFoundFilter },
          ]
        : [];
    // ENV is global: in the worker it carries everything but SECRET_KEY, which only CryptoModule holds.
    const httpLog = { ...loggerOptions(env.LOG_LEVEL, `gitaudience-${kind}`), autoLogging: kind === 'api' };
    const sharedEnv = withoutSecretKey(env);
    return {
      module: AppModule,
      global: true,
      imports: [
        LoggerModule.forRoot({
          pinoHttp: options.logDestination === undefined ? httpLog : [httpLog, options.logDestination],
        }),
        DbModule.register({ kind, connectionString: env.DATABASE_URL, readOnly: demoMode && kind === 'api' }),
        JobsModule.register({
          kind,
          connectionString: env.DATABASE_URL,
          disabled: demoMode && kind === 'api',
          ...(options.jobRegistry === undefined ? {} : { registry: options.jobRegistry }),
        }),
        ...workerOnly,
        ...apiOnly,
        ...(options.imports ?? []),
      ],
      providers: [
        { provide: ENV, useValue: sharedEnv },
        { provide: PROCESS_KIND, useValue: kind },
        { provide: CLOCK, useValue: options.clock ?? systemClock },
        { provide: ID_GENERATOR, useValue: options.ids ?? randomIds },
        { provide: CHECK_ENDPOINT, useValue: checkEndpoint },
        { provide: DEMO_MODE, useValue: demoMode },
        { provide: APP_FILTER, useClass: DomainErrorFilter },
        ...apiProviders,
        ...workerProviders,
      ],
      exports: [
        ...(kind === 'api' ? [LoginSecrets, ManifestState] : []),
        ENV,
        PROCESS_KIND,
        CLOCK,
        ID_GENERATOR,
        CHECK_ENDPOINT,
        DEMO_MODE,
        ...workerProviders.map((provider) => provider.provide),
      ],
    };
  }
}
