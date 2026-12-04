import { profileConnectionString } from '@gitaudience/db';
import { PgBoss } from 'pg-boss';
import type { ProcessKind } from '../tokens.js';

export const JOBS_SCHEMA = 'pgboss';

/**
 * pg-boss options of the api and the worker (stack.md, model §8): the schema
 * is created by migrate, never here; only the worker supervises the queues
 * and runs the schedules; pool of 5 connections.
 */
export function bossOptions(kind: ProcessKind, connectionString: string): ConstructorParameters<typeof PgBoss>[0] {
  return {
    connectionString: profileConnectionString(connectionString, kind),
    schema: JOBS_SCHEMA,
    max: 5,
    application_name: `gitaudience-${kind}-jobs`,
    instanceName: kind,
    migrate: false,
    createSchema: false,
    supervise: kind === 'worker',
    schedule: kind === 'worker',
  };
}

export function createBoss(kind: ProcessKind, connectionString: string): PgBoss {
  return new PgBoss(bossOptions(kind, connectionString));
}
