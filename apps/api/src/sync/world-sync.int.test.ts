import { createDb } from '@gitaudience/db';
import { buildWorld, githubView } from '@gitaudience/fixtures';
import { PROJECT_ONBOARDING_DONE } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeInstallation, makeProject } from '@test/factories/index.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { fakeGithubWorldSchema } from '@test/fake-github/world.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { makeReadyApp } from '@test/support/github.js';
import { makeJob, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { PeopleOrgsJobs } from './people-orgs.jobs.js';
import { StarredJobs } from './starred.jobs.js';
import { SyncJobs } from './sync.jobs.js';

/** The world of the fictitious data through the real chain (fiche 23, T23.19; parts of fiches 12 and 13). */

const now = new Date('2026-11-18T00:00:00.000Z');

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let worker: INestApplicationContext;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub();
  worker = await bootstrapWorker({
    source: workerSource(db, { GITHUB_API_URL: fake.url }),
    clock: new TestClock(now),
  });
  // The lists are read by the handlers called below (fiche 13), not behind the test.
  await stopLiveWork(worker);
});
afterAll(async () => {
  await worker.close();
  await fake.close();
  await db.drop();
});

describe('the fake GitHub fed by the world, synced by the real handlers (T23.19)', () => {
  it('T23.19 the dev world gives as many people, active stars and organisations (read by people.orgs, #101) as the world (fiche 12)', async () => {
    const world = buildWorld({ scenario: 'dev', seed: 1, now, people: 60 });
    const view = fakeGithubWorldSchema.parse(githubView(world));
    const own = world.repos.filter((repo) => repo.mode === 'own');
    const owners = [...new Set(own.map((repo) => repo.fullName.split('/')[0] ?? ''))];
    expect(owners).toHaveLength(1);
    const account = owners[0] ?? '';
    const ownViews = view.repositories.filter((repo) => repo.stargazers !== undefined);
    fake.load({
      world: view,
      app: {
        installations: [
          {
            id: 4242,
            account,
            repository_selection: 'selected',
            repositories: ownViews.map((repo) => repo.nameWithOwner),
          },
        ],
        repositories: ownViews.map((repo) => ({ id: repo.databaseId, full_name: repo.nameWithOwner })),
      },
    });
    const writer = createDb(db.pool('worker'));
    const app = await makeReadyApp(writer, fake);
    const ownerGithubId = app.ownerGithubId ?? 900_001;
    await makeInstallation(writer, {
      installationId: 4242,
      githubAppId: app.id,
      accountGithubId: ownerGithubId,
      accountLogin: account,
      repositories: ownViews.map((repo) => ({
        githubId: repo.databaseId,
        ownerId: ownerGithubId,
        fullName: repo.nameWithOwner,
        description: repo.description,
        stargazerCount: repo.stargazerCount,
        isPrivate: false,
      })),
    });
    const jobs = worker.get(SyncJobs);
    for (const repo of ownViews) {
      // The sample of the demo is not used here: a fictitious repository has as many public stars as stargazers.
      const row = await makeProject(writer, {
        repoFullName: repo.nameWithOwner,
        repoGithubId: repo.databaseId,
        repoOwnerGithubId: ownerGithubId,
        stargazerCountApi: repo.stargazerCount,
        onboardingStep: PROJECT_ONBOARDING_DONE,
      });
      await jobs.ownRepo(makeJob('sync.own_repo', { project_id: row.id }));
    }
    // The close of each pass sent people.orgs: the organisations are read by REST (#101).
    await worker.get(PeopleOrgsJobs).run(makeJob('people.orgs', {}));
    const { rows: orgJobs } = await sql.query<{ data: { project_id: number } }>(
      `SELECT data FROM pgboss.job WHERE name = 'people.orgs' ORDER BY created_on`,
    );
    for (const orgJob of orgJobs) {
      await worker.get(PeopleOrgsJobs).run(makeJob('people.orgs', orgJob.data));
    }

    const stargazers = new Set(ownViews.flatMap((repo) => (repo.stargazers ?? []).map((star) => star.login)));
    const activeStars = ownViews.reduce((sum, repo) => sum + (repo.stargazers ?? []).length, 0);
    const users = view.users.filter((user) => stargazers.has(user.login));
    const orgs = new Set(users.flatMap((user) => user.organizations));
    const { rows } = await sql.query<{ people: number; distinct_people: number; stars: number; complete: number }>(`
      SELECT (SELECT count(*)::int FROM people WHERE in_audience) AS people,
             (SELECT count(DISTINCT github_id)::int FROM people WHERE in_audience) AS distinct_people,
             (SELECT count(*)::int FROM stars WHERE removed_at IS NULL) AS stars,
             (SELECT count(*)::int FROM sync_runs WHERE kind = 'own_repo' AND status = 'complete') AS complete`);
    expect(rows).toEqual([
      { people: activeStars, distinct_people: stargazers.size, stars: activeStars, complete: ownViews.length },
    ]);
    const stored = await sql.query<{ org: string }>('SELECT DISTINCT unnest(orgs) AS org FROM people ORDER BY 1');
    expect(new Set(stored.rows.map((row) => row.org))).toEqual(orgs);
    expect(orgs.size).toBeGreaterThan(0);
  });

  it('T23.19 … and as many starred lists read, hidden lists and stars listed as the world (fiche 13)', async () => {
    // The world of the test above is loaded and its "own" repositories synced: the starred_new pass of their close.
    const view = fakeGithubWorldSchema.parse(githubView(buildWorld({ scenario: 'dev', seed: 1, now, people: 60 })));
    const starred = worker.get(StarredJobs);
    await sql.query(`DELETE FROM pgboss.job WHERE name = 'sync.starred_plan'`);
    await starred.plan(makeJob('sync.starred_plan', { kind: 'new' }));
    const { rows: planJobs } = await sql.query<{ data: { project_id: number; kind: 'new' } }>(
      `SELECT data FROM pgboss.job WHERE name = 'sync.starred_plan' ORDER BY created_on`,
    );
    expect(planJobs.length).toBeGreaterThan(0);
    for (const planJob of planJobs) {
      await starred.plan(makeJob('sync.starred_plan', planJob.data));
    }
    const { rows: lots } = await sql.query<{ run_id: number; lot: number }>(
      `SELECT l.run_id, l.lot FROM sync_run_lots l JOIN sync_runs r ON r.id = l.run_id
        WHERE r.kind = 'starred_new' ORDER BY l.lot`,
    );
    expect(lots.length).toBeGreaterThan(0);
    for (const lot of lots) await starred.lot(makeJob('sync.starred_lot', { run_id: lot.run_id, lot: lot.lot }));

    // The people of the audience (suspects apart) are those whose lists are read (per project in v17).
    const { rows: audience } = await sql.query<{ login: string }>(
      'SELECT login FROM people WHERE in_audience AND NOT suspect_effective AND gone_at IS NULL',
    );
    const listByLogin = new Map(view.starredLists.map((list) => [list.login, list]));
    const lists = audience.flatMap((row) => {
      const list = listByLogin.get(row.login);
      return list === undefined ? [] : [list];
    });
    const { rows } = await sql.query<{ read: number; hidden: number; stars: number; closed: number }>(`
      SELECT (SELECT count(*)::int FROM starred_reads WHERE state IN ('complete', 'capped')) AS read,
             (SELECT count(*)::int FROM starred_reads WHERE state = 'hidden') AS hidden,
             (SELECT count(*)::int FROM audience_stars) AS stars,
             (SELECT count(*)::int FROM sync_runs WHERE kind = 'starred_new' AND status = 'complete') AS closed`);
    expect(rows).toEqual([
      {
        read: lists.filter((list) => !list.hidden).length,
        hidden: lists.filter((list) => list.hidden).length,
        stars: lists.reduce((sum, list) => sum + list.edges.length, 0),
        closed: planJobs.length,
      },
    ]);
    expect(rows[0]?.read).toBeGreaterThan(0);
    expect(rows[0]?.hidden).toBeGreaterThan(0);
  });
});
