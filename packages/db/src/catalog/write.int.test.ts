import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../client.js';
import { type ListedRepo, upsertListedRepoGroups, upsertListedRepos } from './write.js';

/**
 * The repositories of starred lists written by lots (fiche 13, fiche 23): the rows absent are inserted in the
 * order of `github_id` (AGENTS.md §10), so that two transactions that insert the same repositories never deadlock.
 */

const NOW = new Date('2026-11-18T03:00:00.000Z');

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

const repo = (githubId: number): ListedRepo => ({
  githubId,
  fullName: `owner/repo-${githubId}`,
  description: null,
  stargazerCount: githubId,
  topics: [],
});

/** Waits until the backend `pid` waits for a lock (a row inserted by another transaction not yet committed). */
async function waitsForLock(pid: number): Promise<void> {
  const superuser = db.pool('superuser');
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rows } = await superuser.query<{ waiting: boolean }>(
      "SELECT coalesce(wait_event_type = 'Lock', false) AS waiting FROM pg_stat_activity WHERE pid = $1",
      [pid],
    );
    if (rows[0]?.waiting === true) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`the backend ${pid} never waited for a lock`);
}

describe('upsertListedRepoGroups (AGENTS.md §10)', () => {
  it('inserts the repositories absent in the order of github_id, whatever the order of the lists: two transactions that insert the same ones never deadlock', async () => {
    const pool = db.pool('worker');
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query('BEGIN');
      await second.query('BEGIN');
      // The second transaction inserts 100 and keeps it uncommitted.
      await upsertListedRepos(createDb(second), [repo(100)], NOW);
      // The first writes two lists, [200] then [100]: it must wait for 100 before having inserted 200.
      const { rows } = await first.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pid = rows[0]?.pid ?? 0;
      const lots = upsertListedRepoGroups(createDb(first), [[repo(200)], [repo(100)]], NOW);
      const settled = lots.then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await waitsForLock(pid);
      // The second then inserts 200: had the first inserted 200 already, one of the two would be a deadlock (40P01).
      await upsertListedRepos(createDb(second), [repo(200)], NOW);
      await second.query('COMMIT');
      const done = await settled;
      if (!done.ok) throw done.error;
      await first.query('COMMIT');
      expect([...done.value.ids.keys()].sort((a, b) => a - b)).toEqual([100, 200]);
    } finally {
      await first.query('ROLLBACK').catch(() => undefined);
      await second.query('ROLLBACK').catch(() => undefined);
      first.release();
      second.release();
    }
  });
});
