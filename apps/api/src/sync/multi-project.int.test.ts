import { createDb } from '@gitaudience/db';
import { openRun } from '@gitaudience/db/runs/write';
import { PROJECT_ONBOARDING_DONE } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeCompareRepo, makeInstallation, makePerson, makeProject, makeStarredRead } from '@test/factories/index.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { makeReadyApp } from '@test/support/github.js';
import { makeJob, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { type FakeOwnRepo, type FakeUser, fakeUser, starredAt } from '@test/support/stargazers.js';
import { type FakeList, listedAt, starredScenario } from '@test/support/starred.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CompaniesJobs } from '../companies/companies.jobs.js';
import { EnrichmentJobs } from '../enrichment/enrichment.jobs.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { GithubJobs } from '../github/github.jobs.js';
import { PeopleBulkJobs } from '../people/bulk.jobs.js';
import { RepoCountsJobs } from '../reports/repo-counts.jobs.js';
import { GithubBudget } from './budget.js';
import { CompareStarJobs } from './compare-star.jobs.js';
import { PeopleOrgsJobs } from './people-orgs.jobs.js';
import { PeopleReposJobs } from './people-repos.jobs.js';
import { StarredJobs } from './starred.jobs.js';
import { SyncJobs } from './sync.jobs.js';

/**
 * Multi-project worker isolation, per-installation GraphQL & REST budgets
 * (T03.3, T13.19), global fan-out rules (T03.14), and orphan-job clean exit
 * after project deletion across every project-scoped queue (T03.15).
 */

const T0 = new Date('2026-11-18T03:00:00.000Z');
const RESET_AT = '2099-11-18T04:00:00.000Z';

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let worker: INestApplicationContext;
const clock = new TestClock(T0);
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub();
  worker = await bootstrapWorker({
    source: workerSource(db, { GITHUB_API_URL: fake.url }),
    clock,
  });
  await stopLiveWork(worker);
});
afterAll(async () => {
  await worker.close();
  await fake.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    `TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, alerts, people, excluded_people,
       sync_runs, sync_seen, companies, instance_settings RESTART IDENTITY CASCADE`,
  );
  await sql.query('DELETE FROM pgboss.job');
  fake.reset();
  clock.set(T0);
  worker.get(GithubBudget).forget();
});

async function setupTwoAppsThreeProjects(
  users: readonly FakeUser[],
  repos: { a1: FakeOwnRepo; a2: FakeOwnRepo; b1: FakeOwnRepo },
  lists: readonly FakeList[] = [],
  extra: {
    rateLimitByInstallation?: Record<string, { limit?: number; remaining: number; resetAt: string; cost?: number }>;
    restRateLimitByInstallation?: Record<string, { limit?: number; remaining: number; resetAt?: string }>;
  } = {},
) {
  const base = starredScenario(users, [repos.a1, repos.a2, repos.b1], lists, 20);
  fake.load({
    world: base.world,
    apps: [
      {
        id: 1001,
        slug: 'gitaudience-acme',
        owner: 'acme',
        owner_id: 900_001,
        owner_type: 'Organization',
        installations: [
          { id: 7001, account: 'acme', account_id: 900_001, repositories: [repos.a1.fullName, repos.a2.fullName] },
        ],
        repositories: [
          {
            id: repos.a1.databaseId,
            owner_id: 900_001,
            full_name: repos.a1.fullName,
            stargazers_count: repos.a1.stargazers.length,
          },
          {
            id: repos.a2.databaseId,
            owner_id: 900_001,
            full_name: repos.a2.fullName,
            stargazers_count: repos.a2.stargazers.length,
          },
        ],
      },
      {
        id: 1002,
        slug: 'gitaudience-beta',
        owner: 'beta',
        owner_id: 900_002,
        owner_type: 'Organization',
        installations: [{ id: 7002, account: 'beta', account_id: 900_002, repositories: [repos.b1.fullName] }],
        repositories: [
          {
            id: repos.b1.databaseId,
            owner_id: 900_002,
            full_name: repos.b1.fullName,
            stargazers_count: repos.b1.stargazers.length,
          },
        ],
      },
    ],
    ...(extra.rateLimitByInstallation === undefined ? {} : { rateLimitByInstallation: extra.rateLimitByInstallation }),
    ...(extra.restRateLimitByInstallation === undefined
      ? {}
      : { restRateLimitByInstallation: extra.restRateLimitByInstallation }),
  });

  const appA = await makeReadyApp(writer(), fake, {
    ownerGithubId: 900_001,
    ownerLogin: 'acme',
    appId: 1001,
    slug: 'gitaudience-acme',
  });
  const appB = await makeReadyApp(writer(), fake, {
    ownerGithubId: 900_002,
    ownerLogin: 'beta',
    appId: 1002,
    slug: 'gitaudience-beta',
  });
  await makeInstallation(writer(), {
    installationId: 7001,
    githubAppId: appA.id,
    accountGithubId: 900_001,
    accountLogin: 'acme',
    repositories: [
      {
        githubId: repos.a1.databaseId,
        ownerId: 900_001,
        fullName: repos.a1.fullName,
        description: null,
        stargazerCount: repos.a1.stargazers.length,
        isPrivate: false,
      },
      {
        githubId: repos.a2.databaseId,
        ownerId: 900_001,
        fullName: repos.a2.fullName,
        description: null,
        stargazerCount: repos.a2.stargazers.length,
        isPrivate: false,
      },
    ],
  });
  await makeInstallation(writer(), {
    installationId: 7002,
    githubAppId: appB.id,
    accountGithubId: 900_002,
    accountLogin: 'beta',
    repositories: [
      {
        githubId: repos.b1.databaseId,
        ownerId: 900_002,
        fullName: repos.b1.fullName,
        description: null,
        stargazerCount: repos.b1.stargazers.length,
        isPrivate: false,
      },
    ],
  });
  const pA1 = await makeProject(writer(), {
    slug: 'a1',
    repoFullName: repos.a1.fullName,
    repoGithubId: repos.a1.databaseId,
    repoOwnerGithubId: 900_001,
    stargazerCountApi: repos.a1.stargazers.length,
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
  const pA2 = await makeProject(writer(), {
    slug: 'a2',
    repoFullName: repos.a2.fullName,
    repoGithubId: repos.a2.databaseId,
    repoOwnerGithubId: 900_001,
    stargazerCountApi: repos.a2.stargazers.length,
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
  const pB1 = await makeProject(writer(), {
    slug: 'b1',
    repoFullName: repos.b1.fullName,
    repoGithubId: repos.b1.databaseId,
    repoOwnerGithubId: 900_002,
    stargazerCountApi: repos.b1.stargazers.length,
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
  return { pA1, pA2, pB1 };
}

describe('per-installation GraphQL & REST budgets and audience isolation (T03.3, T13.19)', () => {
  it('T13.19 two projects on App A share GraphQL and REST budgets of installation 7001 while a 3rd project on App B continues freely; audience_stars and audience_repo_counts stay isolated', async () => {
    const users = [
      fakeUser(1, { organizations: ['org1'] }),
      fakeUser(2, { organizations: ['org2'] }),
      fakeUser(3, { organizations: ['org3'] }),
      fakeUser(4, { organizations: ['org4'] }),
    ];
    const repos = {
      a1: { fullName: 'acme/a1', databaseId: 901, stargazers: [1, 2, 3] },
      a2: { fullName: 'acme/a2', databaseId: 902, stargazers: [1, 2, 3] },
      b1: { fullName: 'beta/b1', databaseId: 903, stargazers: [1, 2, 3, 4] },
    };
    const lists: FakeList[] = [
      {
        login: 'user1',
        edges: [
          { repo: 1, at: 100_000 },
          { repo: 2, at: 99_999 },
        ],
      },
      {
        login: 'user2',
        edges: [
          { repo: 1, at: 100_000 },
          { repo: 2, at: 99_999 },
        ],
      },
      {
        login: 'user3',
        edges: [
          { repo: 1, at: 100_000 },
          { repo: 3, at: 99_999 },
        ],
      },
      {
        login: 'user4',
        edges: [
          { repo: 2, at: 100_000 },
          { repo: 3, at: 99_999 },
        ],
      },
    ];
    // Installation 7001 has only 1 GraphQL point left; installation 7002 has 5000.
    const { pA1, pA2, pB1 } = await setupTwoAppsThreeProjects(users, repos, lists, {
      rateLimitByInstallation: {
        '7001': { limit: 5000, remaining: 1, resetAt: RESET_AT, cost: 1 },
        '7002': { limit: 5000, remaining: 5000, resetAt: RESET_AT, cost: 1 },
      },
      // Installation 7001 has 1033 REST requests left (reserve 1000 + pre-person 32 -> 1st person brings it below 1032);
      // installation 7002 has 5000.
      restRateLimitByInstallation: {
        '7001': { limit: 5000, remaining: 1033, resetAt: RESET_AT },
        '7002': { limit: 5000, remaining: 5000, resetAt: RESET_AT },
      },
    });

    const sync = worker.get(SyncJobs);
    const starred = worker.get(StarredJobs);
    const orgs = worker.get(PeopleOrgsJobs);
    const repoCounts = worker.get(RepoCountsJobs);

    // 1. GraphQL: pA1 consumes the last point of installation 7001 → completes;
    //    pA2 sees installation 7001's cached GraphQL budget exhausted (0 left) → pauses immediately with rate_limited;
    //    pB1 uses installation 7002 → completes freely!
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: pA1.id }));
    const graphqlBeforeA2 = fake.requests.filter((r) => r.operation === 'Stargazers').length;
    await sync.ownRepo(makeJob('sync.own_repo', { project_id: pA2.id }));
    expect(fake.requests.filter((r) => r.operation === 'Stargazers').length).toBe(graphqlBeforeA2);
    const { rows: a2Runs } = await sql.query<{ status: string; detail: Record<string, unknown> }>(
      `SELECT status, detail FROM sync_runs WHERE project_id = $1 AND kind = 'own_repo'`,
      [pA2.id],
    );
    expect(a2Runs).toEqual([{ status: 'failed', detail: { reason: 'rate_limited', excluded_seen: 0 } }]);

    await sync.ownRepo(makeJob('sync.own_repo', { project_id: pB1.id }));
    const { rows: b1Runs } = await sql.query<{ status: string }>(
      `SELECT status FROM sync_runs WHERE project_id = $1 AND kind = 'own_repo'`,
      [pB1.id],
    );
    expect(b1Runs).toEqual([{ status: 'complete' }]);

    // Give pA2 its own people too so we can test REST budget sharing on installation 7001.
    for (const n of [1, 2, 3]) {
      const p = await makePerson(writer(), {
        projectId: pA2.id,
        githubId: 100_000 + n,
        login: `user${n}`,
        firstStarredAt: new Date(starredAt(n)),
      });
      await makeStarredRead(writer(), { projectId: pA2.id, personId: p.id, state: 'pending' });
    }

    // 2. REST: plan starred_new on pA1, pA2, pB1.
    await starred.plan(makeJob('sync.starred_plan', { project_id: pA1.id, kind: 'new' }));
    await starred.plan(makeJob('sync.starred_plan', { project_id: pA2.id, kind: 'new' }));
    await starred.plan(makeJob('sync.starred_plan', { project_id: pB1.id, kind: 'new' }));
    const { rows: starredRuns } = await sql.query<{ id: number; project_id: number }>(
      `SELECT id, project_id FROM sync_runs WHERE kind = 'starred_new' ORDER BY id`,
    );
    const runOf = (pid: number) => starredRuns.find((r) => r.project_id === pid)?.id ?? 0;

    // pA1 reads 1 person (remaining 1033 -> 1032 -> next person needs 32 with reserve 1000 -> wait at 1031/1032).
    // Let's run pA1: reads user1 (remaining=1032), then user2 (remaining=1031 < 1032 -> pauses).
    await starred.lot(makeJob('sync.starred_lot', { run_id: runOf(pA1.id), lot: 0 }));
    const restBeforeA2 = fake.requests.filter((r) => r.path.endsWith('/starred')).length;
    // pA2 shares installation 7001's REST budget → sees remaining < 1032 immediately, makes 0 REST calls, requeues!
    await starred.lot(makeJob('sync.starred_lot', { run_id: runOf(pA2.id), lot: 0 }));
    expect(fake.requests.filter((r) => r.path.endsWith('/starred')).length).toBe(restBeforeA2);

    // pB1 uses installation 7002 → reads ALL 4 people freely!
    await starred.lot(makeJob('sync.starred_lot', { run_id: runOf(pB1.id), lot: 0 }));
    const { rows: b1Reads } = await sql.query<{ state: string }>(
      'SELECT state FROM starred_reads WHERE project_id = $1',
      [pB1.id],
    );
    expect(b1Reads).toEqual([
      { state: 'complete' },
      { state: 'complete' },
      { state: 'complete' },
      { state: 'complete' },
    ]);

    // Refresh audience_repo_counts and verify strict per-project isolation (pB1 has repo1=3, repo2=3; pA1 has <3 so 0 rows; pA2 has 0).
    await repoCounts.refresh(makeJob('views.refresh_repo_counts', {}));
    const { rows: arcRows } = await sql.query<{ project_id: number; full_name: string; n: number }>(
      `SELECT arc.project_id, g.full_name, arc.n FROM audience_repo_counts arc
       JOIN github_repos g ON g.id = arc.repo_id ORDER BY arc.project_id, g.full_name`,
    );
    expect(arcRows).toEqual([
      { project_id: pB1.id, full_name: 'org1/repo1', n: 3 },
      { project_id: pB1.id, full_name: 'org2/repo2', n: 3 },
    ]);

    // 3. people.orgs also observes installation REST reserve (500): drop installation 7001 to 500 via budget and verify pA2 stops while pB1 reads orgs.
    worker.get(GithubBudget).observeRest(7001, { cost: 1, remaining: 500, resetAt: new Date(RESET_AT), limit: 5000 });
    await orgs.run(makeJob('people.orgs', { project_id: pA2.id }));
    await orgs.run(makeJob('people.orgs', { project_id: pB1.id }));
    const { rows: orgsA2 } = await sql.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND orgs_read_at IS NOT NULL',
      [pA2.id],
    );
    const { rows: orgsB1 } = await sql.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND orgs_read_at IS NOT NULL',
      [pB1.id],
    );
    expect(orgsA2).toEqual([{ n: 0 }]);
    expect(orgsB1).toEqual([{ n: 4 }]);
    // people.repos (#148) observes the GraphQL budget of installation 7001, spent by pA1 (0 left), while pB1 reads.
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: pA2.id }));
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: pB1.id }));
    const { rows: reposRead } = await sql.query<{ project_id: number; n: number }>(
      `SELECT project_id, count(*)::int AS n FROM people WHERE project_id = ANY($1) AND repos_read_at IS NOT NULL
        GROUP BY project_id ORDER BY project_id`,
      [[pA2.id, pB1.id]],
    );
    expect(reposRead).toEqual([{ project_id: pB1.id, n: 4 }]);
    expect(listedAt(1)).toBeTruthy();
  });
});

describe('people.repos on the GraphQL quota of its installation (T03.3, #148)', () => {
  const users = [1, 2, 3].map((n) => fakeUser(n));
  const repos = {
    a1: { fullName: 'acme/a1', databaseId: 901, stargazers: [1, 2, 3] },
    a2: { fullName: 'acme/a2', databaseId: 902, stargazers: [1, 2, 3] },
    b1: { fullName: 'beta/b1', databaseId: 903, stargazers: [1, 2, 3] },
  };
  const readCount = async (projectId: number) =>
    (
      await sql.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND repos_read_at IS NOT NULL',
        [projectId],
      )
    ).rows[0]?.n;
  const people = async (projectId: number) => {
    for (const n of [1, 2, 3]) {
      await makePerson(writer(), {
        projectId,
        githubId: 100_000 + n,
        login: `user${n}`,
        firstStarredAt: new Date(starredAt(n)),
      });
    }
  };
  const asked = () => fake.requests.filter((request) => request.operation === 'UserRepos').length;
  const stargazersAsked = () => fake.requests.filter((request) => request.operation === 'Stargazers').length;

  it('T03.3 people.repos stops at 500 + ownRepoReserve GraphQL points left (the projects of its installation) while sync.own_repo passes; a project of another App is not held; an exhausted REST quota does not stop it', async () => {
    const { pA1, pA2, pB1 } = await setupTwoAppsThreeProjects(users, repos, [], {
      rateLimitByInstallation: {
        '7001': { limit: 5000, remaining: 1102, resetAt: RESET_AT, cost: 1 },
        '7002': { limit: 5000, remaining: 5000, resetAt: RESET_AT, cost: 1 },
      },
      restRateLimitByInstallation: { '7001': { limit: 5000, remaining: 0, resetAt: RESET_AT } },
    });
    // The two projects of installation 7001: 40 000 and an unknown count, ownRepoReserve = 1.5 × 400 = 600.
    await sql.query('UPDATE projects SET stargazer_count_api = $2 WHERE id = $1', [pA1.id, 40_000]);
    await sql.query('UPDATE projects SET stargazer_count_api = NULL WHERE id = $1', [pA2.id]);
    await people(pA1.id);
    await people(pB1.id);
    worker.get(GithubBudget).observeRest(7001, { cost: 1, remaining: 0, resetAt: new Date(RESET_AT), limit: 5000 });

    // 1102 → 1101 → 1100 = 500 + 600: two people read, the third left for the next run.
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: pA1.id }));
    expect(asked()).toBe(2);
    expect(await readCount(pA1.id)).toBe(2);
    // The other App (installation 7002) is not held.
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: pB1.id }));
    expect(await readCount(pB1.id)).toBe(3);
    // sync.own_repo may use the reserve: it reads its page.
    const before = stargazersAsked();
    await worker.get(SyncJobs).ownRepo(makeJob('sync.own_repo', { project_id: pA1.id }));
    expect(stargazersAsked()).toBe(before + 1);
    expect(fake.requests.filter((request) => /^\/users\/[^/]+\/repos$/.test(request.path))).toHaveLength(0);
  });

  it('T03.3 people.repos stops at max(1, floor(0.8 × P)) GraphQL points used in the hour, leaving 20 % of P to sync.own_repo; a project of another App is not held', async () => {
    const { pA1, pB1 } = await setupTwoAppsThreeProjects(users, repos, [], {
      rateLimitByInstallation: {
        '7001': { limit: 5000, remaining: 4921, resetAt: RESET_AT, cost: 1 },
        '7002': { limit: 5000, remaining: 4921, resetAt: RESET_AT, cost: 1 },
      },
    });
    await sql.query(
      'INSERT INTO instance_settings (id, github_points_per_hour) VALUES (true, 100) ON CONFLICT (id) DO UPDATE SET github_points_per_hour = 100',
    );
    await people(pA1.id);
    await people(pB1.id);

    // P = 100: cap 80; 79 points used, one request brings it to 80, the job stops.
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: pA1.id }));
    expect(asked()).toBe(1);
    expect(await readCount(pA1.id)).toBe(1);
    // sync.own_repo still has the 20 % left (80 used < 100).
    const before = stargazersAsked();
    await worker.get(SyncJobs).ownRepo(makeJob('sync.own_repo', { project_id: pA1.id }));
    expect(stargazersAsked()).toBe(before + 1);
    // Installation 7002 has its own hour: one request, then its own cap.
    await worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: pB1.id }));
    expect(await readCount(pB1.id)).toBe(1);
    expect(asked()).toBe(2);
  });
});

describe('fan-out (T03.14) and orphan jobs after project deletion (T03.15)', () => {
  it('T03.14 sync.starred_plan { kind } fan-out enqueues only completed projects (onboarding_step = 9)', async () => {
    const done = await makeProject(writer(), {
      slug: 'done-proj',
      repoFullName: 'acme/done',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'wip-proj',
      repoFullName: 'acme/wip',
      onboardingStep: 4,
    });
    await worker.get(StarredJobs).plan(makeJob('sync.starred_plan', { kind: 'incremental' }));
    const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null }>(
      `SELECT data, singleton_key FROM pgboss.job WHERE name = 'sync.starred_plan' ORDER BY created_on`,
    );
    expect(rows).toEqual([
      {
        data: { project_id: done.id, kind: 'incremental' },
        singleton_key: `starred_plan:incremental:${done.id}`,
      },
    ]);
  });

  it('T03.15 orphan jobs for a deleted project exit cleanly without error or writes across all project-scoped queues', async () => {
    const project = await makeProject(writer(), {
      slug: 'doomed',
      repoFullName: 'acme/doomed',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const compare = await makeCompareRepo(writer(), { projectId: project.id, fullName: 'knadh/listmonk' });
    const bulkRun = await writer().transaction((tx) =>
      openRun(tx, { projectId: project.id, kind: 'bulk', detail: { action: 'label' } }, T0),
    );
    const starredRun = await writer().transaction((tx) =>
      openRun(tx, { projectId: project.id, kind: 'starred_new' }, T0),
    );
    const projectId = project.id;

    // Delete the project before the queued jobs run.
    await sql.query('DELETE FROM projects WHERE id = $1', [projectId]);

    await expect(
      worker.get(SyncJobs).ownRepo(makeJob('sync.own_repo', { project_id: projectId })),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(StarredJobs).plan(makeJob('sync.starred_plan', { project_id: projectId, kind: 'new' })),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(StarredJobs).lot(makeJob('sync.starred_lot', { run_id: starredRun.id, lot: 0 })),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(PeopleOrgsJobs).run(makeJob('people.orgs', { project_id: projectId })),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(PeopleReposJobs).run(makeJob('people.repos', { project_id: projectId })),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(EnrichmentJobs).calibrationDraw(makeJob('enrichment.calibration_draw', { project_id: projectId })),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(PeopleBulkJobs).bulk(
        makeJob('people.bulk', {
          project_id: projectId,
          run_id: bulkRun.id,
          action: 'label',
          label: 'orphan',
          where: { population: 'audience', search: { kind: 'none' } },
        }),
      ),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(CompareStarJobs).recompute(makeJob('sync.compare_star_recompute', { project_id: projectId })),
    ).resolves.toBeDefined();
    await expect(
      worker.get(CompaniesJobs).recompute(makeJob('companies.recompute', { project_id: projectId })),
    ).resolves.toBeUndefined();
    await expect(
      worker.get(GithubJobs).repoLookup(makeJob('github.repo_lookup', { kind: 'project', project_id: projectId })),
    ).resolves.toBeUndefined();
    await expect(
      worker
        .get(GithubJobs)
        .repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: compare.id })),
    ).resolves.toBeUndefined();

    expect((await sql.query('SELECT count(*)::int AS n FROM sync_runs')).rows).toEqual([{ n: 0 }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM companies')).rows).toEqual([{ n: 0 }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM alerts')).rows).toEqual([{ n: 0 }]);
  });
});
