import { createDb } from '@gitaudience/db';
import { starredRules } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeGithubRepo } from '@test/factories/index.js';
import type { ScenarioInput } from '@test/fake-github/scenario.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { eventually, liveQueues, makeJob, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import {
  type FakeOwnRepo,
  type FakeUser,
  fakeUser,
  fakeUsers,
  followOwnRepos,
  INSTALLATION_ID,
} from '@test/support/stargazers.js';
import { catalogRepo, edges, type FakeList, listedAt, starredScenario } from '@test/support/starred.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { GithubBudget } from './budget.js';
import { PeopleOrgsJobs } from './people-orgs.jobs.js';
import { PeopleReposJobs } from './people-repos.jobs.js';
import { StarredJobs } from './starred.jobs.js';
import { SyncJobs } from './sync.jobs.js';

/** The starred lists of the audience through their REST handlers (fiche 13, fiche 03, #114). */

const T0 = new Date('2026-11-18T03:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const idOf = (n: number) => 100_000 + n;

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let worker: INestApplicationContext;
let sync: SyncJobs;
let starred: StarredJobs;
let currentProjectId = 0;
const clock = new TestClock(T0);
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub();
  worker = await bootstrapWorker({
    source: workerSource(db, { GITHUB_API_URL: fake.url }),
    clock,
    githubRequestTimeoutMs: 5_000,
  });
  sync = worker.get(SyncJobs);
  starred = worker.get(StarredJobs);
  // The handlers are called by the tests; the jobs they send stay in pgboss.job.
  await stopLiveWork(worker);
});
afterAll(async () => {
  await worker.close();
  await fake.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    `TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, alerts, people, sync_runs,
       sync_seen, instance_settings RESTART IDENTITY CASCADE`,
  );
  await sql.query('DELETE FROM pgboss.job');
  fake.reset();
  clock.set(T0);
  currentProjectId = 0;
  worker.get(GithubBudget).forget();
});

const own = (stargazers: FakeOwnRepo['stargazers'], extra: Partial<FakeOwnRepo> = {}): FakeOwnRepo => ({
  fullName: 'acme/app',
  databaseId: 900_001,
  stargazers,
  ...extra,
});

/** Loads the fake GitHub: users, "own" repositories, a catalog of `catalogSize` repositories, the lists. */
function serve(
  users: readonly FakeUser[],
  repos: readonly FakeOwnRepo[],
  lists: readonly FakeList[],
  catalogSize = 50,
  extra: Partial<ScenarioInput> = {},
) {
  fake.load({ ...starredScenario(users, repos, lists, catalogSize), ...extra });
}

/** The world is served, the "own" repositories followed and synced once (the people are created). */
async function audience(
  users: readonly FakeUser[],
  repos: readonly FakeOwnRepo[],
  lists: readonly FakeList[],
  catalogSize = 50,
) {
  serve(users, repos, lists, catalogSize);
  const ids = await followOwnRepos(writer(), fake, repos);
  currentProjectId = ids[0] ?? 0;
  for (const id of ids) await sync.ownRepo(makeJob('sync.own_repo', { project_id: id }));
  return ids;
}

const planJob = (kind: 'new' | 'incremental' | 'full', retryCount = 0, projectId = currentProjectId) =>
  makeJob('sync.starred_plan', { project_id: projectId, kind }, { retryCount });
const lotJob = (runId: number, lot: number, retryCount = 0) =>
  makeJob('sync.starred_lot', { run_id: runId, lot }, { retryCount });

function restItem(repoNum: number, atSeconds: number) {
  return {
    starred_at: listedAt(atSeconds),
    repo: {
      id: 800_000 + repoNum,
      full_name: `org${repoNum}/repo${repoNum}`,
      description: `repo ${repoNum}`,
      stargazers_count: repoNum * 100,
      topics: [`topic-${repoNum % 5}`],
    },
  };
}

async function starredRuns() {
  const { rows } = await sql.query<{
    id: number;
    kind: string;
    status: string;
    expected: number | null;
    done: number;
    cost: number;
    started_at: Date;
    finished_at: Date | null;
    detail: Record<string, unknown>;
  }>(`SELECT * FROM sync_runs WHERE kind LIKE 'starred_%' ORDER BY id`);
  return rows;
}

async function lotsOf(runId: number) {
  const { rows } = await sql.query<{ lot: number; finished: boolean; failed: boolean }>(
    'SELECT lot, finished_at IS NOT NULL AS finished, failed FROM sync_run_lots WHERE run_id = $1 ORDER BY lot',
    [runId],
  );
  return rows;
}

/** Plans a pass and runs each of its lots once, in order; returns the pass. */
async function pass(kind: 'new' | 'incremental' | 'full') {
  await starred.plan(planJob(kind));
  const run = (await starredRuns()).at(-1);
  if (run === undefined) throw new Error('no pass');
  for (const { lot } of await lotsOf(run.id)) await starred.lot(lotJob(run.id, lot));
  return run;
}

async function lists() {
  const { rows } = await sql.query<{
    login: string;
    state: string;
    total_count: number | null;
    newest: string | null;
    last_full_at: Date | null;
    last_incremental_at: Date | null;
    last_error_at: Date | null;
  }>(
    `SELECT p.login, r.state, r.total_count, to_char(r.newest_starred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS newest,
            r.last_full_at, r.last_incremental_at, r.last_error_at
     FROM starred_reads r JOIN people p ON p.id = r.person_id ORDER BY p.login`,
  );
  return rows;
}

/** The stars read of a person: `n` of the catalog repository (`org<n>/repo<n>`) → its date. */
async function starsOf(login: string): Promise<Record<string, string>> {
  const { rows } = await sql.query<{ full_name: string; starred_at: Date }>(
    `SELECT g.full_name, s.starred_at FROM audience_stars s JOIN people p ON p.id = s.person_id
       JOIN github_repos g ON g.id = s.repo_id WHERE p.login = $1 ORDER BY g.full_name`,
    [login],
  );
  return Object.fromEntries(rows.map((row) => [row.full_name, row.starred_at.toISOString()]));
}

async function starCount(login?: string): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audience_stars s JOIN people p ON p.id = s.person_id
     WHERE $1::text IS NULL OR p.login = $1`,
    [login ?? null],
  );
  return rows[0]?.n ?? 0;
}

async function jobsOf(name: string) {
  const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null; start_after: Date }>(
    'SELECT data, singleton_key, start_after FROM pgboss.job WHERE name = $1 ORDER BY created_on, id',
    [name],
  );
  return rows;
}

const listRequests = (githubId?: number) =>
  fake.requests.filter(
    (request) =>
      request.method === 'GET' &&
      /^\/user\/\d+\/starred$/.test(request.path) &&
      (githubId === undefined || request.path === `/user/${githubId}/starred`),
  );

const userRequests = () =>
  fake.requests.filter((request) => request.method === 'GET' && /^\/user\/\d+$/.test(request.path));

const probeRequests = () =>
  fake.requests.filter((request) => request.method === 'GET' && /^\/users\/[^/]+\/starred$/.test(request.path));

describe('the worker of these tests (revue V1 of step 15)', () => {
  it('runs no queue: a pass closed by sync.own_repo leaves its github.repo_lookup unclaimed, so no job writes behind the TRUNCATE of the next test', async () => {
    expect(liveQueues(worker)).toEqual([]);
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])], [], 50);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: repoId }));
    const { rows } = await sql.query<{ state: string }>(
      `SELECT state FROM pgboss.job WHERE name = 'github.repo_lookup'`,
    );
    expect(rows).toEqual([{ state: 'created' }]);
  });
});

describe('a new person is read the same day (fiche 13)', () => {
  it('T13.6 the close of the own_repo pass sends sync.starred_plan (new); the pass reads the pending lists in full, the same day, and closes', async () => {
    const users = fakeUsers(3);
    await audience(
      users,
      [own([1, 2, 3])],
      [
        { login: 'user1', edges: edges(3) },
        { login: 'user2', edges: edges(2, { from: 10 }) },
        { login: 'user3', hidden: true, edges: [] },
      ],
    );
    expect(await jobsOf('sync.starred_plan')).toMatchObject([
      { data: { project_id: currentProjectId, kind: 'new' }, singleton_key: `starred_plan:new:${currentProjectId}` },
    ]);
    expect((await lists()).map((list) => list.state)).toEqual(['pending', 'pending', 'pending']);

    const run = await pass('new');
    expect(run).toMatchObject({ kind: 'starred_new', expected: 1, done: 0, status: 'running' });
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: true, failed: false }]);
    expect((await lists()).map(({ login, state, total_count }) => [login, state, total_count])).toEqual([
      ['user1', 'complete', 3],
      ['user2', 'complete', 2],
      ['user3', 'hidden', null],
    ]);
    // The same day: the reading is dated by the clock of the close of the own_repo pass.
    expect((await lists())[0]?.last_full_at?.toISOString()).toBe(T0.toISOString());
    expect(await starsOf('user2')).toEqual({ 'org10/repo10': listedAt(100_000), 'org11/repo11': listedAt(99_999) });
    // Cost: user1 (1) + user2 (1) + user3 (404 + GET /user/id + login probe = 3) = 5 REST requests.
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', expected: 1, done: 1, cost: 5 });
    expect(await jobsOf('views.refresh_repo_counts')).toMatchObject([
      { data: {}, singleton_key: 'views.refresh_repo_counts' },
    ]);
    // The repositories of the lists are in the catalog with their metadata.
    const { rows } = await sql.query(
      `SELECT github_id::int, full_name, stargazer_count, topics FROM github_repos WHERE github_id = 800010`,
    );
    expect(rows).toEqual([
      { github_id: 800_010, full_name: 'org10/repo10', stargazer_count: 1000, topics: ['topic-3'] },
    ]);
  });
});

describe('incremental reading (fiche 13)', () => {
  it('T13.1 an incremental pass stops at newest_starred_at: one page read, total_count unchanged, 200 [] does not mark hidden', async () => {
    const users = fakeUsers(1);
    const base = edges(250, { newest: 10_000 });
    await audience(users, [own([1])], [{ login: 'user1', edges: base }], 300);
    await pass('new');
    // 250 stars at 100/page = 3 REST requests.
    expect(listRequests(idOf(1))).toHaveLength(3);
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 250, newest: listedAt(10_000) });
    fake.requests.length = 0;

    serve(users, [own([1])], [{ login: 'user1', edges: [...edges(2, { from: 260, newest: 20_000 }), ...base] }], 300);
    clock.set(new Date(T0.getTime() + 30 * DAY));
    await pass('incremental');
    expect(listRequests(idOf(1))).toHaveLength(1);
    expect(await starCount('user1')).toBe(252);
    // REST incremental does not know exact total count: total_count stays unchanged (#114).
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 250, newest: listedAt(20_000) });
    expect((await lists())[0]?.last_incremental_at?.toISOString()).toBe(clock.now().toISOString());
    expect((await starredRuns()).map((run) => [run.kind, run.status])).toEqual([
      ['starred_new', 'complete'],
      ['starred_incremental', 'complete'],
    ]);

    // 200 [] on incremental pass for a non-hidden user does NOT transition to hidden and deletes nothing (#114).
    serve(users, [own([1])], [{ login: 'user1', edges: [] }], 300);
    clock.set(new Date(T0.getTime() + 60 * DAY));
    await pass('incremental');
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 250, newest: listedAt(20_000) });
    expect(await starCount('user1')).toBe(252);
  });

  it('T13.1 a lot resumed after a cut reads only the people not read yet, without duplicate', async () => {
    const users = fakeUsers(2);
    await audience(
      users,
      [own([1, 2])],
      [
        { login: 'user1', edges: edges(50) },
        { login: 'user2', edges: edges(150, { from: 100 }) },
      ],
      300,
    );
    serve(
      users,
      [own([1, 2])],
      [
        { login: 'user1', edges: edges(50) },
        { login: 'user2', edges: edges(150, { from: 100 }) },
      ],
      300,
      {
        rest: [
          {
            method: 'GET',
            path: `/user/${idOf(2)}/starred`,
            query: { page: '2' },
            status: 502,
            body: { message: 'err' },
            times: 1,
          },
        ],
      },
    );
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();
    expect(await starCount('user1')).toBe(50);
    expect(await starCount('user2')).toBe(0);
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: false, failed: false }]);

    await starred.lot(lotJob(run.id, 0, 1));
    expect(listRequests(idOf(1))).toHaveLength(1);
    expect(await starCount('user1')).toBe(50);
    expect(await starCount('user2')).toBe(150);
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', done: 1 });
  });

  it('T13.1 newest_starred_at is unchanged when the incremental reading fails', async () => {
    const users = fakeUsers(1);
    const base = edges(20, { newest: 10_000 });
    await audience(users, [own([1])], [{ login: 'user1', edges: base }]);
    await pass('new');
    serve(
      users,
      [own([1])],
      [{ login: 'user1', edges: [...edges(150, { from: 100, newest: 20_000 }), ...base] }],
      300,
      {
        rest: [
          {
            method: 'GET',
            path: `/user/${idOf(1)}/starred`,
            query: { page: '2' },
            status: 502,
            body: { message: 'err' },
          },
        ],
      },
    );
    clock.set(new Date(T0.getTime() + 30 * DAY));
    await starred.plan(planJob('incremental'));
    const run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 20, newest: listedAt(10_000) });
    expect((await lists())[0]?.last_incremental_at).toBeNull();
    expect(await starCount('user1')).toBe(20);
  });

  it('T13.2 a repository starred again later: audience_stars.starred_at moves forward', async () => {
    const users = fakeUsers(1);
    await audience(
      users,
      [own([1])],
      [
        {
          login: 'user1',
          edges: [
            { repo: 1, at: 1_000 },
            { repo: 2, at: 900 },
          ],
        },
      ],
    );
    await pass('new');
    expect(await starsOf('user1')).toEqual({ 'org1/repo1': listedAt(1_000), 'org2/repo2': listedAt(900) });

    serve(
      users,
      [own([1])],
      [
        {
          login: 'user1',
          edges: [
            { repo: 2, at: 2_000 },
            { repo: 1, at: 1_000 },
          ],
        },
      ],
    );
    clock.set(new Date(T0.getTime() + 30 * DAY));
    await pass('incremental');
    expect(await starsOf('user1')).toEqual({ 'org1/repo1': listedAt(1_000), 'org2/repo2': listedAt(2_000) });
    expect((await lists())[0]).toMatchObject({ newest: listedAt(2_000) });

    // An older date read again never moves it back.
    serve(
      users,
      [own([1])],
      [
        {
          login: 'user1',
          edges: [
            { repo: 1, at: 1_000 },
            { repo: 2, at: 500 },
          ],
        },
      ],
    );
    clock.set(new Date(T0.getTime() + 90 * DAY));
    await pass('full');
    expect(await starsOf('user1')).toEqual({ 'org1/repo1': listedAt(1_000), 'org2/repo2': listedAt(2_000) });
  });
});

describe('full reading, double cap and removals (fiche 13, #114)', () => {
  it('T13.3 a full reading of a complete list deletes only the stars absent from it', async () => {
    const users = fakeUsers(2);
    await audience(
      users,
      [own([1, 2])],
      [
        { login: 'user1', edges: edges(3) },
        { login: 'user2', edges: edges(2) },
      ],
    );
    await pass('new');
    expect(Object.keys(await starsOf('user1'))).toEqual(['org1/repo1', 'org2/repo2', 'org3/repo3']);

    serve(
      users,
      [own([1, 2])],
      [
        {
          login: 'user1',
          edges: [
            { repo: 4, at: 200_000 },
            { repo: 1, at: 100_000 },
            { repo: 3, at: 99_998 },
          ],
        },
        { login: 'user2', edges: edges(2) },
      ],
    );
    clock.set(new Date(T0.getTime() + 90 * DAY));
    await pass('full');
    expect(Object.keys(await starsOf('user1'))).toEqual(['org1/repo1', 'org3/repo3', 'org4/repo4']);
    expect(Object.keys(await starsOf('user2'))).toEqual(['org1/repo1', 'org2/repo2']);
    expect((await lists()).map((list) => [list.login, list.state, list.total_count])).toEqual([
      ['user1', 'complete', 3],
      ['user2', 'complete', 2],
    ]);
  });

  it('T13.4 a full reading capped at 30 pages (3,000 entries) sets total_count = null and deletes nothing beyond the cap; 30th page short without rel="next" gives complete', async () => {
    const users = fakeUsers(1);
    // 3,000 stars shown of 3,500: 30 pages of 100, capped with total_count = null (#114).
    await audience(users, [own([1])], [{ login: 'user1', edges: edges(3000), totalCount: 3500 }], 3010);
    await pass('new');
    expect((await lists())[0]).toMatchObject({ state: 'capped', total_count: null });
    expect(await starCount('user1')).toBe(3000);
    expect(listRequests(idOf(1))).toHaveLength(30);

    // 10 new stars on top, repo5 unstarred: the 3,000 newest now stop at repo2991; older stars stay.
    const next = [
      ...edges(10, { from: 3001, newest: 200_000 }),
      ...edges(3000).filter((edge) => edge.repo !== 5),
    ].slice(0, 3000);
    serve(users, [own([1])], [{ login: 'user1', edges: next, totalCount: 3509 }], 3010);
    clock.set(new Date(T0.getTime() + 90 * DAY));
    await pass('full');
    const stars = await starsOf('user1');
    expect(Object.keys(stars)).toHaveLength(3009);
    expect(stars['org5/repo5']).toBeUndefined();
    for (const n of [2992, 2995, 3000]) expect(stars[`org${n}/repo${n}`]).toBeDefined();
    expect(stars['org3001/repo3001']).toBe(listedAt(200_000));
    expect((await lists())[0]).toMatchObject({ state: 'capped', total_count: null });

    // Exactly 3,000 stars (30th page full without rel="next"): still capped, never fetches page 31.
    serve(users, [own([1])], [{ login: 'user1', edges: edges(3000), totalCount: 3000 }], 3010);
    clock.set(new Date(T0.getTime() + 180 * DAY));
    fake.requests.length = 0;
    await pass('full');
    expect(listRequests(idOf(1))).toHaveLength(30);
    expect((await lists())[0]).toMatchObject({ state: 'capped', total_count: null });

    // 2,950 stars (30th page short = 50 items, no rel="next"): complete, total_count = 2950.
    serve(users, [own([1])], [{ login: 'user1', edges: edges(2950), totalCount: 2950 }], 3010);
    clock.set(new Date(T0.getTime() + 270 * DAY));
    fake.requests.length = 0;
    await pass('full');
    expect(listRequests(idOf(1))).toHaveLength(30);
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 2950 });
  });

  it('T13.5 confirmation of 404/410 (gone vs hidden vs instant circuit breaker), 200 [] safety net, 403 non-quota, and error at page k', async () => {
    const users = fakeUsers(4);
    const all: FakeList[] = [
      { login: 'user1', edges: edges(3) },
      { login: 'user2', edges: edges(3) },
      { login: 'user3', edges: edges(3) },
      { login: 'user4', edges: edges(150) },
    ];
    await audience(users, [own([1, 2, 3, 4])], all, 200);
    await pass('new');
    expect([
      await starCount('user1'),
      await starCount('user2'),
      await starCount('user3'),
      await starCount('user4'),
    ]).toEqual([3, 3, 3, 150]);
    await sql.query('DELETE FROM pgboss.job');

    // user1: 404 + GET /user/id 404 -> gone;
    // user2: 410 + GET /user/id 200 + login probe 200 [] -> hidden (total_count = null, 0 removals);
    // user3: 200 [] on full re-read with existing stars -> hidden (total_count = null, 0 removals);
    // user4: 502 on page 2 -> transient failure, nothing written or deleted.
    serve(
      users.filter((user) => user.login !== 'user1'),
      [own([1, 2, 3, 4])],
      [
        { login: 'user2', edges: edges(3) },
        { login: 'user3', edges: [] },
        { login: 'user4', edges: edges(150) },
      ],
      200,
      {
        rest: [
          { method: 'GET', path: `/user/${idOf(2)}/starred`, status: 410, body: { message: 'Gone' } },
          { method: 'GET', path: '/users/user2/starred', status: 200, body: [] },
          {
            method: 'GET',
            path: `/user/${idOf(4)}/starred`,
            query: { page: '2' },
            status: 502,
            body: { message: 'err' },
          },
        ],
      },
    );
    clock.set(new Date(T0.getTime() + 90 * DAY));
    await starred.plan(planJob('full'));
    const run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();

    expect([
      await starCount('user1'),
      await starCount('user2'),
      await starCount('user3'),
      await starCount('user4'),
    ]).toEqual([3, 3, 3, 150]);
    const people = await sql.query<{
      login: string;
      gone_at: Date | null;
      gone: boolean;
      last_compare_starred_at: Date | null;
    }>(
      `SELECT p.login, p.gone_at, f.gone, f.last_compare_starred_at FROM people p JOIN person_facts f ON f.person_id = p.id ORDER BY p.login`,
    );
    expect(
      people.rows.map((row) => [row.login, row.gone_at?.toISOString() ?? null, row.gone, row.last_compare_starred_at]),
    ).toEqual([
      ['user1', clock.now().toISOString(), true, null],
      ['user2', null, false, null],
      ['user3', null, false, null],
      ['user4', null, false, null],
    ]);
    expect(await jobsOf('companies.recompute')).toHaveLength(1);
    expect((await lists()).map((list) => [list.login, list.state, list.total_count])).toEqual([
      ['user1', 'complete', 3],
      ['user2', 'hidden', null],
      ['user3', 'hidden', null],
      ['user4', 'complete', 150],
    ]);
    expect((await lists())[3]?.last_full_at?.toISOString()).toBe(T0.toISOString());
  });

  it('T13.5 instant circuit breaker when /user/{id}/starred returns 404 while /users/{login}/starred is non-empty; 451/5xx on confirm never marks gone; 403 non-quota on all 3 routes fails transiently', async () => {
    const users = fakeUsers(1);
    await audience(users, [own([1])], [{ login: 'user1', edges: edges(3) }]);
    await pass('new');

    // 1. Instant circuit breaker: /user/id/starred -> 404, /user/id -> 200, /users/user1/starred -> [item].
    clock.set(new Date(T0.getTime() + 90 * DAY));
    serve(users, [own([1])], [{ login: 'user1', edges: edges(3) }], 50, {
      rest: [{ method: 'GET', path: `/user/${idOf(1)}/starred`, status: 404, body: { message: 'Not Found' } }],
    });
    await starred.plan(planJob('full'));
    let run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow(/circuit breaker/);
    expect((await lists())[0]).toMatchObject({ state: 'complete', last_error_at: null });
    expect(await starCount('user1')).toBe(3);

    // 2. 451 on GET /user/{id} confirmation -> durable error, NEVER gone.
    serve(users, [own([1])], [{ login: 'user1', edges: edges(3) }], 50, {
      rest: [
        { method: 'GET', path: `/user/${idOf(1)}/starred`, status: 404, body: { message: 'Not Found' } },
        { method: 'GET', path: `/user/${idOf(1)}`, status: 451, body: { message: 'DMCA' } },
      ],
    });
    await starred.lot(lotJob(run.id, 0, 1));
    expect((await lists())[0]).toMatchObject({ state: 'complete', last_error_at: clock.now() });
    expect((await sql.query(`SELECT gone_at FROM people WHERE github_id = $1`, [idOf(1)])).rows).toEqual([
      { gone_at: null },
    ]);

    // 3. 500 on GET /user/{id} confirmation -> transient failure, NEVER gone.
    clock.set(new Date(T0.getTime() + 180 * DAY));
    serve(users, [own([1])], [{ login: 'user1', edges: edges(3) }], 50, {
      rest: [
        { method: 'GET', path: `/user/${idOf(1)}/starred`, status: 404, body: { message: 'Not Found' } },
        { method: 'GET', path: `/user/${idOf(1)}`, status: 500, body: { message: 'Server error' } },
      ],
    });
    await starred.plan(planJob('full'));
    run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();
    expect((await sql.query(`SELECT gone_at FROM people WHERE github_id = $1`, [idOf(1)])).rows).toEqual([
      { gone_at: null },
    ]);

    // 4. 403 without quota headers on each of the 3 routes fails transiently (nothing written).
    const forbiddenCases: ScenarioInput['rest'][] = [
      [{ method: 'GET', path: `/user/${idOf(1)}/starred`, status: 403, body: { message: 'Forbidden' } }],
      [
        { method: 'GET', path: `/user/${idOf(1)}/starred`, status: 404, body: { message: 'Not Found' } },
        { method: 'GET', path: `/user/${idOf(1)}`, status: 403, body: { message: 'Forbidden' } },
      ],
      [
        { method: 'GET', path: `/user/${idOf(1)}/starred`, status: 404, body: { message: 'Not Found' } },
        { method: 'GET', path: '/users/user1/starred', status: 403, body: { message: 'Forbidden' } },
      ],
    ];
    for (const rest of forbiddenCases) {
      serve(users, [own([1])], [{ login: 'user1', edges: edges(3) }], 50, { rest });
      await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow(/status 403/);
      expect((await lists())[0]).toMatchObject({ state: 'complete' });
    }
  });
});

describe('end of the lots and of the pass (fiche 13)', () => {
  it('T13.7 each lot replayed (runJobTwice) counts once: done = expected, never more; the last one closes the pass and sends the refresh once', async () => {
    const users = fakeUsers(250);
    await audience(
      users,
      [own(users.map((_, index) => index + 1))],
      [...users.map((user) => ({ login: user.login, edges: edges(1) }))],
    );
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    expect(run.expected).toBe(3);
    for (const { lot } of await lotsOf(run.id)) {
      await runJobTwice((job) => starred.lot(job), lotJob(run.id, lot));
    }
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', done: 3, expected: 3 });
    expect(listRequests()).toHaveLength(250);
    expect(await jobsOf('views.refresh_repo_counts')).toHaveLength(1);
  });

  it('T13.13 a lot that uses up its attempts is recorded finished, failed: the pass closes incomplete; its people are read by the next pass', async () => {
    const users = fakeUsers(2);
    const all = [
      { login: 'user1', edges: edges(2) },
      { login: 'user2', edges: edges(2) },
    ];
    await audience(users, [own([1, 2])], all);
    serve(users, [own([1, 2])], all, 50, {
      rest: [{ method: 'GET', path: `/user/${idOf(1)}/starred`, status: 502, body: { message: 'err' } }],
    });
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    for (const retryCount of [0, 1, 2, 3]) await expect(starred.lot(lotJob(run.id, 0, retryCount))).rejects.toThrow();
    expect((await starredRuns())[0]).toMatchObject({ status: 'running', done: 0 });
    await starred.lot(lotJob(run.id, 0, 4));
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: true, failed: true }]);
    expect((await starredRuns())[0]).toMatchObject({ status: 'incomplete', done: 1, expected: 1 });
    expect((await lists()).map((list) => list.state)).toEqual(['pending', 'pending']);

    // The next pass reads them.
    serve(users, [own([1, 2])], all);
    await pass('new');
    expect((await lists()).map((list) => list.state)).toEqual(['complete', 'complete']);
    expect((await starredRuns()).map((p) => p.status)).toEqual(['incomplete', 'complete']);
  });

  it('T13.13 a pass without any lot finished for 24 h (a lost lot) is closed incomplete by the next plan of the same kind', async () => {
    const users = fakeUsers(1);
    await audience(users, [own([1])], [{ login: 'user1', edges: edges(1) }]);
    await starred.plan(planJob('new'));
    clock.set(new Date(T0.getTime() + 23 * HOUR));
    await starred.plan(planJob('new'));
    expect((await starredRuns()).map((run) => run.status)).toEqual(['running']);
    clock.set(new Date(T0.getTime() + 25 * HOUR));
    await starred.plan(planJob('new'));
    const runs = await starredRuns();
    expect(runs.map((run) => [run.status, run.detail])).toEqual([
      ['incomplete', { reason: 'lost' }],
      ['running', {}],
    ]);
    expect(runs[0]?.finished_at?.toISOString()).toBe(clock.now().toISOString());
    await starred.lot(lotJob(runs[0]?.id ?? 0, 0));
    expect(listRequests()).toHaveLength(0);
    await starred.lot(lotJob(runs[1]?.id ?? 0, 0));
    expect((await lists()).map((list) => list.state)).toEqual(['complete']);
  });
});

describe('a lot without a ready App or a usable installation (fiche 13, #91 (4))', () => {
  it('T13.13 a lot that starts without a ready App, or without a usable installation, is finished failed at its first attempt: no call to GitHub, no alert, the pass incomplete', async () => {
    const users = fakeUsers(2);
    const all = users.map((user) => ({ login: user.login, edges: edges(1) }));
    await audience(users, [own([1, 2])], all);
    await sql.query('DELETE FROM alerts');
    await sql.query('UPDATE github_installations SET suspended_at = $1', [T0]);
    fake.requests.length = 0;
    await starred.plan(planJob('new'));
    const [first] = await starredRuns();
    if (first === undefined) throw new Error('no pass');
    await starred.lot(lotJob(first.id, 0));
    expect(await lotsOf(first.id)).toEqual([{ lot: 0, finished: true, failed: true }]);
    expect((await starredRuns())[0]).toMatchObject({ status: 'incomplete', done: 1, expected: 1 });
    expect(fake.requests).toEqual([]);
    expect((await sql.query('SELECT count(*)::int AS n FROM alerts')).rows).toEqual([{ n: 0 }]);

    await sql.query('UPDATE github_installations SET suspended_at = NULL');
    await sql.query('DELETE FROM github_apps');
    await starred.plan(planJob('new'));
    const second = (await starredRuns()).at(-1);
    if (second === undefined) throw new Error('no pass');
    await starred.lot(lotJob(second.id, 0));
    expect(await lotsOf(second.id)).toEqual([{ lot: 0, finished: true, failed: true }]);
    expect(fake.requests).toEqual([]);
    expect((await lists()).map((list) => list.state)).toEqual(['pending', 'pending']);
  });
});

describe('a renamed account and login takeover (fiche 13, #114)', () => {
  async function renamed(login: string, extraUsers: FakeUser[] = []) {
    const users = fakeUsers(2);
    const before = [
      { login: 'user1', edges: edges(3) },
      { login: 'user2', edges: edges(1) },
    ];
    await audience(users, [own([1, 2])], before);
    await pass('new');
    await sql.query('DELETE FROM pgboss.job');
    return [fakeUser(1, { login }), fakeUser(2), ...extraUsers];
  }

  it('T13.14 a renamed account is read directly by durable id with 0 extra GET /user/{id} calls; people.login stays unchanged, no gone_at nor E18', async () => {
    const after = await renamed('user1-renamed');
    serve(
      after,
      [own([1, 2])],
      [
        {
          login: 'user1-renamed',
          edges: [
            { repo: 9, at: 200_000 },
            { repo: 1, at: 100_000 },
          ],
        },
        { login: 'user2', edges: edges(1) },
      ],
    );
    fake.requests.length = 0;
    clock.set(new Date(T0.getTime() + 90 * DAY));
    await pass('full');
    expect(userRequests()).toEqual([]);
    expect(listRequests().map((request) => request.path)).toEqual([
      `/user/${idOf(1)}/starred`,
      `/user/${idOf(2)}/starred`,
    ]);
    expect(Object.keys(await starsOf('user1'))).toEqual(['org1/repo1', 'org9/repo9']);
    const { rows } = await sql.query(`SELECT login, gone_at FROM people WHERE github_id = $1`, [idOf(1)]);
    expect(rows).toEqual([{ login: 'user1', gone_at: null }]);
    expect(await jobsOf('companies.recompute')).toEqual([]);
  });

  it('T13.14 the former login taken by another account: direct id read writes zero stars from the other account', async () => {
    const other = fakeUser(50, { login: 'user1' });
    const after = await renamed('user1-renamed', [other]);
    serve(
      after,
      [own([1, 2])],
      [
        { login: 'user1', edges: edges(40, { from: 10 }) },
        { login: 'user1-renamed', edges: edges(3) },
        { login: 'user2', edges: edges(1) },
      ],
    );
    fake.requests.length = 0;
    clock.set(new Date(T0.getTime() + 90 * DAY));
    await pass('full');
    expect(userRequests()).toEqual([]);
    expect(Object.keys(await starsOf('user1'))).toEqual(['org1/repo1', 'org2/repo2', 'org3/repo3']);
    expect((await lists())[0]).toMatchObject({ login: 'user1', state: 'complete', total_count: 3 });
  });

  it('T13.14 a deleted account (404 on starred list then 404 on GET /user/{id}) → gone, no star touched', async () => {
    const after = await renamed('unused');
    serve(
      after.filter((user) => user.databaseId !== idOf(1)),
      [own([2])],
      [{ login: 'user2', edges: edges(1) }],
    );
    fake.requests.length = 0;
    clock.set(new Date(T0.getTime() + 90 * DAY));
    await pass('full');
    expect(userRequests().map((request) => request.path)).toEqual([`/user/${idOf(1)}`]);
    expect(probeRequests()).toEqual([]);
    const { rows } = await sql.query(`SELECT gone_at FROM people WHERE github_id = $1`, [idOf(1)]);
    expect(rows[0]?.gone_at?.toISOString()).toBe(clock.now().toISOString());
    expect(await starCount('user1')).toBe(3);
  });
});

describe('a durable error of one person (fiche 13, #92, #114)', () => {
  const three = () => [
    { login: 'user1', edges: edges(2) },
    { login: 'user2', edges: edges(2, { from: 10 }) },
    { login: 'user3', edges: edges(2, { from: 20 }) },
  ];

  it('T13.17 a lot of three people whose second is in durable error (451/400/422): first and third read, second gets last_error_at and stays pending; replayed skips second; next starred_new reads it', async () => {
    const users = fakeUsers(3);
    await audience(users, [own([1, 2, 3])], three());
    serve(users, [own([1, 2, 3])], three(), 50, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(2)}/starred`,
          status: 451,
          body: { message: 'Unavailable For Legal Reasons' },
        },
        { method: 'GET', path: `/user/${idOf(3)}/starred`, status: 502, body: { message: 'err' }, times: 1 },
      ],
    });
    await starred.plan(planJob('new'));
    const run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();
    expect(listRequests().map((request) => request.path)).toEqual([
      `/user/${idOf(1)}/starred`,
      `/user/${idOf(2)}/starred`,
      `/user/${idOf(3)}/starred`,
    ]);
    fake.requests.length = 0;
    await runJobTwice((job) => starred.lot(job), lotJob(run.id, 0, 1));
    expect(listRequests().map((request) => request.path)).toEqual([`/user/${idOf(3)}/starred`]);
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: true, failed: false }]);
    expect((await starredRuns()).at(-1)).toMatchObject({ id: run.id, status: 'complete', done: 1, expected: 1 });
    expect((await lists()).map((list) => [list.login, list.state, list.last_error_at])).toEqual([
      ['user1', 'complete', null],
      ['user2', 'pending', T0],
      ['user3', 'complete', null],
    ]);
    expect(await starCount('user2')).toBe(0);
    expect(await starCount('user1')).toBe(2);
    expect(await starCount('user3')).toBe(2);

    // 400 and 422 also mark durable errors.
    for (const status of [400, 422] as const) {
      const nextDay = new Date(clock.now().getTime() + DAY);
      clock.set(nextDay);
      serve(users, [own([1, 2, 3])], three(), 50, {
        rest: [{ method: 'GET', path: `/user/${idOf(2)}/starred`, status, body: { message: 'bad' } }],
      });
      await pass('new');
      expect((await lists())[1]).toMatchObject({ login: 'user2', state: 'pending', last_error_at: nextDay });
    }

    // Next starred_new pass without error reads user2.
    clock.set(new Date(clock.now().getTime() + DAY));
    serve(users, [own([1, 2, 3])], three());
    fake.requests.length = 0;
    await pass('new');
    expect(listRequests().map((request) => request.path)).toEqual([`/user/${idOf(2)}/starred`]);
    expect((await lists())[1]).toMatchObject({ login: 'user2', state: 'complete' });
    expect(await starCount('user2')).toBe(2);
  });

  it('T13.17 a 500, 502 or 403 non-quota on the second fails the attempt: nothing written for it, the third not read', async () => {
    const users = fakeUsers(3);
    await audience(users, [own([1, 2, 3])], three());
    await starred.plan(planJob('new'));
    const run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');

    for (const status of [502, 500, 403] as const) {
      fake.requests.length = 0;
      serve(users, [own([1, 2, 3])], three(), 50, {
        rest: [{ method: 'GET', path: `/user/${idOf(2)}/starred`, status, body: { message: 'err' } }],
      });
      await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();
      expect((await lists()).map((list) => [list.login, list.state, list.last_error_at])).toEqual([
        ['user1', 'complete', null],
        ['user2', 'pending', null],
        ['user3', 'pending', null],
      ]);
      expect(listRequests().some((req) => req.path === `/user/${idOf(3)}/starred`)).toBe(false);
    }
  });

  it('T13.17 in a starred_incremental pass, a person with last_error_at ≥ start of the pass is skipped at replay; an earlier last_error_at is read', async () => {
    const users = fakeUsers(3);
    await audience(users, [own([1, 2, 3])], three());
    await pass('new');

    const t1 = new Date(T0.getTime() + 10 * DAY);
    clock.set(t1);
    serve(users, [own([1, 2, 3])], three(), 50, {
      rest: [{ method: 'GET', path: `/user/${idOf(2)}/starred`, status: 451, body: { message: 'DMCA' } }],
    });
    await pass('full');
    expect((await lists())[1]).toMatchObject({ login: 'user2', state: 'complete', last_error_at: t1 });

    const t2 = new Date(T0.getTime() + 40 * DAY);
    clock.set(t2);
    serve(users, [own([1, 2, 3])], three(), 50, {
      rest: [
        { method: 'GET', path: `/user/${idOf(1)}/starred`, status: 451, body: { message: 'DMCA' } },
        { method: 'GET', path: `/user/${idOf(3)}/starred`, status: 502, body: { message: 'err' }, times: 1 },
      ],
    });
    await starred.plan(planJob('incremental'));
    const run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');
    fake.requests.length = 0;
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();
    expect(listRequests().map((request) => request.path)).toEqual([
      `/user/${idOf(1)}/starred`,
      `/user/${idOf(2)}/starred`,
      `/user/${idOf(3)}/starred`,
    ]);
    fake.requests.length = 0;
    await starred.lot(lotJob(run.id, 0, 1));
    expect(listRequests().map((request) => request.path)).toEqual([`/user/${idOf(3)}/starred`]);
    expect((await lists()).map((list) => [list.login, list.last_error_at, list.last_incremental_at])).toEqual([
      ['user1', t2, null],
      ['user2', t1, t2],
      ['user3', null, t2],
    ]);
    expect((await starredRuns()).at(-1)).toMatchObject({ id: run.id, status: 'complete' });
  });
});

describe('a full pass during an incremental one (fiche 13, #91 (2))', () => {
  it('T13.15 a person read by the incremental pass after the start of the full pass is read in full by the latter; a person read in full after the start of the incremental pass is skipped by it', async () => {
    const users = fakeUsers(2);
    await audience(
      users,
      [own([1, 2])],
      [
        { login: 'user1', edges: edges(3) },
        { login: 'user2', edges: edges(3) },
      ],
    );
    await pass('new');
    serve(
      users,
      [own([1, 2])],
      [
        {
          login: 'user1',
          edges: [
            { repo: 1, at: 100_000 },
            { repo: 3, at: 99_998 },
          ],
        },
        {
          login: 'user2',
          edges: [
            { repo: 1, at: 100_000 },
            { repo: 3, at: 99_998 },
          ],
        },
      ],
    );
    const day = new Date(T0.getTime() + 92 * DAY);
    clock.set(day);
    await starred.plan(planJob('incremental'));
    clock.set(new Date(day.getTime() + HOUR));
    await starred.plan(planJob('full'));
    const [, incremental, full] = await starredRuns();
    if (incremental === undefined || full === undefined) throw new Error('no passes');

    clock.set(new Date(day.getTime() + 2 * HOUR));
    await starred.lot(lotJob(incremental.id, 0));
    expect(Object.keys(await starsOf('user1'))).toContain('org2/repo2');
    fake.requests.length = 0;
    await starred.lot(lotJob(full.id, 0));
    expect(listRequests()).toHaveLength(2);
    expect(Object.keys(await starsOf('user1'))).toEqual(['org1/repo1', 'org3/repo3']);
    expect(Object.keys(await starsOf('user2'))).toEqual(['org1/repo1', 'org3/repo3']);

    clock.set(new Date(day.getTime() + 30 * DAY));
    await starred.plan(planJob('incremental'));
    const later = (await starredRuns()).at(-1);
    if (later === undefined) throw new Error('no pass');
    await sql.query(`UPDATE starred_reads SET last_full_at = $1`, [new Date(clock.now().getTime() + HOUR)]);
    fake.requests.length = 0;
    await starred.lot(lotJob(later.id, 0));
    expect(listRequests()).toHaveLength(0);
  });

  it('T13.15 a lot of a new pass replayed skips the people whose last_full_at ≥ the start of its pass; the cron of incremental has neither January, April, July nor October', async () => {
    const users = fakeUsers(2);
    await audience(
      users,
      [own([1, 2])],
      users.map((user) => ({ login: user.login, edges: edges(1) })),
    );
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await starred.lot(lotJob(run.id, 0));
    await sql.query('UPDATE sync_run_lots SET finished_at = NULL');
    await sql.query(`UPDATE sync_runs SET status = 'running', finished_at = NULL, done = 0`);
    await sql.query(`UPDATE starred_reads SET state = 'pending'`);
    await sql.query(
      `UPDATE starred_reads SET last_full_at = NULL, last_incremental_at = $1
        WHERE person_id = (SELECT id FROM people WHERE login = 'user2')`,
      [T0],
    );
    fake.requests.length = 0;
    await starred.lot(lotJob(run.id, 0, 1));
    expect(listRequests().map((request) => request.path)).toEqual([`/user/${idOf(2)}/starred`]);
    const months = starredRules.crons.incremental.split(' ')[3]?.split(',').map(Number) ?? [];
    for (const month of [1, 4, 7, 10]) expect(months).not.toContain(month);
    expect(months).toEqual([2, 3, 5, 6, 8, 9, 11, 12]);
  });
});

describe('the refresh of the view at the closes (fiche 13, #91 (3))', () => {
  it('T13.16 two closes of passes while a refresh waits leave one job; a pass closed without lot sends none', async () => {
    const users = fakeUsers(1);
    await audience(users, [own([1])], [{ login: 'user1', edges: edges(1) }]);
    await sql.query('DELETE FROM pgboss.job');
    await pass('new');
    await sql.query(`UPDATE starred_reads SET state = 'complete'`);
    clock.set(new Date(T0.getTime() + 30 * DAY));
    await pass('incremental');
    expect((await starredRuns()).map((run) => run.status)).toEqual(['complete', 'complete']);
    expect(await jobsOf('views.refresh_repo_counts')).toHaveLength(1);
    await sql.query('DELETE FROM pgboss.job');
    await starred.plan(planJob('new'));
    expect((await starredRuns()).at(-1)).toMatchObject({ status: 'complete', expected: 0 });
    expect(await jobsOf('views.refresh_repo_counts')).toEqual([]);
  });
});

describe('plans of the starred lists (fiche 13)', () => {
  it('T13.12 a plan replayed (runJobTwice), or sent while a pass of its kind is running: one pass, the same lots', async () => {
    const users = fakeUsers(150);
    await audience(users, [own(users.map((_, index) => index + 1))], []);
    await sql.query('DELETE FROM pgboss.job');
    await runJobTwice((job) => starred.plan(job), planJob('new'));
    await starred.plan(planJob('new'));
    const runs = await starredRuns();
    expect(runs.map((run) => [run.kind, run.status, run.expected])).toEqual([['starred_new', 'running', 2]]);
    expect((await lotsOf(runs[0]?.id ?? 0)).map((lot) => lot.lot)).toEqual([0, 1]);
    const lotJobs = (await jobsOf('sync.starred_lot')).sort((a, b) => Number(a.data.lot) - Number(b.data.lot));
    expect(lotJobs.map((job) => [job.data, job.singleton_key])).toEqual([
      [{ run_id: runs[0]?.id, lot: 0 }, `${runs[0]?.id}:0`],
      [{ run_id: runs[0]?.id, lot: 1 }, `${runs[0]?.id}:1`],
    ]);
    const bounds = await sql.query('SELECT first_person_id, last_person_id FROM sync_run_lots ORDER BY lot');
    expect(bounds.rows).toEqual([
      { first_person_id: 1, last_person_id: 100 },
      { first_person_id: 101, last_person_id: 150 },
    ]);
  });

  it('T13.12 a plan with 0 lot creates its pass already closed and sends nothing; replayed, a second closed pass; a person created then by an own_repo pass is read the same day', async () => {
    serve([], [own([])], []);
    const [projectId = 0] = await followOwnRepos(writer(), fake, [own([])]);
    currentProjectId = projectId;
    await runJobTwice((job) => starred.plan(job), planJob('incremental'));
    const empty = await starredRuns();
    expect(empty.map((run) => [run.kind, run.status, run.expected, run.done])).toEqual([
      ['starred_incremental', 'complete', 0, 0],
      ['starred_incremental', 'complete', 0, 0],
    ]);
    expect(empty.map((run) => run.finished_at?.toISOString())).toEqual([T0.toISOString(), T0.toISOString()]);
    expect(await jobsOf('sync.starred_lot')).toEqual([]);
    expect(await jobsOf('views.refresh_repo_counts')).toEqual([]);
    expect(await jobsOf('sync.starred_plan')).toEqual([]);

    await starred.plan(planJob('new'));
    expect((await starredRuns()).at(-1)).toMatchObject({ kind: 'starred_new', status: 'complete', expected: 0 });

    clock.set(new Date(T0.getTime() + 2 * HOUR));
    serve(fakeUsers(1), [own([1])], [{ login: 'user1', edges: edges(2) }]);
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: currentProjectId }));
    expect(await jobsOf('sync.starred_plan')).toMatchObject([{ data: { project_id: currentProjectId, kind: 'new' } }]);
    await pass('new');
    expect((await lists()).map((list) => [list.state, list.last_full_at?.toISOString()])).toEqual([
      ['complete', clock.now().toISOString()],
    ]);
  });

  it('T13.11 people created by a subsequent own_repo pass after the cut of the project starred_new pass are read by the plan sent again at its close, the same day', async () => {
    const users = fakeUsers(4);
    const all = users.map((user) => ({ login: user.login, edges: edges(1) }));
    serve(users, [own([1, 2])], all);
    const [appId = 0] = await followOwnRepos(writer(), fake, [own([1, 2])]);
    currentProjectId = appId;
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: appId }));
    await starred.plan(planJob('new', 0, appId));
    const [first] = await starredRuns();
    if (first === undefined) throw new Error('no pass');
    await sql.query(`DELETE FROM pgboss.job WHERE name = 'sync.starred_plan'`);

    // While the starred_new pass of appId is running, a second own_repo pass discovers users 3 and 4.
    serve(users, [own([1, 2, 3, 4])], all);
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: appId }));
    expect(await jobsOf('sync.starred_plan')).toHaveLength(1);
    await starred.plan(planJob('new', 0, appId));
    expect(await starredRuns()).toHaveLength(1);
    await sql.query(`DELETE FROM pgboss.job WHERE name = 'sync.starred_plan'`);

    await starred.lot(lotJob(first.id, 0));
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete' });
    expect(await jobsOf('sync.starred_plan')).toMatchObject([
      { data: { project_id: appId, kind: 'new' }, singleton_key: `starred_plan:new:${appId}` },
    ]);
    expect((await lists()).map((list) => list.state)).toEqual(['complete', 'complete', 'pending', 'pending']);
    await pass('new');
    expect((await lists()).map((list) => [list.state, list.last_full_at?.toISOString()])).toEqual(
      users.map(() => ['complete', T0.toISOString()]),
    );
    expect(await jobsOf('sync.starred_plan')).toHaveLength(1);
  });
});

describe('the popular repositories and the parallel lots (fiche 13)', () => {
  it('T13.8 a popular repository in 100 lists of each of 4 parallel lots: one update of its metadata, no deadlock', async () => {
    const users = fakeUsers(400);
    const popular = catalogRepo(9_999, { nameWithOwner: 'big/popular', stargazerCount: 99_000 });
    const listsData = users.map((user, index) => ({
      login: user.login,
      edges: [
        { repo: 9_999, at: 50_000 },
        { repo: 1 + (index % 40), at: 40_000 },
        { repo: 41 + ((index * 7) % 40), at: 30_000 },
      ],
    }));
    await audience(users, [own(users.map((_, index) => index + 1))], listsData, 80);
    fake.load({
      ...starredScenario(users, [own(users.map((_, index) => index + 1))], listsData, 80, { extraRepos: [popular] }),
    });
    await makeGithubRepo(writer(), {
      githubId: popular.databaseId,
      fullName: 'big/popular',
      stargazerCount: 1,
      metaUpdatedAt: new Date(T0.getTime() - 30 * DAY),
    });
    await sql.query(`
      CREATE TABLE meta_updates (github_id bigint NOT NULL);
      CREATE FUNCTION count_meta_update() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN INSERT INTO meta_updates VALUES (NEW.github_id); RETURN NEW; END $$;
      CREATE TRIGGER count_meta_update AFTER UPDATE ON github_repos FOR EACH ROW
        WHEN (OLD.meta_updated_at IS DISTINCT FROM NEW.meta_updated_at) EXECUTE FUNCTION count_meta_update();
    `);
    try {
      await starred.plan(planJob('new'));
      const [run] = await starredRuns();
      if (run === undefined) throw new Error('no pass');
      expect(run.expected).toBe(4);
      await Promise.all([0, 1, 2, 3].map((lot) => starred.lot(lotJob(run.id, lot))));
      expect((await starredRuns())[0]).toMatchObject({ status: 'complete', done: 4 });
      const updates = await sql.query('SELECT github_id::int FROM meta_updates WHERE github_id = $1', [
        popular.databaseId,
      ]);
      expect(updates.rows).toHaveLength(1);
      const stored = await sql.query('SELECT stargazer_count FROM github_repos WHERE github_id = $1', [
        popular.databaseId,
      ]);
      expect(stored.rows).toEqual([{ stargazer_count: 99_000 }]);
      expect(await starCount()).toBe(1200);
    } finally {
      await sql.query(`
        DROP TRIGGER count_meta_update ON github_repos;
        DROP FUNCTION count_meta_update();
        DROP TABLE meta_updates;
      `);
    }
  });
});

describe('the cost of a pass (fiche 13, revue L7)', () => {
  it('the requests of an attempt that fails are added to the pass', async () => {
    const users = fakeUsers(2);
    const read = [
      { login: 'user1', edges: edges(150) },
      { login: 'user2', edges: edges(1) },
    ];
    await audience(users, [own([1, 2])], read, 200);
    serve(users, [own([1, 2])], read, 200, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          query: { page: '2' },
          status: 502,
          body: { message: 'err' },
          times: 1,
        },
      ],
    });
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow();
    // Page 1 of user1 answered (1 request) before page 2 failed.
    expect((await starredRuns())[0]).toMatchObject({ cost: 1 });
    await starred.lot(lotJob(run.id, 0, 1));
    // Retry reads 2 pages of user1 (150 at 100/page) + 1 page of user2 = 3 requests, total 4.
    expect((await starredRuns())[0]).toMatchObject({ cost: 4, status: 'complete' });
  });
});

describe('the REST core budget and staggered hourly cap (fiche 03, #114)', () => {
  it('T03.3 sync.starred_lot stops at the 1,000 + 32 REST reserve while sync.own_repo (GraphQL), people.orgs (500 REST reserve) and people.repos (GraphQL, #148) continue', async () => {
    const users = fakeUsers(5);
    const all = [1, 2, 3, 4, 5];
    const read = users.map((user) => ({ login: user.login, edges: edges(1) }));
    await audience(users, [own(all)], read, 50);

    // 1,034 REST requests remaining, reset at 2099-11-18T04:00:00Z (+5 s margin = 04:00:05Z).
    // user1 (1033), user2 (1032), user3 (1031 < 1000 + 32) -> stops before user4!
    serve(users, [own(all)], read, 50, {
      restLimit: 5000,
      restRemaining: 1034,
      restResetAt: '2099-11-18T04:00:00.000Z',
    });
    worker.get(GithubBudget).forget();
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await sql.query(`DELETE FROM pgboss.job WHERE name = 'sync.starred_lot'`);
    await starred.lot(lotJob(run.id, 0));

    expect(listRequests()).toHaveLength(3);
    expect((await lists()).filter((list) => list.state === 'complete')).toHaveLength(3);
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: false, failed: false }]);
    expect(await jobsOf('sync.starred_lot')).toMatchObject([
      { data: { run_id: run.id, lot: 0 }, singleton_key: `${run.id}:0` },
    ]);
    // Includes +5 s clock-skew margin (#114).
    expect((await jobsOf('sync.starred_lot'))[0]?.start_after.toISOString()).toBe('2099-11-18T04:00:05.000Z');
    expect((await starredRuns())[0]).toMatchObject({
      status: 'running',
      cost: 3,
      detail: { paused_until: '2099-11-18T04:00:05.000Z' },
    });

    // Running the lot again before resetAt makes zero requests.
    fake.requests.length = 0;
    await starred.lot(lotJob(run.id, 0));
    expect(listRequests()).toHaveLength(0);

    // people.orgs (500 REST reserve) still runs with 1,031 remaining.
    await worker.get(PeopleOrgsJobs).run(makeJob('people.orgs', { project_id: currentProjectId }));
    expect(fake.requests.filter((req) => /^\/users\/[^/]+\/orgs$/.test(req.path)).length).toBeGreaterThan(0);
    // people.repos (#148) reads the GraphQL quota, untouched by the REST reserve: it still runs, without any REST request.
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: currentProjectId }));
    expect(fake.requests.filter((req) => req.operation === 'UserRepos').length).toBeGreaterThan(0);
    expect(fake.requests.filter((req) => /^\/users\/[^/]+\/repos$/.test(req.path))).toHaveLength(0);

    // sync.own_repo (separate GraphQL quota) is completely unaffected by REST budget exhaustion.
    const { rows: ownRows } = await sql.query<{ id: number }>('SELECT id FROM projects');
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: ownRows[0]?.id ?? 0 }));
    expect(fake.requests.filter((req) => req.operation === 'Stargazers')).toHaveLength(1);
  });

  it('T03.4 a REST quota wait (429 / 403 with retry-after or x-ratelimit-remaining: 0) requeues without consuming an attempt', async () => {
    const users = fakeUsers(1);
    const read = [{ login: 'user1', edges: edges(1) }];
    await audience(users, [own([1])], read);
    serve(users, [own([1])], read, 50, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          status: 429,
          body: { message: 'rate limited' },
          headers: { 'retry-after': '120' },
          times: 1,
        },
      ],
    });
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await sql.query(`DELETE FROM pgboss.job WHERE name = 'sync.starred_lot'`);
    // Even on last attempt (retryCount = 4): a wait uses no attempt and does not mark lot failed.
    await starred.lot(lotJob(run.id, 0, 4));
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: false, failed: false }]);
    const [again] = await jobsOf('sync.starred_lot');
    const retryResume = new Date(T0.getTime() + 120_000).toISOString();
    expect(again?.start_after.toISOString()).toBe(retryResume);
    expect((await starredRuns())[0]?.detail).toEqual({ paused_until: retryResume });
    await starred.lot(lotJob(run.id, 0));
    expect((await lists())[0]).toMatchObject({ state: 'complete' });
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', detail: {} });
  });

  it('T03.3 staggered github_points_per_hour caps sync.starred_lot at 0.8 × P while leaving 20 % for people.orgs; people.repos (GraphQL, #148) is not held by the REST cap', async () => {
    const users = fakeUsers(1);
    const read = [{ login: 'user1', edges: edges(1) }];
    await audience(users, [own([1])], read);
    // github_points_per_hour = 100 -> sync.starred_lot cap = 80; 80 requests already used (4,920/5,000 left).
    await sql.query(
      'INSERT INTO instance_settings (id, github_points_per_hour) VALUES (true, 100) ON CONFLICT (id) DO UPDATE SET github_points_per_hour = 100',
    );
    serve(users, [own([1])], read, 50, {
      restLimit: 5000,
      restRemaining: 4920,
      restResetAt: '2099-11-18T04:00:00.000Z',
    });
    worker.get(GithubBudget).observeRest(INSTALLATION_ID, {
      cost: 1,
      remaining: 4920,
      limit: 5000,
      resetAt: new Date('2099-11-18T04:00:05.000Z'),
    });

    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    fake.requests.length = 0;
    await starred.lot(lotJob(run.id, 0));
    expect(listRequests()).toHaveLength(0);

    // people.orgs keeps the remaining 20 % (80 used < 100 cap).
    await worker.get(PeopleOrgsJobs).run(makeJob('people.orgs', { project_id: currentProjectId }));
    expect(fake.requests.filter((req) => /^\/users\/[^/]+\/orgs$/.test(req.path))).toHaveLength(1);
    // people.repos (#148) reads the GraphQL quota, whose own cap (0.8 × P) is far: one GraphQL request, no REST.
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: currentProjectId }));
    expect(fake.requests.filter((req) => req.operation === 'UserRepos')).toHaveLength(1);
    expect(fake.requests.filter((req) => /^\/users\/[^/]+\/repos$/.test(req.path))).toHaveLength(0);

    // Raising the cap lets sync.starred_lot resume.
    await sql.query('UPDATE instance_settings SET github_points_per_hour = 200');
    await starred.lot(lotJob(run.id, 0));
    expect(listRequests()).toHaveLength(1);
  });
});

describe('worker shutdown while sync.starred_lot is running', () => {
  it('aborts a hung 60 s REST request on worker shutdown (even on the last attempt), requeues cleanly, and the next worker resumes from the remaining people', async () => {
    const users = fakeUsers(3);
    const read = [
      { login: 'user1', edges: edges(2, { from: 1 }) },
      { login: 'user2', edges: edges(2, { from: 10 }) },
      { login: 'user3', edges: edges(2, { from: 20 }) },
    ];
    await audience(users, [own([1, 2, 3])], read);
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await sql.query(`DELETE FROM pgboss.job WHERE name <> 'sync.starred_lot'`);
    await sql.query(`UPDATE pgboss.job SET retry_count = 4 WHERE name = 'sync.starred_lot'`);
    fake.requests.length = 0;

    const first = fake.hold('GET', `/user/${idOf(1)}/starred`);
    let second: ReturnType<FakeGithub['hold']> | null = null;
    let live1: INestApplicationContext | null = null;
    let closed1 = false;
    let closeDurationMs = Number.POSITIVE_INFINITY;
    try {
      live1 = await bootstrapWorker({
        source: workerSource(db, { GITHUB_API_URL: fake.url }),
        clock,
        githubRequestTimeoutMs: 60_000,
      });
      await first.reached;
      second = fake.hold('GET', `/user/${idOf(2)}/starred`);
      first.release();
      await second.reached;
      const startedClose = performance.now();
      await live1.close();
      closeDurationMs = performance.now() - startedClose;
      closed1 = true;
    } finally {
      first.release();
      second?.release();
      if (live1 !== null && !closed1) await live1.close();
    }
    expect(closeDurationMs).toBeLessThan(3_000);

    expect((await lists()).map(({ login, state }) => [login, state])).toEqual([
      ['user1', 'complete'],
      ['user2', 'pending'],
      ['user3', 'pending'],
    ]);
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: false, failed: false }]);
    expect((await starredRuns())[0]).toMatchObject({ status: 'running', done: 0, cost: 1 });

    const { rows: lotJobs } = await sql.query<{ state: string; retry_count: number }>(
      `SELECT state, retry_count FROM pgboss.job WHERE name = 'sync.starred_lot' ORDER BY created_on`,
    );
    expect(lotJobs).toEqual([
      { state: 'completed', retry_count: 4 },
      { state: 'created', retry_count: 0 },
    ]);

    fake.requests.length = 0;
    const live2 = await bootstrapWorker({
      source: workerSource(db, { GITHUB_API_URL: fake.url }),
      clock,
      githubRequestTimeoutMs: 5_000,
    });
    try {
      await eventually(async () => (await starredRuns())[0]?.status === 'complete');
    } finally {
      await live2.close();
    }

    expect((await lists()).map(({ login, state }) => [login, state])).toEqual([
      ['user1', 'complete'],
      ['user2', 'complete'],
      ['user3', 'complete'],
    ]);
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: true, failed: false }]);
    expect(listRequests()).toHaveLength(2);
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', done: 1, cost: 3 });
  });

  it('aborts a hung 60 s page 2 of a multi-page starred list on worker shutdown and requeues the lot', async () => {
    const users = fakeUsers(1);
    const read = [{ login: 'user1', edges: edges(250, { from: 1 }) }];
    await audience(users, [own([1])], read, 300);
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await sql.query(`DELETE FROM pgboss.job WHERE name <> 'sync.starred_lot'`);
    fake.requests.length = 0;

    const page1 = fake.hold('GET', `/user/${idOf(1)}/starred`);
    let page2: ReturnType<FakeGithub['hold']> | null = null;
    let live1: INestApplicationContext | null = null;
    let closed1 = false;
    let closeDurationMs = Number.POSITIVE_INFINITY;
    try {
      live1 = await bootstrapWorker({
        source: workerSource(db, { GITHUB_API_URL: fake.url }),
        clock,
        githubRequestTimeoutMs: 60_000,
      });
      await page1.reached;
      page2 = fake.hold('GET', `/user/${idOf(1)}/starred`);
      page1.release();
      await page2.reached;
      const startedClose = performance.now();
      await live1.close();
      closeDurationMs = performance.now() - startedClose;
      closed1 = true;
    } finally {
      page1.release();
      page2?.release();
      if (live1 !== null && !closed1) await live1.close();
    }
    expect(closeDurationMs).toBeLessThan(3_000);

    expect((await lists())[0]).toMatchObject({ login: 'user1', state: 'pending' });
    expect((await starredRuns())[0]).toMatchObject({ status: 'running', done: 0, cost: 1 });

    const live2 = await bootstrapWorker({
      source: workerSource(db, { GITHUB_API_URL: fake.url }),
      clock,
      githubRequestTimeoutMs: 5_000,
    });
    try {
      await eventually(async () => (await starredRuns())[0]?.status === 'complete');
    } finally {
      await live2.close();
    }

    expect((await lists())[0]).toMatchObject({ login: 'user1', state: 'complete', total_count: 250 });
    // 1 before shutdown + 3 pages on resume = 4 requests.
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', done: 1, cost: 4 });
  });

  it('aborts a hung 60 s installation token request on worker shutdown (last attempt) and requeues cleanly', async () => {
    const users = fakeUsers(1);
    const read = [{ login: 'user1', edges: edges(2, { from: 1 }) }];
    await audience(users, [own([1])], read);
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await sql.query(`DELETE FROM pgboss.job WHERE name <> 'sync.starred_lot'`);
    await sql.query(`UPDATE pgboss.job SET retry_count = 4 WHERE name = 'sync.starred_lot'`);
    fake.requests.length = 0;

    const tokenHold = fake.hold('POST', `/app/installations/${INSTALLATION_ID}/access_tokens`);
    let live1: INestApplicationContext | null = null;
    let closed1 = false;
    let closeDurationMs = Number.POSITIVE_INFINITY;
    try {
      live1 = await bootstrapWorker({
        source: workerSource(db, { GITHUB_API_URL: fake.url }),
        clock,
        githubRequestTimeoutMs: 60_000,
      });
      await tokenHold.reached;
      const startedClose = performance.now();
      await live1.close();
      closeDurationMs = performance.now() - startedClose;
      closed1 = true;
    } finally {
      tokenHold.release();
      if (live1 !== null && !closed1) await live1.close();
    }
    expect(closeDurationMs).toBeLessThan(3_000);

    expect((await lists())[0]).toMatchObject({ login: 'user1', state: 'pending' });
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: false, failed: false }]);

    const live2 = await bootstrapWorker({
      source: workerSource(db, { GITHUB_API_URL: fake.url }),
      clock,
      githubRequestTimeoutMs: 5_000,
    });
    try {
      await eventually(async () => (await starredRuns())[0]?.status === 'complete');
    } finally {
      await live2.close();
    }

    expect((await lists())[0]).toMatchObject({ login: 'user1', state: 'complete' });
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', done: 1, cost: 1 });
  });
});

describe('REST safe pagination, per-element validation, hidden cycle, token renewal and 3 h 30 cap (fiche 13, #114)', () => {
  it('T13.18 safe pagination: empty page with rel="next" fails transiently; full page (100) without Link requests page 2; short page with rel="next" is lacunary; inter-page duplicate keeps newest starred_at', async () => {
    const users = fakeUsers(1);
    await audience(users, [own([1])], [{ login: 'user1', edges: edges(4) }]);
    await pass('new');
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 4 });

    // 1. Empty page with rel="next" -> transient error.
    clock.set(new Date(T0.getTime() + 90 * DAY));
    serve(users, [own([1])], [], 50, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          status: 200,
          body: [],
          headers: { link: '<https://evil.example/ssrf?page=2>; rel="next"' },
        },
      ],
    });
    await starred.plan(planJob('full'));
    const run = (await starredRuns()).at(-1);
    if (run === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run.id, 0))).rejects.toThrow(/empty page with rel=next/);

    // 2. Short page (< 100) with rel="next" (and evil host in Link never followed!) -> lacunary:
    //    adds repo 5, keeps repo 2/3/4 (no removal!), total_count stays 4; inter-page duplicate repo 5 keeps newer starred_at.
    serve(users, [own([1])], [], 50, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          query: { page: '1' },
          status: 200,
          body: [restItem(5, 200_000), restItem(1, 100_000)],
          headers: { link: '<https://evil.example/never-follow?page=99>; rel="next"' },
        },
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          query: { page: '2' },
          status: 200,
          body: [restItem(5, 90_000)],
        },
      ],
    });
    fake.requests.length = 0;
    await starred.lot(lotJob(run.id, 0, 1));
    expect(listRequests(idOf(1)).map((req) => req.query?.page)).toEqual(['1', '2']);
    expect(Object.keys(await starsOf('user1'))).toEqual([
      'org1/repo1',
      'org2/repo2',
      'org3/repo3',
      'org4/repo4',
      'org5/repo5',
    ]);
    expect((await starsOf('user1'))['org5/repo5']).toBe(listedAt(200_000));
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 4 });

    // 3. Full page (100 items) WITHOUT Link header still requests page 2!
    clock.set(new Date(T0.getTime() + 180 * DAY));
    const page1Items = Array.from({ length: 100 }, (_, i) => restItem(i + 1, 200_000 - i));
    serve(users, [own([1])], [], 120, {
      rest: [
        { method: 'GET', path: `/user/${idOf(1)}/starred`, query: { page: '1' }, status: 200, body: page1Items },
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          query: { page: '2' },
          status: 200,
          body: [restItem(101, 100_000)],
        },
      ],
    });
    fake.requests.length = 0;
    await pass('full');
    expect(listRequests(idOf(1)).map((req) => req.query?.page)).toEqual(['1', '2']);
    expect(await starCount('user1')).toBe(101);
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 101 });
  });

  it('T13.18 isolated invalid item is skipped (lacunary); 1st systemic anomaly is durable, 2nd consecutive fails lot transiently; normal read resets counter', async () => {
    const users = fakeUsers(4);
    await audience(
      users,
      [own([1, 2, 3, 4])],
      users.map((user) => ({ login: user.login, edges: edges(2) })),
    );

    // Isolated invalid item on user1 (page < 10 items, 1 valid + 1 invalid) -> lacunary success, valid star saved.
    // Systemic anomaly on user2 (increasing starred_at) -> 1st durable error, lot continues.
    // Normal read on user3 -> resets consecutive counter to 0!
    // Systemic anomaly on user4 (10 invalid items on page) -> 1st durable error after reset, lot still completes!
    serve(users, [own([1, 2, 3, 4])], [], 50, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          status: 200,
          body: [restItem(1, 100_000), { starred_at: 'bad', repo: null }],
        },
        {
          method: 'GET',
          path: `/user/${idOf(2)}/starred`,
          status: 200,
          body: [restItem(1, 100_000), restItem(2, 100_500)],
        },
        {
          method: 'GET',
          path: `/user/${idOf(3)}/starred`,
          status: 200,
          body: [restItem(3, 100_000)],
        },
        {
          method: 'GET',
          path: `/user/${idOf(4)}/starred`,
          status: 200,
          body: Array.from({ length: 10 }, () => ({ bad: true })),
        },
      ],
    });
    const run1 = await pass('new');
    expect((await starredRuns()).find((r) => r.id === run1.id)).toMatchObject({ status: 'complete' });
    expect((await lists()).map((l) => [l.login, l.state, l.last_error_at !== null])).toEqual([
      ['user1', 'complete', false],
      ['user2', 'pending', true],
      ['user3', 'complete', false],
      ['user4', 'pending', true],
    ]);
    expect(await starCount('user1')).toBe(1);

    // Now 2 consecutive systemic anomalies (user2 and user4, the only remaining pending users):
    // user2 gets durable error, user4 fails the lot transiently with NOTHING written for user4!
    const t2 = new Date(T0.getTime() + DAY);
    clock.set(t2);
    serve(users, [own([1, 2, 3, 4])], [], 50, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(2)}/starred`,
          status: 200,
          body: [restItem(1, 100_000), restItem(2, 100_500)],
        },
        {
          method: 'GET',
          path: `/user/${idOf(4)}/starred`,
          status: 200,
          body: [
            ...Array.from({ length: 89 }, (_, i) => restItem(i + 1, 200_000 - i)),
            ...Array.from({ length: 11 }, () => ({ bad: true })),
          ],
        },
      ],
    });
    await starred.plan(planJob('new'));
    const run2 = (await starredRuns()).at(-1);
    if (run2 === undefined) throw new Error('no pass');
    await expect(starred.lot(lotJob(run2.id, 0))).rejects.toThrow(/invalid_share/);
    expect((await lists()).find((l) => l.login === 'user2')?.last_error_at).toEqual(t2);
    // user4 was NOT updated with t2 (still has T0 from the earlier pass).
    expect((await lists()).find((l) => l.login === 'user4')?.last_error_at).toEqual(T0);
  });

  it('T13.18 hidden list re-read in incremental pass runs in full mode: stays hidden if lacunary, exits hidden with removals if clean', async () => {
    const users = fakeUsers(1);
    await audience(users, [own([1])], [{ login: 'user1', edges: edges(3) }]);
    await pass('new');
    // Flip user1 to hidden via 200 [] on full pass.
    clock.set(new Date(T0.getTime() + 30 * DAY));
    serve(users, [own([1])], [{ login: 'user1', edges: [] }]);
    await pass('full');
    expect((await lists())[0]).toMatchObject({ state: 'hidden', total_count: null });
    expect(await starCount('user1')).toBe(3);

    // Incremental pass with lacunary read (1 valid + 1 invalid): adds repo 4, keeps repo 1..3, stays hidden!
    clock.set(new Date(T0.getTime() + 60 * DAY));
    serve(users, [own([1])], [], 50, {
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          status: 200,
          body: [restItem(4, 200_000), { broken: true }],
        },
      ],
    });
    await pass('incremental');
    expect((await lists())[0]).toMatchObject({ state: 'hidden', total_count: null });
    expect(Object.keys(await starsOf('user1'))).toEqual(['org1/repo1', 'org2/repo2', 'org3/repo3', 'org4/repo4']);

    // Next incremental pass with clean non-empty read (only repo 4): exits hidden to complete WITH removals!
    clock.set(new Date(T0.getTime() + 90 * DAY));
    serve(users, [own([1])], [{ login: 'user1', edges: [{ repo: 4, at: 200_000 }] }]);
    await pass('incremental');
    expect((await lists())[0]).toMatchObject({ state: 'complete', total_count: 1 });
    expect(Object.keys(await starsOf('user1'))).toEqual(['org4/repo4']);
  });

  it('T13.18 installation token renews proactively 5 min before expires_at and retries once on HTTP 401', async () => {
    const users = fakeUsers(2);
    const read = [
      { login: 'user1', edges: edges(1) },
      { login: 'user2', edges: edges(1, { from: 10 }) },
    ];
    await audience(users, [own([1, 2])], read);

    // Token expires 10 minutes after T0; 1st request to user1 returns 401 once, then 200 on retry.
    const expiresAt = new Date(T0.getTime() + 10 * 60_000).toISOString();
    const base = starredScenario(users, [own([1, 2])], read, 50);
    fake.load({
      ...base,
      app: { ...base.app, token_expires_at: expiresAt },
      rest: [
        {
          method: 'GET',
          path: `/user/${idOf(1)}/starred`,
          status: 401,
          body: { message: 'Bad credentials' },
          times: 1,
        },
      ],
    });
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');

    // Hold user2's request after user1 completes, advance clock to 5 min before expiresAt so proactive renewal triggers.
    const holdU2 = fake.hold('GET', `/user/${idOf(2)}/starred`);
    // Wait: proactive renewal happens BEFORE calling user2, so advance clock right after user1's retry!
    const holdU1Retry = fake.hold('GET', `/user/${idOf(1)}/starred`);
    const running = starred.lot(lotJob(run.id, 0));
    await holdU1Retry.reached;
    // Release first attempt (401 -> renews token -> retries user1).
    holdU1Retry.release();
    // Advance clock past expiresAt - 5 min before user2 starts.
    await holdU2.reached;
    holdU2.release();
    await running;

    // At least 2 tokens minted (initial + 401 renewal); both users complete.
    expect(fake.tokens.length).toBeGreaterThanOrEqual(2);
    expect((await lists()).map((l) => l.state)).toEqual(['complete', 'complete']);

    // Proactive renewal test: clock crosses expiresAt - 5 min between user1 and user2.
    clock.set(new Date(T0.getTime() + 90 * DAY));
    const tFull = clock.now();
    const shortExpiry = new Date(tFull.getTime() + 10 * 60_000).toISOString();
    fake.load({
      ...base,
      app: { ...base.app, token_expires_at: shortExpiry },
    });
    await starred.plan(planJob('full'));
    const run2 = (await starredRuns()).at(-1);
    if (run2 === undefined) throw new Error('no pass');
    const holdFirst = fake.hold('GET', `/user/${idOf(1)}/starred`);
    const running2 = starred.lot(lotJob(run2.id, 0));
    await holdFirst.reached;
    // Move clock to T + 6 min (within 5 min of 10-min expiry) while user1 is in flight -> user2 triggers proactive renewal.
    clock.set(new Date(tFull.getTime() + 6 * 60_000));
    holdFirst.release();
    await running2;
    expect(fake.tokens).toHaveLength(2);
  });

  it('T13.18 a lot that reaches 3 h 30 stops between two pages or after a request (success or error), writes nothing for the interrupted person, and requeues without consuming an attempt', async () => {
    const users = fakeUsers(3);
    const read = [
      { login: 'user1', edges: edges(2, { from: 1 }) },
      { login: 'user2', edges: edges(220, { from: 10 }) },
      { login: 'user3', edges: edges(2, { from: 250 }) },
    ];
    await audience(users, [own([1, 2, 3])], read, 300);
    await starred.plan(planJob('new'));
    const [run] = await starredRuns();
    if (run === undefined) throw new Error('no pass');
    await sql.query(`DELETE FROM pgboss.job WHERE name <> 'sync.starred_lot'`);
    fake.requests.length = 0;

    // Hold user1 then user2 page 1; advance clock to 3 h 30 before releasing user2 page 1.
    const u1 = fake.hold('GET', `/user/${idOf(1)}/starred`);
    const running = starred.lot(lotJob(run.id, 0, 4));
    await u1.reached;
    const u2p1 = fake.hold('GET', `/user/${idOf(2)}/starred`);
    u1.release();
    await u2p1.reached;
    clock.set(new Date(T0.getTime() + starredRules.maxLotRunMs));
    u2p1.release();
    await running;

    expect((await lists()).map(({ login, state }) => [login, state])).toEqual([
      ['user1', 'complete'],
      ['user2', 'pending'],
      ['user3', 'pending'],
    ]);
    expect(await starCount('user2')).toBe(0);
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: false, failed: false }]);
    expect((await starredRuns())[0]).toMatchObject({ status: 'running', done: 0, cost: 2 });
    expect(await jobsOf('sync.starred_lot')).toMatchObject([
      { data: { run_id: run.id, lot: 0 }, singleton_key: `${run.id}:0` },
    ]);

    // Crossing 3 h 30 during a failing request on last attempt requeues without burning the attempt.
    await sql.query(`DELETE FROM pgboss.job WHERE name = 'sync.starred_lot'`);
    const t2 = new Date(T0.getTime() + 4 * HOUR);
    clock.set(t2);
    serve(users, [own([1, 2, 3])], read, 300, {
      rest: [{ method: 'GET', path: `/user/${idOf(2)}/starred`, status: 502, body: { message: 'err' }, times: 1 }],
    });
    const failHold = fake.hold('GET', `/user/${idOf(2)}/starred`);
    const runningFail = starred.lot(lotJob(run.id, 0, 4));
    await failHold.reached;
    clock.set(new Date(t2.getTime() + starredRules.maxLotRunMs));
    failHold.release();
    await runningFail;
    expect(await lotsOf(run.id)).toEqual([{ lot: 0, finished: false, failed: false }]);
    expect(await jobsOf('sync.starred_lot')).toHaveLength(1);

    // Next attempt resumes cleanly, skips user1, reads user2 (3 pages) and user3 (1 page), and closes complete.
    fake.requests.length = 0;
    await starred.lot(lotJob(run.id, 0));
    expect((await lists()).map(({ login, state }) => [login, state])).toEqual([
      ['user1', 'complete'],
      ['user2', 'complete'],
      ['user3', 'complete'],
    ]);
    expect(listRequests().map((req) => req.path)).toEqual([
      `/user/${idOf(2)}/starred`,
      `/user/${idOf(2)}/starred`,
      `/user/${idOf(2)}/starred`,
      `/user/${idOf(3)}/starred`,
    ]);
    expect((await starredRuns())[0]).toMatchObject({ status: 'complete', done: 1, cost: 6 });
  });
});
