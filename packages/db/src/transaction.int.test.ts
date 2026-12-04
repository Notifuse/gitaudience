import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JOB_SENDERS_SHARED_LOCK_SQL, waitForJobSenders, withTransaction } from './transaction.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool('superuser').query('CREATE TABLE tx_probe (id int PRIMARY KEY); GRANT ALL ON tx_probe TO gitaudience');
});
afterAll(async () => {
  await db.drop();
});

async function ids(): Promise<number[]> {
  const { rows } = await db.pool('superuser').query<{ id: number }>('SELECT id FROM tx_probe ORDER BY id');
  return rows.map((row) => row.id);
}

describe('withTransaction', () => {
  it('commits the work and returns its result', async () => {
    const pool = db.pool('api');
    const result = await withTransaction(pool, async (client) => {
      await client.query('INSERT INTO tx_probe VALUES (1)');
      return 'done';
    });
    expect(result).toBe('done');
    expect(await ids()).toEqual([1]);
  });

  it('rolls back when the work throws, and rethrows its error', async () => {
    const pool = db.pool('api');
    await expect(
      withTransaction(pool, async (client) => {
        await client.query('INSERT INTO tx_probe VALUES (2)');
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await ids()).toEqual([1]);
  });

  it('a connection lost during the work is not given back to the pool; the next transaction works', async () => {
    const pool = db.pool('api');
    await expect(
      withTransaction(pool, async (client) => {
        await db
          .pool('superuser')
          .query('SELECT pg_terminate_backend($1)', [
            (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid,
          ]);
        await client.query('SELECT 1');
      }),
    ).rejects.toThrow();
    expect(await withTransaction(pool, async (client) => (await client.query('SELECT 1 AS one')).rows[0])).toEqual({
      one: 1,
    });
  });
});

describe('waitForJobSenders (review of step 6)', () => {
  const key = 'gitaudience.job_senders:probe.queue';
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** A sender: the shared lock of the queue in its transaction, held `ms`, then committed; resolves at its commit. */
  async function sender(ms: number): Promise<number> {
    await withTransaction(db.pool('api'), async (client) => {
      await client.query(JOB_SENDERS_SHARED_LOCK_SQL, [key]);
      await pause(ms);
    });
    return performance.now();
  }

  it('waits for the senders holding the lock when it starts, never for those that come after: a stream of senders does not starve it (worker role, pg_locks)', async () => {
    const start = performance.now();
    const first = sender(400);
    // A continuous stream of senders, each holding the lock 400 ms and starting every 100 ms, for 3 s: the lock is
    // never free, and any wait of the barrier for the lock itself would be overtaken again and again.
    let streaming = true;
    const stream = (async () => {
      const running: Promise<number>[] = [];
      while (streaming && performance.now() - start < 3000) {
        running.push(sender(400));
        await pause(100);
      }
      await Promise.all(running);
    })();
    await pause(100);
    await waitForJobSenders(db.pool('worker'), key);
    const waited = performance.now();
    const firstCommitted = await Promise.race([first, pause(0).then(() => Number.POSITIVE_INFINITY)]);
    streaming = false;
    // The first sender had committed; the barrier ended long before the stream.
    expect(firstCommitted).toBeLessThanOrEqual(waited);
    expect(waited - start).toBeLessThan(1500);
    await stream;
  });

  it('without a sender, returns at once; a sender that never ends fails it after its delay, with a clear error', async () => {
    const started = performance.now();
    await waitForJobSenders(db.pool('worker'), key);
    expect(performance.now() - started).toBeLessThan(500);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const stuck = withTransaction(db.pool('api'), async (client) => {
      await client.query(JOB_SENDERS_SHARED_LOCK_SQL, [key]);
      await held;
    });
    try {
      await pause(50);
      await expect(waitForJobSenders(db.pool('worker'), key, 300)).rejects.toThrow(/senders of .* still running/);
    } finally {
      release();
      await stuck;
    }
  });

  it('each read of pg_locks is bounded: a read that cannot be served fails the barrier at its delay, and the connection goes back with its statement_timeout (precision 114)', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Its one connection opened first (a new connection would wait for the catalog too).
    const pool = new pg.Pool({ connectionString: db.url('worker'), max: 1 });
    pool.on('error', () => undefined);
    await pool.query('SELECT 1');
    // The catalog read by the barrier, locked: its read of pg_locks waits.
    const locking = withTransaction(db.pool('superuser'), async (client) => {
      await client.query('LOCK TABLE pg_database IN ACCESS EXCLUSIVE MODE');
      await held;
    });
    try {
      await pause(100);
      const started = performance.now();
      await expect(waitForJobSenders(pool, key, 400)).rejects.toThrow(/took too long/);
      expect(performance.now() - started).toBeLessThan(1500);
    } finally {
      release();
      await locking;
    }
    try {
      const { rows } = await pool.query<{ timeout: string }>(`SELECT current_setting('statement_timeout') AS timeout`);
      const { rows: role } = await db
        .pool('worker')
        .query<{ timeout: string }>(`SELECT current_setting('statement_timeout') AS timeout`);
      expect(rows[0]?.timeout).toBe(role[0]?.timeout);
    } finally {
      await pool.end();
    }
  });

  it('the delay covers the whole barrier, the wait for a connection of a saturated pool included; a connection that comes too late goes back to the pool', async () => {
    const pool = new pg.Pool({ connectionString: db.url('worker'), max: 1 });
    try {
      const busy = await pool.connect();
      const started = performance.now();
      let caught: unknown;
      try {
        await waitForJobSenders(pool, key, 50);
      } catch (error) {
        caught = error;
      }
      const waited = performance.now() - started;
      expect(String(caught)).toMatch(/no connection .* after 50 ms/);
      expect(waited).toBeLessThan(150);
      // The connection freed after the delay is released by the barrier, not kept: the pool serves the next query.
      busy.release();
      await pause(50);
      expect(pool.idleCount).toBe(1);
      expect((await pool.query('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    } finally {
      await pool.end();
    }
  });
});
