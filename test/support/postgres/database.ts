import pg from 'pg';
import { inject } from 'vitest';
import { type DbRole, databaseUrl, type PostgresInfo, TEMPLATE_DATABASE } from './container.js';

export interface TestDatabase {
  name: string;
  info: PostgresInfo;
  url(role: DbRole): string;
  /** The pool of one role (one per role and database, made at its first use); closed by drop(). */
  pool(role: DbRole): pg.Pool;
  drop(): Promise<void>;
}

let counter = 0;

async function asSuperuser<T>(info: PostgresInfo, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: databaseUrl(info, 'superuser', 'postgres') });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

function makeTestDatabase(info: PostgresInfo, name: string): TestDatabase {
  // One pool per role, reused by every call: a test that calls `pool(role)` at each statement does not open a new
  // pool of 5 connections each time (all the files share one cluster of 300 connections, review of step 8).
  const pools = new Map<DbRole, pg.Pool>();
  return {
    name,
    info,
    url: (role) => databaseUrl(info, role, name),
    pool(role) {
      const existing = pools.get(role);
      if (existing !== undefined) return existing;
      const pool = new pg.Pool({ connectionString: databaseUrl(info, role, name), max: 5 });
      pool.on('error', () => undefined);
      pools.set(role, pool);
      return pool;
    },
    async drop() {
      await Promise.all([...pools.values()].map((pool) => pool.end()));
      await asSuperuser(info, (client) => client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    },
  };
}

function nextName(prefix: string): string {
  counter += 1;
  return `${prefix}_${process.pid}_${counter}`;
}

/** A copy of the migrated template database, owned by `gitaudience`. */
export async function createTestDatabase(info: PostgresInfo = inject('postgres')): Promise<TestDatabase> {
  const name = nextName('t');
  await asSuperuser(info, (client) =>
    client.query(`CREATE DATABASE "${name}" TEMPLATE "${TEMPLATE_DATABASE}" OWNER gitaudience`),
  );
  return makeTestDatabase(info, name);
}

/** An empty database (nothing migrated), owned by `gitaudience`, as after roles.sql. */
export async function createEmptyDatabase(info: PostgresInfo = inject('postgres')): Promise<TestDatabase> {
  const name = nextName('e');
  await asSuperuser(info, (client) => client.query(`CREATE DATABASE "${name}" OWNER gitaudience`));
  return makeTestDatabase(info, name);
}
