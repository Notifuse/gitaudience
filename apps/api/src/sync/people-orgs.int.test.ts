import { createDb } from '@gitaudience/db';
import type { INestApplicationContext } from '@nestjs/common';
import { makePerson, makePersonInState, makeProject } from '@test/factories/index.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { logSink } from '@test/support/github.js';
import { makeJob, stopLiveWork } from '@test/support/jobs.js';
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
import { PeopleOrgsJobs } from './people-orgs.jobs.js';
import { SyncJobs } from './sync.jobs.js';

/** `people.orgs` (fiche 12, model §3, #101): the public organisations of the stargazers, read by REST. */

const T0 = new Date('2026-11-21T10:00:00.000Z');
const DAY = 24 * 3_600_000;

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let worker: INestApplicationContext;
let orgs: PeopleOrgsJobs;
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
  orgs = worker.get(PeopleOrgsJobs);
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

const run = (projectId = currentProjectId) => orgs.run(makeJob('people.orgs', { project_id: projectId }));

/** The fake GitHub knows `users`, the App is ready and installed (the sync tests' setting). */
async function serve(users: readonly FakeUser[], extra: Parameters<typeof stargazersScenario>[2] = {}) {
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
  const { rows } = await sql.query<{ orgs: string[]; orgs_read_at: Date | null }>(
    'SELECT orgs, orgs_read_at FROM people WHERE login = $1',
    [login],
  );
  return rows[0];
}

/** The logins whose organisations were asked, in order. */
function asked(): string[] {
  return fake.requests.flatMap((request) => {
    const match = request.path.match(/^\/users\/([^/]+)\/orgs$/);
    return match?.[1] === undefined ? [] : [decodeURIComponent(match[1])];
  });
}

describe('people.orgs (fiche 12, #101)', () => {
  it('T12.19 reads the never read first (calibration, pending, not suspect), then those read more than 30 days ago; writes orgs and orgs_read_at; 404 → empty; never GraphQL', async () => {
    const users = [1, 2, 3, 4, 5, 6].map((n) =>
      fakeUser(n, { organizations: Array.from({ length: n === 1 ? 10 : 2 }, (_, k) => `org${n}-${k}`) }),
    );
    await serve(users);
    const calibrated = await person(1);
    await sql.query('UPDATE people SET calibration = true WHERE id = $1', [calibrated.id]);
    await person(2, { firstStarredAt: new Date(starredAt(2)) });
    await makePersonInState(writer(), 'done', { projectId: currentProjectId, login: 'user3', githubId: 100_003 });
    await person(4, { suspectAuto: true, firstStarredAt: new Date(starredAt(9)) });
    await person(5, { orgsReadAt: new Date(T0.getTime() - 40 * DAY) });
    await person(6, { orgsReadAt: new Date(T0.getTime() - 5 * DAY) });
    // user7 is not known by the fake GitHub: a deleted or renamed account.
    await person(7, { firstStarredAt: new Date(starredAt(1)) });
    await run();

    expect(asked()).toEqual(['user1', 'user2', 'user7', 'user4', 'user3', 'user5']);
    expect(await stored('user1')).toEqual({ orgs: users[0]?.organizations.slice(0, 10), orgs_read_at: T0 });
    expect(await stored('user5')).toEqual({ orgs: ['org5-0', 'org5-1'], orgs_read_at: T0 });
    expect((await stored('user6'))?.orgs_read_at).toEqual(new Date(T0.getTime() - 5 * DAY));
    expect(await stored('user7')).toEqual({ orgs: [], orgs_read_at: T0 });
    expect(fake.requests.some((request) => request.path === '/graphql')).toBe(false);
  });

  it('T12.20 stops without error on 403 (the lot keeps what it read) and at the REST reserve', async () => {
    const users = [1, 2, 3].map((n) => fakeUser(n, { organizations: [`org${n}`] }));
    await serve(users, {
      rest: [{ method: 'GET', path: '/users/user2/orgs', status: 403, body: { message: 'limit' } }],
    });
    for (const n of [1, 2, 3]) await person(n, { firstStarredAt: new Date(starredAt(10 - n)) });
    await run();
    expect(asked()).toEqual(['user1', 'user2']);
    expect(await stored('user1')).toEqual({ orgs: ['org1'], orgs_read_at: T0 });
    expect((await stored('user2'))?.orgs_read_at).toBeNull();
    expect((await stored('user3'))?.orgs_read_at).toBeNull();

    // The reserve: 502 left, two requests bring it to 500, the job stops there.
    await sql.query('UPDATE people SET orgs_read_at = NULL, orgs = $1', ['{}']);
    worker.get(GithubBudget).forget();
    fake.reset();
    fake.load(stargazersScenario(users, [OWN], { restRemaining: 502 }));
    await run();
    expect(asked()).toEqual(['user1', 'user2']);
    expect((await stored('user3'))?.orgs_read_at).toBeNull();
  });

  it('T12.20 stops after 5 consecutive server errors, each one skipped and left unread; without a usable installation, nothing is read', async () => {
    const users = [1, 2, 3, 4, 5, 6].map((n) => fakeUser(n));
    await serve(users, {
      rest: users.map((user) => ({ method: 'GET' as const, path: `/users/${user.login}/orgs`, status: 502, body: {} })),
    });
    for (const user of users) await person(Number(user.login.slice(4)));
    await run();
    expect(asked()).toHaveLength(5);
    const { rows } = await sql.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM people WHERE orgs_read_at IS NOT NULL',
    );
    expect(rows[0]?.n).toBe(0);

    fake.reset();
    await sql.query('TRUNCATE github_installations');
    await run();
    expect(asked()).toEqual([]);
  });

  it('T12.20 a person excluded while its organisations are read is not created again', async () => {
    const users = [1, 2].map((n) => fakeUser(n, { organizations: [`org${n}`] }));
    await serve(users);
    const gone = await person(1, { firstStarredAt: new Date(starredAt(9)) });
    await person(2, { firstStarredAt: new Date(starredAt(1)) });
    const held = fake.hold('GET', '/users/user1/orgs');
    const running = run();
    await held.reached;
    await sql.query('INSERT INTO excluded_people (project_id, github_id, excluded_at) VALUES ($1, $2, $3)', [
      currentProjectId,
      gone.githubId,
      T0,
    ]);
    await sql.query('DELETE FROM people WHERE id = $1', [gone.id]);
    held.release();
    await running;
    const { rows } = await sql.query<{ login: string }>('SELECT login FROM people ORDER BY login');
    expect(rows.map((row) => row.login)).toEqual(['user2']);
    expect(await stored('user2')).toEqual({ orgs: ['org2'], orgs_read_at: T0 });
  });

  it('T12.21 a change of login read by the sync clears orgs_read_at; the close of an own_repo pass sends people.orgs', async () => {
    const renamed = fakeUser(1, { login: 'user1-renamed' });
    const repo: FakeOwnRepo = { ...OWN, stargazers: [1] };
    fake.load(stargazersScenario([renamed], [repo]));
    const [repoId = 0] = await followOwnRepos(writer(), fake, [repo]);
    currentProjectId = repoId;
    await person(1, { orgs: ['old-org'], orgsReadAt: new Date(T0.getTime() - DAY) });
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: repoId }));
    const after = await stored('user1-renamed');
    expect(after?.orgs_read_at).toBeNull();
    expect(after?.orgs).toEqual(['old-org']);
    const { rows } = await sql.query<{ data: Record<string, unknown> }>(
      `SELECT data FROM pgboss.job WHERE name = 'people.orgs'`,
    );
    expect(rows).toEqual([{ data: { project_id: repoId } }]);
  });

  it('T03.14 people.orgs {} fan-out enqueues only projects whose owner has a ready App', async () => {
    const activeId = await serve([]);
    await makeProject(writer(), {
      slug: 'disconnected',
      repoFullName: 'other/disconnected',
      repoGithubId: 900_999,
      repoOwnerGithubId: 999_999,
    });
    await orgs.run(makeJob('people.orgs', {}));
    const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null }>(
      `SELECT data, singleton_key FROM pgboss.job WHERE name = 'people.orgs' ORDER BY created_on`,
    );
    expect(rows).toEqual([{ data: { project_id: activeId }, singleton_key: `people.orgs:${activeId}` }]);
  });
});
