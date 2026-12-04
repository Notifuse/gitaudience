import type { StarredPlanKind } from '@gitaudience/shared';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeGithubRepo,
  makePerson,
  makeProject,
  makeStarredRead,
} from '@test/factories/index.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sql as q } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Executor } from '../client.js';
import {
  type ListedStar,
  type StarredListWrite,
  writeHiddenList,
  writeStarredList,
  writeStarredLists,
} from './write.js';

/**
 * The starred lists of a group of people written at once (fiche 13, fiche 23: the generator writes its
 * passes by lots): the same rows as the lists written one person after the other, ids of `github_repos`
 * and the value of their sequence included.
 */

const NOW = new Date('2026-11-18T03:00:00.000Z');
const RUN_STARTED_AT = new Date('2026-11-18T02:00:00.000Z');
const DAY = 86_400_000;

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

let lists: StarredListWrite[];

const at = (days: number) => new Date(NOW.getTime() - days * DAY);
function star(githubId: number, days: number, name = `owner/repo-${githubId}`, stargazerCount = githubId): ListedStar {
  return {
    githubId,
    fullName: name,
    description: `about ${name}`,
    topics: ['b', 'a', 'b'],
    stargazerCount,
    starredAt: at(days),
  };
}

beforeEach(async () => {
  await sql.query(
    'TRUNCATE projects, compare_repos, github_repos, people, starred_reads, audience_stars RESTART IDENTITY CASCADE',
  );
  const one = (await makeProject(worker(), { slug: 'one', repoFullName: 'acme/one' })).id;
  const two = (await makeProject(worker(), { slug: 'two', repoFullName: 'acme/two' })).id;
  // A comparison repository of project one, fresh; a stale repository and a fresh one already known.
  const compared = await makeGithubRepo(worker(), { githubId: 21, fullName: 'rival/compared', metaUpdatedAt: NOW });
  await makeCompareRepo(worker(), { projectId: one, fullName: 'rival/compared', githubRepoId: compared.id });
  const stale = await makeGithubRepo(worker(), { githubId: 22, fullName: 'old/name', metaUpdatedAt: at(30) });
  const fresh = await makeGithubRepo(worker(), { githubId: 23, fullName: 'kept/name', metaUpdatedAt: at(1) });

  const person = async (
    projectId: number,
    read: Partial<{ state: 'pending' | 'complete' | 'capped' | 'hidden' }> & {
      lastFullAt?: Date;
      newestStarredAt?: Date;
      totalCount?: number;
    } = {},
  ) => {
    const row = await makePerson(worker(), { projectId });
    await makeStarredRead(worker(), { personId: row.id, projectId, ...read });
    return row.id;
  };
  const a = await person(one);
  const b = await person(one);
  const c = await person(one, { state: 'complete', newestStarredAt: at(2), totalCount: 2 });
  await makeAudienceStar(worker(), { personId: c, repoId: stale.id, starredAt: at(9) });
  await makeAudienceStar(worker(), { personId: c, repoId: fresh.id, starredAt: at(8) });
  const d = await person(one, { state: 'capped', newestStarredAt: at(1) });
  await makeAudienceStar(worker(), { personId: d, repoId: fresh.id, starredAt: at(40) });
  await makeAudienceStar(worker(), { personId: d, repoId: stale.id, starredAt: at(3) });
  const e = await person(one, { state: 'hidden' });
  const f = await person(two);
  const g = await person(one, { lastFullAt: NOW });
  const h = await person(one, { state: 'complete', newestStarredAt: at(5), totalCount: 0 });

  lists = [
    // New repositories shared by several lists (first one wins), a stale one with other metadata.
    {
      personId: a,
      stars: [star(31, 4), star(22, 6, 'new/name', 7), star(30, 2), star(21, 5), star(30, 1)],
      totalCount: 5,
      reachedCap: false,
      stoppedAtPoint: false,
    },
    {
      personId: b,
      stars: [star(30, 3, 'other/name'), star(22, 2, 'newer/name', 9), star(32, 1)],
      reachedCap: false,
      stoppedAtPoint: false,
    },
    { personId: c, stars: [star(23, 4), star(33, 1), star(21, 2)], reachedCap: false, stoppedAtPoint: true },
    { personId: d, stars: [star(34, 2), star(23, 10)], reachedCap: true, stoppedAtPoint: false },
    { personId: e, stars: [star(35, 3)], totalCount: null, reachedCap: false, stoppedAtPoint: false },
    { personId: f, stars: [star(31, 2), star(36, 1)], totalCount: 2, reachedCap: false, stoppedAtPoint: false },
    { personId: g, stars: [star(37, 1)], reachedCap: false, stoppedAtPoint: false },
    { personId: h, hidden: true },
    { personId: 999_999, stars: [star(38, 1)], reachedCap: false, stoppedAtPoint: false },
    { personId: b + 100_000, hidden: true },
  ];
});

class Rollback extends Error {
  constructor(readonly value: unknown) {
    super('rollback');
  }
}

/** Runs `write` in a transaction rolled back, from the same value of the sequence of `github_repos`, and returns what it wrote. */
async function written(write: (tx: Executor) => Promise<unknown>) {
  // A sequence is not rolled back: both writes start from the same value, set by the owner of the schema.
  await sql.query("SELECT setval('github_repos_id_seq', 500)");
  try {
    await worker().transaction(async (tx) => {
      const result = await write(tx);
      const rows = async (text: string) => (await tx.execute(q.raw(text))).rows;
      throw new Rollback({
        result,
        sequence: await rows('SELECT last_value::int AS last_value FROM github_repos_id_seq'),
        repos: await rows('SELECT * FROM github_repos ORDER BY id'),
        stars: await rows('SELECT * FROM audience_stars ORDER BY person_id, repo_id'),
        reads: await rows('SELECT * FROM starred_reads ORDER BY person_id'),
        facts: await rows('SELECT person_id, last_compare_starred_at FROM person_facts ORDER BY person_id'),
      });
    });
  } catch (error) {
    if (error instanceof Rollback) return error.value as Record<string, unknown>;
    throw error;
  }
  throw new Error('the transaction was not rolled back');
}

async function oneByOne(kind: StarredPlanKind, input: readonly StarredListWrite[] = lists) {
  return written(async (tx) => {
    const results: [number, unknown][] = [];
    let metaUpdated = 0;
    for (const list of input) {
      const input = { personId: list.personId, runStartedAt: RUN_STARTED_AT, kind };
      if (list.hidden === true) {
        const hidden = await writeHiddenList(tx, input, NOW);
        results.push([
          list.personId,
          hidden.status === 'written' ? { ...hidden, state: 'hidden', removed: 0 } : hidden,
        ]);
        continue;
      }
      const { stars, reachedCap, stoppedAtPoint } = list;
      const result = await writeStarredList(
        tx,
        {
          ...input,
          stars,
          reachedCap,
          stoppedAtPoint,
          ...(list.totalCount === undefined ? {} : { totalCount: list.totalCount }),
        },
        NOW,
      );
      if (result.status === 'written') {
        metaUpdated += result.metaUpdated;
        results.push([list.personId, { status: result.status, state: result.state, removed: result.removed }]);
      } else results.push([list.personId, result]);
    }
    return { results: results.sort((x, y) => x[0] - y[0]), metaUpdated };
  });
}

async function atOnce(kind: StarredPlanKind, input: readonly StarredListWrite[] = lists) {
  return written(async (tx) => {
    const { results, metaUpdated } = await writeStarredLists(
      tx,
      { runStartedAt: RUN_STARTED_AT, kind, lists: input },
      NOW,
    );
    return { results: [...results.entries()].sort((x, y) => x[0] - y[0]), metaUpdated };
  });
}

describe('writeStarredLists (fiche 13, fiche 23)', () => {
  it.each<StarredPlanKind>(['new', 'full', 'incremental'])(
    'writes, for a pass %s, the same rows as writeStarredList and writeHiddenList called person by person, in the order of the ids',
    async (kind) => {
      const expected = await oneByOne(kind);
      // The lists given in any order: written in the order of the people.
      const actual = await atOnce(kind, [...lists].reverse());
      expect(actual).toEqual(expected);
      // The case is not empty: new repositories, a stale one rewritten, removals, skipped people.
      expect((expected.repos as unknown[]).length).toBeGreaterThan(9);
      expect(JSON.stringify(expected.result)).toContain('already_read');
      expect(JSON.stringify(expected.result)).toContain('no_person');
    },
  );

  it('removes, in a full pass, the stars absent from a list read again, within the window of a capped list', async () => {
    const { result } = await atOnce('full');
    const removed = (result as { results: [number, { removed?: number }][] }).results.map(
      ([, row]) => row.removed ?? 0,
    );
    expect(removed.reduce((sum, n) => sum + n, 0)).toBeGreaterThan(0);
  });

  it.each<StarredPlanKind>(['new', 'full', 'incremental'])(
    'at the bounds, for a pass %s: an empty list read on a complete, a capped and a hidden list, and a hidden list read again, write the same rows as writeStarredList without emptyRawList',
    async (kind) => {
      const ids = (
        await sql.query<{ person_id: number; state: string }>(
          'SELECT person_id, state FROM starred_reads ORDER BY person_id',
        )
      ).rows;
      const of = (state: string) => {
        const found = ids.find((row) => row.state === state);
        if (found === undefined) throw new Error(`no list ${state}`);
        return found.person_id;
      };
      const bounds: StarredListWrite[] = [
        { personId: of('complete'), stars: [], reachedCap: false, stoppedAtPoint: false },
        { personId: of('capped'), stars: [], totalCount: 0, reachedCap: false, stoppedAtPoint: false },
        { personId: of('hidden'), stars: [], reachedCap: false, stoppedAtPoint: false },
      ];
      expect(await atOnce(kind, bounds)).toEqual(await oneByOne(kind, bounds));
      const hiddenAgain: StarredListWrite[] = [{ personId: of('hidden'), hidden: true }];
      expect(await atOnce(kind, hiddenAgain)).toEqual(await oneByOne(kind, hiddenAgain));
    },
  );

  it('refuses a person given twice', async () => {
    const [first] = lists;
    if (first === undefined) throw new Error('no list');
    await expect(
      worker().transaction((tx) =>
        writeStarredLists(tx, { runStartedAt: RUN_STARTED_AT, kind: 'new', lists: [first, first] }, NOW),
      ),
    ).rejects.toThrow(/twice/);
  });

  it('writes nothing for an empty group', async () => {
    const { results, metaUpdated } = await worker().transaction((tx) =>
      writeStarredLists(tx, { runStartedAt: RUN_STARTED_AT, kind: 'new', lists: [] }, NOW),
    );
    expect(results.size).toBe(0);
    expect(metaUpdated).toBe(0);
  });
});
