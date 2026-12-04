import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { protectPool } from './pool.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

/** A protected pool and one of its clients whose session was terminated while checked out. */
async function endedClient(graceMs: number): Promise<{ pool: pg.Pool; client: pg.PoolClient }> {
  const pool = protectPool(new pg.Pool({ connectionString: db.url('api'), max: 1 }), graceMs);
  pool.on('error', () => undefined);
  const client = await pool.connect();
  const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  const closed = new Promise<void>((resolve) => client.once('end', () => resolve()));
  await db.pool('superuser').query('SELECT pg_terminate_backend($1)', [rows[0]?.pid]);
  await closed;
  return { pool, client };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('protectPool', () => {
  it('takes back a client whose connection ended while checked out; a late release by its borrower does nothing', async () => {
    const { pool, client } = await endedClient(50);
    await pause(200);
    expect(pool.totalCount).toBe(0);
    expect(() => client.release()).not.toThrow();
    expect((await pool.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    await pool.end();
  });

  it('leaves the client to a borrower who releases it within the delay: no second release', async () => {
    const { pool, client } = await endedClient(100);
    client.release();
    await pause(300);
    expect(pool.totalCount).toBe(0);
    expect((await pool.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    await pool.end();
  });
});
