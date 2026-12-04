import { createTestDatabase } from '@test/support/postgres/database.js';
import { PgBoss } from 'pg-boss';
import { expect, it } from 'vitest';
import { bossOptions } from './boss.js';

it.each(['api', 'worker'] as const)(
  'T00.5 %s pg-boss connections retain the process timeouts after reconnecting',
  async (kind) => {
    const db = await createTestDatabase();
    const boss = new PgBoss({ ...bossOptions(kind, db.url(kind)), max: 1 });
    boss.on('error', () => undefined);
    try {
      await boss.start();
      const settings = () =>
        boss
          .getDb()
          .executeSql(
            "SELECT current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle, current_user AS account",
          );
      const expected = {
        statement: kind === 'api' ? '5s' : '2min',
        idle: kind === 'api' ? '30s' : '5min',
        account: 'gitaudience',
      };
      expect((await settings()).rows).toEqual([expected]);
      await db
        .pool('superuser')
        .query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=$1 AND application_name=$2', [
          db.name,
          `gitaudience-${kind}-jobs`,
        ]);
      const reconnected = await settings().catch(async (error: unknown) => {
        // A checked-out socket can receive the deliberate termination before the pool replaces it.
        expect(error).toMatchObject({ code: '57P01' });
        return settings();
      });
      expect(reconnected.rows).toEqual([expected]);
    } finally {
      await boss.stop({ graceful: false, close: true });
      await db.drop();
    }
  },
);
