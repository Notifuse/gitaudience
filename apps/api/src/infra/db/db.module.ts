import { createDb, profileConnectionString, protectPool } from '@gitaudience/db';
import {
  type DynamicModule,
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
} from '@nestjs/common';
import pg from 'pg';
import { DB, DB_POOL, type ProcessKind } from '../tokens.js';
import { UnitOfWork } from './unit-of-work.js';

export interface DbModuleOptions {
  kind: ProcessKind;
  connectionString: string;
  /** Demo mode API safety net (fiche 23): opens connections with `default_transaction_read_only = on`. */
  readOnly?: boolean;
}

@Injectable()
class PoolLifecycle implements OnApplicationShutdown {
  constructor(@Inject(DB_POOL) private readonly pool: pg.Pool) {}

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

/** The pool of the api or of the worker: 10 connections per process (model §8). */
export function createDbPool(options: DbModuleOptions): pg.Pool {
  const pool = new pg.Pool({
    connectionString: profileConnectionString(options.connectionString, options.kind, options.readOnly),
    max: 10,
    application_name: `gitaudience-${options.kind}`,
  });
  // An idle connection closed by Postgres (restart, outage) emits an error on the pool:
  // log it instead of crashing the process; the next query opens a new connection.
  const logger = new Logger('Db');
  pool.on('error', (error) =>
    logger.warn({ errorCode: 'code' in error ? error.code : undefined }, 'idle database connection lost'),
  );
  // A connection lost while its client is checked out: neither a crash nor a client lost for the pool.
  return protectPool(pool);
}

/** Drizzle over a pg pool (10 connections per process, model §8) and the UnitOfWork. */
@Global()
@Module({})
export class DbModule {
  static register(options: DbModuleOptions): DynamicModule {
    return {
      module: DbModule,
      providers: [
        {
          provide: DB_POOL,
          useFactory: () => createDbPool(options),
        },
        { provide: DB, useFactory: (pool: pg.Pool) => createDb(pool), inject: [DB_POOL] },
        PoolLifecycle,
        UnitOfWork,
      ],
      exports: [DB_POOL, DB, UnitOfWork],
    };
  }
}
