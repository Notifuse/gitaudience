import { makeCompareRepo, makeGithubRepo, makePerson, makeProject, makeSyncRun } from '@test/factories/index.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sql as drizzleSql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../client.js';
import { recomputeCompareStarSlice } from '../lifecycle/write.js';
import { excludeLockKey } from './read.js';
import {
  finishOwnRepoPass,
  type Stargazer,
  writeHiddenList,
  writeOwnRepoLot,
  writePeopleOrgs,
  writeStarredList,
} from './write.js';

/** Lots of the sync at the level of the queries (fiche 12, v17): exclusion during a lot (D9), parallel projects. */

const NOW = new Date('2026-11-18T03:00:00.000Z');

let db: TestDatabase;
let sql: pg.Pool;
const worker = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    'TRUNCATE projects, compare_repos, github_repos, people, excluded_people, sync_runs, sync_seen RESTART IDENTITY CASCADE',
  );
});

function stargazer(n: number, overrides: Partial<Stargazer> = {}): Stargazer {
  return {
    githubId: 100_000 + n,
    login: `user${n}`,
    name: null,
    bio: null,
    company: null,
    blog: null,
    location: null,
    twitter: null,
    email: null,
    followers: 2,
    publicRepos: 2,
    githubCreatedAt: new Date('2020-01-01T00:00:00.000Z'),
    starredAt: new Date(Date.UTC(2026, 0, 1) + n * 3_600_000),
    ...overrides,
  };
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => stargazer(from + index));

async function ownProjectWithRun(repoFullName = 'acme/app') {
  const project = await makeProject(worker(), { repoFullName });
  const run = await makeSyncRun(worker(), { projectId: project.id, status: 'running', finishedAt: null });
  return { projectId: project.id, runId: run.id };
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Waits until a backend of the database waits on a lock (no clock, no fixed delay). */
async function someoneWaitsOnALock(): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt += 1) {
    const { rows } = await sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('no backend waits on a lock');
}

async function logins(projectId: number): Promise<string[]> {
  return (
    await sql.query<{ login: string }>('SELECT login FROM people WHERE project_id = $1 ORDER BY login', [projectId])
  ).rows.map((row) => row.login);
}

/** The deletion of a person by PeopleModule (fiche 20), as its write does: the exclusive per-project lock `exclude` first. */
async function excludeAndDelete(tx: pg.PoolClient, projectId: number, githubId: number): Promise<void> {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [excludeLockKey(projectId)]);
  await tx.query(
    'INSERT INTO excluded_people (project_id, github_id, excluded_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [projectId, githubId, NOW],
  );
  await tx.query('DELETE FROM people WHERE project_id = $1 AND github_id = $2', [projectId, githubId]);
}

describe('exclusion during the sync (fiche 12, D9)', () => {
  it('T12.5 an excluded person is never created again: ignored by the upsert and counted as excluded', async () => {
    const { projectId, runId } = await ownProjectWithRun();
    await sql.query('INSERT INTO excluded_people (project_id, github_id, excluded_at) VALUES ($1, $2, $3)', [
      projectId,
      100_002,
      NOW,
    ]);
    const result = await worker().transaction((tx) =>
      writeOwnRepoLot(
        tx,
        new RecordingJobSink(),
        { runId, projectId, stargazers: range(1, 3), pages: 1, cost: 1 },
        NOW,
      ),
    );
    expect(result).toEqual({ status: 'written', created: 2, rewritten: 0, excluded: 1 });
    expect(await logins(projectId)).toEqual(['user1', 'user3']);
  });

  it('T12.5 a deletion committed while a lot runs: the deletion waits for the lot, then the person stays deleted at the next lot', async () => {
    const { projectId, runId } = await ownProjectWithRun();
    const lotHolds = gate();
    const written = gate();
    const lot = worker().transaction(async (tx) => {
      const result = await writeOwnRepoLot(
        tx,
        new RecordingJobSink(),
        { runId, projectId, stargazers: range(1, 3), pages: 1, cost: 1 },
        NOW,
      );
      written.open();
      await lotHolds.promise;
      return result;
    });
    await written.promise;
    // The deletion of user2 starts on a second connection: it waits for the shared lock of the lot.
    const client = await db.pool('api').connect();
    const deletion = (async () => {
      try {
        await client.query('BEGIN');
        await excludeAndDelete(client, projectId, 100_002);
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    })();
    await someoneWaitsOnALock();
    lotHolds.open();
    await lot;
    await deletion;
    expect(await logins(projectId)).toEqual(['user1', 'user3']);
    await worker().transaction((tx) =>
      writeOwnRepoLot(
        tx,
        new RecordingJobSink(),
        { runId, projectId, stargazers: range(1, 3), pages: 1, cost: 1 },
        NOW,
      ),
    );
    expect(await logins(projectId)).toEqual(['user1', 'user3']);
  });

  it('T12.5 a lot started while a deletion holds the lock: the lot waits, then does not create the person', async () => {
    const { projectId, runId } = await ownProjectWithRun();
    const client = await db.pool('api').connect();
    try {
      await client.query('BEGIN');
      await excludeAndDelete(client, projectId, 100_002);
      const lot = worker().transaction((tx) =>
        writeOwnRepoLot(
          tx,
          new RecordingJobSink(),
          { runId, projectId, stargazers: range(1, 3), pages: 1, cost: 1 },
          NOW,
        ),
      );
      await someoneWaitsOnALock();
      await client.query('COMMIT');
      expect(await lot).toMatchObject({ status: 'written', created: 2, excluded: 1 });
    } finally {
      client.release();
    }
    expect(await logins(projectId)).toEqual(['user1', 'user3']);
  });
});

describe('parallel projects (fiche 12, v17)', () => {
  it('T12.7 two projects synced in parallel that share GitHub stargazers: no deadlock, isolated people and active stars per project', async () => {
    const a = await ownProjectWithRun('acme/app');
    const b = await ownProjectWithRun('acme/lib');
    for (let round = 0; round < 4; round += 1) {
      const profile = (n: number) => stargazer(n, { bio: `round ${round}`, followers: round % 2 });
      const first = Array.from({ length: 300 }, (_, index) => profile(index + 1));
      const second = Array.from({ length: 300 }, (_, index) => profile(index + 151)).reverse();
      const now = new Date(NOW.getTime() + round * 86_400_000);
      await Promise.all([
        worker().transaction((tx) =>
          writeOwnRepoLot(
            tx,
            new RecordingJobSink(),
            { runId: a.runId, projectId: a.projectId, stargazers: first, pages: 3, cost: 3 },
            now,
          ),
        ),
        worker().transaction((tx) =>
          writeOwnRepoLot(
            tx,
            new RecordingJobSink(),
            { runId: b.runId, projectId: b.projectId, stargazers: second, pages: 3, cost: 3 },
            now,
          ),
        ),
      ]);
    }
    const counts = await sql.query<{ people: number; app: number; lib: number; facts: number }>(`
      SELECT (SELECT count(*)::int FROM people) AS people,
             (SELECT count(*)::int FROM stars WHERE project_id = ${a.projectId} AND removed_at IS NULL) AS app,
             (SELECT count(*)::int FROM stars WHERE project_id = ${b.projectId} AND removed_at IS NULL) AS lib,
             (SELECT count(*)::int FROM person_facts) AS facts`);
    expect(counts.rows).toEqual([{ people: 600, app: 300, lib: 300, facts: 600 }]);
  });
});

describe('(v16/v17, model §2.3, §3, §4.6) the writes of the sync through lifecycle', () => {
  async function emails() {
    const { rows } = await sql.query<{
      login: string;
      email_norm: string;
      from_github: boolean;
      crawl_source_url: string | null;
      removed_at: Date | null;
    }>(
      `SELECT p.login, e.email_norm, e.from_github, e.crawl_source_url, e.removed_at
       FROM person_emails e JOIN people p ON p.id = e.person_id ORDER BY p.login, e.email_norm`,
    );
    return rows.map((row) => ({ ...row, removed_at: row.removed_at === null ? null : 'removed' }));
  }

  async function lot(runId: number, projectId: number, stargazers: Stargazer[]) {
    await worker().transaction((tx) =>
      writeOwnRepoLot(tx, new RecordingJobSink(), { runId, projectId, stargazers, pages: 1, cost: 1 }, NOW),
    );
  }

  it('person_emails.from_github follows people.email: created with the person, moved when the address changes; a row with another provenance, or removed, stays', async () => {
    const { projectId, runId } = await ownProjectWithRun();
    await lot(runId, projectId, [
      stargazer(1, { email: 'One@Example.com' }),
      stargazer(2, { email: 'two@example.com' }),
      stargazer(3, { email: 'three@example.com' }),
      stargazer(4),
    ]);
    expect(await emails()).toEqual([
      { login: 'user1', email_norm: 'one@example.com', from_github: true, crawl_source_url: null, removed_at: null },
      { login: 'user2', email_norm: 'two@example.com', from_github: true, crawl_source_url: null, removed_at: null },
      { login: 'user3', email_norm: 'three@example.com', from_github: true, crawl_source_url: null, removed_at: null },
    ]);
    // user2's address was also seen by the crawler; user3's was removed by an owner (E21).
    await sql.query(
      "UPDATE person_emails SET crawl_source_url = 'https://two.example' WHERE email_norm = 'two@example.com'",
    );
    await sql.query("UPDATE person_emails SET removed_at = $1 WHERE email_norm = 'three@example.com'", [NOW]);
    await lot(runId, projectId, [
      stargazer(1, { email: 'uno@example.com' }),
      stargazer(2, { email: null }),
      stargazer(3, { email: null }),
      stargazer(4, { email: 'four@example.com' }),
    ]);
    expect(await emails()).toEqual([
      // The former address of user1 had no other provenance: deleted; the new one is marked.
      { login: 'user1', email_norm: 'uno@example.com', from_github: true, crawl_source_url: null, removed_at: null },
      // user2's keeps its row and the page of the crawl, without the mark.
      {
        login: 'user2',
        email_norm: 'two@example.com',
        from_github: false,
        crawl_source_url: 'https://two.example',
        removed_at: null,
      },
      // user3's stays removed: never created again, never deleted.
      {
        login: 'user3',
        email_norm: 'three@example.com',
        from_github: false,
        crawl_source_url: null,
        removed_at: 'removed',
      },
      { login: 'user4', email_norm: 'four@example.com', from_github: true, crawl_source_url: null, removed_at: null },
    ]);
    // Back on the profile, the removed address is marked again but stays removed.
    await lot(runId, projectId, [stargazer(3, { email: 'three@example.com' })]);
    expect((await emails()).find((row) => row.login === 'user3')).toEqual({
      login: 'user3',
      email_norm: 'three@example.com',
      from_github: true,
      crawl_source_url: null,
      removed_at: 'removed',
    });
  });

  it('person_facts.last_compare_starred_at is written at the reading of a list: the latest star on a comparison repository of a complete list, null for a hidden one', async () => {
    const { projectId, runId } = await ownProjectWithRun();
    await lot(runId, projectId, [stargazer(1), stargazer(2)]);
    const listmonk = await makeGithubRepo(worker(), { githubId: 21, fullName: 'knadh/listmonk', metaUpdatedAt: NOW });
    await makeGithubRepo(worker(), { githubId: 22, fullName: 'vuejs/vue', metaUpdatedAt: NOW });
    await makeCompareRepo(worker(), { projectId, fullName: 'knadh/listmonk', githubRepoId: listmonk.id });
    const people = (await sql.query<{ id: number }>('SELECT id FROM people ORDER BY id')).rows.map((row) => row.id);
    const listedAt = (days: number) => new Date(NOW.getTime() - days * 86_400_000);
    const star = (githubId: number, fullName: string, days: number) => ({
      githubId,
      fullName,
      description: null,
      topics: [],
      stargazerCount: 1,
      starredAt: listedAt(days),
    });
    await worker().transaction((tx) =>
      writeStarredList(
        tx,
        {
          personId: people[0] ?? 0,
          runStartedAt: NOW,
          kind: 'new',
          stars: [star(22, 'vuejs/vue', 1), star(21, 'knadh/listmonk', 3)],
          totalCount: 2,
          reachedCap: false,
          stoppedAtPoint: false,
        },
        NOW,
      ),
    );
    await worker().transaction((tx) =>
      writeHiddenList(tx, { personId: people[1] ?? 0, runStartedAt: NOW, kind: 'new' }, NOW),
    );
    const { rows } = await sql.query<{ person_id: number; at: Date | null }>(
      'SELECT person_id, last_compare_starred_at AS at FROM person_facts ORDER BY person_id',
    );
    expect(rows).toEqual([
      { person_id: people[0], at: listedAt(3) },
      { person_id: people[1], at: null },
    ]);
  });
});

describe('(v16/v17, model §4.6) the recompute of last_compare_starred_at and a list made hidden at the same time', () => {
  it('T03.10 a slice of sync.compare_star_recompute and the sync that makes a list hidden are serialized by the lock of the person, taken before the computation: the latest star is not kept for a hidden list', async () => {
    const { projectId, runId } = await ownProjectWithRun();
    await worker().transaction((tx) =>
      writeOwnRepoLot(
        tx,
        new RecordingJobSink(),
        { runId, projectId, stargazers: [stargazer(1)], pages: 1, cost: 1 },
        NOW,
      ),
    );
    const listed = await makeGithubRepo(worker(), { githubId: 31, fullName: 'knadh/listmonk', metaUpdatedAt: NOW });
    await makeCompareRepo(worker(), { projectId, fullName: 'knadh/listmonk', githubRepoId: listed.id });
    const [person] = (await sql.query<{ id: number }>('SELECT id FROM people')).rows;
    const personId = person?.id ?? 0;
    const starredAt = new Date(NOW.getTime() - 86_400_000); // its star on the alternative
    await sql.query('INSERT INTO audience_stars (person_id, project_id, repo_id, starred_at) VALUES ($1, $2, $3, $4)', [
      personId,
      projectId,
      listed.id,
      starredAt,
    ]);
    // A complete list whose latest star on an alternative is not computed yet (a comparison repository just added).
    await sql.query(`UPDATE starred_reads SET state = 'complete' WHERE person_id = $1`, [personId]);
    const value = async () =>
      (await sql.query<{ at: Date | null }>('SELECT last_compare_starred_at AS at FROM person_facts')).rows[0]?.at ??
      null;
    expect(await value()).toBeNull();

    // The sync makes the list hidden and holds its transaction; the recompute starts meanwhile, on another connection:
    // it waits for the person (or, without the lock, computes from the list still complete and keeps the star).
    const held = gate();
    const written = gate();
    const sync = worker().transaction(async (tx) => {
      await writeHiddenList(tx, { personId, runStartedAt: NOW, kind: 'full' }, NOW);
      written.open();
      await held.promise;
    });
    await written.promise;
    const recompute = worker().transaction((tx) => recomputeCompareStarSlice(tx, { projectId, afterId: 0 }));
    await Promise.race([someoneWaitsOnALock(), recompute]);
    held.open();
    await Promise.all([sync, recompute]);
    expect(await value()).toBeNull();
  });
});

describe('(fiche 12, T12.8, v17) closing the first pass of a project sends enrichment.calibration_draw for that project', () => {
  it('two distinct projects closing their first pass at the same time each send enrichment.calibration_draw for their own project_id', async () => {
    const a = await ownProjectWithRun('acme/app');
    const b = await ownProjectWithRun('acme/lib');
    const jobsA = new RecordingJobSink();
    const jobsB = new RecordingJobSink();
    const close = (jobs: RecordingJobSink, pass: { projectId: number; runId: number }) =>
      worker().transaction((tx) =>
        finishOwnRepoPass(
          tx,
          jobs,
          { ...pass, expected: 0, publicCount: null, excludedSeen: 0, paginationComplete: true },
          NOW,
        ),
      );
    const [resA, resB] = await Promise.all([close(jobsA, a), close(jobsB, b)]);
    expect(resA.status).toBe('complete');
    expect(resB.status).toBe('complete');
    expect(jobsA.sent.filter((job) => job.name === 'enrichment.calibration_draw').map((job) => job.data)).toEqual([
      { project_id: a.projectId },
    ]);
    expect(jobsB.sent.filter((job) => job.name === 'enrichment.calibration_draw').map((job) => job.data)).toEqual([
      { project_id: b.projectId },
    ]);
  });
});

describe('(model §2.3, §10) writePeopleOrgs locks people in id ASC order', () => {
  it('T12.20 concurrent id ASC locking on people does not deadlock with writePeopleOrgs when github_id order is reversed', async () => {
    const project = await makeProject(worker(), { slug: 'orgs-lock', repoFullName: 'acme/orgs-lock' });
    // Reverse github_id order relative to id ASC: p1 has smaller id (1) and larger github_id (200).
    const p1 = await makePerson(worker(), { projectId: project.id, githubId: 200, login: 'high-gh' });
    const p2 = await makePerson(worker(), { projectId: project.id, githubId: 100, login: 'low-gh' });
    expect(p1.id).toBeLessThan(p2.id);

    const lockedFirst = gate();
    const continueFirst = gate();
    const tx1 = worker().transaction(async (tx) => {
      await tx.execute(drizzleSql`SELECT id FROM people WHERE id = ${p1.id} FOR UPDATE`);
      lockedFirst.open();
      await continueFirst.promise;
      await tx.execute(drizzleSql`SELECT id FROM people WHERE id = ${p2.id} FOR UPDATE`);
    });
    await lockedFirst.promise;

    const tx2 = worker().transaction((tx) =>
      writePeopleOrgs(
        tx,
        project.id,
        [
          { personId: p2.id, orgs: ['org-low'] },
          { personId: p1.id, orgs: ['org-high'] },
        ],
        NOW,
      ),
    );
    await Promise.race([someoneWaitsOnALock(), tx2]);
    continueFirst.open();
    await Promise.all([tx1, tx2]);

    const { rows } = await sql.query<{ id: number; orgs: string[]; orgs_read_at: Date | null }>(
      'SELECT id, orgs, orgs_read_at FROM people ORDER BY id',
    );
    expect(rows).toEqual([
      { id: p1.id, orgs: ['org-high'], orgs_read_at: NOW },
      { id: p2.id, orgs: ['org-low'], orgs_read_at: NOW },
    ]);
  });
});
