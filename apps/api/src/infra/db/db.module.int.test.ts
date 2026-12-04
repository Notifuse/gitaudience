import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbPool } from './db.module.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

/** Settles as `work`, or rejects after `ms`: a pool that lost its clients waits forever. */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolves when the connection of the client is closed (no `error` listener: events.once would add one). */
function ended(client: pg.PoolClient): Promise<void> {
  return new Promise((resolve) => client.once('end', () => resolve()));
}

async function terminate(client: pg.PoolClient | pg.Pool, pid: number | undefined): Promise<void> {
  await client.query('SELECT pg_terminate_backend($1)', [pid]);
}

describe('pool of the DbModule (api and worker)', () => {
  it('a session terminated between the checkout and the BEGIN of a Drizzle transaction gives its client back: new queries pass and pool.end() returns', async () => {
    const pool = createDbPool({ kind: 'api', connectionString: db.url('api') });
    const admin = db.pool('superuser');
    // The window of a restart of Postgres or of a terminated session (57P01): the session ends after the pool
    // hands the client out and before Drizzle sends BEGIN. Drizzle sends BEGIN before its try: without the
    // protection, each such transaction keeps its client for ever. More of them than the pool has clients.
    const connectThenEnd = async (): Promise<pg.PoolClient> => {
      const client = await pool.connect();
      const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const closed = ended(client);
      await terminate(admin, rows[0]?.pid);
      await within(5000, closed);
      return client;
    };
    const lossy = createDb(
      new Proxy(pool, {
        get(target, property) {
          if (property === 'connect') return connectThenEnd;
          const value: unknown = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    );
    for (let attempt = 0; attempt < 12; attempt += 1) {
      // The BEGIN fails at once, not a wait for a free client of the pool.
      await expect(
        within(
          10_000,
          lossy.transaction((tx) => tx.execute(sql`SELECT 1`)),
        ),
      ).rejects.toThrow('Failed query: begin');
    }

    const orm = createDb(pool);
    expect((await within(10_000, orm.execute(sql`SELECT 1 AS one`))).rows).toEqual([{ one: 1 }]);
    expect(
      await within(
        10_000,
        orm.transaction((tx) => tx.execute(sql`SELECT 2 AS two`)),
      ),
    ).toMatchObject({
      rows: [{ two: 2 }],
    });
    await within(10_000, pool.end());
  });

  it('a session terminated between two statements of a Drizzle transaction fails it without an uncaught error event; the pool goes on', async () => {
    const pool = createDbPool({ kind: 'worker', connectionString: db.url('worker') });
    const admin = db.pool('superuser');
    const orm = createDb(pool);
    let borrowed: pg.PoolClient | undefined;
    pool.on('acquire', (client) => {
      borrowed = client;
    });
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await expect(
        orm.transaction(async (tx) => {
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          if (borrowed === undefined) throw new Error('no client acquired');
          const closed = ended(borrowed);
          // The FATAL message comes while no query is in flight: the client emits `error`.
          await terminate(admin, rows[0]?.pid);
          await within(5000, closed);
          await tx.execute(sql`SELECT 1`);
        }),
      ).rejects.toThrow();
    }

    expect((await within(10_000, orm.execute(sql`SELECT 1 AS one`))).rows).toEqual([{ one: 1 }]);
    await within(10_000, pool.end());
  });
});
