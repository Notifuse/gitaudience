import { createDb } from '@gitaudience/db';
import { refreshRepoCounts } from '@gitaudience/db/reports/write';
import {
  overlapViewSchema,
  PROJECT_ONBOARDING_DONE,
  repoAudienceViewSchema,
  topReposViewSchema,
} from '@gitaudience/shared';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubRepo,
  makePayload,
  makePerson,
  makeProject,
  makeStar,
  makeStarredRead,
} from '@test/factories/index.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import { publishV1, testConfig, testDraftProfiles } from '@test/support/config.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Multi-project reports isolation (fiche 18, T18.21): two projects following
 * the same comparison repository and sharing stargazers compute overlap,
 * coverage, « Ce qui distingue », and top-repos independently.
 */

let db: TestDatabase;
let sql: pg.Pool;
let api: TestApi;
let owner: string;
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  api = await startTestApi(db);
  owner = await logIn(api, TEST_ROOT_EMAIL);
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

describe('multi-project reports isolation (T18.21)', () => {
  it('T18.21 two projects sharing a compare_repo and common stargazers compute overlap, coverage, distinguish and top-repos independently', async () => {
    const projA = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 101,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const projB = await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      repoGithubId: 202,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, sql, { ...testConfig(), draft_profiles: testDraftProfiles() }, true, 'orbit');
    await publishV1(api, owner, sql, { ...testConfig(), draft_profiles: testDraftProfiles() }, true, 'beacon');

    // Shared compare repo (`knadh/listmonk`) followed by BOTH projects.
    const rival = await makeGithubRepo(writer(), { githubId: 901, fullName: 'knadh/listmonk', stargazerCount: 1000 });
    const other = await makeGithubRepo(writer(), { githubId: 902, fullName: 'vuejs/vue', stargazerCount: 2000 });
    const compA = await makeCompareRepo(writer(), {
      projectId: projA.id,
      fullName: rival.fullName,
      githubId: rival.githubId,
      githubRepoId: rival.id,
    });
    const compB = await makeCompareRepo(writer(), {
      projectId: projB.id,
      fullName: rival.fullName,
      githubId: rival.githubId,
      githubRepoId: rival.id,
    });

    // Project A: 40 stargazers, 35 with complete lists (5 pending), 32 starring rival (role=dev), 8 not starring rival (role=cto).
    // Project B: 40 stargazers (including the SAME first 10 GitHub ids!), ALL 40 with complete lists, ONLY 2 starring rival (role=founder).
    for (let i = 1; i <= 40; i += 1) {
      const ghId = 500_000 + i;
      const pA = await makePerson(writer(), { projectId: projA.id, githubId: ghId, login: `dev${i}` });
      await makeStar(writer(), { projectId: projA.id, personId: pA.id, starredAt: TEST_NOW });
      const listStateA = i <= 35 ? 'complete' : 'pending';
      await makeStarredRead(writer(), { projectId: projA.id, personId: pA.id, state: listStateA });
      if (i <= 32) {
        await makeAudienceStar(writer(), {
          projectId: projA.id,
          personId: pA.id,
          repoId: rival.id,
          starredAt: TEST_NOW,
        });
      }
      await makeEnrichment(writer(), {
        projectId: projA.id,
        personId: pA.id,
        payload: makePayload({
          facts: { roles: { values: [{ key: i <= 32 ? 'developer' : 'cto', source: 's1' }] } },
        }),
      });
    }

    for (let i = 1; i <= 40; i += 1) {
      // First 10 share github_id with Project A; next 30 are distinct.
      const ghId = i <= 10 ? 500_000 + i : 600_000 + i;
      const pB = await makePerson(writer(), {
        projectId: projB.id,
        githubId: ghId,
        login: i <= 10 ? `dev${i}` : `beacon${i}`,
      });
      await makeStar(writer(), { projectId: projB.id, personId: pB.id, starredAt: TEST_NOW });
      await makeStarredRead(writer(), { projectId: projB.id, personId: pB.id, state: 'complete' });
      if (i <= 2) {
        await makeAudienceStar(writer(), {
          projectId: projB.id,
          personId: pB.id,
          repoId: rival.id,
          starredAt: TEST_NOW,
        });
      }
      if (i <= 5) {
        await makeAudienceStar(writer(), {
          projectId: projB.id,
          personId: pB.id,
          repoId: other.id,
          starredAt: TEST_NOW,
        });
      }
      await makeEnrichment(writer(), {
        projectId: projB.id,
        personId: pB.id,
        payload: makePayload({
          facts: { roles: { values: [{ key: i <= 2 ? 'founder' : 'developer', source: 's1' }] } },
        }),
      });
    }

    await refreshRepoCounts(writer(), TEST_NOW);

    // 1. Overlap & coverage are strictly independent.
    const ovA = overlapViewSchema.parse(
      await (
        await api.request('GET', `/api/projects/orbit/reports/overlap?repos=${compA.id}`, { cookie: owner })
      ).json(),
    );
    const ovB = overlapViewSchema.parse(
      await (
        await api.request('GET', `/api/projects/beacon/reports/overlap?repos=${compB.id}`, { cookie: owner })
      ).json(),
    );
    expect(ovA.coverage).toEqual({ complete: 35, capped: 0, hidden: 0, pending: 5 });
    expect(ovB.coverage).toEqual({ complete: 40, capped: 0, hidden: 0, pending: 0 });
    expect(ovA.matrix[0]?.cells[0]?.count).toBe(32);
    expect(ovB.matrix[0]?.cells[0]?.count).toBe(2);

    // Passing compB.id to project A's overlap returns 404 not_found.
    expect(
      (await api.request('GET', `/api/projects/orbit/reports/overlap?repos=${compB.id}`, { cookie: owner })).status,
    ).toBe(404);

    // 2. « Ce qui distingue » on own repo of A vs B uses each project's own audience_stars & enrichments.
    const repoA = repoAudienceViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit/reports/repo', { cookie: owner })).json(),
    );
    const repoB = repoAudienceViewSchema.parse(
      await (await api.request('GET', '/api/projects/beacon/reports/repo', { cookie: owner })).json(),
    );
    expect(repoA.distinguish?.compare.fullName).toBe('knadh/listmonk');
    expect(repoA.distinguish?.withBase).toBe(32);
    expect(repoA.distinguish?.withoutBase).toBe(8);
    expect(repoB.distinguish?.compare.fullName).toBe('knadh/listmonk');
    expect(repoB.distinguish?.withBase).toBe(2);
    expect(repoB.distinguish?.withoutBase).toBe(38);

    // 3. Top repos (`audience_repo_counts`) are strictly isolated per project.
    const topA = topReposViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit/reports/top-repos', { cookie: owner })).json(),
    );
    const topB = topReposViewSchema.parse(
      await (await api.request('GET', '/api/projects/beacon/reports/top-repos', { cookie: owner })).json(),
    );
    expect(topA.repos.map((r) => [r.fullName, r.count])).toEqual([['knadh/listmonk', 32]]);
    expect(topB.repos.map((r) => [r.fullName, r.count])).toEqual([['vuejs/vue', 5]]);
  });
});
