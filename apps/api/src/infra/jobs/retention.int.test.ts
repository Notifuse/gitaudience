import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bossOptions } from './boss.js';

const QUEUE = 'github.manifest_exchange';

let db: TestDatabase;
let boss: PgBoss;

beforeAll(async () => {
  db = await createTestDatabase();
  // The worker's own settings, without its background supervisor: the test calls one pass itself.
  boss = new PgBoss({ ...bossOptions('worker', db.url('worker')), supervise: false, schedule: false });
  boss.on('error', () => undefined);
  await boss.start();
});
afterAll(async () => {
  await boss.stop({ graceful: false, close: true });
  await db.drop();
});

interface JobRow {
  id: string;
  state: string;
  window_seconds: number;
}

async function jobRows(ids: readonly string[]): Promise<JobRow[]> {
  const { rows } = await db.pool('superuser').query<JobRow>(
    `SELECT id::text, state, extract(epoch FROM keep_until - start_after)::int AS window_seconds
       FROM pgboss.job WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [ids],
  );
  return rows;
}

describe('retention of a job never taken (fiche 03)', () => {
  it('T03.9 a github.manifest_exchange job never taken is due 86,400 s after its start time, and one maintenance pass deletes it once due, without any handler taking it; a job not due stays', async () => {
    const due = await boss.send(QUEUE, { code: 'manifest-code-due' });
    const notDue = await boss.send(QUEUE, { code: 'manifest-code-not-due' });
    if (due === null || notDue === null) throw new Error('job not sent');

    const sent = await jobRows([due, notDue]);
    expect(sent.map((row) => [row.state, row.window_seconds])).toEqual([
      ['created', 86_400],
      ['created', 86_400],
    ]);

    // For this test only: the due date moved into the past, and the queue made due for its maintenance.
    await db
      .pool('superuser')
      .query("UPDATE pgboss.job SET keep_until = now() - interval '1 second' WHERE id = $1", [due]);
    await db.pool('superuser').query('UPDATE pgboss.queue SET maintain_on = NULL WHERE name = $1', [QUEUE]);

    await boss.supervise(QUEUE);

    const left = await jobRows([due, notDue]);
    expect(left).toEqual([{ id: notDue, state: 'created', window_seconds: 86_400 }]);
  });
});
