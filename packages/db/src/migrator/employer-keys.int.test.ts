import { jobSendersLockKey } from '@gitaudience/shared';
import { makePersonInState } from '@test/factories/index.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { silentLog } from '@test/support/runtime.js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../client.js';
import { JOB_SENDERS_SHARED_LOCK_SQL } from '../transaction.js';
import { upgradeEmployerKeys } from './employer-keys.js';

/**
 * The last step of `migrate` (model §4.6): its deposit of
 * `companies.recompute` passes the barrier of the queue, the shared lock of
 * its senders taken in the transaction of the deposit (precision 113).
 */

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => db.drop());

describe('the deposit of companies.recompute by migrate (precision 113)', () => {
  it('recomputeEmployerKeys sends companies.recompute after the shared lock of its senders, in the same transaction', async () => {
    await makePersonInState(createDb(db.pool('worker')), 'done');
    await db.pool('superuser').query('UPDATE instance_settings SET employer_key_version = NULL');
    await db.pool('superuser').query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
    const client = new pg.Client({ connectionString: db.url('migrate') });
    await client.connect();
    const statements: string[] = [];
    const query = client.query.bind(client);
    // pg.Client#query is overloaded: the recorder keeps the text, then passes the call on as it came.
    client.query = ((config: unknown, values?: unknown) => {
      const text = typeof config === 'string' ? config : (config as { text?: string }).text;
      if (text !== undefined) statements.push(text);
      return (query as (...args: unknown[]) => unknown)(config, values);
    }) as typeof client.query;
    try {
      const result = await upgradeEmployerKeys(client, db.url('migrate'), new Date('2026-11-17T09:00:00Z'), silentLog);
      expect(result?.people).toBeGreaterThan(0);
    } finally {
      await client.end();
    }
    const lock = statements.lastIndexOf(JOB_SENDERS_SHARED_LOCK_SQL);
    const insert = statements.findIndex((text, index) => index > lock && /insert into .*job/i.test(text));
    const commit = statements.findIndex((text, index) => index > insert && /^\s*commit/i.test(text));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(insert).toBeGreaterThan(lock);
    expect(commit).toBeGreaterThan(insert);
    // No transaction boundary between the lock and the deposit.
    expect(statements.slice(lock, insert).some((text) => /^\s*(commit|begin)/i.test(text))).toBe(false);
    expect(jobSendersLockKey('companies.recompute')).not.toBeNull();
    const { rows } = await db
      .pool('superuser')
      .query<{ n: number }>(`SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'companies.recompute'`);
    expect(rows[0]?.n).toBe(1);
  });
});
