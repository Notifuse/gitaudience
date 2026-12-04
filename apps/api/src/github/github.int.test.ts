import { createDb } from '@gitaudience/db';
import {
  compareRepoListViewSchema,
  compareRepoViewSchema,
  githubAppsListViewSchema,
  INSTALLATION_RETURN_COOKIE,
  type ManifestReturnTarget,
  manifestFormViewSchema,
  PROJECT_ONBOARDING_DONE,
  projectViewSchema,
} from '@gitaudience/shared';
import { ModulesContainer } from '@nestjs/core';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeExchangingApp,
  makeGithubApp,
  makeGithubRepo,
  makeInstallation,
  makeMember,
  makePerson,
  makeProject,
  makeStarredRead,
} from '@test/factories/index.js';
import { type FakeCheckServer, startFakeCheck } from '@test/fake-check/server.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_PUBLIC_URL, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import { testSecretKey } from '@test/support/env.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CryptoModule } from '../crypto/crypto.module.js';
import { SecretBox } from '../crypto/secret-box.js';
import { bootstrapApi } from '../entrypoints/api.js';
import { GithubAppAccess } from '../github-client/app-access.js';
import { GithubClientModule } from '../github-client/github-client.module.js';
import { GithubJobsModule } from './github-jobs.module.js';

/**
 * Multi-App GitHub routes, manifest/installation callbacks, project creation
 * (`POST /api/projects`), comparison repositories (`/api/projects/:slug/compare-repos`)
 * and manual sync (`POST /api/projects/:slug/sync`) — fiches 11, 13 & 24.
 */

const MINUTE = 60_000;
const at = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * MINUTE);

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let api: TestApi;
let owner: string;
let member: string;
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub();
  // SECRET_KEY given to the api on purpose: it must still never hold it (T11.3).
  api = await startTestApi(db, { env: { GITHUB_URL: fake.url, SECRET_KEY: testSecretKey } });
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await makeMember(createDb(db.pool('api')), { email: 'member@example.com', role: 'member' });
  member = await logIn(api, 'member@example.com');
});
afterAll(async () => {
  await api.close();
  await fake.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    'TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, alerts RESTART IDENTITY CASCADE',
  );
  await sql.query('DELETE FROM pgboss.job');
  api.clock.set(TEST_NOW);
});

async function jobsOf(name: string) {
  const { rows } = await sql.query<{ data: Record<string, unknown>; singleton_key: string | null }>(
    'SELECT data, singleton_key FROM pgboss.job WHERE name = $1 ORDER BY created_on',
    [name],
  );
  return rows;
}

async function listApps(cookie = owner) {
  const response = await api.request('GET', '/api/github/apps', { cookie });
  expect(response.status).toBe(200);
  return githubAppsListViewSchema.parse(await response.json());
}

async function manifestForm(
  input: { owner_login?: string; owner_type?: 'organization' | 'user'; return_to?: ManifestReturnTarget } = {},
) {
  const response = await api.request('POST', '/api/github/apps/manifest', {
    cookie: owner,
    body: {
      owner_login: input.owner_login ?? 'acme',
      owner_type: input.owner_type ?? 'organization',
      return_to: input.return_to ?? '/settings/github',
    },
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return { form: manifestFormViewSchema.parse(await response.json()), response };
}

function stateOf(form: { action: string }): string {
  const state = new URL(form.action).searchParams.get('state');
  if (state === null) throw new Error('no state');
  return state;
}

function callback(code: string, state: string, cookie = owner) {
  return api.request(
    'GET',
    `/api/github/manifest/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
    { cookie },
  );
}

async function appRows() {
  const { rows } = await sql.query<{
    id: number;
    owner_login: string;
    status: string;
    exchange_started_at: Date | null;
  }>('SELECT id, owner_login, status, exchange_started_at FROM github_apps ORDER BY id');
  return rows;
}

const granted = [
  {
    githubId: 11,
    ownerId: 900_001,
    fullName: 'acme/orbit',
    description: 'Orbit repo',
    stargazerCount: 120,
    isPrivate: false,
  },
  {
    githubId: 12,
    ownerId: 900_001,
    fullName: 'acme/beacon',
    description: null,
    stargazerCount: 40,
    isPrivate: false,
  },
  {
    githubId: 13,
    ownerId: 900_001,
    fullName: 'acme/secret',
    description: 'Internal',
    stargazerCount: 5,
    isPrivate: true,
  },
];

describe('multi-App creation by manifest & callback redirects (fiche 11)', () => {
  it('the owner gets the manifest form for an organization or user account, with strict permissions and signed state', async () => {
    const { form: orgForm, response: orgResp } = await manifestForm({
      owner_login: 'acme',
      owner_type: 'organization',
      return_to: '/projects/new',
    });
    const orgAction = new URL(orgForm.action);
    expect(`${orgAction.origin}${orgAction.pathname}`).toBe(`${fake.url}/organizations/acme/settings/apps/new`);
    expect(stateOf(orgForm)).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(JSON.parse(orgForm.manifest)).toEqual({
      name: 'GitAudience acme',
      url: TEST_PUBLIC_URL,
      redirect_url: `${TEST_PUBLIC_URL}/api/github/manifest/callback`,
      setup_url: `${TEST_PUBLIC_URL}/api/github/installation/callback`,
      setup_on_update: true,
      public: false,
      default_permissions: { metadata: 'read', contents: 'write' },
      default_events: [],
    });
    const setCookie = orgResp.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain(`${INSTALLATION_RETURN_COOKIE}=%2Fprojects%2Fnew`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const { form: userForm } = await manifestForm({
      owner_login: 'octocat',
      owner_type: 'user',
      return_to: '/settings/github',
    });
    expect(new URL(userForm.action).pathname).toBe('/settings/apps/new');
  });

  it('T11.8 return_to outside allowlist is refused (validation); a member cannot start manifest (forbidden_role)', async () => {
    expect((await listApps(member)).apps).toEqual([]);
    const byMember = await api.request('POST', '/api/github/apps/manifest', {
      cookie: member,
      body: { owner_login: 'acme', owner_type: 'organization', return_to: '/settings/github' },
    });
    expect(byMember.status).toBe(403);
    expect(await byMember.json()).toMatchObject({ code: 'forbidden_role' });

    for (const badReturnTo of ['https://evil.example', '//evil.example', '/p/orbit', '/settings']) {
      const bad = await api.request('POST', '/api/github/apps/manifest', {
        cookie: owner,
        body: { owner_login: 'acme', owner_type: 'organization', return_to: badReturnTo },
      });
      expect(bad.status, badReturnTo).toBe(400);
      expect(await bad.json()).toMatchObject({ code: 'validation' });
    }
  });

  it('T11.7 manifest callback writes exchanging and sends github.manifest_exchange in one transaction; reads exchanging at +59 min and absent at +60 min without writing', async () => {
    const { form } = await manifestForm({ owner_login: 'acme', return_to: '/projects/new' });
    const response = await callback('code-a', stateOf(form));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/projects/new');
    const [row] = await appRows();
    expect(row).toMatchObject({ owner_login: 'acme', status: 'exchanging', exchange_started_at: TEST_NOW });
    expect((await jobsOf('github.manifest_exchange')).map((job) => job.data)).toEqual([
      { github_app_id: row?.id, code: 'code-a', exchange_started_at: TEST_NOW.toISOString() },
    ]);

    api.clock.set(at(59));
    expect((await listApps()).apps).toMatchObject([{ id: row?.id, ownerLogin: 'acme', status: 'exchanging' }]);

    api.clock.set(at(60));
    expect((await listApps()).apps).toEqual([]);
    // The stored row is untouched by the read.
    expect(await appRows()).toEqual([row]);

    // A new return at +60 min replaces the stale row.
    const { form: secondForm } = await manifestForm({ owner_login: 'acme', return_to: '/settings/github' });
    const second = await callback('code-b', stateOf(secondForm));
    expect(second.status).toBe(303);
    expect(second.headers.get('location')).toBe('/settings/github');
    const afterRows = await appRows();
    expect(afterRows).toHaveLength(1);
    expect(afterRows[0]).toMatchObject({ owner_login: 'acme', status: 'exchanging', exchange_started_at: at(60) });
  });

  it('T11.8 callback security: invalid/expired state → /settings/github?error=validation; ready App → <returnTo>?error=github_app_already_connected; exchanging < 1h or simultaneous → github_app_exchange_in_progress; unauthenticated/member → 303 never JSON', async () => {
    const { form } = await manifestForm({ owner_login: 'acme', return_to: '/projects/new' });
    const state = stateOf(form);
    const tampered = `${state.slice(0, -2)}${state.endsWith('AA') ? 'BB' : 'AA'}`;

    expect((await callback('c', tampered)).headers.get('location')).toBe('/settings/github?error=validation');
    expect((await callback('c', 'nonsense')).headers.get('location')).toBe('/settings/github?error=validation');

    // Without session or as member: always 303 redirect, never JSON.
    for (const path of [
      `/api/github/manifest/callback?code=c&state=${encodeURIComponent(state)}`,
      '/api/github/installation/callback',
    ]) {
      const anon = await api.request('GET', path);
      expect(anon.status, path).toBe(303);
      expect(anon.headers.get('location'), path).toBe('/settings/github?error=unauthenticated');
      expect(anon.headers.get('content-type') ?? '').not.toContain('json');
      const byMember = await api.request('GET', path, { cookie: member });
      expect(byMember.status, path).toBe(303);
      expect(byMember.headers.get('location'), path).toBe('/settings/github?error=forbidden_role');
    }

    // Expired state (> 60 min).
    api.clock.set(at(61));
    expect((await callback('c', state)).headers.get('location')).toBe('/settings/github?error=validation');
    api.clock.set(TEST_NOW);

    // Exchanging < 1 h refused with returnTo preserved.
    await makeExchangingApp(writer(), at(-59), { ownerLogin: 'acme' });
    const { form: inFlightForm } = await manifestForm({ owner_login: 'acme', return_to: '/projects/new' });
    const inFlight = await callback('code-d', stateOf(inFlightForm));
    expect(inFlight.status).toBe(303);
    expect(inFlight.headers.get('location')).toBe('/projects/new?error=github_app_exchange_in_progress');

    // Ready App refused on POST /api/github/apps/manifest (409) AND on callback (303 <returnTo>?error=github_app_already_connected).
    await sql.query('TRUNCATE github_apps CASCADE');
    const { form: preReadyForm } = await manifestForm({ owner_login: 'acme', return_to: '/projects/new' });
    await makeGithubApp(writer(), { ownerGithubId: 900_001, ownerLogin: 'acme' });
    const manifestRefused = await api.request('POST', '/api/github/apps/manifest', {
      cookie: owner,
      body: { owner_login: 'acme', owner_type: 'organization', return_to: '/projects/new' },
    });
    expect(manifestRefused.status).toBe(409);
    expect(await manifestRefused.json()).toMatchObject({ code: 'github_app_already_connected' });
    const cbRefused = await callback('code-e', stateOf(preReadyForm));
    expect(cbRefused.status).toBe(303);
    expect(cbRefused.headers.get('location')).toBe('/projects/new?error=github_app_already_connected');

    // Simultaneous callbacks for the same account: one starts, one gets github_app_exchange_in_progress.
    await sql.query('TRUNCATE github_apps CASCADE');
    await sql.query('DELETE FROM pgboss.job');
    const [f1, f2] = await Promise.all([
      manifestForm({ owner_login: 'acme', return_to: '/projects/new' }),
      manifestForm({ owner_login: 'acme', return_to: '/projects/new' }),
    ]);
    const [r1, r2] = await Promise.all([callback('code-h', stateOf(f1.form)), callback('code-i', stateOf(f2.form))]);
    expect([r1.headers.get('location'), r2.headers.get('location')].sort()).toEqual([
      '/projects/new',
      '/projects/new?error=github_app_exchange_in_progress',
    ]);
    expect(await jobsOf('github.manifest_exchange')).toHaveLength(1);
  });

  it('T11.8 POST /api/github/installation/return sets the short return cookie before leaving for GitHub (install, add or remove repos)', async () => {
    const set = await api.request('POST', '/api/github/installation/return', {
      cookie: owner,
      body: { return_to: '/projects/new' },
    });
    expect(set.status).toBe(204);
    const cookie = set.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${INSTALLATION_RETURN_COOKIE}=%2Fprojects%2Fnew`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/api/github/installation/callback');

    // Only the allowlisted targets: never an open redirect.
    const evil = await api.request('POST', '/api/github/installation/return', {
      cookie: owner,
      body: { return_to: 'https://evil.example' },
    });
    expect(evil.status).toBe(400);
    expect(evil.headers.get('set-cookie') ?? '').not.toContain(INSTALLATION_RETURN_COOKIE);

    // Owner only, like the callback it prepares.
    const byMember = await api.request('POST', '/api/github/installation/return', {
      cookie: member,
      body: { return_to: '/settings/github' },
    });
    expect(byMember.status).toBe(403);
  });

  it('T11.8 installation callback reads and clears the short HttpOnly cookie, enqueues github.installation_refresh, and redirects to <returnTo>?installed=1', async () => {
    const withCookie = await api.request(
      'GET',
      '/api/github/installation/callback?installation_id=1&setup_action=install',
      {
        cookie: `${owner}; ${INSTALLATION_RETURN_COOKIE}=${encodeURIComponent('/projects/new')}`,
      },
    );
    expect(withCookie.status).toBe(303);
    expect(withCookie.headers.get('location')).toBe('/projects/new?installed=1');
    expect(withCookie.headers.get('set-cookie') ?? '').toContain(`${INSTALLATION_RETURN_COOKIE}=;`);
    expect(await jobsOf('github.installation_refresh')).toEqual([{ data: {}, singleton_key: null }]);

    // Without cookie or with invalid cookie value: defaults to /settings/github?installed=1 (never open redirect).
    const evilCookie = await api.request('GET', '/api/github/installation/callback', {
      cookie: `${owner}; ${INSTALLATION_RETURN_COOKIE}=${encodeURIComponent('https://evil.example')}`,
    });
    expect(evilCookie.status).toBe(303);
    expect(evilCookie.headers.get('location')).toBe('/settings/github?installed=1');
  });

  it('T11.14 POST /api/github/apps/refresh: owner receives 202 empty body and enqueues github.installation_refresh {} with zero GitHub call in api; member gets 403 forbidden_role; demo mode gets 403 demo_read_only', async () => {
    const githubRequestsBefore = fake.requests.length;

    // 1. Owner → 202 empty body, transactional enqueue of github.installation_refresh {}, zero GitHub call in api.
    const ok = await api.request('POST', '/api/github/apps/refresh', { cookie: owner });
    expect(ok.status).toBe(202);
    expect(await ok.text()).toBe('');
    expect(await jobsOf('github.installation_refresh')).toEqual([{ data: {}, singleton_key: null }]);
    expect(fake.requests.length).toBe(githubRequestsBefore);

    // 2. Member → 403 forbidden_role, no job enqueued.
    await sql.query('DELETE FROM pgboss.job');
    const byMember = await api.request('POST', '/api/github/apps/refresh', { cookie: member });
    expect(byMember.status).toBe(403);
    expect(await byMember.json()).toMatchObject({ code: 'forbidden_role' });
    expect(await jobsOf('github.installation_refresh')).toEqual([]);

    // 3. Demo mode → 403 demo_read_only, no job enqueued.
    const marker = {
      scenario: 'demo',
      seed: 1,
      now: TEST_NOW.toISOString(),
      stage: 'full',
      generator_version: 7,
    };
    await sql.query('UPDATE instance_settings SET fixture = $1', [JSON.stringify(marker)]);
    const fakeCheck: FakeCheckServer = await startFakeCheck();
    const demoApi = await bootstrapApi({
      source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
      port: 0,
      consoleDir: null,
      checkEndpoint: fakeCheck.endpoint,
    });
    try {
      const base = (await demoApi.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
      const refused = await fetch(`${base}/api/github/apps/refresh`, {
        method: 'POST',
        headers: { Origin: TEST_PUBLIC_URL },
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'demo_read_only' });
      expect(await jobsOf('github.installation_refresh')).toEqual([]);
    } finally {
      await demoApi.close();
      await fakeCheck.close();
      await sql.query('UPDATE instance_settings SET fixture = NULL');
    }
  });

  it('T11.3 the api never holds SECRET_KEY nor the GitHub client, and GET /api/github/apps never exposes secrets', async () => {
    const modules = [...api.app.get(ModulesContainer).values()].map((module) => module.metatype.name);
    for (const name of [CryptoModule.name, GithubClientModule.name, GithubJobsModule.name]) {
      expect(modules).not.toContain(name);
    }
    expect(() => api.app.get(SecretBox, { strict: false })).toThrow();
    expect(() => api.app.get(GithubAppAccess, { strict: false })).toThrow();

    await makeGithubApp(writer(), {
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      appId: 424242,
      slug: 'gitaudience-acme',
      webhookSecret: 'v1.sealed.webhook.secret',
    });
    const response = await api.request('GET', '/api/github/apps', { cookie: owner });
    const text = await response.text();
    expect(githubAppsListViewSchema.parse(JSON.parse(text)).apps).toMatchObject([
      {
        status: 'ready',
        ownerGithubId: 900_001,
        ownerLogin: 'acme',
        ownerType: 'organization',
        slug: 'gitaudience-acme',
        htmlUrl: `${fake.url}/apps/gitaudience-acme`,
        installUrl: `${fake.url}/apps/gitaudience-acme/installations/new`,
      },
    ]);
    expect(text).not.toContain('sealed');
  });

  it('T11.12 two distinct GitHub Apps (org + user) coexist in GET /api/github/apps with their own installations and project counts', async () => {
    const orgApp = await makeGithubApp(writer(), {
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      ownerType: 'organization',
      appId: 1001,
      slug: 'gitaudience-acme',
    });
    const userApp = await makeGithubApp(writer(), {
      ownerGithubId: 900_002,
      ownerLogin: 'octocat',
      ownerType: 'user',
      appId: 1002,
      slug: 'gitaudience-octocat',
    });
    await makeInstallation(writer(), {
      installationId: 71,
      githubAppId: orgApp.id,
      accountGithubId: 900_001,
      accountLogin: 'acme',
      repositories: granted.slice(0, 2),
    });
    await makeInstallation(writer(), {
      installationId: 72,
      githubAppId: userApp.id,
      accountGithubId: 900_002,
      accountLogin: 'octocat',
      repositories: [
        {
          githubId: 21,
          ownerId: 900_002,
          fullName: 'octocat/hello',
          description: null,
          stargazerCount: 9,
          isPrivate: false,
        },
      ],
    });
    await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await makeProject(writer(), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      repoGithubId: 12,
      repoOwnerGithubId: 900_001,
      onboardingStep: 2,
    });
    await makeProject(writer(), {
      slug: 'hello',
      repoFullName: 'octocat/hello',
      repoGithubId: 21,
      repoOwnerGithubId: 900_002,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });

    const ownerView = await listApps(owner);
    expect(
      ownerView.apps.map((a) => ({ ownerLogin: a.ownerLogin, ownerType: a.ownerType, projectCount: a.projectCount })),
    ).toEqual([
      { ownerLogin: 'acme', ownerType: 'organization', projectCount: 2 },
      { ownerLogin: 'octocat', ownerType: 'user', projectCount: 1 },
    ]);
    // Member does not see the unfinished project `beacon` (T24.4).
    const memberView = await listApps(member);
    expect(memberView.apps.map((a) => ({ ownerLogin: a.ownerLogin, projectCount: a.projectCount }))).toEqual([
      { ownerLogin: 'acme', projectCount: 1 },
      { ownerLogin: 'octocat', projectCount: 1 },
    ]);
  });
});

describe('disconnecting one GitHub App (DELETE /api/github/apps/:id, T11.9)', () => {
  it('T11.9 member gets 403; unknown id gets 404; owner deletes App + installations + App alerts while preserving projects, project data and other Apps; reconnecting on same owner_github_id (even renamed) reattaches projects', async () => {
    const app1 = await makeGithubApp(writer(), {
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      appId: 1001,
      slug: 'gitaudience-acme',
    });
    const app2 = await makeGithubApp(writer(), {
      ownerGithubId: 900_002,
      ownerLogin: 'beta',
      appId: 1002,
      slug: 'gitaudience-beta',
    });
    await makeInstallation(writer(), {
      installationId: 95,
      githubAppId: app1.id,
      accountGithubId: 900_001,
      accountLogin: 'acme',
      repositories: granted.slice(0, 1),
    });
    await makeInstallation(writer(), {
      installationId: 96,
      githubAppId: app2.id,
      accountGithubId: 900_002,
      accountLogin: 'beta',
      repositories: [],
    });
    const project = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    await sql.query(
      `INSERT INTO alerts (github_app_id, kind, key, detail, first_at, last_at) VALUES
         ($1, 'installation_suspended', '95', '{}', $3, $3),
         ($1, 'installation_not_selected', '95', '{}', $3, $3),
         ($1, 'manifest_failed', 'app', '{}', $3, $3),
         ($2, 'installation_not_selected', '96', '{}', $3, $3)`,
      [app1.id, app2.id, at(-5)],
    );
    await sql.query(
      `INSERT INTO alerts (project_id, kind, key, detail, first_at, last_at)
       VALUES ($1, 'repo_lookup_failed', 'acme/gone', '{}', $2, $2)`,
      [project.id, at(-5)],
    );

    expect((await api.request('DELETE', `/api/github/apps/${app1.id}`, { cookie: member })).status).toBe(403);
    expect((await api.request('DELETE', '/api/github/apps/999999', { cookie: owner })).status).toBe(404);

    const deleted = await api.request('DELETE', `/api/github/apps/${app1.id}`, { cookie: owner });
    expect(deleted.status).toBe(204);

    // App 1, its installations and its App alerts are gone; App 2 and project + project alert remain intact.
    expect((await appRows()).map((r) => r.owner_login)).toEqual(['beta']);
    expect((await sql.query('SELECT installation_id::int AS id FROM github_installations')).rows).toEqual([{ id: 96 }]);
    const { rows: remainingAlerts } = await sql.query<{
      kind: string;
      project_id: number | null;
      github_app_id: number | null;
    }>('SELECT kind, project_id, github_app_id FROM alerts ORDER BY id');
    expect(remainingAlerts).toEqual([
      { kind: 'installation_not_selected', project_id: null, github_app_id: app2.id },
      { kind: 'repo_lookup_failed', project_id: project.id, github_app_id: null },
    ]);
    const projViewDisconnected = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: owner })).json(),
    );
    expect(projViewDisconnected.githubAppConnected).toBe(false);

    // Reconnecting an App for the same owner_github_id (even after a login rename) reattaches immediately.
    await makeGithubApp(writer(), {
      ownerGithubId: 900_001,
      ownerLogin: 'acme-renamed',
      appId: 1003,
      slug: 'gitaudience-acme-new',
    });
    const projViewReconnected = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: owner })).json(),
    );
    expect(projViewReconnected.githubAppConnected).toBe(true);
    const appsAfter = await listApps(owner);
    expect(appsAfter.apps.find((a) => a.ownerLogin === 'acme-renamed')?.projectCount).toBe(1);
  });
});

describe('project creation (POST /api/projects), compare repos and manual sync (T11.4, T11.11, T11.13, T13.9)', () => {
  it('T11.11, T11.13 creates a project from a granted public repo, reuses the App for a 2nd project, and refuses private, duplicate, ungranted or non-selected repos', async () => {
    const app = await makeGithubApp(writer(), { ownerGithubId: 900_001, ownerLogin: 'acme' });
    await makeInstallation(writer(), {
      installationId: 90,
      githubAppId: app.id,
      accountGithubId: 900_001,
      accountLogin: 'acme',
      repositorySelection: 'selected',
      repositories: granted,
    });

    const created = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'https://github.com/ACME/orbit.git' },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const orbit = projectViewSchema.parse(await created.json());
    expect(orbit).toMatchObject({
      slug: 'orbit',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
      repoOwnerLogin: 'acme',
      repoFullName: 'acme/orbit',
      stargazerCountApi: 120,
      onboardingStep: 2,
      mcpServerName: 'gitaudience-orbit',
      githubAppConnected: true,
    });
    expect(await jobsOf('github.repo_lookup')).toEqual([
      { data: { kind: 'project', project_id: orbit.id }, singleton_key: null },
    ]);
    expect(await jobsOf('sync.own_repo')).toEqual([
      { data: { project_id: orbit.id }, singleton_key: `project:${orbit.id}` },
    ]);

    // T11.13: second project on the same App succeeds immediately.
    const second = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/beacon' },
    });
    expect(second.status).toBe(201);
    expect(projectViewSchema.parse(await second.json())).toMatchObject({ slug: 'beacon', repoGithubId: 12 });

    // Refusals: private → 409 repo_private; already project → 409 repo_already_project; not granted → 400 validation.
    const priv = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/secret' },
    });
    expect(priv.status).toBe(409);
    expect(await priv.json()).toMatchObject({ code: 'repo_private' });

    const dup = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/orbit' },
    });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: 'repo_already_project' });

    const notGranted = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/unknown' },
    });
    expect(notGranted.status).toBe(400);
    expect(await notGranted.json()).toMatchObject({ code: 'validation' });

    // T11.4: installation on 'all' refuses POST /api/projects and POST /api/projects/:slug/sync with 409 installation_not_selected.
    await sql.query(`UPDATE github_installations SET repository_selection = 'all', repositories = '[]'::jsonb`);
    const allCreate = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/third' },
    });
    expect(allCreate.status).toBe(409);
    expect(await allCreate.json()).toMatchObject({ code: 'installation_not_selected' });

    const allSync = await api.request('POST', '/api/projects/orbit/sync', { cookie: owner });
    expect(allSync.status).toBe(409);
    expect(await allSync.json()).toMatchObject({ code: 'installation_not_selected' });

    // Back to 'selected': manual sync returns 202 and enqueues sync.own_repo; a running pass gets 409 sync_running.
    await sql.query(`UPDATE github_installations SET repository_selection = 'selected'`);
    await sql.query('DELETE FROM pgboss.job');
    const synced = await api.request('POST', '/api/projects/orbit/sync', { cookie: owner });
    expect(synced.status).toBe(202);
    expect(await jobsOf('sync.own_repo')).toEqual([
      { data: { project_id: orbit.id }, singleton_key: `project:${orbit.id}` },
    ]);
    await sql.query(
      `INSERT INTO sync_runs (project_id, kind, started_at, status) VALUES ($1, 'own_repo', $2, 'running')`,
      [orbit.id, TEST_NOW],
    );
    const running = await api.request('POST', '/api/projects/orbit/sync', { cookie: owner });
    expect(running.status).toBe(409);
    expect(await running.json()).toMatchObject({ code: 'sync_running' });
  });

  it('T13.9 compare repos: immediate overlap when in github_repos, lookupPending when unknown, 409 on project repo or duplicate, delete removes cleanly', async () => {
    const project = await makeProject(writer(), {
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 11,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const rival = await makeGithubRepo(writer(), {
      githubId: 21,
      fullName: 'knadh/listmonk',
      description: 'Newsletter manager',
      stargazerCount: 24_326,
    });
    const p1 = await makePerson(writer(), { projectId: project.id });
    const p2 = await makePerson(writer(), { projectId: project.id });
    await makeStarredRead(writer(), { projectId: project.id, personId: p1.id, state: 'complete' });
    await makeStarredRead(writer(), { projectId: project.id, personId: p2.id, state: 'pending' });
    await makeAudienceStar(writer(), { projectId: project.id, personId: p1.id, repoId: rival.id });

    // Refuses own repo of the project with 409 repo_already_project.
    const ownRefused = await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'ACME/orbit' },
    });
    expect(ownRefused.status).toBe(409);
    expect(await ownRefused.json()).toMatchObject({ code: 'repo_already_project' });

    // Known in github_repos → immediate overlap.
    const addedKnown = await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'https://github.com/knadh/listmonk/' },
    });
    expect(addedKnown.status).toBe(201);
    const knownView = compareRepoViewSchema.parse(await addedKnown.json());
    expect(knownView).toMatchObject({
      fullName: 'knadh/listmonk',
      githubRepoId: rival.id,
      lookupPending: true,
      stargazerCount: 24_326,
      overlapCount: 1,
      overlap: { starred: 1, listsRead: 1, audience: 2 },
    });

    // Duplicate refused with 409 compare_repo_already_exists.
    const dup = await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'KNADH/LISTMONK' },
    });
    expect(dup.status).toBe(409);
    expect(await dup.json()).toMatchObject({ code: 'compare_repo_already_exists' });

    // Unknown repo → lookupPending, overlap null.
    const addedUnknown = await api.request('POST', '/api/projects/orbit/compare-repos', {
      cookie: owner,
      body: { full_name: 'mautic/mautic' },
    });
    expect(addedUnknown.status).toBe(201);
    const unknownView = compareRepoViewSchema.parse(await addedUnknown.json());
    expect(unknownView).toMatchObject({
      fullName: 'mautic/mautic',
      githubRepoId: null,
      lookupPending: true,
      overlapCount: null,
      overlap: null,
    });

    // Member can read the list, cannot add/remove.
    const listResp = await api.request('GET', '/api/projects/orbit/compare-repos', { cookie: member });
    expect(listResp.status).toBe(200);
    expect(compareRepoListViewSchema.parse(await listResp.json()).items.map((item) => item.fullName)).toEqual([
      'knadh/listmonk',
      'mautic/mautic',
    ]);
    expect(
      (await api.request('DELETE', `/api/projects/orbit/compare-repos/${knownView.id}`, { cookie: member })).status,
    ).toBe(403);

    // Owner deletes compare repo → 204 and sync.compare_star_recompute sent; deleting again → 404.
    await sql.query('DELETE FROM pgboss.job');
    expect(
      (await api.request('DELETE', `/api/projects/orbit/compare-repos/${knownView.id}`, { cookie: owner })).status,
    ).toBe(204);
    expect(await jobsOf('sync.compare_star_recompute')).toEqual([
      { data: { project_id: project.id }, singleton_key: `compare_star:${project.id}` },
    ]);
    expect(
      (await api.request('DELETE', `/api/projects/orbit/compare-repos/${knownView.id}`, { cookie: owner })).status,
    ).toBe(404);
    // Keep makeCompareRepo imported for typing sanity if needed
    expect(makeCompareRepo).toBeDefined();
  });
});
