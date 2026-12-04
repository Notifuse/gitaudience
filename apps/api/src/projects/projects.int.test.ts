import { createDb } from '@gitaudience/db';
import { raiseAlert } from '@gitaudience/db/alerts/write';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { openRun } from '@gitaudience/db/runs/write';
import { writeOwnRepoLot } from '@gitaudience/db/sync/write';
import {
  alertBannerViewSchema,
  apiTokenCreatedViewSchema,
  companyListViewSchema,
  PROJECT_ONBOARDING_DONE,
  personListViewSchema,
  personViewSchema,
  projectDeleteViewSchema,
  projectListViewSchema,
  projectViewSchema,
  reviewQueueViewSchema,
  savedFilterListViewSchema,
} from '@gitaudience/shared';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubApp,
  makeGithubRepo,
  makeInstallation,
  makeLock,
  makeLockDossier,
  makeMember,
  makePayload,
  makePerson,
  makePersonEmail,
  makeProject,
  makeStar,
  makeStarredRead,
} from '@test/factories/index.js';
import { FakeAgent, minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import { publishV1, testConfig, testDraftProfiles } from '@test/support/config.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * Multi-project CRUD, unfinished visibility, deletion + cascade + lock order,
 * `mcp_server_name` uniqueness & proof resets, and full cross-project REST +
 * MCP isolation (fiches 04 & 24: T24.2–T24.7, T04.24).
 */

const MINUTE = 60_000;
const at = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * MINUTE);

let db: TestDatabase;
let sql: pg.Pool;
let api: TestApi;
let owner: string;
let member: string;
let ownerId: number;
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  api = await startTestApi(db);
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await makeMember(createDb(db.pool('api')), { email: 'member@example.com', role: 'member' });
  member = await logIn(api, 'member@example.com');
  const { rows } = await sql.query<{ id: number }>('SELECT id FROM members WHERE email = $1', [TEST_ROOT_EMAIL]);
  ownerId = rows[0]?.id ?? 0;
});
afterAll(async () => {
  await api.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    'TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, people, alerts, api_tokens RESTART IDENTITY CASCADE',
  );
  await sql.query('DELETE FROM pgboss.job');
  api.clock.set(TEST_NOW);
});

describe('project creation, listing, visibility and deletion (T24.2–T24.6)', () => {
  it('T24.2 creates projects with deterministic slug/mcp_server_name collision fallback, private/duplicate checks, and lists them sorted by created_at ASC, id ASC', async () => {
    const app1 = await makeGithubApp(writer(), {
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      appId: 1001,
      slug: 'app-acme',
    });
    const app2 = await makeGithubApp(writer(), {
      ownerGithubId: 900_002,
      ownerLogin: 'beta',
      appId: 1002,
      slug: 'app-beta',
    });
    await makeInstallation(writer(), {
      installationId: 71,
      githubAppId: app1.id,
      accountGithubId: 900_001,
      accountLogin: 'acme',
      repositories: [
        {
          githubId: 101,
          ownerId: 900_001,
          fullName: 'acme/app',
          description: null,
          stargazerCount: 10,
          isPrivate: false,
        },
        {
          githubId: 102,
          ownerId: 900_001,
          fullName: 'acme/settings',
          description: null,
          stargazerCount: 20,
          isPrivate: false,
        },
      ],
    });
    await makeInstallation(writer(), {
      installationId: 72,
      githubAppId: app2.id,
      accountGithubId: 900_002,
      accountLogin: 'beta',
      repositories: [
        {
          githubId: 201,
          ownerId: 900_002,
          fullName: 'beta/app',
          description: null,
          stargazerCount: 30,
          isPrivate: false,
        },
      ],
    });

    // 1. acme/app → slug `app`
    const p1 = projectViewSchema.parse(
      await (await api.request('POST', '/api/projects', { cookie: owner, body: { full_name: 'acme/app' } })).json(),
    );
    expect(p1).toMatchObject({ slug: 'app', mcpServerName: 'gitaudience-app', onboardingStep: 2 });

    // 2. acme/settings (reserved slug `settings`!) → falls back to `acme-settings`
    api.clock.set(at(5));
    const p2 = projectViewSchema.parse(
      await (
        await api.request('POST', '/api/projects', { cookie: owner, body: { full_name: 'acme/settings' } })
      ).json(),
    );
    expect(p2).toMatchObject({ slug: 'acme-settings', mcpServerName: 'gitaudience-acme-settings' });

    // 3. beta/app (collides with `app`!) → falls back to `beta-app`
    api.clock.set(at(10));
    const p3 = projectViewSchema.parse(
      await (await api.request('POST', '/api/projects', { cookie: owner, body: { full_name: 'beta/app' } })).json(),
    );
    expect(p3).toMatchObject({ slug: 'beta-app', mcpServerName: 'gitaudience-beta-app' });

    // Listed in created_at ASC, id ASC order.
    const listed = projectListViewSchema.parse(
      await (await api.request('GET', '/api/projects', { cookie: owner })).json(),
    );
    expect(listed.projects.map((p) => p.slug)).toEqual(['app', 'acme-settings', 'beta-app']);

    // PUT /api/projects/:slug/highlighted-reports updates independently per project.
    const hrResp = await api.request('PUT', '/api/projects/app/highlighted-reports', {
      cookie: owner,
      body: { highlighted_reports: ['overlap', 'companies'] },
    });
    expect(hrResp.status).toBe(200);
    expect(projectViewSchema.parse(await hrResp.json()).highlightedReports).toEqual(['overlap', 'companies']);
    const otherView = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/beta-app', { cookie: owner })).json(),
    );
    expect(otherView.highlightedReports).toBeNull();
  });

  it('T24.2 refuses 0-stargazer repos (409 repo_no_stargazers), accepts 1-stargazer repos, enforces private → already_project → no_stargazers priority, and keeps existing empty projects valid', async () => {
    const app = await makeGithubApp(writer(), {
      ownerGithubId: 900_010,
      ownerLogin: 'acme',
      appId: 1010,
      slug: 'app-acme',
    });
    await makeInstallation(writer(), {
      installationId: 79,
      githubAppId: app.id,
      accountGithubId: 900_010,
      accountLogin: 'acme',
      repositories: [
        {
          githubId: 301,
          ownerId: 900_010,
          fullName: 'acme/zero-public',
          description: null,
          stargazerCount: 0,
          isPrivate: false,
        },
        {
          githubId: 302,
          ownerId: 900_010,
          fullName: 'acme/zero-private',
          description: null,
          stargazerCount: 0,
          isPrivate: true,
        },
        {
          githubId: 303,
          ownerId: 900_010,
          fullName: 'acme/one-star',
          description: null,
          stargazerCount: 1,
          isPrivate: false,
        },
      ],
    });

    // 1. Public 0-stargazer repo → 409 repo_no_stargazers, no project and no jobs created.
    const zeroPublic = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/zero-public' },
    });
    expect(zeroPublic.status).toBe(409);
    expect(await zeroPublic.json()).toMatchObject({ code: 'repo_no_stargazers' });
    expect((await sql.query('SELECT count(*)::int AS n FROM projects')).rows).toEqual([{ n: 0 }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM pgboss.job')).rows).toEqual([{ n: 0 }]);

    // 2. Priority: private + 0 stars → repo_private wins over repo_no_stargazers.
    const zeroPrivate = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/zero-private' },
    });
    expect(zeroPrivate.status).toBe(409);
    expect(await zeroPrivate.json()).toMatchObject({ code: 'repo_private' });

    // 3. Public 1-stargazer repo → accepted (201).
    const oneStar = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/one-star' },
    });
    expect(oneStar.status).toBe(201);
    const created = projectViewSchema.parse(await oneStar.json());
    expect(created).toMatchObject({ slug: 'one-star', stargazerCountApi: 1 });

    // 4. Priority: already_project + 0 stars → repo_already_project wins over repo_no_stargazers;
    //    and existing project whose stargazerCount drops to 0 remains readable and valid.
    await sql.query(
      `UPDATE github_installations
       SET repositories = jsonb_set(repositories, '{2,stargazerCount}', '0'::jsonb)
       WHERE installation_id = 79`,
    );
    await sql.query(`UPDATE projects SET stargazer_count_api = 0 WHERE id = $1`, [created.id]);
    const existingView = await api.request('GET', '/api/projects/one-star', { cookie: owner });
    expect(existingView.status).toBe(200);
    expect(projectViewSchema.parse(await existingView.json()).stargazerCountApi).toBe(0);

    const dupZero = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/one-star' },
    });
    expect(dupZero.status).toBe(409);
    expect(await dupZero.json()).toMatchObject({ code: 'repo_already_project' });

    // 5. Priority: private + already_project → repo_private wins over repo_already_project.
    await sql.query(
      `UPDATE github_installations
       SET repositories = jsonb_set(repositories, '{2,isPrivate}', 'true'::jsonb)
       WHERE installation_id = 79`,
    );
    const privDup = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/one-star' },
    });
    expect(privDup.status).toBe(409);
    expect(await privDup.json()).toMatchObject({ code: 'repo_private' });
  });

  it('T24.3 same github_id on two projects yields independent people: enrichment, note, label, override, E21 email removal and E20 exclusion on A never affect B', async () => {
    const projA = await makeProject(writer(), {
      slug: 'alpha',
      repoFullName: 'acme/alpha',
      repoGithubId: 101,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const projB = await makeProject(writer(), {
      slug: 'beta',
      repoFullName: 'beta/beta',
      repoGithubId: 202,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, sql, { ...testConfig(), draft_profiles: testDraftProfiles() }, true, 'alpha');
    await publishV1(api, owner, sql, { ...testConfig(), draft_profiles: testDraftProfiles() }, true, 'beta');

    const personA = await makePerson(writer(), {
      projectId: projA.id,
      githubId: 777_123,
      login: 'alice',
      email: 'alice@shared.example',
    });
    const personB = await makePerson(writer(), {
      projectId: projB.id,
      githubId: 777_123,
      login: 'alice',
      email: 'alice@shared.example',
    });
    await makePersonEmail(writer(), { projectId: projA.id, personId: personA.id, emailNorm: 'alice@shared.example' });
    await makePersonEmail(writer(), { projectId: projB.id, personId: personB.id, emailNorm: 'alice@shared.example' });
    await makeEnrichment(writer(), {
      projectId: projA.id,
      personId: personA.id,
      reviewState: 'ok',
      payload: makePayload({ employer: { name: 'AlphaOnly', domain: 'alpha.example', source: 's1' } }),
    });

    // Mutate A: note, label, override, E21 email removal, then E20 deletion/exclusion.
    expect(
      (
        await api.request('PUT', `/api/projects/alpha/people/${personA.id}/notes`, {
          cookie: owner,
          body: { body: 'Note on A' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request('POST', `/api/projects/alpha/people/${personA.id}/labels`, {
          cookie: owner,
          body: { label: 'vip-a' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request('PUT', `/api/projects/alpha/people/${personA.id}/overrides/facts.decision_maker`, {
          cookie: owner,
          body: { value: true },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request('POST', `/api/projects/alpha/people/${personA.id}/emails/remove`, {
          cookie: owner,
          body: { email: 'alice@shared.example' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request('DELETE', `/api/projects/alpha/people/${personA.id}`, {
          cookie: owner,
          body: { confirmation: 'alice' },
        })
      ).status,
    ).toBe(200);

    // Person A is gone and excluded in A; Person B is completely intact in B.
    expect((await api.request('GET', `/api/projects/alpha/people/${personA.id}`, { cookie: owner })).status).toBe(404);
    const { rows: excluded } = await sql.query<{ project_id: number; github_id: string }>(
      'SELECT project_id, github_id::text FROM excluded_people ORDER BY project_id',
    );
    expect(excluded).toEqual([{ project_id: projA.id, github_id: '777123' }]);

    const viewB = personViewSchema.parse(
      await (await api.request('GET', `/api/projects/beta/people/${personB.id}`, { cookie: owner })).json(),
    );
    expect(viewB.login).toBe('alice');
    expect(viewB.notes).toEqual([]);
    expect(viewB.labels).toEqual([]);
    expect(viewB.emails.map((e) => e.email)).toEqual(['alice@shared.example']);
    expect(viewB.enrichState).toBe('pending');
    expect((await sql.query('SELECT overrides FROM people WHERE id = $1', [personB.id])).rows).toEqual([
      { overrides: {} },
    ]);
  });

  it('T24.4 unfinished projects (onboarding_step < 9) are visible to owner and invisible (404 not_found) to member while finished projects stay usable', async () => {
    await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'draft-proj',
      repoFullName: 'acme/draft',
      onboardingStep: 3,
    });

    const ownerList = projectListViewSchema.parse(
      await (await api.request('GET', '/api/projects', { cookie: owner })).json(),
    );
    expect(ownerList.projects.map((p) => p.slug)).toEqual(['orbit', 'draft-proj']);

    const memberList = projectListViewSchema.parse(
      await (await api.request('GET', '/api/projects', { cookie: member })).json(),
    );
    expect(memberList.projects.map((p) => p.slug)).toEqual(['orbit']);

    // Member can read finished project `orbit`.
    expect((await api.request('GET', '/api/projects/orbit', { cookie: member })).status).toBe(200);
    expect((await api.request('GET', '/api/projects/orbit/people', { cookie: member })).status).toBe(200);

    // Member gets 404 not_found on every read/annotate/export route of unfinished project `draft-proj` and on unknown slugs.
    for (const path of [
      '/api/projects/draft-proj',
      '/api/projects/draft-proj/people',
      '/api/projects/draft-proj/companies',
      '/api/projects/draft-proj/reports/dashboard',
      '/api/projects/draft-proj/alerts',
      '/api/projects/draft-proj/compare-repos',
      '/api/projects/draft-proj/tokens',
      '/api/projects/draft-proj/export.csv',
      '/api/projects/does-not-exist',
      '/api/projects/INVALID_SLUG/people',
    ]) {
      const resp = await api.request('GET', path, { cookie: member });
      expect(resp.status, path).toBe(404);
      expect(await resp.json(), path).toMatchObject({ code: 'not_found' });
    }

    // Owner CAN read the unfinished project.
    expect((await api.request('GET', '/api/projects/draft-proj', { cookie: owner })).status).toBe(200);
  });

  it('T24.5 DELETE /api/projects/:slug enforces owner role and exact slug confirmation, cascades all intra-project data, preserves github_apps, members, github_repos and other projects', async () => {
    const app = await makeGithubApp(writer(), { ownerGithubId: 900_001, ownerLogin: 'acme' });
    await makeInstallation(writer(), {
      installationId: 71,
      githubAppId: app.id,
      accountGithubId: 900_001,
      accountLogin: 'acme',
      repositories: [
        {
          githubId: 11,
          ownerId: 900_001,
          fullName: 'acme/orbit',
          description: null,
          stargazerCount: 10,
          isPrivate: false,
        },
        {
          githubId: 12,
          ownerId: 900_001,
          fullName: 'acme/beacon',
          description: null,
          stargazerCount: 20,
          isPrivate: false,
        },
      ],
    });
    const orbit = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const beacon = await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      repoGithubId: 12,
      repoOwnerGithubId: 900_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, sql, undefined, true, 'orbit');
    await publishV1(api, owner, sql, undefined, true, 'beacon');

    // Populate orbit & beacon with people, stars, starred_reads, audience_stars, enrichments, locks, dossiers, tokens, compare_repos, alerts.
    const rival = await makeGithubRepo(writer(), { githubId: 99, fullName: 'knadh/listmonk' });
    for (const proj of [orbit, beacon]) {
      const person = await makePerson(writer(), { projectId: proj.id, githubId: 500_001, login: 'shared-user' });
      await makeStar(writer(), { projectId: proj.id, personId: person.id });
      await makeStarredRead(writer(), { projectId: proj.id, personId: person.id, state: 'complete' });
      await makeAudienceStar(writer(), { projectId: proj.id, personId: person.id, repoId: rival.id });
      await makeCompareRepo(writer(), {
        projectId: proj.id,
        fullName: rival.fullName,
        githubId: rival.githubId,
        githubRepoId: rival.id,
      });
      await makeEnrichment(writer(), {
        projectId: proj.id,
        personId: person.id,
        payload: makePayload({ employer: { name: 'Acme', domain: 'acme.example', source: 's1' } }),
      });
      const lock = await makeLock(writer(), { projectId: proj.id, personId: person.id });
      await makeLockDossier(writer(), { personId: person.id, lockId: lock.lockId });
      await makeMcpToken(db, 'agent', proj.id);
      await writer().transaction((tx) =>
        raiseAlert(
          tx,
          new RecordingJobSink(),
          { scope: { projectId: proj.id }, kind: 'repo_private', key: proj.repoFullName },
          TEST_NOW,
        ),
      );
      await writer().transaction((tx) => recomputeCompanies(tx, proj.id, TEST_NOW));
    }

    // Member gets 403 forbidden_role.
    const byMember = await api.request('DELETE', '/api/projects/orbit', {
      cookie: member,
      body: { confirmation: 'orbit' },
    });
    expect(byMember.status).toBe(403);
    expect(await byMember.json()).toMatchObject({ code: 'forbidden_role' });

    // Wrong confirmation gets 400 validation.
    const badConfirm = await api.request('DELETE', '/api/projects/orbit', {
      cookie: owner,
      body: { confirmation: 'ORBIT' },
    });
    expect(badConfirm.status).toBe(400);
    expect(await badConfirm.json()).toMatchObject({ code: 'validation' });

    const membersBefore = Number((await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM members')).rows[0]?.n);

    // Exact confirmation deletes `orbit` and cascades cleanly.
    const deleted = await api.request('DELETE', '/api/projects/orbit', {
      cookie: owner,
      body: { confirmation: 'orbit' },
    });
    expect(deleted.status).toBe(200);
    expect(projectDeleteViewSchema.parse(await deleted.json())).toEqual({ deleted: true });

    // Every orbit row is gone; every beacon row, github_app, installation, member and github_repos row stays intact.
    for (const table of [
      'people',
      'stars',
      'starred_reads',
      'audience_stars',
      'enrichments',
      'locks',
      'api_tokens',
      'compare_repos',
      'companies',
      'config_versions',
      'target_profiles',
      'alerts',
    ]) {
      const { rows } = await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [
        orbit.id,
      ]);
      expect(rows[0]?.n, `${table} for deleted orbit`).toBe(0);
      const { rows: kept } = await sql.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`,
        [beacon.id],
      );
      expect(kept[0]?.n, `${table} for kept beacon`).toBeGreaterThan(0);
    }
    expect((await sql.query('SELECT count(*)::int AS n FROM github_apps')).rows).toEqual([{ n: 1 }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM github_installations')).rows).toEqual([{ n: 1 }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM members')).rows).toEqual([{ n: membersBefore }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM github_repos')).rows[0]?.n).toBeGreaterThanOrEqual(3);

    // Deleting the last remaining project keeps Apps & members and allows recreating a project on the same App.
    expect(
      (await api.request('DELETE', '/api/projects/beacon', { cookie: owner, body: { confirmation: 'beacon' } })).status,
    ).toBe(200);
    expect((await sql.query('SELECT count(*)::int AS n FROM projects')).rows).toEqual([{ n: 0 }]);
    expect((await sql.query('SELECT count(*)::int AS n FROM github_apps')).rows).toEqual([{ n: 1 }]);
    const recreated = await api.request('POST', '/api/projects', { cookie: owner, body: { full_name: 'acme/orbit' } });
    expect(recreated.status).toBe(201);
  });

  it('T24.6 concurrent DELETE /api/projects/:slug and sync/lifecycle writes respect people → projects lock order without AB/BA deadlock', async () => {
    const project = await makeProject(writer(), {
      slug: 'race',
      repoFullName: 'acme/race',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const run = await writer().transaction((tx) => openRun(tx, { projectId: project.id, kind: 'own_repo' }, TEST_NOW));
    const stargazers = Array.from({ length: 40 }, (_, idx) => ({
      githubId: 700_000 + idx,
      login: `racer${idx}`,
      name: null,
      bio: null,
      company: null,
      blog: null,
      location: null,
      twitter: null,
      email: null,
      followers: 2,
      publicRepos: 2,
      githubCreatedAt: new Date('2020-01-01T00:00:00Z'),
      starredAt: TEST_NOW,
    }));
    await writer().transaction((tx) =>
      writeOwnRepoLot(
        tx,
        new RecordingJobSink(),
        { runId: run.id, projectId: project.id, stargazers, pages: 1, cost: 1 },
        TEST_NOW,
      ),
    );
    const { rows: peopleRows } = await sql.query<{ id: number }>(
      'SELECT id FROM people WHERE project_id = $1 ORDER BY id',
      [project.id],
    );
    const firstPersonId = peopleRows[0]?.id ?? 0;

    // Run concurrent writes (lot rewrite + person event) alongside DELETE /api/projects/race: none may deadlock.
    const [delResp, lotOutcome, eventOutcome] = await Promise.all([
      api.request('DELETE', '/api/projects/race', { cookie: owner, body: { confirmation: 'race' } }),
      writer()
        .transaction((tx) =>
          writeOwnRepoLot(
            tx,
            new RecordingJobSink(),
            { runId: run.id, projectId: project.id, stargazers, pages: 1, cost: 1 },
            at(1),
          ),
        )
        .catch((err: unknown) => err),
      writer()
        .transaction((tx) =>
          applyPersonEvent(tx, new RecordingJobSink(), {
            projectId: project.id,
            personId: firstPersonId,
            event: { type: 'relaunched', actor: ownerId },
            now: at(1),
          }),
        )
        .catch((err: unknown) => err),
    ]);
    expect(delResp.status).toBe(200);
    // Neither concurrent operation failed with Postgres deadlock (40P01).
    for (const outcome of [lotOutcome, eventOutcome]) {
      if (outcome instanceof Error) {
        expect(String(outcome)).not.toMatch(/deadlock|40P01/i);
      }
    }
    expect((await sql.query('SELECT count(*)::int AS n FROM projects WHERE id = $1', [project.id])).rows).toEqual([
      { n: 0 },
    ]);
  });
});

describe('mcp_server_name per project (T24.7)', () => {
  it('T24.7 PUT /api/projects/:slug/mcp-server-name checks format and case-insensitive uniqueness, bumps revision, resets subagent proofs, updates MCP get_instructions without invalidating tokens or touching other projects', async () => {
    const orbit = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      mcpServerName: 'gitaudience-orbit',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const beacon = await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      mcpServerName: 'gitaudience-beacon',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, sql, undefined, true, 'orbit');
    await sql.query(
      `UPDATE projects SET subagent_tools_checked_at = $1, subagent_mode = 'tools', subagent_tools_missing_at = $1 WHERE id IN ($2, $3)`,
      [TEST_NOW, orbit.id, beacon.id],
    );
    const orbitToken = await makeMcpToken(db, 'agent', orbit.id);

    // Format validation: double underscore or > 56 chars refused.
    for (const bad of ['bad__name', 'a'.repeat(57), '-leading', '']) {
      const resp = await api.request('PUT', '/api/projects/orbit/mcp-server-name', {
        cookie: owner,
        body: { mcp_server_name: bad },
      });
      expect(resp.status, bad).toBe(400);
      expect(await resp.json()).toMatchObject({ code: 'validation' });
    }

    // Case-insensitive collision with beacon → 409 mcp_server_name_taken.
    const taken = await api.request('PUT', '/api/projects/orbit/mcp-server-name', {
      cookie: owner,
      body: { mcp_server_name: 'GitAudience-BEACON' },
    });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ code: 'mcp_server_name_taken' });

    // Valid rename on orbit → bumps revision, sets changed_at, resets subagent proofs ONLY on orbit.
    api.clock.set(at(10));
    const renamed = await api.request('PUT', '/api/projects/orbit/mcp-server-name', {
      cookie: owner,
      body: { mcp_server_name: 'orbit_custom' },
    });
    expect(renamed.status).toBe(200);
    const orbitView = projectViewSchema.parse(await renamed.json());
    expect(orbitView).toMatchObject({
      mcpServerName: 'orbit_custom',
      mcpServerNameChangedAt: at(10).toISOString(),
      subagentToolsCheckedAt: null,
      subagentMode: null,
      subagentToolsMissingAt: null,
    });
    const beaconView = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/beacon', { cookie: owner })).json(),
    );
    expect(beaconView).toMatchObject({
      mcpServerName: 'gitaudience-beacon',
      subagentMode: 'tools',
      subagentToolsCheckedAt: TEST_NOW.toISOString(),
    });

    // Existing MCP token still works and get_instructions reflects the new mcp_server_name & required_tools.
    const agent = await FakeAgent.connect(`${api.base}/mcp`, orbitToken);
    try {
      const instructions = await agent.instructions();
      expect(instructions.mcp_server_name).toBe('orbit_custom');
      expect(instructions.required_tools.crawler).toContain('mcp__orbit_custom__get_person');
      expect(instructions.required_tools.crawler).toContain('mcp__orbit_custom__save_dossier');
      expect(instructions.required_tools.decider).toContain('mcp__orbit_custom__get_dossier');
      expect(instructions.orchestration_instructions).toContain('orbit_custom-crawler');
      expect(instructions.orchestration_instructions).toContain('orbit_custom-decider');
    } finally {
      await agent.close();
    }
  });
});

describe('cross-project isolation REST & MCP (T04.24)', () => {
  it('T04.24 two projects with shared GitHub stargazer are strictly isolated across all REST routes and MCP tools', async () => {
    const app1 = await makeGithubApp(writer(), {
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      appId: 1001,
      slug: 'app-a',
    });
    const app2 = await makeGithubApp(writer(), {
      ownerGithubId: 900_002,
      ownerLogin: 'beta',
      appId: 1002,
      slug: 'app-b',
    });
    const projA = await makeProject(writer(), {
      slug: 'alpha',
      repoFullName: 'acme/alpha',
      repoGithubId: 101,
      repoOwnerGithubId: 900_001,
      mcpServerName: 'gitaudience-alpha',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const projB = await makeProject(writer(), {
      slug: 'beta',
      repoFullName: 'beta/beta',
      repoGithubId: 202,
      repoOwnerGithubId: 900_002,
      mcpServerName: 'gitaudience-beta',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await publishV1(api, owner, sql, { ...testConfig(), draft_profiles: testDraftProfiles() }, true, 'alpha');
    await publishV1(api, owner, sql, { ...testConfig(), draft_profiles: testDraftProfiles() }, true, 'beta');
    await sql.query(`UPDATE projects SET enrichment_phase = 'open' WHERE id IN ($1, $2)`, [projA.id, projB.id]);

    // Same GitHub user (github_id 888_001) stars BOTH projects, with different companies, enrichments, emails, notes, labels, filters, tokens, compare repos, alerts.
    const personA = await makePerson(writer(), {
      projectId: projA.id,
      githubId: 888_001,
      login: 'alice',
      email: 'alice@shared.example',
    });
    const personB = await makePerson(writer(), {
      projectId: projB.id,
      githubId: 888_001,
      login: 'alice',
      email: 'alice@shared.example',
    });
    await makePersonEmail(writer(), { projectId: projA.id, personId: personA.id, emailNorm: 'alice@shared.example' });
    await makePersonEmail(writer(), { projectId: projB.id, personId: personB.id, emailNorm: 'alice@shared.example' });
    const pendingA = await makePerson(writer(), { projectId: projA.id, githubId: 888_002, login: 'bob-alpha' });
    const pendingB = await makePerson(writer(), { projectId: projB.id, githubId: 888_003, login: 'carol-beta' });
    const doneA = await makePerson(writer(), { projectId: projA.id, githubId: 888_004, login: 'dave-alpha' });
    const doneB = await makePerson(writer(), { projectId: projB.id, githubId: 888_005, login: 'erin-beta' });

    const enrichA = await makeEnrichment(writer(), {
      projectId: projA.id,
      personId: personA.id,
      reviewState: 'to_review',
      payload: makePayload({ employer: { name: 'AlphaReview', domain: 'alpha-rev.example', source: 's1' } }),
    });
    const enrichB = await makeEnrichment(writer(), {
      projectId: projB.id,
      personId: personB.id,
      reviewState: 'to_review',
      payload: makePayload({ employer: { name: 'BetaReview', domain: 'beta-rev.example', source: 's1' } }),
    });
    await makeEnrichment(writer(), {
      projectId: projA.id,
      personId: doneA.id,
      reviewState: 'ok',
      payload: makePayload({ employer: { name: 'AlphaCorp', domain: 'alpha.example', source: 's1' } }),
    });
    await makeEnrichment(writer(), {
      projectId: projB.id,
      personId: doneB.id,
      reviewState: 'ok',
      payload: makePayload({ employer: { name: 'BetaCorp', domain: 'beta.example', source: 's1' } }),
    });
    await writer().transaction(async (tx) => {
      await recomputeCompanies(tx, projA.id, TEST_NOW);
      await recomputeCompanies(tx, projB.id, TEST_NOW);
      await raiseAlert(
        tx,
        new RecordingJobSink(),
        { scope: { projectId: projA.id }, kind: 'repo_private', key: 'acme/alpha' },
        TEST_NOW,
      );
      await raiseAlert(
        tx,
        new RecordingJobSink(),
        { scope: { projectId: projB.id }, kind: 'repo_inaccessible', key: 'beta/beta' },
        TEST_NOW,
      );
      await raiseAlert(
        tx,
        new RecordingJobSink(),
        { scope: { githubAppId: app1.id }, kind: 'installation_suspended', key: '1' },
        TEST_NOW,
      );
      await raiseAlert(
        tx,
        new RecordingJobSink(),
        { scope: { githubAppId: app2.id }, kind: 'installation_not_selected', key: '2' },
        TEST_NOW,
      );
    });
    const compareB = await makeCompareRepo(writer(), { projectId: projB.id, fullName: 'knadh/listmonk' });
    const tokenB = apiTokenCreatedViewSchema.parse(
      await (
        await api.request('POST', '/api/projects/beta/tokens', {
          cookie: owner,
          body: { name: 'Beta token', scope: 'agent' },
        })
      ).json(),
    );

    // Save note, label, saved filter and remove email ONLY in project A.
    expect(
      (
        await api.request('PUT', `/api/projects/alpha/people/${personA.id}/notes`, {
          cookie: owner,
          body: { body: 'Note A' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request('POST', `/api/projects/alpha/people/${personA.id}/labels`, {
          cookie: owner,
          body: { label: 'vip-a' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request('POST', `/api/projects/alpha/people/${personA.id}/emails/remove`, {
          cookie: owner,
          body: { email: 'alice@shared.example' },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api.request('POST', '/api/projects/alpha/saved-filters', {
          cookie: owner,
          body: { name: 'Filter A', filter: { countries: ['FR'] } },
        })
      ).status,
    ).toBe(201);

    // 1. REST isolation: referencing project B ids through `/api/projects/alpha/*` returns 404 without leaking.
    for (const [method, path, body] of [
      ['GET', `/api/projects/alpha/people/${personB.id}`, undefined],
      ['PUT', `/api/projects/alpha/people/${personB.id}/notes`, { body: 'hijack' }],
      ['GET', `/api/projects/alpha/enrichments/${enrichB.id}`, undefined],
      ['POST', `/api/projects/alpha/enrichments/${enrichB.id}/validate`, undefined],
      ['GET', '/api/projects/alpha/companies/beta.example', undefined],
      ['DELETE', `/api/projects/alpha/compare-repos/${compareB.id}`, undefined],
      ['DELETE', `/api/projects/alpha/tokens/${tokenB.id}`, undefined],
    ] as const) {
      const resp = await api.request(method, path, { cookie: owner, ...(body === undefined ? {} : { body }) });
      expect(resp.status, `${method} ${path}`).toBe(404);
      expect(await resp.json(), `${method} ${path}`).toMatchObject({ code: 'not_found' });
    }

    // Lists, companies, review queue, saved filters and alerts are strictly partitioned.
    const peopleA = personListViewSchema.parse(
      await (await api.request('GET', '/api/projects/alpha/people', { cookie: owner })).json(),
    );
    const peopleB = personListViewSchema.parse(
      await (await api.request('GET', '/api/projects/beta/people', { cookie: owner })).json(),
    );
    expect(peopleA.items.map((p) => p.login).sort()).toEqual(['alice', 'bob-alpha', 'dave-alpha']);
    expect(peopleB.items.map((p) => p.login).sort()).toEqual(['alice', 'carol-beta', 'erin-beta']);
    // Email removal in A does NOT affect B.
    expect(peopleA.items.find((p) => p.login === 'alice')?.emails).toEqual([]);
    expect(peopleB.items.find((p) => p.login === 'alice')?.emails).toContain('alice@shared.example');
    expect(peopleB.items.find((p) => p.login === 'alice')?.labels).toEqual([]);

    const companiesA = companyListViewSchema.parse(
      await (await api.request('GET', '/api/projects/alpha/companies', { cookie: owner })).json(),
    );
    expect(companiesA.items.map((c) => c.domain)).toEqual(['alpha.example']);
    const reviewA = reviewQueueViewSchema.parse(
      await (await api.request('GET', '/api/projects/alpha/review', { cookie: owner })).json(),
    );
    expect(reviewA.items.map((r) => r.enrichmentId)).toEqual([enrichA.id]);
    const filtersB = savedFilterListViewSchema.parse(
      await (await api.request('GET', '/api/projects/beta/saved-filters', { cookie: owner })).json(),
    );
    expect(filtersB.items).toEqual([]);
    const alertsA = alertBannerViewSchema.parse(
      await (await api.request('GET', '/api/projects/alpha/alerts', { cookie: owner })).json(),
    );
    expect(alertsA.alerts.map((a) => a.kind).sort()).toEqual(['installation_suspended', 'repo_private']);
    const alertsB = alertBannerViewSchema.parse(
      await (await api.request('GET', '/api/projects/beta/alerts', { cookie: owner })).json(),
    );
    expect(alertsB.alerts.map((a) => a.kind).sort()).toEqual(['installation_not_selected', 'repo_inaccessible']);

    // 2. MCP isolation: agent token of A only sees/locks A's people and cannot touch B's locks; read token of A only reads A.
    const agentTokenA = await makeMcpToken(db, 'agent', projA.id);
    const readTokenA = await makeMcpToken(db, 'read', projA.id);
    const agentA = await FakeAgent.connect(`${api.base}/mcp`, agentTokenA);
    const agentB = await FakeAgent.connect(`${api.base}/mcp`, tokenB.token);
    const readerA = await FakeAgent.connect(`${api.base}/mcp`, readTokenA);
    try {
      const instrA = await agentA.instructions();
      const instrB = await agentB.instructions();
      expect(instrA.mcp_server_name).toBe('gitaudience-alpha');
      expect(instrB.mcp_server_name).toBe('gitaudience-beta');

      const nextA = await agentA.next(5, instrA);
      const nextB = await agentB.next(5, instrB);
      expect(nextA.map((l) => l.login)).toEqual([pendingA.login]);
      expect(nextB.map((l) => l.login)).toEqual([pendingB.login]);

      const lockB = nextB[0];
      if (lockB === undefined) throw new Error('expected lock in B');
      // Agent A attempting to call get_person / save_enrichment on B's lock gets lock_not_found.
      const stolenPerson = await agentA.call('get_person', {
        lock_id: lockB.lock_id,
        crawl_capability: lockB.crawl_capability,
      });
      expect(stolenPerson.isError).toBe(true);
      expect(stolenPerson.text).toContain('lock_not_found');

      const stolenSave = await agentA.save(lockB, instrA, minimalPayload(await agentB.context(lockB)));
      expect(stolenSave.isError).toBe(true);
      expect(stolenSave.text).toContain('lock_not_found');

      // Agent B can still enrich its own lock normally.
      const personBView = await agentB.person(lockB);
      expect(personBView.person.login).toBe('carol-beta');
      expect((await agentB.saveDossier(lockB, minimalDossier(personBView))).isError).toBe(false);
      const readB = await agentB.dossier(lockB);
      expect((await agentB.save(lockB, instrB, minimalPayload(readB))).isError).toBe(false);

      // Read-scope MCP tools on token A return only A's people & stats.
      const searchA = await readerA.call('search_people', { limit: 10 });
      expect(searchA.isError).toBe(false);
      expect(searchA.text).toContain('bob-alpha');
      expect(searchA.text).not.toContain('carol-beta');
      const statsA = await readerA.call('get_audience_stats', {});
      expect(statsA.isError).toBe(false);
      expect(statsA.text).toContain('"audience":3');
    } finally {
      await agentA.close();
      await agentB.close();
      await readerA.close();
    }
  });
});
