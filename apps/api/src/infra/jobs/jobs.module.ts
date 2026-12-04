import { DomainError } from '@gitaudience/shared';
import {
  type DynamicModule,
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import type { PgBoss } from 'pg-boss';
import { JOB_BOSS, type ProcessKind } from '../tokens.js';
import { createBoss } from './boss.js';
import { JobQueue } from './job-queue.js';
import { JobWorker } from './job-worker.js';
import { defaultJobRegistry, JOB_REGISTRY, type JobRegistry } from './registry.js';

export interface JobsModuleOptions {
  kind: ProcessKind;
  connectionString: string;
  registry?: JobRegistry;
  /** Demo mode API (fiche 23): never starts pg-boss and refuses every job send. */
  disabled?: boolean;
}

@Injectable()
class BossLifecycle implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('Jobs');

  constructor(@Inject(JOB_BOSS) private readonly boss: PgBoss) {}

  async onModuleInit(): Promise<void> {
    this.boss.on('error', (error) => this.logger.error(error));
    await this.boss.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.boss.stop({ graceful: true, close: true, timeout: 10_000 });
  }
}

/** Disabled boss for `DEMO_MODE=true` API: never opens connections or accepts sends. */
const disabledBoss = {
  send: async (): Promise<never> => {
    throw new DomainError('demo_read_only');
  },
} as unknown as PgBoss; // read-only demo api never invokes any other PgBoss method

/** Infrastructure only (fiche 01): pg-boss, sending, and in the worker, handlers and schedules. */
@Global()
@Module({})
export class JobsModule {
  static register(options: JobsModuleOptions): DynamicModule {
    if (options.disabled === true) {
      return {
        module: JobsModule,
        providers: [
          { provide: JOB_BOSS, useValue: disabledBoss },
          { provide: JOB_REGISTRY, useValue: options.registry ?? defaultJobRegistry },
          JobQueue,
        ],
        exports: [JOB_BOSS, JOB_REGISTRY, JobQueue],
      };
    }
    const workerProviders = options.kind === 'worker' ? [JobWorker] : [];
    return {
      module: JobsModule,
      providers: [
        { provide: JOB_BOSS, useFactory: () => createBoss(options.kind, options.connectionString) },
        { provide: JOB_REGISTRY, useValue: options.registry ?? defaultJobRegistry },
        BossLifecycle,
        JobQueue,
        ...workerProviders,
      ],
      exports: [JOB_BOSS, JOB_REGISTRY, JobQueue, ...workerProviders],
    };
  }
}
