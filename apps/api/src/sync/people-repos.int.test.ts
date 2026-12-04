import { createDb } from '@gitaudience/db';
import type { INestApplicationContext } from '@nestjs/common';
import { makePerson, makePersonInState, makeProject } from '@test/factories/index.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { logSink } from '@test/support/github.js';
import { makeJob, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import {
  type FakeOwnRepo,
  type FakeUser,
  fakeUser,
  followOwnRepos,
  stargazersScenario,
  starredAt,
} from '@test/support/stargazers.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { GithubBudget } from './budget.js';
import { PeopleReposJobs } from './people-repos.jobs.js';
import { SyncJobs } from './sync.jobs.js';

/** `people.repos` (fiche 12, model §3, #144, #148): the public repositories of the stargazers, read by GraphQL. */

const T0 = new Date('2026-11-21T10:00:00.000Z');
const DAY = 24 * 3_600_000;
const RESET_AT = '2099-11-21T11:00:00.000Z';

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let worker: INestApplicationContext;
let repos: PeopleReposJobs;
let sync: SyncJobs;
const clock = new TestClock(T0);
const logs = logSink();
const writer = () => createDb(db.pool('worker'));
const OWN: FakeOwnRepo = { fullName: 'acme/app', databaseId: 900_001, stargazers: [] };

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub();
  worker = await bootstrapWorker({
    source: workerSource(db, { GITHUB_API_URL: fake.url, LOG_LEVEL: 'debug' }),
    clock,
    logDestination: logs.destination,
  });
  repos = worker.get(PeopleReposJobs);
  sync = worker.get(SyncJobs);
  await stopLiveWork(worker);
});
afterAll(async () => {
  await worker.close();
  await fake.close();
  await db.drop();
});
let currentProjectId = 0;

beforeEach(async () => {
  await sql.query(
    `TRUNCATE github_apps, github_installations, projects, github_repos, alerts, people, excluded_people, sync_runs,
       sync_seen, instance_settings RESTART IDENTITY CASCADE`,
  );
  await sql.query('DELETE FROM pgboss.job');
  fake.reset();
  clock.set(T0);
  logs.lines.length = 0;
  worker.get(GithubBudget).forget();
  currentProjectId = 0;
});

const run = (projectId = currentProjectId) => repos.run(makeJob('people.repos', { project_id: projectId }));

/** A repository node of the GraphQL query `UserRepos` (#148), overridable field by field. */
function repoNode(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    description: `About ${name}`,
    homepageUrl: null,
    primaryLanguage: { name: 'Go' },
    stargazerCount: 0,
    pushedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    createdAt: '2020-01-01T00:00:00Z',
    isArchived: false,
    isFork: false,
    isPrivate: false,
    ...overrides,
  };
}

type Extra = NonNullable<Parameters<typeof stargazersScenario>[2]>;
type HeldRepos = NonNullable<Extra['userRepos']>[string];

/** The repositories GitHub holds for user `n` (its own id unless given). */
function held(n: number, list: Record<string, unknown>[], extra: Partial<HeldRepos> = {}): Record<string, HeldRepos> {
  return { [`user${n}`]: { databaseId: 100_000 + n, repos: list, ...extra } };
}

/** The fake GitHub knows `users`, the App is ready and installed (the sync tests' setting). */
async function serve(users: readonly FakeUser[], extra: Extra = {}) {
  fake.load(stargazersScenario(users, [OWN], extra));
  const [projectId = 0] = await followOwnRepos(writer(), fake, [OWN]);
  currentProjectId = projectId;
  return projectId;
}

/** A person of the audience whose login is the one of user `n` of the fake GitHub. */
async function person(n: number, overrides: Parameters<typeof makePerson>[1] = {}) {
  return makePerson(writer(), { projectId: currentProjectId, login: `user${n}`, githubId: 100_000 + n, ...overrides });
}

async function stored(login: string) {
  const { rows } = await sql.query<{ repos: Array<{ name: string }>; repos_read_at: Date | null }>(
    'SELECT repos, repos_read_at FROM people WHERE login = $1',
    [login],
  );
  return rows[0];
}

const names = async (login: string) => (await stored(login))?.repos.map((repo) => repo.name);

/** The logins whose repositories were asked (GraphQL `UserRepos`), in order. */
function asked(): string[] {
  return fake.requests.flatMap((request) =>
    request.operation === 'UserRepos' ? [String(request.variables?.login ?? '')] : [],
  );
}

/** The REST requests of a user's repositories: none since #148. */
const restRepos = () => fake.requests.filter((request) => /^\/users\/[^/]+\/repos$/.test(request.path));

describe('people.repos (fiche 12, #144, #148)', () => {
  it('T12.24 reads the never read first (calibration, pending, not suspect), then those read more than 30 days ago; writes repos (20 at most, no fork) and repos_read_at; user null (NOT_FOUND at user) → []; one GraphQL request per person, never REST', async () => {
    const users = [1, 2, 3, 4, 5, 6].map((n) => fakeUser(n));
    const many = [
      ...Array.from({ length: 24 }, (_, k) => repoNode(`repo${String(k).padStart(2, '0')}`, { stargazerCount: k })),
      repoNode('forked', { isFork: true, stargazerCount: 1000 }),
    ];
    await serve(users, { userRepos: { ...held(1, many), ...held(5, [repoNode('site')]) } });
    const calibrated = await person(1);
    await sql.query('UPDATE people SET calibration = true WHERE id = $1', [calibrated.id]);
    await person(2, { firstStarredAt: new Date(starredAt(2)) });
    await makePersonInState(writer(), 'done', { projectId: currentProjectId, login: 'user3', githubId: 100_003 });
    await person(4, { suspectAuto: true, firstStarredAt: new Date(starredAt(9)) });
    await person(5, { reposReadAt: new Date(T0.getTime() - 40 * DAY) });
    await person(6, { reposReadAt: new Date(T0.getTime() - 5 * DAY) });
    // user7 is not known by the fake GitHub: a deleted or renamed account.
    await person(7, { firstStarredAt: new Date(starredAt(1)) });
    await run();

    expect(asked()).toEqual(['user1', 'user2', 'user7', 'user4', 'user3', 'user5']);
    const first = fake.requests.find((request) => request.operation === 'UserRepos');
    expect(first?.variables).toEqual({ login: 'user1' });
    const kept = await names('user1');
    expect(kept).toHaveLength(20);
    expect(kept).not.toContain('forked');
    expect((await stored('user1'))?.repos_read_at).toEqual(T0);
    expect(await stored('user2')).toEqual({ repos: [], repos_read_at: T0 });
    expect(await names('user5')).toEqual(['site']);
    expect((await stored('user5'))?.repos[0]).toEqual({
      name: 'site',
      description: 'About site',
      homepage: null,
      language: 'Go',
      stars: 0,
      pushed_at: '2026-01-01T00:00:00.000Z',
      archived: false,
    });
    expect((await stored('user6'))?.repos_read_at).toEqual(new Date(T0.getTime() - 5 * DAY));
    expect(await stored('user7')).toEqual({ repos: [], repos_read_at: T0 });
    expect(restRepos()).toEqual([]);
    expect(fake.requests.filter((request) => request.path.startsWith('/users/'))).toEqual([]);
  });

  it('T12.24 is scoped by project: it neither reads nor writes the people of another project; runJobTwice gives the same state', async () => {
    const users = [1, 2].map((n) => fakeUser(n));
    await serve(users, { userRepos: held(1, [repoNode('mine')]) });
    await person(1);
    const other = await makeProject(writer(), {
      slug: 'other',
      repoFullName: 'other/app',
      repoGithubId: 900_777,
      repoOwnerGithubId: 999_777,
    });
    await makePerson(writer(), { projectId: other.id, login: 'user2', githubId: 100_002 });
    await runJobTwice((job) => repos.run(job), makeJob('people.repos', { project_id: currentProjectId }));
    expect(asked()).toEqual(['user1']);
    expect(await names('user1')).toEqual(['mine']);
    const { rows } = await sql.query<{ repos: unknown; repos_read_at: Date | null }>(
      'SELECT repos, repos_read_at FROM people WHERE project_id = $1',
      [other.id],
    );
    expect(rows).toEqual([{ repos: [], repos_read_at: null }]);
  });

  it('T12.25 stops without error on 403 and on 429 (the lot keeps what it read) and at the GraphQL reserve of its installation', async () => {
    const users = [1, 2, 3].map((n) => fakeUser(n));
    await serve(users, {
      userRepos: held(1, [repoNode('one')]),
      faults: [{ kind: 'fail_page', operation: 'UserRepos', page: 1, status: 403, times: 5, login: 'user2' }],
    });
    for (const n of [1, 2, 3]) await person(n, { firstStarredAt: new Date(starredAt(10 - n)) });
    await run();
    expect(asked()).toEqual(['user1', 'user2']);
    expect(await names('user1')).toEqual(['one']);
    expect((await stored('user2'))?.repos_read_at).toBeNull();
    expect((await stored('user3'))?.repos_read_at).toBeNull();

    // 429: the same stop.
    await sql.query(`UPDATE people SET repos_read_at = NULL, repos = '[]'`);
    fake.reset();
    fake.load(
      stargazersScenario(users, [OWN], {
        faults: [{ kind: 'fail_page', operation: 'UserRepos', page: 1, status: 429, times: 5, login: 'user1' }],
      }),
    );
    await run();
    expect(asked()).toEqual(['user1']);
    expect((await stored('user1'))?.repos_read_at).toBeNull();

    // The reserve (500 + ownRepoReserve, 0 for a repository without stars): 502 GraphQL points left, two requests
    // bring it to 500, the job stops there; the REST quota is never read.
    worker.get(GithubBudget).forget();
    fake.reset();
    fake.load(
      stargazersScenario(users, [OWN], { rateLimit: { limit: 5000, remaining: 502, resetAt: RESET_AT, cost: 1 } }),
    );
    await run();
    expect(asked()).toEqual(['user1', 'user2']);
    expect((await stored('user3'))?.repos_read_at).toBeNull();
    expect(worker.get(GithubBudget).currentGraphql(7001, T0)?.remaining).toBe(500);
    expect(worker.get(GithubBudget).currentRest(7001, T0)).toBeNull();

    // The cached budget stops the next run before any request.
    fake.requests.length = 0;
    await run();
    expect(asked()).toEqual([]);
  });

  it('T12.25 a 401 asks a new token once and reads the person again; a second 401 stops', async () => {
    const users = [1, 2].map((n) => fakeUser(n));
    await serve(users, {
      userRepos: held(1, [repoNode('again')]),
      faults: [
        { kind: 'fail_page', operation: 'UserRepos', page: 1, status: 401, times: 1, login: 'user1' },
        { kind: 'fail_page', operation: 'UserRepos', page: 1, status: 401, times: 5, login: 'user2' },
      ],
    });
    await person(1, { firstStarredAt: new Date(starredAt(9)) });
    await person(2, { firstStarredAt: new Date(starredAt(1)) });
    await run();
    expect(asked()).toEqual(['user1', 'user1', 'user2']);
    expect(await names('user1')).toEqual(['again']);
    expect((await stored('user2'))?.repos_read_at).toBeNull();
  });

  it('T12.25 stops after 5 consecutive server errors or unreadable answers, each one skipped and left unread; without a usable installation, nothing is read', async () => {
    const users = [1, 2, 3, 4, 5, 6].map((n) => fakeUser(n));
    await serve(users, {
      faults: users.map((user, index) =>
        index % 2 === 0
          ? { kind: 'fail_page' as const, operation: 'UserRepos', page: 1, status: 502, times: 5, login: user.login }
          : {
              kind: 'raw_page' as const,
              operation: 'UserRepos',
              page: 1,
              status: 200,
              body: '<html>oops</html>',
              times: 5,
              login: user.login,
            },
      ),
    });
    for (const user of users) await person(Number(user.login.slice(4)));
    await run();
    expect(asked()).toHaveLength(5);
    const { rows } = await sql.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM people WHERE repos_read_at IS NOT NULL',
    );
    expect(rows[0]?.n).toBe(0);

    // A JSON answer without `data` is unreadable too.
    fake.reset();
    fake.load(
      stargazersScenario(users, [OWN], {
        faults: [
          {
            kind: 'raw_page',
            operation: 'UserRepos',
            page: 1,
            status: 200,
            body: '{"message":"not an answer"}',
            contentType: 'application/json',
            login: 'user1',
          },
        ],
      }),
    );
    await sql.query(`DELETE FROM people WHERE login <> 'user1'`);
    await run();
    expect(asked()).toEqual(['user1']);
    expect((await stored('user1'))?.repos_read_at).toBeNull();

    fake.reset();
    await sql.query('TRUNCATE github_installations');
    await run();
    expect(asked()).toEqual([]);
  });

  it('T12.25 T12.27 another account behind the login (user.databaseId: login taken again) writes nothing for the person, left unread, even without any repository, and the job goes on', async () => {
    const users = [1, 2, 3].map((n) => fakeUser(n));
    await serve(users, {
      userRepos: {
        ...held(1, [repoNode('theirs')], { databaseId: 555_555 }),
        ...held(2, [repoNode('mine')]),
        // R2: the new owner has no public repository that is not a fork.
        ...held(3, [repoNode('forked', { isFork: true })], { databaseId: 555_556 }),
      },
    });
    await person(1, { firstStarredAt: new Date(starredAt(9)) });
    await person(2, { firstStarredAt: new Date(starredAt(5)) });
    await person(3, { firstStarredAt: new Date(starredAt(1)) });
    await run();
    expect(asked()).toEqual(['user1', 'user2', 'user3']);
    expect(await stored('user1')).toEqual({ repos: [], repos_read_at: null });
    expect(await names('user2')).toEqual(['mine']);
    expect(await stored('user3')).toEqual({ repos: [], repos_read_at: null });
  });

  it('T12.25 a person excluded while its repositories are read is not created again', async () => {
    const users = [1, 2].map((n) => fakeUser(n));
    await serve(users, { userRepos: { ...held(1, [repoNode('gone')]), ...held(2, [repoNode('kept')]) } });
    const gone = await person(1, { firstStarredAt: new Date(starredAt(9)) });
    await person(2, { firstStarredAt: new Date(starredAt(1)) });
    const hold = fake.hold('POST', '/graphql');
    const running = run();
    await hold.reached;
    await sql.query('INSERT INTO excluded_people (project_id, github_id, excluded_at) VALUES ($1, $2, $3)', [
      currentProjectId,
      gone.githubId,
      T0,
    ]);
    await sql.query('DELETE FROM people WHERE id = $1', [gone.id]);
    hold.release();
    await running;
    const { rows } = await sql.query<{ login: string }>('SELECT login FROM people ORDER BY login');
    expect(rows.map((row) => row.login)).toEqual(['user2']);
    expect(await names('user2')).toEqual(['kept']);
  });

  it('T12.25 stops after 50 minutes (injected clock), and without error when the project is deleted during the run', async () => {
    const users = [1, 2].map((n) => fakeUser(n));
    await serve(users, { userRepos: { ...held(1, [repoNode('one')]), ...held(2, [repoNode('two')]) } });
    await person(1, { firstStarredAt: new Date(starredAt(9)) });
    await person(2, { firstStarredAt: new Date(starredAt(1)) });
    const hold = fake.hold('POST', '/graphql');
    const running = run();
    await hold.reached;
    clock.set(new Date(T0.getTime() + 50 * 60_000));
    hold.release();
    await running;
    expect(asked()).toEqual(['user1']);
    expect(await names('user1')).toEqual(['one']);
    expect((await stored('user2'))?.repos_read_at).toBeNull();

    // The project deleted while a person is read: the job ends without error, nothing is written.
    clock.set(T0);
    fake.requests.length = 0;
    const projectId = currentProjectId;
    const held2 = fake.hold('POST', '/graphql');
    const running2 = run(projectId);
    await held2.reached;
    await sql.query('DELETE FROM projects WHERE id = $1', [projectId]);
    held2.release();
    await expect(running2).resolves.toBeUndefined();
    expect((await sql.query('SELECT count(*)::int AS n FROM people')).rows).toEqual([{ n: 0 }]);
  });

  it('T12.25 a change of login read by the sync empties repos and clears repos_read_at; the close of an own_repo pass sends people.repos', async () => {
    const renamed = fakeUser(1, { login: 'user1-renamed' });
    const repo: FakeOwnRepo = { ...OWN, stargazers: [1] };
    fake.load(stargazersScenario([renamed], [repo]));
    const [projectId = 0] = await followOwnRepos(writer(), fake, [repo]);
    currentProjectId = projectId;
    await person(1, {
      repos: [
        {
          name: 'old-repo',
          description: 'About old-repo',
          homepage: null,
          language: 'Go',
          stars: 0,
          pushed_at: '2026-01-01T00:00:00.000Z',
          archived: false,
        },
      ],
      reposReadAt: new Date(T0.getTime() - DAY),
    });
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: projectId }));
    expect(await stored('user1-renamed')).toEqual({ repos: [], repos_read_at: null });
    const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null }>(
      `SELECT data, singleton_key FROM pgboss.job WHERE name = 'people.repos'`,
    );
    expect(rows).toEqual([{ data: { project_id: projectId }, singleton_key: `people.repos:${projectId}` }]);
  });

  it('T03.14 people.repos {} fan-out enqueues only projects whose owner has a ready App', async () => {
    const activeId = await serve([]);
    await makeProject(writer(), {
      slug: 'disconnected',
      repoFullName: 'other/disconnected',
      repoGithubId: 900_999,
      repoOwnerGithubId: 999_999,
    });
    await repos.run(makeJob('people.repos', {}));
    const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null }>(
      `SELECT data, singleton_key FROM pgboss.job WHERE name = 'people.repos' ORDER BY created_on`,
    );
    expect(rows).toEqual([{ data: { project_id: activeId }, singleton_key: `people.repos:${activeId}` }]);
  });
});

describe('people.repos reads the owned, public, non-fork repositories by GraphQL (fiche 12, #148)', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * DAY).toISOString();

  it('T12.27 the query asks isFork: false, ownerAffiliations: [OWNER] and privacy: PUBLIC, the most starred and the most recently pushed, and the repository named like the login; an account with 1 300 forks and 10 own repositories gets the 10', async () => {
    const users = [fakeUser(1)];
    const forks = Array.from({ length: 1300 }, (_, k) =>
      repoNode(`fork${k}`, { isFork: true, stargazerCount: 500 + k, pushedAt: day(200) }),
    );
    const own = Array.from({ length: 10 }, (_, k) => repoNode(`own${k}`, { stargazerCount: k, pushedAt: day(k) }));
    await serve(users, { userRepos: held(1, [...forks, ...own]) });
    await person(1);
    await run();
    const request = fake.requests.find((candidate) => candidate.operation === 'UserRepos');
    const document = (request?.document ?? '').replace(/\s+/g, ' ');
    expect(document).toContain(
      'starred: repositories(first: 10, isFork: false, ownerAffiliations: [OWNER], privacy: PUBLIC, orderBy: {field: STARGAZERS, direction: DESC})',
    );
    expect(document).toContain(
      'recent: repositories(first: 20, isFork: false, ownerAffiliations: [OWNER], privacy: PUBLIC, orderBy: {field: PUSHED_AT, direction: DESC})',
    );
    expect(document).toContain('named: repository(name: $login, followRenames: false)');
    expect(document).toContain('rateLimit { limit cost remaining resetAt }');
    expect(asked()).toEqual(['user1']);
    expect([...((await names('user1')) ?? [])].sort()).toEqual(own.map((repo) => String(repo.name)).sort());
    expect(restRepos()).toEqual([]);
  });

  it('T12.26 T12.27 an account with 40 own repositories: the 10 most starred, then the 10 most recently pushed; the one named like the login kept beyond the 30 read, from named', async () => {
    const users = [fakeUser(1)];
    const many = Array.from({ length: 40 }, (_, k) =>
      repoNode(`r${String(k).padStart(2, '0')}`, { stargazerCount: 1000 + k, pushedAt: day(k) }),
    );
    // The profile repository, written in another case: no star, pushed long ago (neither starred nor recent).
    await serve(users, { userRepos: held(1, [...many, repoNode('User1', { pushedAt: day(-500) })]) });
    await person(1);
    await run();
    const kept = (await names('user1')) ?? [];
    expect(kept).toHaveLength(20);
    expect(kept.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, k) => `r${39 - k}`));
    expect(kept.slice(10, 19)).toEqual(Array.from({ length: 9 }, (_, k) => `r${29 - k}`));
    expect(kept.at(-1)).toBe('User1');
  });

  it('T12.27 a node private or fork answered despite the filters is left out, nodes null and null elements are ignored', async () => {
    const users = [1, 2].map((n) => fakeUser(n));
    await serve(users, {
      userRepos: {
        ...held(1, [repoNode('user1', { isPrivate: true })], {
          nodes: {
            starred: [
              repoNode('secret', { isPrivate: true }),
              null,
              repoNode('copy', { isFork: true }),
              repoNode('ok'),
            ],
            recent: null,
          },
        }),
        ...held(2, [], { nodes: { starred: null, recent: [null] } }),
      },
    });
    await person(1, { firstStarredAt: new Date(starredAt(9)) });
    await person(2, { firstStarredAt: new Date(starredAt(1)) });
    await run();
    expect(await names('user1')).toEqual(['ok']);
    expect(await stored('user2')).toEqual({ repos: [], repos_read_at: T0 });
  });

  it('T12.27 user null with NOT_FOUND at user → []; user null with FORBIDDEN → an error, left unread; NOT_FOUND at user.named → named ignored, the rest written; another error with data → an error', async () => {
    const users = [1, 2, 3, 4, 5].map((n) => fakeUser(n));
    await serve(users, {
      userRepos: {
        ...held(1, [repoNode('one')]),
        ...held(2, [repoNode('two')]),
        // No repository named like the login: GitHub may say it by NOT_FOUND at user.named.
        ...held(3, [repoNode('three')]),
        ...held(4, [repoNode('four')]),
        ...held(5, [repoNode('five')]),
      },
      faults: [
        { kind: 'not_found', operation: 'UserRepos', login: 'user1' },
        { kind: 'null_user', operation: 'UserRepos', login: 'user2', error_type: 'FORBIDDEN' },
        { kind: 'graphql_error', operation: 'UserRepos', login: 'user3', type: 'NOT_FOUND', path: ['user', 'named'] },
        {
          kind: 'graphql_error',
          operation: 'UserRepos',
          login: 'user4',
          type: 'INTERNAL',
          path: ['user', 'recent'],
          nullify: false,
        },
      ],
    });
    for (const n of [1, 2, 3, 4, 5]) await person(n, { firstStarredAt: new Date(starredAt(10 - n)) });
    await run();
    expect(asked()).toEqual(['user1', 'user2', 'user3', 'user4', 'user5']);
    expect(await stored('user1')).toEqual({ repos: [], repos_read_at: T0 });
    expect(await stored('user2')).toEqual({ repos: [], repos_read_at: null });
    expect(await names('user3')).toEqual(['three']);
    expect(await stored('user4')).toEqual({ repos: [], repos_read_at: null });
    expect(await names('user5')).toEqual(['five']);
  });

  it('T12.25 T12.27 RATE_LIMITED without data.rateLimit stops without error and marks the GraphQL budget of the installation spent until now + 1 h: another project of the same installation reads nothing', async () => {
    const users = [1, 2].map((n) => fakeUser(n));
    const second: FakeOwnRepo = { fullName: 'acme/other', databaseId: 900_002, stargazers: [] };
    fake.load(
      stargazersScenario(users, [OWN, second], {
        userRepos: { ...held(1, [repoNode('one')]), ...held(2, [repoNode('two')]) },
        rateLimitByInstallation: { '7001': { limit: 5000, remaining: 0, resetAt: RESET_AT, cost: 1 } },
      }),
    );
    const [first = 0, other = 0] = await followOwnRepos(writer(), fake, [OWN, second]);
    await makePerson(writer(), { projectId: first, login: 'user1', githubId: 100_001 });
    await makePerson(writer(), { projectId: other, login: 'user2', githubId: 100_002 });
    await expect(run(first)).resolves.toBeUndefined();
    expect(asked()).toEqual(['user1']);
    expect((await stored('user1'))?.repos_read_at).toBeNull();
    const spent = worker.get(GithubBudget).currentGraphql(7001, T0);
    expect(spent).toMatchObject({ remaining: 0, resetAt: new Date(T0.getTime() + 3_600_000) });
    await run(other);
    expect(asked()).toEqual(['user1']);
    // An hour later the mark is gone: the job asks GitHub again.
    clock.set(new Date(T0.getTime() + 3_600_000));
    await run(other);
    expect(asked()).toEqual(['user1', 'user2']);
  });
});
