import { createDb } from '@gitaudience/db';
import type { INestApplicationContext } from '@nestjs/common';
import { makeEnrichment, makeProject } from '@test/factories/index.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { logIn, startTestApi, TEST_ROOT_EMAIL, TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { logSink } from '@test/support/github.js';
import { makeJob, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import {
  type FakeOwnRepo,
  type FakeUser,
  fakeUser,
  fakeUsers,
  followOwnRepos,
  stargazersScenario,
  starredAt,
} from '@test/support/stargazers.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { EnrichmentJobs } from '../enrichment/enrichment.jobs.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { GithubJobs } from '../github/github.jobs.js';
import { GithubBudget } from './budget.js';
import { SyncJobs } from './sync.jobs.js';

const T0 = new Date('2026-11-18T03:00:00.000Z');
const DAY = 24 * 3_600_000;

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let worker: INestApplicationContext;
let jobs: SyncJobs;
let github: GithubJobs;
const clock = new TestClock(T0);
const logs = logSink();
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub();
  worker = await bootstrapWorker({
    source: workerSource(db, { GITHUB_API_URL: fake.url, LOG_LEVEL: 'debug' }),
    clock,
    logDestination: logs.destination,
  });
  jobs = worker.get(SyncJobs);
  github = worker.get(GithubJobs);
  // The plans of starred lists the closes send stay in pgboss.job (T12.12): no lists read behind the tests (fiche 13).
  await stopLiveWork(worker);
});
afterAll(async () => {
  await worker.close();
  await fake.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    `TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, alerts, people, excluded_people, sync_runs,
       sync_seen, instance_settings RESTART IDENTITY CASCADE`,
  );
  await sql.query('DELETE FROM pgboss.job');
  fake.reset();
  clock.set(T0);
  logs.lines.length = 0;
  worker.get(GithubBudget).forget();
});

const own = (stargazers: FakeOwnRepo['stargazers'], extra: Partial<FakeOwnRepo> = {}): FakeOwnRepo => ({
  fullName: 'acme/app',
  databaseId: 900_001,
  stargazers,
  ...extra,
});

/** Loads the fake GitHub with these users and repositories. */
function serve(
  users: readonly FakeUser[],
  repos: readonly FakeOwnRepo[],
  extra: Parameters<typeof stargazersScenario>[2] = {},
) {
  fake.load(stargazersScenario(users, repos, extra));
}

const ownRepoJob = (projectId: number, retryCount = 0) =>
  makeJob('sync.own_repo', { project_id: projectId }, { retryCount });

async function sync(repoId: number): Promise<void> {
  await jobs.ownRepo(ownRepoJob(repoId));
}

async function people() {
  const { rows } = await sql.query<{
    id: number;
    login: string;
    github_id: string;
    in_audience: boolean;
    suspect_auto: boolean;
    enrich_state: string;
    pending_reason: string | null;
    queue_at: Date;
    first_starred_at: Date;
    orgs: string[];
    orgs_read_at: Date | null;
    repos: Array<{ name: string }>;
    repos_read_at: Date | null;
    company: string | null;
    profile_updated_at: Date | null;
    followers: number;
  }>('SELECT * FROM people ORDER BY github_id');
  return rows;
}

async function activeStars(projectId?: number) {
  const { rows } = await sql.query<{ login: string; starred_at: Date }>(
    `SELECT p.login, s.starred_at FROM stars s JOIN people p ON p.id = s.person_id
     WHERE s.removed_at IS NULL ${projectId === undefined ? '' : 'AND s.project_id = $1'} ORDER BY p.login`,
    projectId === undefined ? [] : [projectId],
  );
  return rows;
}

async function starRows() {
  const { rows } = await sql.query<{ id: string; login: string; starred_at: Date; removed_at: Date | null }>(
    'SELECT s.id, p.login, s.starred_at, s.removed_at FROM stars s JOIN people p ON p.id = s.person_id ORDER BY s.id',
  );
  return rows;
}

async function runs(projectId: number) {
  const { rows } = await sql.query<{ id: number; status: string; detail: Record<string, unknown> }>(
    `SELECT id, status, detail FROM sync_runs WHERE kind = 'own_repo' AND project_id = $1 ORDER BY id`,
    [projectId],
  );
  return rows;
}

async function openAlerts() {
  const { rows } = await sql.query<{ kind: string; key: string }>(
    'SELECT kind, key FROM alerts WHERE resolved_at IS NULL ORDER BY id',
  );
  return rows;
}

async function allAlerts(kind: string) {
  const { rows } = await sql.query('SELECT id FROM alerts WHERE kind = $1', [kind]);
  return rows;
}

async function jobsOf(name: string) {
  const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null }>(
    'SELECT data, singleton_key FROM pgboss.job WHERE name = $1 ORDER BY created_on',
    [name],
  );
  return rows;
}

/**
 * Runs `start` and holds its GraphQL request number `page` until `during`
 * is done (the pages before pass at once): a change of the database between
 * two lots, without a fixed delay.
 */
async function pausedAtPage(page: number, start: () => Promise<void>, during: () => Promise<void>): Promise<void> {
  let job: Promise<void> | undefined;
  for (let current = 1; current <= page; current += 1) {
    const held = fake.hold('POST', '/graphql');
    if (job === undefined) job = start();
    await held.reached;
    if (current === page) await during();
    held.release();
  }
  await job;
}

const stargazerRequests = () => fake.requests.filter((request) => request.operation === 'Stargazers');

describe('sync.own_repo: complete list (fiche 12)', () => {
  it('T12.1 a complete list adds people and stars, then removes the stars gone and adds a re-star as a new row', async () => {
    const users = fakeUsers(4);
    serve(users, [own([1, 2, 3])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await sync(repoId);

    expect((await people()).map((person) => person.login)).toEqual(['user1', 'user2', 'user3']);
    expect((await activeStars(repoId)).map((star) => star.login)).toEqual(['user1', 'user2', 'user3']);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['complete']);

    // Next day: user2 unstarred, user4 starred.
    serve(users, [own([1, 3, 4])]);
    clock.set(new Date(T0.getTime() + DAY));
    await sync(repoId);
    expect((await activeStars(repoId)).map((star) => star.login)).toEqual(['user1', 'user3', 'user4']);
    const user2 = (await people()).find((person) => person.login === 'user2');
    expect(user2?.in_audience).toBe(false);
    const facts = await sql.query('SELECT in_audience FROM person_facts WHERE person_id = $1', [user2?.id]);
    expect(facts.rows).toEqual([{ in_audience: false }]);

    // user2 stars again, later: a new row, the removed one stays.
    serve(users, [own([1, 3, 4, { n: 2, at: '2026-11-18T12:00:00.000Z' }])]);
    clock.set(new Date(T0.getTime() + 2 * DAY));
    await sync(repoId);
    const user2Stars = (await starRows()).filter((star) => star.login === 'user2');
    expect(user2Stars.map((star) => star.removed_at === null)).toEqual([false, true]);
    expect((await people()).find((person) => person.login === 'user2')?.in_audience).toBe(true);
  });

  it('T12.1 a repository that grows 10 % between two passes and loses one star ends complete and removes that star; the lookup of the close updates stargazer_count_api and sends no sync.own_repo back', async () => {
    const users = fakeUsers(120);
    const first = users.slice(0, 100).map((_, index) => index + 1);
    serve(users, [own(first)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(first)]);
    await sync(repoId);
    // The column still says 100: the close compares to the totalCount of the same request (110).
    const next = [...first.slice(1), ...users.slice(100, 111).map((_, index) => index + 101)];
    serve(users, [own(next)]);
    clock.set(new Date(T0.getTime() + DAY));
    await sync(repoId);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['complete', 'complete']);
    expect((await runs(repoId)).at(-1)?.detail).toMatchObject({ read: 110, expected: 110 });
    expect((await activeStars(repoId)).map((star) => star.login)).not.toContain('user1');
    expect((await activeStars(repoId)).length).toBe(110);
    // The lookup sent by the close, run here as the worker would: the public count, and no sync sent back.
    expect((await jobsOf('github.repo_lookup')).map((job) => job.data)).toEqual([
      { kind: 'project', project_id: repoId },
      { kind: 'project', project_id: repoId },
    ]);
    await sql.query('DELETE FROM pgboss.job');
    await github.repoLookup(makeJob('github.repo_lookup', { kind: 'project', project_id: repoId }));
    const { rows } = await sql.query('SELECT stargazer_count_api FROM projects WHERE id = $1', [repoId]);
    expect(rows).toEqual([{ stargazer_count_api: 110 }]);
    expect(await jobsOf('sync.own_repo')).toEqual([]);
  });

  it('T12.2 a re-star at the same starred_at as the removed row reopens it: no duplicate', async () => {
    const users = fakeUsers(2);
    serve(users, [own([1, 2])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2])]);
    await sync(repoId);
    serve(users, [own([1])]);
    await sync(repoId);
    serve(users, [own([1, 2])]);
    await sync(repoId);
    const user2Stars = (await starRows()).filter((star) => star.login === 'user2');
    expect(user2Stars).toHaveLength(1);
    expect(user2Stars[0]?.removed_at).toBeNull();
    expect(user2Stars[0]?.starred_at.toISOString()).toBe(starredAt(2));
  });

  it('T12.13 a person created by the sync: pending, new, queue_at = first_starred_at, orgs and repos empty and unread (#101, #144), person_facts; a later rewrite without E10 keeps queue_at, orgs and repos', async () => {
    const users = [
      fakeUser(1, { organizations: ['acme-org', 'other-org'], followers: 0, publicRepos: 0 }),
      fakeUser(2),
    ];
    serve(users, [own([1, 2])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2])]);
    await sync(repoId);
    const [first, second] = await people();
    // The GraphQL request does not ask the organisations, which GitHub refuses to an App (#101): people.orgs reads them.
    expect(first).toMatchObject({ enrich_state: 'pending', pending_reason: 'new', orgs: [], orgs_read_at: null });
    // Nor the repositories (#144): people.repos reads them.
    expect(first).toMatchObject({ repos: [], repos_read_at: null });
    expect(first?.queue_at.toISOString()).toBe(starredAt(1));
    expect(first?.first_starred_at.toISOString()).toBe(starredAt(1));
    expect(second?.orgs).toEqual([]);
    const facts = await sql.query('SELECT person_id FROM person_facts ORDER BY person_id');
    expect(facts.rows).toHaveLength(2);
    const reads = await sql.query('SELECT state FROM starred_reads ORDER BY person_id');
    expect(reads.rows).toEqual([{ state: 'pending' }, { state: 'pending' }]);

    // followers 0 → 1: the row is rewritten, no E10, queue_at unchanged.
    serve([fakeUser(1, { organizations: ['acme-org'], followers: 1, publicRepos: 0 }), fakeUser(2)], [own([1, 2])]);
    clock.set(new Date(T0.getTime() + DAY));
    await sync(repoId);
    await sql.query(
      `UPDATE people SET orgs = '{acme-org}', orgs_read_at = $1, repos = $2, repos_read_at = $1 WHERE login = 'user1'`,
      [T0, JSON.stringify([{ name: 'mailer' }])],
    );
    serve([fakeUser(1, { organizations: ['acme-org'], followers: 1, publicRepos: 0 }), fakeUser(2)], [own([1, 2])]);
    clock.set(new Date(T0.getTime() + 2 * DAY));
    await sync(repoId);
    const [after] = await people();
    expect(after?.followers).toBe(1);
    // The organisations and the repositories read by REST stay, the login being the same.
    expect(after).toMatchObject({
      orgs: ['acme-org'],
      orgs_read_at: T0,
      repos: [{ name: 'mailer' }],
      repos_read_at: T0,
    });
    expect(after?.queue_at.toISOString()).toBe(starredAt(1));
    expect(after?.profile_updated_at).toBeNull();
  });

  it('T12.6 profile changes: company → E10 with [company]; bio and email → [bio, email]; followers 12 → 13 alone → no write; followers 0 → 1 → rewrite, suspect recomputed, E16 only, repos kept (#144)', async () => {
    const base = { followers: 12, publicRepos: 4, company: 'Acme', bio: 'old', email: 'a@example.com' };
    const users = [
      fakeUser(1, base),
      fakeUser(2, base),
      fakeUser(3, base),
      fakeUser(4, { followers: 0, publicRepos: 0 }),
    ];
    serve(users, [own([1, 2, 3, 4])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3, 4])]);
    await sync(repoId);
    const xmin = async () =>
      (await sql.query<{ login: string; xmin: string }>('SELECT login, xmin::text FROM people ORDER BY login')).rows;
    // Repositories read by people.repos (#144): kept by every rewrite whose login is the same.
    await sql.query(`UPDATE people SET repos = $1, repos_read_at = $2`, [JSON.stringify([{ name: 'kept' }]), T0]);
    const before = await xmin();

    serve(
      [
        fakeUser(1, { ...base, company: 'Globex' }),
        fakeUser(2, { ...base, bio: 'new', email: 'b@example.com' }),
        fakeUser(3, { ...base, followers: 13, organizations: ['new-org'] }),
        fakeUser(4, { followers: 1, publicRepos: 0 }),
      ],
      [own([1, 2, 3, 4])],
    );
    const later = new Date(T0.getTime() + DAY);
    clock.set(later);
    await sync(repoId);

    const after = await xmin();
    expect(after.find((row) => row.login === 'user3')?.xmin).toBe(before.find((row) => row.login === 'user3')?.xmin);
    const events = await sql.query<{ login: string; kind: string; detail: unknown }>(
      `SELECT p.login, e.kind, e.detail FROM person_events e JOIN people p ON p.id = e.person_id ORDER BY p.login, e.id`,
    );
    expect(events.rows).toEqual([
      { login: 'user1', kind: 'profile_changed', detail: { fields: ['company'] } },
      { login: 'user2', kind: 'profile_changed', detail: { fields: ['bio', 'email'] } },
    ]);
    const rows = await people();
    expect(rows.find((row) => row.login === 'user1')).toMatchObject({ enrich_state: 'pending', company: 'Globex' });
    expect(rows.find((row) => row.login === 'user1')?.profile_updated_at?.toISOString()).toBe(later.toISOString());
    const user4 = rows.find((row) => row.login === 'user4');
    expect(user4).toMatchObject({ suspect_auto: false, followers: 1, profile_updated_at: null });
    for (const row of rows) expect(row).toMatchObject({ repos: [{ name: 'kept' }], repos_read_at: T0 });
    const facts = await sql.query('SELECT suspect_effective FROM person_facts WHERE person_id = $1', [user4?.id]);
    expect(facts.rows).toEqual([{ suspect_effective: false }]);
    // E16 sends the recompute of the companies.
    expect((await jobsOf('companies.recompute')).length).toBeGreaterThan(0);
  });
});

describe('sync.own_repo: truncated list, errors and resumption (fiche 12)', () => {
  it('T12.3 a failure programmed at page k: a retry before the last attempt, then the last attempt keeps the additions, removes nothing, ends incomplete; a single alert after two nights', async () => {
    const users = fakeUsers(800);
    const first = users.slice(0, 700).map((_, index) => index + 1);
    serve(users, [own(first)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(first)]);
    await sync(repoId);
    expect((await activeStars(repoId)).length).toBe(700);

    // Next night: users 1 to 100 left, 701 to 800 starred; page 6 always fails.
    const next = users.slice(100, 800).map((_, index) => index + 101);
    const failing = {
      faults: [{ kind: 'fail_page' as const, operation: 'Stargazers', page: 6, status: 502, times: 100 }],
    };
    for (const night of [1, 2]) {
      serve(users, [own(next)], failing);
      clock.set(new Date(T0.getTime() + night * DAY));
      await expect(jobs.ownRepo(ownRepoJob(repoId, 0))).rejects.toThrow();
      await jobs.ownRepo(ownRepoJob(repoId, 4));
    }
    // The first lot (pages 1 to 5: users 101 to 600) is written; users 1 to 100 are kept.
    expect((await activeStars(repoId)).length).toBe(700);
    expect((await runs(repoId)).map((run) => run.status)).toEqual([
      'complete',
      'failed',
      'incomplete',
      'failed',
      'incomplete',
    ]);
    expect(await allAlerts('sync_incomplete')).toHaveLength(1);
    expect(await openAlerts()).toEqual([{ kind: 'sync_incomplete', key: 'acme/app' }]);
  });

  it('T12.3 a count read 5 % short of the totalCount served by GitHub: additions applied, no removal, incomplete, one alert even after two nights; complete again once the list matches', async () => {
    const users = fakeUsers(100);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all.slice(0, 80))]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all.slice(0, 80))]);
    await sync(repoId);
    expect((await activeStars(repoId)).length).toBe(80);

    // GitHub says 100 stars in the same request, the list gives 95 (5 % short), 15 of them new: added, nothing removed.
    const short = { faults: [{ kind: 'total_count' as const, operation: 'Stargazers', value: 100 }] };
    for (const night of [1, 2]) {
      serve(users, [own(all.slice(5, 100))], short);
      clock.set(new Date(T0.getTime() + night * DAY));
      await sync(repoId);
    }
    expect((await activeStars(repoId)).length).toBe(100);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['complete', 'incomplete', 'incomplete']);
    expect((await runs(repoId)).at(-1)?.detail).toMatchObject({ read: 95, expected: 100 });
    expect(await allAlerts('sync_incomplete')).toHaveLength(1);
    expect(await openAlerts()).toEqual([{ kind: 'sync_incomplete', key: 'acme/app' }]);
    expect((await jobsOf('mail.send')).length).toBe(1);

    // The list and its totalCount agree again: complete, the 5 absent stars removed, the alert resolved.
    serve(users, [own(all.slice(5, 100))]);
    await sync(repoId);
    expect((await activeStars(repoId)).length).toBe(95);
    expect(await openAlerts()).toEqual([]);
  });

  it('T12.3 a failure at page 1 at the last attempt: failed, nothing written, no alert sync_incomplete', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])], {
      faults: [{ kind: 'fail_page', operation: 'Stargazers', page: 1, status: 502, times: 10 }],
    });
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await expect(jobs.ownRepo(ownRepoJob(repoId, 4))).rejects.toThrow();
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed']);
    expect(await openAlerts()).toEqual([]);
    expect(await people()).toEqual([]);
  });

  it('T12.4 a 404 on the repository: failed, alert repo_inaccessible, nothing removed, no retry', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await sync(repoId);
    serve(users, [own([1, 2, 3])], { faults: [{ kind: 'not_found', operation: 'Stargazers' }] });
    await sync(repoId);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['complete', 'failed']);
    expect(await openAlerts()).toEqual([{ kind: 'repo_inaccessible', key: 'acme/app' }]);
    expect((await activeStars(repoId)).length).toBe(3);
  });

  it('T12.4 a repository no longer granted to the installation: failed, alert repo_inaccessible, no read', async () => {
    const users = fakeUsers(2);
    serve(users, [own([1, 2])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2])]);
    await sql.query(`UPDATE github_installations SET repositories = '[]'::jsonb`);
    await sync(repoId);
    expect(stargazerRequests()).toEqual([]);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed']);
    expect(await openAlerts()).toEqual([{ kind: 'repo_inaccessible', key: 'acme/app' }]);
  });

  it('T03.2 a job interrupted at page k resumes without duplicate: a new pass read from page 1', async () => {
    const users = fakeUsers(650);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)], {
      faults: [{ kind: 'fail_page', operation: 'Stargazers', page: 6, status: 502, times: 1 }],
    });
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await expect(sync(repoId)).rejects.toThrow();
    expect((await activeStars(repoId)).length).toBe(500);
    fake.requests.length = 0;
    await jobs.ownRepo(ownRepoJob(repoId, 1));
    expect(stargazerRequests()[0]?.variables?.after ?? null).toBeNull();
    expect((await activeStars(repoId)).length).toBe(650);
    expect((await starRows()).length).toBe(650);
    expect((await people()).length).toBe(650);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed', 'complete']);
  });

  it('T12.11 sync_seen emptied between two lots (what a crash does to an UNLOGGED table), then the next attempt: the interrupted pass is closed failed, the new one reads from page 1, nothing removed by mistake; an excluded stargazer counts in the count read', async () => {
    const users = fakeUsers(600);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await sync(repoId);
    // user600 is excluded (fiche 20 writes excluded_people and deletes the person).
    await sql.query(`INSERT INTO excluded_people (project_id, github_id, excluded_at) VALUES ($1, 100600, $2)`, [
      repoId,
      T0,
    ]);
    await sql.query('DELETE FROM people WHERE github_id = 100600');

    // sync_seen emptied after the first lot (pages 1 to 5): the count read lacks it, the pass removes nothing.
    await pausedAtPage(
      6,
      () => sync(repoId),
      () => sql.query('TRUNCATE sync_seen').then(() => undefined),
    );
    expect((await activeStars(repoId)).length).toBe(599);
    expect((await runs(repoId)).at(-1)).toMatchObject({ status: 'incomplete' });

    // A pass left running by a crash, with rows of its own in sync_seen, then the next attempt.
    const { rows } = await sql.query<{ id: number }>(
      `INSERT INTO sync_runs (kind, project_id, started_at, status) VALUES ('own_repo', $1, $2, 'running') RETURNING id`,
      [repoId, T0],
    );
    const left = rows[0]?.id;
    await sql.query('INSERT INTO sync_seen (run_id, person_id, starred_at) SELECT $1, id, now() FROM people LIMIT 3', [
      left,
    ]);
    fake.requests.length = 0;
    await sync(repoId);
    expect(stargazerRequests()[0]?.variables?.after ?? null).toBeNull();
    const after = await runs(repoId);
    expect(after.find((run) => run.id === left)).toMatchObject({ status: 'failed', detail: { reason: 'interrupted' } });
    // 599 people seen and 1 excluded met: 600 read, the list is complete.
    expect(after.at(-1)).toMatchObject({ status: 'complete', detail: { read: 600, excluded_seen: 1 } });
    expect((await activeStars(repoId)).length).toBe(599);
    expect((await sql.query('SELECT count(*)::int AS n FROM sync_seen')).rows).toEqual([{ n: 0 }]);
  });

  it('T03.4 a wait for the quota sends the same job again at resetAt and uses no attempt', async () => {
    const users = fakeUsers(300);
    const all = users.map((_, index) => index + 1);
    // Far in the future: the live worker of the test never takes the job sent again.
    const resetAt = '2099-11-18T04:00:00.000Z';
    // 2 points left: pages 1 and 2 are read (the reserve of the lists does not stop own_repo), page 3 waits.
    serve(users, [own(all)], { rateLimit: { remaining: 2, resetAt, cost: 1 } });
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await sync(repoId);
    expect(stargazerRequests()).toHaveLength(2);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed']);
    expect((await runs(repoId))[0]?.detail).toMatchObject({ reason: 'rate_limited' });
    const { rows } = await sql.query<{ singleton_key: string; start_after: Date; retry_count: number; data: unknown }>(
      `SELECT singleton_key, start_after, retry_count, data FROM pgboss.job WHERE name = 'sync.own_repo'`,
    );
    expect(rows).toEqual([
      {
        singleton_key: `project:${repoId}`,
        start_after: new Date(resetAt),
        retry_count: 0,
        data: { project_id: repoId, quota_waits: 1 },
      },
    ]);
    // What was read is kept: nothing removed, the next pass reads from page 1.
    expect((await activeStars(repoId)).length).toBe(200);
  });

  it('T03.4 a 403 with retry-after: 120 of the fake GitHub is a wait for the quota (startAfter = now + 120 s, no attempt used); a 403 without retry-after nor x-ratelimit-remaining: 0 stays an error', async () => {
    const users = fakeUsers(150);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)], {
      faults: [
        {
          kind: 'secondary_limit',
          operation: 'Stargazers',
          page: 2,
          status: 403,
          headers: { 'retry-after': '120' },
          times: 1,
        },
      ],
    });
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    clock.set(new Date('2099-01-01T00:00:00.000Z'));
    await sync(repoId);
    const { rows } = await sql.query<{ start_after: Date; retry_count: number; data: unknown }>(
      `SELECT start_after, retry_count, data FROM pgboss.job WHERE name = 'sync.own_repo'`,
    );
    expect(rows).toEqual([
      {
        start_after: new Date('2099-01-01T00:02:00.000Z'),
        retry_count: 0,
        data: { project_id: repoId, quota_waits: 1 },
      },
    ]);
    expect((await runs(repoId)).at(-1)).toMatchObject({ status: 'failed', detail: { reason: 'rate_limited' } });

    await sql.query('DELETE FROM pgboss.job');
    serve(users, [own(all)], {
      faults: [{ kind: 'secondary_limit', operation: 'Stargazers', page: 1, status: 403, headers: {}, times: 1 }],
    });
    await expect(sync(repoId)).rejects.toThrow('status 403');
    expect(await jobsOf('sync.own_repo')).toEqual([]);
  });

  it('T12.18 a repository whose every pass spends the quota: after 2 waits, the third interruption closes the pass failed (rate_limited) and sends no job; the job of the next planning starts again with quota_waits = 0', async () => {
    const users = fakeUsers(300);
    const all = users.map((_, index) => index + 1);
    const resetAt = '2099-11-18T04:00:00.000Z';
    serve(users, [own(all)], { rateLimit: { remaining: 1, resetAt, cost: 1 } });
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await jobs.ownRepo(makeJob('sync.own_repo', { project_id: repoId, quota_waits: 2 }));
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed']);
    expect((await runs(repoId))[0]?.detail).toMatchObject({ reason: 'rate_limited' });
    expect(await jobsOf('sync.own_repo')).toEqual([]);
    // The planning of the next day sends its jobs without quota_waits (0).
    await jobs.ownRepo(makeJob('sync.own_repo', {}));
    expect(await jobsOf('sync.own_repo')).toEqual([
      { data: { project_id: repoId }, singleton_key: `project:${repoId}` },
    ]);
  });
});

describe('sync.own_repo and the reserve of the quota (fiche 03)', () => {
  it('T03.3 sync.own_repo may use the reserve: with fewer points left than the reserve of the "own" repositories, it reads its pages until the quota itself is spent', async () => {
    const users = fakeUsers(300);
    const all = users.map((_, index) => index + 1);
    // Reserve = 1.5 × ceil(300 / 100) = 4.5 points; 4 points left, below it: own_repo still reads its 3 pages.
    serve(users, [own(all)], { rateLimit: { remaining: 4, resetAt: '2099-11-18T04:00:00.000Z', cost: 1 } });
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await sync(repoId);
    expect(stargazerRequests()).toHaveLength(3);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['complete']);
  });
});

describe('sync.own_repo: installation, planning and jobs (fiche 11, fiche 03)', () => {
  it('T11.4 sync.own_repo reads nothing while the installation is on "All repositories", and raises installation_not_selected', async () => {
    serve(fakeUsers(1), [own([1])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1])], { repositorySelection: 'all' });
    await sync(repoId);
    expect(stargazerRequests()).toEqual([]);
    expect(fake.tokens).toEqual([]);
    expect(await runs(repoId)).toEqual([]);
    expect(await openAlerts()).toEqual([{ kind: 'installation_not_selected', key: '7001' }]);
  });

  it('T11.5 no sync of a repository of a suspended installation, alert installation_suspended', async () => {
    serve(fakeUsers(1), [own([1])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1])], { suspendedAt: T0 });
    await sync(repoId);
    expect(stargazerRequests()).toEqual([]);
    expect(fake.tokens).toEqual([]);
    expect(await runs(repoId)).toEqual([]);
    expect(await openAlerts()).toEqual([{ kind: 'installation_suspended', key: '7001' }]);
  });

  it('T11.6 the token of sync.own_repo is scoped to the single repo of the project, with the permissions of the App', async () => {
    const repos = [own([1]), own([1], { fullName: 'acme/lib', databaseId: 900_002 })];
    serve(fakeUsers(1), repos);
    const [repoId = 0] = await followOwnRepos(writer(), fake, repos);
    await sync(repoId);
    expect(fake.tokens.map((token) => ({ repositories: token.repositories, permissions: token.permissions }))).toEqual([
      { repositories: ['app'], permissions: null },
    ]);
  });

  it('sync.own_repo without an App ready ends without a call nor an alert (fiche 11)', async () => {
    serve(fakeUsers(1), [own([1])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1])]);
    await sql.query('DELETE FROM github_apps');
    await sync(repoId);
    expect(fake.requests).toEqual([]);
    expect(await openAlerts()).toEqual([]);
  });

  it('T03.14 the daily planning fans out only to projects whose owner has a ready App, each with singletonKey project:<id>', async () => {
    const repos = [own([1]), own([1], { fullName: 'acme/lib', databaseId: 900_002 })];
    const ids = await followOwnRepos(writer(), fake, repos);
    await makeProject(writer(), {
      slug: 'disconnected',
      repoFullName: 'other/disconnected',
      repoGithubId: 900_999,
      repoOwnerGithubId: 999_999,
    });
    await jobs.ownRepo(makeJob('sync.own_repo', {}));
    expect(await jobsOf('sync.own_repo')).toEqual(
      ids.map((id) => ({ data: { project_id: id }, singleton_key: `project:${id}` })),
    );
  });

  it('T03.1 run twice (runJobTwice), a pass gives the same people and stars, and a second closed pass', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await runJobTwice((job) => jobs.ownRepo(job), ownRepoJob(repoId));
    expect((await people()).length).toBe(3);
    expect((await starRows()).length).toBe(3);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['complete', 'complete']);
    const events = await sql.query('SELECT count(*)::int AS n FROM person_events');
    expect(events.rows).toEqual([{ n: 0 }]);
  });

  it('T12.12 the close of a pass that created people sends sync.starred_plan (new) for this project; a pass without pending lists does not', async () => {
    const users = fakeUsers(2);
    serve(users, [own([1, 2])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2])]);
    await sync(repoId);
    expect(await jobsOf('sync.starred_plan')).toEqual([
      { data: { project_id: repoId, kind: 'new' }, singleton_key: `starred_plan:new:${repoId}` },
    ]);
    await sql.query(`DELETE FROM pgboss.job; UPDATE starred_reads SET state = 'complete'`);
    await sync(repoId);
    expect(await jobsOf('sync.starred_plan')).toEqual([]);
  });

  it('T12.8, T14.14 full integrated recovery chain: empty pass → empty calibration draw (seed NULL, step 8 refused) → next pass discovers eligible stargazer → draw succeeds (seed set) → processing 1 person unlocks step 8 → later pass does not redraw', async () => {
    const enrichmentJobs = worker.get(EnrichmentJobs);
    const api = await startTestApi(db, { env: { LOG_LEVEL: 'error' } });
    try {
      const owner = await logIn(api, TEST_ROOT_EMAIL);
      const users = fakeUsers(2);

      // 1. First sync.own_repo pass with 0 stargazers closes complete and enqueues calibration_draw.
      const emptyRepos = [own([])];
      serve(users, emptyRepos);
      const [projectId = 0] = await followOwnRepos(writer(), fake, emptyRepos);
      await sql.query('UPDATE projects SET onboarding_step = 7 WHERE id = $1', [projectId]);
      const slug =
        (await sql.query<{ slug: string }>('SELECT slug FROM projects WHERE id = $1', [projectId])).rows[0]?.slug ?? '';

      await sync(projectId);
      expect(await jobsOf('enrichment.calibration_draw')).toEqual([
        { data: { project_id: projectId }, singleton_key: `enrichment.calibration_draw:${projectId}` },
      ]);

      // 2. Run calibration_draw handler on empty audience → calibration_seed stays NULL, step 8 refused.
      await enrichmentJobs.calibrationDraw(makeJob('enrichment.calibration_draw', { project_id: projectId }));
      expect((await sql.query('SELECT calibration_seed FROM projects WHERE id = $1', [projectId])).rows).toEqual([
        { calibration_seed: null },
      ]);
      const blockedEmpty = await api.request('PUT', `/api/projects/${slug}/onboarding-step`, {
        cookie: owner,
        body: { step: 8 },
      });
      expect(blockedEmpty.status).toBe(400);
      expect(await blockedEmpty.json()).toMatchObject({
        code: 'validation',
        details: { check: 'calibration_processed' },
      });

      // 3. Second sync.own_repo pass discovers an eligible stargazer and enqueues calibration_draw again.
      await sql.query('DELETE FROM pgboss.job');
      serve(users, [own([1])]);
      await sync(projectId);
      expect(await jobsOf('enrichment.calibration_draw')).toEqual([
        { data: { project_id: projectId }, singleton_key: `enrichment.calibration_draw:${projectId}` },
      ]);

      // 4. Run calibration_draw handler → sets calibration_seed and marks the discovered person for calibration.
      await enrichmentJobs.calibrationDraw(makeJob('enrichment.calibration_draw', { project_id: projectId }));
      const seedAfter = (
        await sql.query<{ calibration_seed: string | null }>('SELECT calibration_seed FROM projects WHERE id = $1', [
          projectId,
        ])
      ).rows[0]?.calibration_seed;
      expect(seedAfter).not.toBeNull();
      const drawnPeople = (
        await sql.query<{ id: number }>('SELECT id FROM people WHERE project_id = $1 AND calibration = true', [
          projectId,
        ])
      ).rows;
      expect(drawnPeople).toHaveLength(1);

      // 5. While pending, step 8 is still refused; after processing 1 calibration person, step 8 succeeds.
      const blockedPending = await api.request('PUT', `/api/projects/${slug}/onboarding-step`, {
        cookie: owner,
        body: { step: 8 },
      });
      expect(blockedPending.status).toBe(400);

      await makeEnrichment(writer(), {
        projectId,
        personId: drawnPeople[0]?.id ?? 0,
        reviewState: 'ok',
      });
      const unlocked = await api.request('PUT', `/api/projects/${slug}/onboarding-step`, {
        cookie: owner,
        body: { step: 8 },
      });
      expect(unlocked.status).toBe(200);
      expect(await unlocked.json()).toMatchObject({ onboardingStep: 8 });

      // 6. A third closed sync.own_repo pass does NOT enqueue another calibration_draw once calibration_seed is set.
      await sql.query('DELETE FROM pgboss.job');
      serve(users, [own([1, 2])]);
      await sync(projectId);
      expect(await jobsOf('enrichment.calibration_draw')).toEqual([]);
    } finally {
      await api.close();
    }
  });

  it('T12.14 a project deleted while sync.own_repo runs (deletion committed between two lots): the next lot writes nothing, the job ends in success, nothing recreated', async () => {
    const users = fakeUsers(600);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await pausedAtPage(
      6,
      () => sync(repoId),
      () => sql.query('DELETE FROM projects WHERE id = $1', [repoId]).then(() => undefined),
    );
    expect((await sql.query('SELECT count(*)::int AS n FROM stars')).rows).toEqual([{ n: 0 }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM sync_runs')).rows).toEqual([{ n: 0 }]);
  });
});

describe('passes that overlap or stop (#90 (2), (8), (1), (9))', () => {
  it('T12.15 two attempts of the same repository that overlap: the second closes the pass of the first after its first lot; the first, at its next lot, writes nothing and asks no more page; only the pass of the second closes complete', async () => {
    const users = fakeUsers(1100);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await sync(repoId);
    expect((await activeStars(repoId)).length).toBe(1100);

    // A: holds at page 6, after its first lot; B runs from start to end meanwhile.
    let afterRelease = 0;
    await pausedAtPage(
      6,
      () => sync(repoId),
      async () => {
        await sync(repoId);
        afterRelease = fake.requests.length;
      },
    );
    // A read pages 6 to 10 (its second lot), then found its pass closed: no page 11.
    const pagesOfA = fake.requests.slice(afterRelease).filter((request) => request.operation === 'Stargazers');
    // (The held request of page 6, cursor page:5, is logged when it is released.)
    expect(pagesOfA.map((request) => request.variables?.after ?? null)).toEqual([
      'page:5',
      'page:6',
      'page:7',
      'page:8',
      'page:9',
    ]);
    const statuses = (await runs(repoId)).map((run) => run.status);
    expect(statuses).toEqual(['complete', 'failed', 'complete']);
    expect((await runs(repoId))[1]?.detail).toMatchObject({ reason: 'interrupted' });
    expect((await activeStars(repoId)).length).toBe(1100);
    expect((await people()).every((person) => person.in_audience)).toBe(true);
  });

  it('T12.15 a failure of reading of the first attempt after that close, even at its last attempt, changes neither its pass nor the alerts', async () => {
    const users = fakeUsers(600);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    await pausedAtPage(
      6,
      () => jobs.ownRepo(ownRepoJob(repoId, 4)),
      async () => {
        await sync(repoId);
        // The held page 6 of the first attempt now fails.
        serve(users, [own(all)], {
          faults: [{ kind: 'fail_page', operation: 'Stargazers', page: 6, status: 502, times: 5 }],
        });
      },
    );
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed', 'complete']);
    expect(await openAlerts()).toEqual([]);
  });

  it('T12.16 a pass whose job.signal is aborted between two lots stops: no more lot, no close, no removal; the next attempt closes it failed and reads from page 1', async () => {
    const users = fakeUsers(600);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    const controller = new AbortController();
    await pausedAtPage(
      6,
      () => jobs.ownRepo(makeJob('sync.own_repo', { project_id: repoId }, { signal: controller.signal })),
      async () => controller.abort(),
    );
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['running']);
    expect((await activeStars(repoId)).length).toBe(500);
    fake.requests.length = 0;
    await sync(repoId);
    expect(stargazerRequests()[0]?.variables?.after ?? null).toBeNull();
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed', 'complete']);
  });

  it('T12.16 aborted at its last attempt, the pass stays running until the job of the next planning, which closes it failed', async () => {
    const users = fakeUsers(600);
    const all = users.map((_, index) => index + 1);
    serve(users, [own(all)]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own(all)]);
    const controller = new AbortController();
    await pausedAtPage(
      6,
      () =>
        jobs.ownRepo(makeJob('sync.own_repo', { project_id: repoId }, { signal: controller.signal, retryCount: 4 })),
      async () => controller.abort(),
    );
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['running']);
    await sync(repoId);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed', 'complete']);
  });

  it('T12.16 a page that does not answer within the delay of the client is a failure of reading', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    const quick = await bootstrapWorker({
      source: workerSource(db, { GITHUB_API_URL: fake.url }),
      clock,
      githubRequestTimeoutMs: 300,
    });
    const held = fake.hold('POST', '/graphql');
    try {
      await expect(quick.get(SyncJobs).ownRepo(ownRepoJob(repoId))).rejects.toThrow('stargazers listing');
      expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed']);
    } finally {
      held.release();
      await quick.close();
    }
  });

  it('T12.17 an empty list with a totalCount of 0 for a repository whose stargazer_count_api is 200: incomplete, no removal, no E17; after the lookup of the close (public count 0), the next pass is complete and removes', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])]);
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await sync(repoId);
    await sql.query('UPDATE projects SET stargazer_count_api = 200 WHERE id = $1', [repoId]);
    serve(users, [own([], { stargazerCount: 0 })]);
    await sync(repoId);
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['complete', 'incomplete']);
    expect((await activeStars(repoId)).length).toBe(3);
    expect((await people()).every((person) => person.in_audience)).toBe(true);
    await github.repoLookup(makeJob('github.repo_lookup', { kind: 'project', project_id: repoId }));
    const { rows } = await sql.query('SELECT stargazer_count_api FROM projects WHERE id = $1', [repoId]);
    expect(rows).toEqual([{ stargazer_count_api: 0 }]);
    await sync(repoId);
    expect((await runs(repoId)).at(-1)?.status).toBe('complete');
    expect((await activeStars(repoId)).length).toBe(0);
    expect((await people()).every((person) => !person.in_audience)).toBe(true);
  });

  it('T12.17 an answer with errors and data is a failure of reading', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])], { faults: [{ kind: 'errors_with_data', operation: 'Stargazers', page: 1 }] });
    const [repoId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await expect(sync(repoId)).rejects.toThrow('stargazers listing');
    expect((await runs(repoId)).map((run) => run.status)).toEqual(['failed']);
    expect(await people()).toEqual([]);
  });

  it('T11.6 with the clock moved 51 min between two pages, a second token is asked for the single project repo', async () => {
    const repos = [
      own(fakeUsers(300).map((_, index) => index + 1)),
      own([1], { fullName: 'acme/lib', databaseId: 900_002 }),
    ];
    serve(fakeUsers(300), repos);
    const [repoId = 0] = await followOwnRepos(writer(), fake, repos);
    await pausedAtPage(
      2,
      () => sync(repoId),
      async () => clock.set(new Date(T0.getTime() + 51 * 60_000)),
    );
    expect(fake.tokens.map((token) => token.repositories)).toEqual([['app'], ['app']]);
    expect((await runs(repoId)).at(-1)?.status).toBe('complete');
  });

  it('T12.22 a project repo that becomes private fails with reason repo_private, raises repo_private alert, leaves stars intact, and resolves when public again', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2, 3])]);
    const [projectId = 0] = await followOwnRepos(writer(), fake, [own([1, 2, 3])]);
    await sync(projectId);
    expect((await activeStars(projectId)).length).toBe(3);

    serve(users, [own([1, 2, 3])], {
      graphqlRepoOverrides: { 'acme/app': { isPrivate: true } },
    });
    await sync(projectId);
    expect((await runs(projectId)).at(-1)).toMatchObject({ status: 'failed', detail: { reason: 'repo_private' } });
    expect(await openAlerts()).toEqual([{ kind: 'repo_private', key: 'acme/app' }]);
    expect((await activeStars(projectId)).length).toBe(3);

    // Public again: pass completes and resolves repo_private alert.
    serve(users, [own([1, 2, 3])]);
    await sync(projectId);
    expect((await runs(projectId)).at(-1)?.status).toBe('complete');
    expect(await openAlerts()).toEqual([]);
  });

  it('T12.23 repo rename/transfer with same databaseId updates projects and github_repos; mismatched databaseId fails not_found with repo_inaccessible and zero writes', async () => {
    const users = fakeUsers(3);
    serve(users, [own([1, 2])]);
    const [projectId = 0] = await followOwnRepos(writer(), fake, [own([1, 2])]);
    await sync(projectId);

    // Different databaseId (e.g. repo deleted and recreated under same name): refused without writes.
    serve(users, [own([1, 2, 3])], {
      graphqlRepoOverrides: { 'acme/app': { databaseId: 999_999 } },
    });
    await sync(projectId);
    expect((await runs(projectId)).at(-1)).toMatchObject({ status: 'failed', detail: { reason: 'not_found' } });
    expect(await openAlerts()).toEqual([{ kind: 'repo_inaccessible', key: 'acme/app' }]);
    expect((await activeStars(projectId)).length).toBe(2);

    // Same databaseId, renamed/transferred to new-org/app-v2: updates projects & github_repos via updateProjectRepoMeta.
    serve(users, [own([1, 2, 3])], {
      graphqlRepoOverrides: {
        'acme/app': {
          databaseId: 900_001,
          nameWithOwner: 'new-org/app-v2',
          ownerLogin: 'new-org',
          ownerId: 900_555,
        },
      },
    });
    await sync(projectId);
    expect((await runs(projectId)).at(-1)?.status).toBe('complete');
    expect((await activeStars(projectId)).length).toBe(3);
    const { rows } = await sql.query<{
      repo_full_name: string;
      repo_owner_login: string;
      repo_owner_github_id: string;
    }>('SELECT repo_full_name, repo_owner_login, repo_owner_github_id::text FROM projects WHERE id = $1', [projectId]);
    expect(rows).toEqual([
      { repo_full_name: 'new-org/app-v2', repo_owner_login: 'new-org', repo_owner_github_id: '900555' },
    ]);
    const { rows: catalogRows } = await sql.query<{ full_name: string }>(
      'SELECT full_name FROM github_repos WHERE github_id = 900001',
    );
    expect(catalogRows).toEqual([{ full_name: 'new-org/app-v2' }]);
  });
});
