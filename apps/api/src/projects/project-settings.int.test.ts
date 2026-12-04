import { createDb } from '@gitaudience/db';
import { openRun } from '@gitaudience/db/runs/write';
import {
  checkRepoUrl,
  configExportSchema,
  configStateViewSchema,
  defaultSubagentsFor,
  jobQueues,
  PROJECT_ONBOARDING_DONE,
  projectDeleteViewSchema,
  projectListViewSchema,
  projectViewSchema,
} from '@gitaudience/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { INestApplicationContext } from '@nestjs/common';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeGithubApp,
  makeGithubRepo,
  makeInstallation,
  makePerson,
  makeProject,
  makeStarredRead,
} from '@test/factories/index.js';
import { type FakeCheckServer, startFakeCheck } from '@test/fake-check/server.js';
import {
  logIn,
  startTestApi,
  TEST_NOW,
  TEST_PUBLIC_URL,
  TEST_ROOT_EMAIL,
  type TestApi,
  TestClock,
} from '@test/support/api.js';
import { publishV1, putDraft, recomputeJobs, testConfig } from '@test/support/config.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, stopLiveWork } from '@test/support/jobs.js';
import { bearer, makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bootstrapApi } from '../entrypoints/api.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { CompareStarJobs } from '../sync/compare-star.jobs.js';
import { EntitlementService } from './entitlement.service.js';

/**
 * Fiche 22 (v17, #108, #110, #111, #115, #117, #122): Réglages › Projet
 * (`/p/:slug/settings`): project deletion and compare repo removal (`T22.4`),
 * manual sync (`T22.5`), per-project `mcp_server_name` (`T22.13`), and
 * per-project `highlighted_reports` (`T22.14`).
 */

let db: TestDatabase;
let superuser: pg.Pool;
let clock: TestClock;
let fakeCheck: FakeCheckServer;
let api: TestApi;
let worker: INestApplicationContext;
let compareStarJobs: CompareStarJobs;
let owner: string;
let member: string;
const MEMBER_EMAIL = 'colleague@example.test';
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  clock = new TestClock(TEST_NOW);
  fakeCheck = await startFakeCheck({
    now: () => clock.now(),
    fallback: async (repoUrl) => {
      const { rows } = await superuser.query<{
        repo_github_id: string | number;
        repo_owner_github_id: string | number;
        stargazer_count_api: number | null;
        repo_full_name: string;
      }>(
        `SELECT g.github_id AS repo_github_id, p.repo_owner_github_id, p.stargazer_count_api, p.repo_full_name
         FROM projects p JOIN github_repos g ON g.id = p.github_repo_id`,
      );
      const match = rows.find((row) => checkRepoUrl(row.repo_full_name) === repoUrl);
      if (match === undefined) return null;
      return {
        repoId: Number(match.repo_github_id),
        ownerId: Number(match.repo_owner_github_id),
        stargazerCount: match.stargazer_count_api ?? 0,
        status: 'badge',
      };
    },
  });
  api = await startTestApi(db, { clock, checkEndpoint: fakeCheck.endpoint, env: { LOG_LEVEL: 'error' } });
  worker = await bootstrapWorker({ source: workerSource(db), clock: api.clock, checkEndpoint: fakeCheck.endpoint });
  compareStarJobs = worker.get(CompareStarJobs);
  await stopLiveWork(worker);
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await superuser.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(api, MEMBER_EMAIL);
});
afterAll(async () => {
  await worker.close();
  await api.close();
  await fakeCheck.close();
  await db.drop();
});
beforeEach(async () => {
  fakeCheck.reset();
  api.app.get(EntitlementService).clearCache();
  await superuser.query(
    'TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, people, sync_runs, api_tokens, alerts RESTART IDENTITY CASCADE',
  );
  await superuser.query('DELETE FROM pgboss.job');
  api.clock.reset(TEST_NOW);
});

async function projectView(slug: string, cookie = owner) {
  const response = await api.request('GET', `/api/projects/${slug}`, { cookie });
  expect(response.status).toBe(200);
  return projectViewSchema.parse(await response.json());
}

async function put(path: string, body: unknown, cookie = owner) {
  const response = await api.request('PUT', path, { cookie, body });
  const json = z.record(z.string(), z.unknown()).parse(await response.json());
  return { status: response.status, body: json };
}

async function storedProject(slug: string) {
  const { rows } = await superuser.query(
    `SELECT id, mcp_server_name, mcp_server_name_changed_at, mcp_server_name_revision,
       subagent_tools_checked_at, subagent_mode, subagent_tools_missing_at,
       highlighted_reports, config_version, config_draft_revision, profiles_revision
     FROM projects WHERE slug = $1`,
    [slug],
  );
  return rows[0];
}

async function seedOverLimit(projectId: number, count: number): Promise<void> {
  await superuser.query(
    `WITH nums AS (SELECT generate_series(1, $2) AS i),
     ins_people AS (
       INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
       SELECT $1, 9000000 + i, 'lim_' || i, true,
              $3::timestamptz - (i || ' minutes')::interval,
              $3::timestamptz - (i || ' minutes')::interval,
              'done', NULL, true
       FROM nums
       RETURNING id, first_starred_at
     )
     INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
     SELECT id, $1, true, false, false, first_starred_at, 'done', $3::timestamptz
     FROM ins_people`,
    [projectId, count, TEST_NOW.toISOString()],
  );
}

describe('T22.4 project deletion, compare repo removal and no mode switch / sync.repo_removed', () => {
  it('T22.4 DELETE /api/projects/:slug enforces owner + slug confirmation, locks people ORDER BY id FOR UPDATE before DELETE, cascades project data while preserving github_apps and other projects, and remains allowed when blocked by limit', async () => {
    const app = await makeGithubApp(writer(), { ownerGithubId: 700_001, ownerLogin: 'acme' });
    const projA = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 71_001,
      repoOwnerGithubId: 700_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const projB = await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      repoGithubId: 71_002,
      repoOwnerGithubId: 700_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makePerson(writer(), { projectId: projB.id, githubId: 400_001, login: 'beacon-user' });

    // Put projA in free state with 501 processed people -> blockedByLimit = true!
    await seedOverLimit(projA.id, 501);
    fakeCheck.setRepo('acme/orbit', {
      repoId: 71_001,
      ownerId: 700_001,
      stargazerCount: 501,
      status: 'free',
    });
    api.app.get(EntitlementService).clearCache();
    expect((await projectView('orbit')).limit.blockedByLimit).toBe(true);

    // Member gets 403 forbidden_role; wrong confirmation gets 400 validation.
    const byMember = await api.request('DELETE', '/api/projects/orbit', {
      cookie: member,
      body: { confirmation: 'orbit' },
    });
    expect(byMember.status).toBe(403);
    expect(await byMember.json()).toMatchObject({ code: 'forbidden_role' });

    const wrongConfirm = await api.request('DELETE', '/api/projects/orbit', {
      cookie: owner,
      body: { confirmation: 'beacon' },
    });
    expect(wrongConfirm.status).toBe(400);
    expect(await wrongConfirm.json()).toMatchObject({ code: 'validation' });

    // Hold a row lock on one person of projA in another connection: DELETE must wait on `people ORDER BY id FOR UPDATE` before DELETE FROM projects.
    const { rows: targetPerson } = await superuser.query<{ id: number }>(
      'SELECT id FROM people WHERE project_id = $1 ORDER BY id LIMIT 1',
      [projA.id],
    );
    const lockClient = await superuser.connect();
    let deleteRes: Response;
    try {
      await lockClient.query('BEGIN');
      await lockClient.query('SELECT id FROM people WHERE id = $1 FOR UPDATE', [targetPerson[0]?.id]);
      const deleting = api.request('DELETE', '/api/projects/orbit', {
        cookie: owner,
        body: { confirmation: 'orbit' },
      });
      // Wait until the api backend is waiting on the people row lock (proving people FOR UPDATE runs before DELETE).
      let waited = false;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const { rows } = await superuser.query<{ query: string }>(
          `SELECT query FROM pg_stat_activity
           WHERE datname = current_database() AND usename = 'gitaudience' AND wait_event_type = 'Lock'`,
        );
        if (rows.some((r) => /SELECT id FROM .*people.*ORDER BY id FOR UPDATE/i.test(r.query))) {
          waited = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(waited).toBe(true);
      await lockClient.query('ROLLBACK');
      deleteRes = await deleting;
    } finally {
      await lockClient.query('ROLLBACK').catch(() => undefined);
      lockClient.release();
    }

    expect(deleteRes.status).toBe(200);
    expect(projectDeleteViewSchema.parse(await deleteRes.json())).toEqual({ deleted: true });

    // Project A and all its people cascaded; Project B and the GitHub App remain intact.
    expect((await superuser.query('SELECT id FROM projects ORDER BY id')).rows).toEqual([{ id: projB.id }]);
    expect(
      (await superuser.query('SELECT count(*)::int AS n FROM people WHERE project_id = $1', [projA.id])).rows,
    ).toEqual([{ n: 0 }]);
    expect(
      (await superuser.query('SELECT count(*)::int AS n FROM people WHERE project_id = $1', [projB.id])).rows,
    ).toEqual([{ n: 1 }]);
    expect((await superuser.query('SELECT id FROM github_apps')).rows).toEqual([{ id: app.id }]);
  });

  it('T22.4 removing a compare repo deletes the row, enqueues one sync.compare_star_recompute { project_id }, clears last_compare_starred_at without touching another project; duplicate compare repo gets 409 compare_repo_already_exists; no mode switch route nor sync.repo_removed queue', async () => {
    const rival = await makeGithubRepo(writer(), { githubId: 88_001, fullName: 'knadh/listmonk' });
    const projA = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 72_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const projB = await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      repoGithubId: 72_002,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const compareA = await makeCompareRepo(writer(), {
      projectId: projA.id,
      fullName: rival.fullName,
      githubId: rival.githubId,
      githubRepoId: rival.id,
    });
    const compareB = await makeCompareRepo(writer(), {
      projectId: projB.id,
      fullName: rival.fullName,
      githubId: rival.githubId,
      githubRepoId: rival.id,
    });

    // Adding an already-present compare repo is refused with 409 compare_repo_already_exists.
    const dup = await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'KNADH/Listmonk' },
    });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: 'compare_repo_already_exists' });

    // Adding the project's own repo as compare repo is refused with 409 repo_already_project.
    const ownDup = await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'acme/orbit' },
    });
    expect(ownDup.status).toBe(409);
    expect(await ownDup.json()).toMatchObject({ code: 'repo_already_project' });

    const starredAt = new Date('2026-11-10T12:00:00.000Z');
    const personA = await makePerson(writer(), { projectId: projA.id, githubId: 500_001, login: 'shared' });
    const personB = await makePerson(writer(), { projectId: projB.id, githubId: 500_001, login: 'shared' });
    for (const [projectId, personId] of [
      [projA.id, personA.id],
      [projB.id, personB.id],
    ] as const) {
      await makeStarredRead(writer(), { projectId, personId, state: 'complete' });
      await makeAudienceStar(writer(), { projectId, personId, repoId: rival.id, starredAt });
    }
    await compareStarJobs.recompute(makeJob('sync.compare_star_recompute', { project_id: projA.id }));
    await compareStarJobs.recompute(makeJob('sync.compare_star_recompute', { project_id: projB.id }));

    const lastCompareOf = async (personId: number) =>
      (
        await superuser.query<{ last_compare_starred_at: Date | null }>(
          'SELECT last_compare_starred_at FROM person_facts WHERE person_id = $1',
          [personId],
        )
      ).rows[0]?.last_compare_starred_at;

    expect(await lastCompareOf(personA.id)).toEqual(starredAt);
    expect(await lastCompareOf(personB.id)).toEqual(starredAt);

    await superuser.query('DELETE FROM pgboss.job');
    // Remove compare repo on project A.
    const del = await api.request('DELETE', `/api/projects/orbit/compare-repos/${compareA.id}`, { cookie: owner });
    expect(del.status).toBe(204);

    // Row gone on A, kept on B; single job queued with singletonKey compare_star:<projA.id>.
    expect((await superuser.query('SELECT id FROM compare_repos WHERE project_id = $1', [projA.id])).rows).toEqual([]);
    expect((await superuser.query('SELECT id FROM compare_repos WHERE project_id = $1', [projB.id])).rows).toEqual([
      { id: compareB.id },
    ]);
    const { rows: queued } = await superuser.query<{
      data: Record<string, unknown>;
      singleton_key: string | null;
      state: string;
    }>(`SELECT data, singleton_key, state FROM pgboss.job WHERE name = 'sync.compare_star_recompute'`);
    expect(queued).toEqual([
      { data: { project_id: projA.id }, singleton_key: `compare_star:${projA.id}`, state: 'created' },
    ]);

    // Running the job clears last_compare_starred_at for personA and leaves personB untouched.
    await compareStarJobs.recompute(makeJob('sync.compare_star_recompute', { project_id: projA.id }));
    expect(await lastCompareOf(personA.id)).toBeNull();
    expect(await lastCompareOf(personB.id)).toEqual(starredAt);

    // No mode-change route and no `sync.repo_removed` queue exist in v17.
    const patchMode = await api.request('PATCH', `/api/repos/${compareB.id}`, {
      cookie: owner,
      body: { mode: 'own' },
    });
    expect(patchMode.status).toBe(404);
    expect(Object.keys(jobQueues)).not.toContain('sync.repo_removed');
  });
});

describe('T22.5 manual sync (POST /api/projects/:slug/sync)', () => {
  it('T22.5 refuses sync_running while an own_repo pass of the project is running without blocking another project, and refuses installation_not_selected when installation is all or missing', async () => {
    const appA = await makeGithubApp(writer(), {
      ownerGithubId: 710_001,
      ownerLogin: 'acme',
      appId: 2001,
      slug: 'app-acme',
    });
    const appB = await makeGithubApp(writer(), {
      ownerGithubId: 710_002,
      ownerLogin: 'other',
      appId: 2002,
      slug: 'app-other',
    });
    await makeInstallation(writer(), {
      installationId: 801,
      githubAppId: appA.id,
      accountGithubId: 710_001,
      accountLogin: 'acme',
      repositorySelection: 'selected',
    });
    await makeInstallation(writer(), {
      installationId: 802,
      githubAppId: appB.id,
      accountGithubId: 710_002,
      accountLogin: 'other',
      repositorySelection: 'all',
    });

    const projA = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 73_001,
      repoOwnerGithubId: 710_001,
      repoOwnerLogin: 'acme',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const projA2 = await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      repoGithubId: 73_002,
      repoOwnerGithubId: 710_001,
      repoOwnerLogin: 'acme',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'all-repos',
      repoFullName: 'other/all-repos',
      repoGithubId: 73_003,
      repoOwnerGithubId: 710_002,
      repoOwnerLogin: 'other',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'disconnected',
      repoFullName: 'noapp/repo',
      repoGithubId: 73_004,
      repoOwnerGithubId: 710_999,
      repoOwnerLogin: 'noapp',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });

    // Running own_repo pass on orbit -> 409 sync_running on orbit, while beacon succeeds (202).
    await writer().transaction((tx) => openRun(tx, { projectId: projA.id, kind: 'own_repo' }, TEST_NOW));
    const running = await api.request('POST', '/api/projects/orbit/sync', { cookie: owner });
    expect(running.status).toBe(409);
    expect(await running.json()).toMatchObject({ code: 'sync_running' });

    const otherOk = await api.request('POST', '/api/projects/beacon/sync', { cookie: owner });
    expect(otherOk.status).toBe(202);
    const { rows: jobs } = await superuser.query<{ data: Record<string, unknown> }>(
      `SELECT data FROM pgboss.job WHERE name = 'sync.own_repo'`,
    );
    expect(jobs).toEqual([{ data: { project_id: projA2.id } }]);

    // Installation with repository_selection = 'all' or missing App -> 409 installation_not_selected.
    for (const slug of ['all-repos', 'disconnected']) {
      const refused = await api.request('POST', `/api/projects/${slug}/sync`, { cookie: owner });
      expect(refused.status, slug).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'installation_not_selected' });
    }

    // Member receives 403 forbidden_role.
    const byMember = await api.request('POST', '/api/projects/beacon/sync', { cookie: member });
    expect(byMember.status).toBe(403);
    expect(await byMember.json()).toMatchObject({ code: 'forbidden_role' });
  });
});

describe('T22.13 mcp_server_name per project (#108, #110, #117)', () => {
  it('T22.13 a new project of slug hookbox gives gitaudience-hookbox; an owner writes ga-prod and My_Server2, given back by GET /api/projects/:slug', async () => {
    await makeProject(writer(), {
      slug: 'hookbox',
      repoFullName: 'acme/hookbox',
      mcpServerName: 'gitaudience-hookbox',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    expect((await projectView('hookbox', member)).mcpServerName).toBe('gitaudience-hookbox');
    for (const name of ['ga-prod', 'My_Server2']) {
      const answer = await put('/api/projects/hookbox/mcp-server-name', { mcp_server_name: name });
      expect([answer.status, projectViewSchema.parse(answer.body).mcpServerName]).toEqual([200, name]);
      expect((await projectView('hookbox', member)).mcpServerName).toBe(name);
    }
  });

  it('T22.13 refuses invalid names (-x, _x, a__b, x y, x,Bash, x:y, empty, 57 chars, newline) in API and SQL CHECK; accepts 56 chars; enforces case-insensitive uniqueness (409 mcp_server_name_taken); member gets forbidden_role', async () => {
    const hookbox = await makeProject(writer(), {
      slug: 'hookbox',
      repoFullName: 'acme/hookbox',
      mcpServerName: 'gitaudience-hookbox',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      mcpServerName: 'gitaudience-beacon',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await put('/api/projects/hookbox/mcp-server-name', { mcp_server_name: 'ga-prod' });
    const before = await storedProject('hookbox');
    const refused = ['-x', '_x', 'a__b', 'x y', 'x,Bash', 'x:y', '', 'a'.repeat(57), 'ga\nprod'];
    for (const name of refused) {
      const answer = await put('/api/projects/hookbox/mcp-server-name', { mcp_server_name: name });
      expect([name, answer.status, answer.body.code]).toEqual([name, 400, 'validation']);
      await expect(
        superuser.query('UPDATE projects SET mcp_server_name = $1 WHERE id = $2', [name, hookbox.id]),
        JSON.stringify(name),
      ).rejects.toThrow(/projects_mcp_server_name_check/);
    }
    expect('a'.repeat(56)).toHaveLength(56);
    expect((await put('/api/projects/hookbox/mcp-server-name', { mcp_server_name: 'a'.repeat(56) })).status).toBe(200);
    await put('/api/projects/hookbox/mcp-server-name', { mcp_server_name: 'ga-prod' });

    // Case-insensitive collision with another project -> 409 mcp_server_name_taken.
    const taken = await put('/api/projects/beacon/mcp-server-name', { mcp_server_name: 'GA-Prod' });
    expect([taken.status, taken.body.code]).toEqual([409, 'mcp_server_name_taken']);

    const byMember = await put('/api/projects/hookbox/mcp-server-name', { mcp_server_name: 'other' }, member);
    expect([byMember.status, byMember.body.code]).toEqual([403, 'forbidden_role']);
    expect((await storedProject('hookbox'))?.mcp_server_name).toBe(before?.mcp_server_name);
  });

  it('T22.13 renaming project A resets subagent tool columns and bumps revision on A only (leaving B intact), sets mcp_server_name_changed_at = now, leaves same/refused name unchanged, and keeps tokens valid', async () => {
    const projA = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      mcpServerName: 'gitaudience-orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const projB = await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      mcpServerName: 'gitaudience-beacon',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const earlier = new Date('2026-11-10T08:00:00.000Z');
    await superuser.query(
      `UPDATE projects SET subagent_tools_checked_at = $1, subagent_mode = 'tools', subagent_tools_missing_at = $1,
         mcp_server_name_changed_at = $1 WHERE id IN ($2, $3)`,
      [earlier, projA.id, projB.id],
    );
    const tokenA = await makeMcpToken(db, 'read', projA.id);

    const beforeA = await storedProject('orbit');
    for (const body of [{ mcp_server_name: 'gitaudience-orbit' }, { mcp_server_name: 'a__b' }]) {
      await put('/api/projects/orbit/mcp-server-name', body);
      expect(await storedProject('orbit')).toEqual(beforeA);
    }

    const renamedAt = new Date('2026-11-17T10:00:00.000Z');
    api.clock.set(renamedAt);
    const answer = await put('/api/projects/orbit/mcp-server-name', { mcp_server_name: 'ga-prod' });
    expect(answer.status).toBe(200);
    expect(await storedProject('orbit')).toMatchObject({
      mcp_server_name: 'ga-prod',
      mcp_server_name_changed_at: renamedAt,
      mcp_server_name_revision: 1,
      subagent_tools_checked_at: null,
      subagent_mode: null,
      subagent_tools_missing_at: null,
    });
    // Project B is completely untouched.
    expect(await storedProject('beacon')).toMatchObject({
      mcp_server_name: 'gitaudience-beacon',
      mcp_server_name_changed_at: earlier,
      mcp_server_name_revision: 0,
      subagent_tools_checked_at: earlier,
      subagent_mode: 'tools',
      subagent_tools_missing_at: earlier,
    });

    const viewA = await projectView('orbit', member);
    expect([
      viewA.mcpServerName,
      viewA.mcpServerNameChangedAt,
      viewA.subagentToolsCheckedAt,
      viewA.subagentMode,
      viewA.subagentToolsMissingAt,
    ]).toEqual(['ga-prod', renamedAt.toISOString(), null, null, null]);

    // Existing token stays valid and serverInfo.name remains 'gitaudience'.
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: bearer(tokenA) } }),
    );
    try {
      expect(client.getServerVersion()?.name).toBe('gitaudience');
    } finally {
      await client.close();
    }
  });

  it('T22.13 GET /api/projects/:slug gives subagentMode and the dates of the tools as stored', async () => {
    const project = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const at = new Date('2026-11-12T08:00:00.000Z');
    await superuser.query(
      `UPDATE projects SET subagent_mode = 'fallback', subagent_tools_missing_at = $1 WHERE id = $2`,
      [at, project.id],
    );
    const view = await projectView('orbit', member);
    expect([view.subagentMode, view.subagentToolsCheckedAt, view.subagentToolsMissingAt]).toEqual([
      'fallback',
      null,
      at.toISOString(),
    ]);
  });

  it('T22.13 in demo mode: PUT /api/projects/:slug/mcp-server-name answers demo_read_only', async () => {
    await makeProject(writer(), {
      slug: 'demo-proj',
      repoFullName: 'acme/demo',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const marker = {
      scenario: 'demo',
      seed: 1,
      now: TEST_NOW.toISOString(),
      stage: 'full',
      generator_version: 7,
    };
    await superuser.query('UPDATE instance_settings SET fixture = $1', [JSON.stringify(marker)]);
    const fakeCheck = await startFakeCheck();
    const demoApi = await bootstrapApi({
      source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
      port: 0,
      consoleDir: null,
      checkEndpoint: fakeCheck.endpoint,
    });
    try {
      const base = (await demoApi.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
      const refused = await fetch(`${base}/api/projects/demo-proj/mcp-server-name`, {
        method: 'PUT',
        headers: { Origin: TEST_PUBLIC_URL, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mcp_server_name: 'renamed' }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'demo_read_only' });
    } finally {
      await demoApi.close();
      await fakeCheck.close();
      await superuser.query('UPDATE instance_settings SET fixture = NULL');
    }
  });
});

describe('T16.34 GET /api/projects/:slug/config/export behind the limit guard and in demo mode (#146)', () => {
  it('T16.34 a project blocked by the limit: 403 project_limit_exceeded', async () => {
    await makeGithubApp(writer(), { ownerGithubId: 700_001, ownerLogin: 'acme' });
    const project = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 71_001,
      repoOwnerGithubId: 700_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, superuser, undefined, true, 'orbit');
    expect((await api.request('GET', '/api/projects/orbit/config/export', { cookie: owner })).status).toBe(200);
    await seedOverLimit(project.id, 501);
    fakeCheck.setRepo('acme/orbit', { repoId: 71_001, ownerId: 700_001, stargazerCount: 501, status: 'free' });
    api.app.get(EntitlementService).clearCache();
    const blocked = await api.request('GET', '/api/projects/orbit/config/export', { cookie: member });
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: 'project_limit_exceeded' });
  });

  it('T16.34 in demo mode: the file is downloaded (a read on fictitious data)', async () => {
    await makeProject(writer(), {
      slug: 'demo-proj',
      repoFullName: 'acme/demo',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, superuser, undefined, true, 'demo-proj');
    const marker = { scenario: 'demo', seed: 1, now: TEST_NOW.toISOString(), stage: 'full', generator_version: 7 };
    await superuser.query('UPDATE instance_settings SET fixture = $1', [JSON.stringify(marker)]);
    const demoCheck = await startFakeCheck();
    const demoApi = await bootstrapApi({
      source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
      port: 0,
      consoleDir: null,
      checkEndpoint: demoCheck.endpoint,
    });
    try {
      const base = (await demoApi.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
      const response = await fetch(`${base}/api/projects/demo-proj/config/export`, {
        headers: { Origin: TEST_PUBLIC_URL },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-disposition')).toBe('attachment; filename="gitaudience-demo-proj.json"');
      expect(configExportSchema.parse(await response.json()).project.summary).toBe(testConfig().project.summary);
    } finally {
      await demoApi.close();
      await demoCheck.close();
      await superuser.query('UPDATE instance_settings SET fixture = NULL');
    }
  });
});

describe('T22.14 highlighted_reports per project (#111)', () => {
  it('T22.14 an owner writes ["fact:roles", "overlap"], given back in order without touching another project; [] kept distinct from null; no version, revision or job', async () => {
    await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    expect((await projectView('orbit')).highlightedReports).toBeNull();
    const before = await storedProject('orbit');
    const jobs = await recomputeJobs(superuser);
    const answer = await put('/api/projects/orbit/highlighted-reports', {
      highlighted_reports: ['fact:roles', 'overlap'],
    });
    expect([answer.status, projectViewSchema.parse(answer.body).highlightedReports]).toEqual([
      200,
      ['fact:roles', 'overlap'],
    ]);
    expect((await projectView('orbit', member)).highlightedReports).toEqual(['fact:roles', 'overlap']);
    expect((await projectView('beacon', member)).highlightedReports).toBeNull();

    expect((await put('/api/projects/orbit/highlighted-reports', { highlighted_reports: [] })).status).toBe(200);
    expect((await projectView('orbit')).highlightedReports).toEqual([]);
    const after = await storedProject('orbit');
    expect([after?.config_version, after?.config_draft_revision, after?.profiles_revision]).toEqual([
      before?.config_version,
      before?.config_draft_revision,
      before?.profiles_revision,
    ]);
    const { rows } = await superuser.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pgboss.job WHERE state = 'created'`,
    );
    expect([rows[0]?.n, await recomputeJobs(superuser)]).toEqual([0, jobs]);
  });

  it('T22.14 refuses unknown keys, evolution/geo, invalid fact: keys, duplicates and 33 keys (validation, nothing written); accepts 32 keys and absent fact: keys; tolerates retired keys on read; member gets forbidden_role', async () => {
    await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await put('/api/projects/orbit/highlighted-reports', { highlighted_reports: ['overlap'] });
    const many = Array.from({ length: 31 }, (_, k) => `fact:f${k}`).concat(['overlap', 'companies']);
    expect(many).toHaveLength(33);
    for (const reports of [
      ['composition'],
      ['fit'],
      ['evolution'],
      ['geo'],
      ['fact:Roles'],
      ['fact:'],
      ['overlap', 'overlap'],
      many,
    ]) {
      const answer = await put('/api/projects/orbit/highlighted-reports', { highlighted_reports: reports });
      expect([reports[0], answer.status, answer.body.code]).toEqual([reports[0], 400, 'validation']);
    }
    expect((await projectView('orbit')).highlightedReports).toEqual(['overlap']);
    expect((await put('/api/projects/orbit/highlighted-reports', { highlighted_reports: many.slice(1) })).status).toBe(
      200,
    );
    const absent = await put('/api/projects/orbit/highlighted-reports', {
      highlighted_reports: ['fact:budget', 'companies'],
    });
    expect([absent.status, projectViewSchema.parse(absent.body).highlightedReports]).toEqual([
      200,
      ['fact:budget', 'companies'],
    ]);
    // Tolérance en lecture pour d'anciennes valeurs stockées directement en base (#128).
    await superuser.query('UPDATE projects SET highlighted_reports = $1::jsonb WHERE slug = $2', [
      JSON.stringify(['fact:budget', 'evolution', 'companies', 'geo']),
      'orbit',
    ]);
    expect((await projectView('orbit')).highlightedReports).toEqual(['fact:budget', 'companies']);
    const byMember = await put('/api/projects/orbit/highlighted-reports', { highlighted_reports: [] }, member);
    expect([byMember.status, byMember.body.code]).toEqual([403, 'forbidden_role']);
    expect((await projectView('orbit')).highlightedReports).toEqual(['fact:budget', 'companies']);
  });

  it('T22.14 a publication removing roles removes fact:roles in its transaction on that project only, and republishing roles does not bring it back', async () => {
    await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, superuser, undefined, true, 'orbit');
    await publishV1(api, owner, superuser, undefined, true, 'beacon');
    await put('/api/projects/orbit/highlighted-reports', { highlighted_reports: ['fact:roles', 'overlap'] });
    await put('/api/projects/beacon/highlighted-reports', { highlighted_reports: ['fact:roles', 'companies'] });

    const publish = async (facts: ReturnType<typeof testConfig>['facts']) => {
      const draftRevision = await putDraft(api, owner, { ...testConfig(), facts, draft_profiles: [] }, 'orbit');
      const response = await api.request('POST', '/api/projects/orbit/config/publish', {
        cookie: owner,
        body: { draft_revision: draftRevision },
      });
      expect(response.status).toBe(201);
    };

    await publish(testConfig().facts.filter((fact) => fact.key !== 'roles'));
    expect((await projectView('orbit')).highlightedReports).toEqual(['overlap']);
    expect((await projectView('beacon')).highlightedReports).toEqual(['fact:roles', 'companies']);

    await publish(testConfig().facts);
    expect((await projectView('orbit')).highlightedReports).toEqual(['overlap']);
  });
});

describe('T22.19 per-project agent_client (PUT /api/projects/:slug/agent-client, model §2.1, §2.6, §4.8, #125)', () => {
  async function configState(slug: string, cookie = owner) {
    const response = await api.request('GET', `/api/projects/${slug}/config`, { cookie });
    expect(response.status).toBe(200);
    return configStateViewSchema.parse(await response.json());
  }

  it('T22.19 defaults to claude in GET /api/projects and GET /api/projects/:slug; owner switches to codex and agy recalibrating subagents defaults atomically while keeping parallel and other fields; idempotent on same client; member gets forbidden_role; invalid value gets validation', async () => {
    const orbit = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, superuser, undefined, true, 'orbit');
    // Customize parallel = 3 and summary in published v2 so we verify parallel & other fields survive client switch.
    const customRev = await putDraft(
      api,
      owner,
      {
        ...testConfig(),
        project: { summary: 'Custom summary preserved.' },
        subagents: { ...defaultSubagentsFor('claude', 3) },
      },
      'orbit',
    );
    expect(
      (
        await api.request('POST', '/api/projects/orbit/config/publish', {
          cookie: owner,
          body: { draft_revision: customRev },
        })
      ).status,
    ).toBe(201);

    // Defaults to claude in both GET /api/projects and GET /api/projects/:slug.
    const listRes = await api.request('GET', '/api/projects', { cookie: owner });
    expect(listRes.status).toBe(200);
    expect(projectListViewSchema.parse(await listRes.json()).projects.map((p) => [p.slug, p.agentClient])).toEqual([
      ['orbit', 'claude'],
      ['beacon', 'claude'],
    ]);
    expect((await projectView('orbit', member)).agentClient).toBe('claude');

    // Member gets 403 forbidden_role; invalid client gets 400 validation.
    const byMember = await put('/api/projects/orbit/agent-client', { agent_client: 'codex' }, member);
    expect([byMember.status, byMember.body.code]).toEqual([403, 'forbidden_role']);
    const invalid = await put('/api/projects/orbit/agent-client', { agent_client: 'cursor' });
    expect([invalid.status, invalid.body.code]).toEqual([400, 'validation']);
    expect((await projectView('orbit')).agentClient).toBe('claude');

    // Idempotent PUT with same client changes nothing (revision stays identical, no draft created).
    const beforeSame = await configState('orbit');
    expect(beforeSame.draft).toBeNull();
    const same = await put('/api/projects/orbit/agent-client', { agent_client: 'claude' });
    expect([same.status, projectViewSchema.parse(same.body).agentClient]).toEqual([200, 'claude']);
    expect((await configState('orbit')).draftRevision).toBe(beforeSame.draftRevision);
    expect((await configState('orbit')).draft).toBeNull();

    // Switch claude -> codex: persists agent_client = codex and recalibrates draft subagents while preserving parallel = 3 and summary; beacon untouched.
    const toCodex = await put('/api/projects/orbit/agent-client', { agent_client: 'codex' });
    expect([toCodex.status, projectViewSchema.parse(toCodex.body).agentClient]).toEqual([200, 'codex']);
    expect((await projectView('beacon')).agentClient).toBe('claude');

    const codexConfig = await configState('orbit');
    expect(codexConfig.draftRevision).toBe(beforeSame.draftRevision + 1);
    expect(codexConfig.draft?.subagents).toEqual(defaultSubagentsFor('codex', 3));
    expect(codexConfig.draft?.project.summary).toBe('Custom summary preserved.');
    // Published version is not altered automatically.
    expect(codexConfig.published?.config.subagents).toEqual(defaultSubagentsFor('claude', 3));

    // Switch codex -> agy: drops subagent effort and uses agy defaults (pro / pro) while keeping parallel = 3.
    const toAgy = await put('/api/projects/orbit/agent-client', { agent_client: 'agy' });
    expect([toAgy.status, projectViewSchema.parse(toAgy.body).agentClient]).toEqual([200, 'agy']);
    const agyConfig = await configState('orbit');
    expect(agyConfig.draft?.subagents).toEqual(defaultSubagentsFor('agy', 3));
    expect(agyConfig.draft?.subagents.crawl.effort).toBeUndefined();
    expect(agyConfig.draft?.subagents.decision.effort).toBeUndefined();

    // Switch back agy -> claude (matching published config): draft collapses cleanly back to null.
    const backToClaude = await put('/api/projects/orbit/agent-client', { agent_client: 'claude' });
    expect([backToClaude.status, projectViewSchema.parse(backToClaude.body).agentClient]).toEqual([200, 'claude']);
    expect((await configState('orbit')).draft).toBeNull();

    // Changing agent_client never resets mcp_server_name_revision or subagent_tools_checked_at.
    const checkedAt = new Date('2026-11-12T08:00:00.000Z');
    await superuser.query(`UPDATE projects SET subagent_tools_checked_at = $1, subagent_mode = 'tools' WHERE id = $2`, [
      checkedAt,
      orbit.id,
    ]);
    await put('/api/projects/orbit/agent-client', { agent_client: 'codex' });
    expect(await storedProject('orbit')).toMatchObject({
      subagent_tools_checked_at: checkedAt,
      subagent_mode: 'tools',
    });
  });

  it('T22.19 during onboarding: switching client before step 2 affects ai-import defaults, and switching after step 2 recalibrates the pre-publish draft while preserving draft_profiles and parallel', async () => {
    await makeProject(writer(), {
      slug: 'fresh',
      repoFullName: 'acme/fresh',
      onboardingStep: 2,
    });

    // Switch client at step 2 (before any draft exists): succeeds without creating a draft.
    const preImport = await put('/api/projects/fresh/agent-client', { agent_client: 'codex' });
    expect([preImport.status, projectViewSchema.parse(preImport.body).agentClient]).toEqual([200, 'codex']);
    expect((await configState('fresh')).draft).toBeNull();

    // Step 2 ai-import creates the draft with codex subagents defaults!
    const imported = await api.request('POST', '/api/projects/fresh/onboarding/ai-import', {
      cookie: owner,
      body: {
        ai_goals: ['customers'],
        data: {
          project: { summary: 'Fresh open-source project.' },
          alternatives: ['Rival'],
          facts: [
            {
              key: 'decision_maker',
              label: 'Decision maker',
              description: 'Can buy the tool.',
              type: 'bool',
              scope: 'person',
            },
          ],
          profiles: [
            {
              name: 'Buyer',
              description: 'Decision makers.',
              focus: [{ fact_key: 'decision_maker' }],
            },
          ],
        },
      },
    });
    expect(imported.status).toBe(200);
    const afterImport = await configState('fresh');
    expect(afterImport.draft?.subagents).toEqual(defaultSubagentsFor('codex', 5));
    expect(afterImport.draft?.draft_profiles).toHaveLength(1);

    // Switch codex -> agy during onboarding (step 3): recalibrates draft subagents and keeps draft_profiles intact.
    const toAgy = await put('/api/projects/fresh/agent-client', { agent_client: 'agy' });
    expect([toAgy.status, projectViewSchema.parse(toAgy.body).agentClient]).toEqual([200, 'agy']);
    const afterAgy = await configState('fresh');
    expect(afterAgy.draft?.subagents).toEqual(defaultSubagentsFor('agy', 5));
    expect(afterAgy.draft?.draft_profiles).toHaveLength(1);
    expect(afterAgy.draft?.project.summary).toBe('Fresh open-source project.');
  });

  it('T16.29 T22.19 a published version and a draft stored with a retired light model are read back with the defaults of their roles, a draft that still names one is accepted and stored with the defaults, and publishing it never writes it (#142)', async () => {
    const orbit = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, superuser, undefined, true, 'orbit');
    // A project set before #142: its published version and its draft name the light models, as stored then.
    const retired = { crawl: { model: 'haiku', effort: 'low' }, decision: { model: 'gpt-6-luna' }, parallel: 4 };
    await superuser.query(
      `UPDATE config_versions SET config = jsonb_set(config, '{subagents}', $1::jsonb) WHERE project_id = $2`,
      [JSON.stringify({ ...retired, web_search: false }), orbit.id],
    );
    const published = await configState('orbit');
    expect(published.published?.config.subagents).toEqual({
      crawl: { model: 'sonnet', effort: 'medium' },
      decision: { model: 'gpt-6.2-astra', effort: 'medium' },
      parallel: 4,
      web_search: false,
    });

    // A draft sent with a light model is not refused: it is stored with the defaults of its roles.
    const revision = await putDraft(
      api,
      owner,
      { ...testConfig(), subagents: { ...retired, crawl: { model: 'flash' }, web_search: false } },
      'orbit',
    );
    const draft = await configState('orbit');
    expect(draft.draft?.subagents).toEqual({
      crawl: { model: 'pro' },
      decision: { model: 'gpt-6.2-astra', effort: 'medium' },
      parallel: 4,
      web_search: false,
    });
    const { rows: drafts } = await superuser.query<{ config_draft: unknown }>(
      'SELECT config_draft FROM projects WHERE id = $1',
      [orbit.id],
    );
    expect(JSON.stringify(drafts[0]?.config_draft)).not.toMatch(/haiku|luna|flash/);

    // A draft stored before #142 is read back with the defaults, and its publication writes the defaults.
    await superuser.query(
      `UPDATE projects SET config_draft = jsonb_set(config_draft, '{subagents}', $1::jsonb) WHERE id = $2`,
      [JSON.stringify({ ...retired, parallel: 6, web_search: false }), orbit.id],
    );
    expect((await configState('orbit')).draft?.subagents.crawl).toEqual({ model: 'sonnet', effort: 'medium' });
    const publish = await api.request('POST', '/api/projects/orbit/config/publish', {
      cookie: owner,
      body: { draft_revision: revision },
    });
    expect(publish.status).toBe(201);
    const { rows: versions } = await superuser.query<{ config: unknown }>(
      'SELECT config FROM config_versions WHERE project_id = $1 ORDER BY version DESC LIMIT 1',
      [orbit.id],
    );
    expect(JSON.stringify(versions[0]?.config)).not.toMatch(/haiku|luna|flash/);
  });
});
