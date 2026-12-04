import { createDb } from '@gitaudience/db';
import { PROJECT_ONBOARDING_DONE } from '@gitaudience/shared';
import { makeProject } from '@test/factories/index.js';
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
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bootstrapApi } from '../entrypoints/api.js';
import { EntitlementService } from '../projects/entitlement.service.js';

/** The body of a refusal (model §4.9): its code is all this test reads. */
const errorBody = z.object({ code: z.string() });

let db: TestDatabase;
let clock: TestClock;
let fakeCheck: FakeCheckServer;
let api: TestApi;

beforeAll(async () => {
  db = await createTestDatabase();
  clock = new TestClock(TEST_NOW);
  fakeCheck = await startFakeCheck({ now: () => clock.now() });
  api = await startTestApi(db, { clock, checkEndpoint: fakeCheck.endpoint });
});
afterAll(async () => {
  await api.close();
  await fakeCheck.close();
  await db.drop();
});

describe('order of the refusals under /api/* (fiche 10, model §2.1, v17)', () => {
  it('forbidden_origin, then unauthenticated, then forbidden_role; nothing written', async () => {
    await db.pool('migrate').query(`INSERT INTO members (email, role) VALUES ('order@example.test', 'member')`);
    const member = await logIn(api, 'order@example.test');
    const invite = (options: { origin?: string | null; cookie?: string }) =>
      api.request('POST', '/api/members/invitations', {
        ...options,
        body: { email: 'never@example.test', role: 'member' },
      });

    const codes: unknown[] = [];
    for (const options of [{ origin: null }, { origin: null, cookie: member }, {}, { cookie: member }]) {
      codes.push(errorBody.parse(await (await invite(options)).json()).code);
    }
    expect(codes).toEqual(['forbidden_origin', 'forbidden_origin', 'unauthenticated', 'forbidden_role']);
    const { rows } = await db.pool('migrate').query('SELECT count(*)::int AS n FROM invitations');
    expect(rows).toEqual([{ n: 0 }]);
  });

  it('on /api/projects/:slug/*: forbidden_origin → unauthenticated → forbidden_role → ProjectScopeGuard (not_found) → ProjectLimitGuard (project_limit_exceeded)', async () => {
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    const member = await logIn(api, 'order@example.test');
    const writer = createDb(db.pool('worker'));

    const draft = await makeProject(writer, {
      slug: 'unfinished',
      repoFullName: 'acme/unfinished',
      repoGithubId: 51_001,
      repoOwnerGithubId: 500_001,
      onboardingStep: 3,
    });
    const blocked = await makeProject(writer, {
      slug: 'blocked',
      repoFullName: 'acme/blocked',
      repoGithubId: 51_002,
      repoOwnerGithubId: 500_001,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });

    await db.pool('superuser').query(
      `WITH nums AS (SELECT generate_series(1, 501) AS i),
       ins_people AS (
         INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
         SELECT $1, 5000000 + i, 'ord_' || i, true,
                $2::timestamptz - (i || ' minutes')::interval,
                $2::timestamptz - (i || ' minutes')::interval,
                'done', NULL, true
         FROM nums
         RETURNING id, first_starred_at
       )
       INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
       SELECT id, $1, true, false, false, first_starred_at, 'done', $2::timestamptz
       FROM ins_people`,
      [blocked.id, TEST_NOW.toISOString()],
    );
    fakeCheck.setRepo('acme/blocked', { repoId: 51_002, ownerId: 500_001, stargazerCount: 501, status: 'free' });
    api.app.get(EntitlementService).clearCache();

    // Owner-only route on unknown slug: member gets forbidden_role BEFORE ProjectScopeGuard (not_found).
    const roleBeforeScope = await api.request('PUT', '/api/projects/does-not-exist/mcp-server-name', {
      cookie: member,
      body: { mcp_server_name: 'x' },
    });
    expect([roleBeforeScope.status, errorBody.parse(await roleBeforeScope.json()).code]).toEqual([
      403,
      'forbidden_role',
    ]);

    // Member on readable route of unfinished project -> ProjectScopeGuard returns 404 not_found (even if blocked).
    expect(draft.id).toBeGreaterThan(0);
    const hiddenDraft = await api.request('GET', '/api/projects/unfinished/people', { cookie: member });
    expect([hiddenDraft.status, errorBody.parse(await hiddenDraft.json()).code]).toEqual([404, 'not_found']);

    // Owner on unknown slug -> ProjectScopeGuard returns 404 not_found.
    const unknownSlug = await api.request('GET', '/api/projects/does-not-exist/people', { cookie: owner });
    expect([unknownSlug.status, errorBody.parse(await unknownSlug.json()).code]).toEqual([404, 'not_found']);

    // Owner and member on non-allowlisted route of blocked project -> ProjectLimitGuard returns 403 project_limit_exceeded.
    for (const cookie of [owner, member]) {
      const limitBlocked = await api.request('GET', '/api/projects/blocked/people', { cookie });
      expect([limitBlocked.status, errorBody.parse(await limitBlocked.json()).code]).toEqual([
        403,
        'project_limit_exceeded',
      ]);
    }

    // Instance routes (/api/settings/about, /api/members) never pass through ProjectLimitGuard.
    expect((await api.request('GET', '/api/settings/about', { cookie: member })).status).toBe(200);
    expect((await api.request('GET', '/api/members', { cookie: member })).status).toBe(200);
  });

  it('in DEMO_MODE, demo_read_only wins before unauthenticated and forbidden_role', async () => {
    const marker = {
      scenario: 'demo',
      seed: 1,
      now: TEST_NOW.toISOString(),
      stage: 'full',
      generator_version: 7,
    };
    await db.pool('superuser').query('UPDATE instance_settings SET fixture = $1', [JSON.stringify(marker)]);
    const fakeCheck = await startFakeCheck();
    const demoApi = await bootstrapApi({
      source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
      port: 0,
      consoleDir: null,
      checkEndpoint: fakeCheck.endpoint,
    });
    try {
      const base = (await demoApi.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
      // Write route without session: demo_read_only (403), never unauthenticated (401).
      const writeRes = await fetch(`${base}/api/members/invitations`, {
        method: 'POST',
        headers: { Origin: TEST_PUBLIC_URL, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'new@example.test', role: 'member' }),
      });
      expect([writeRes.status, errorBody.parse(await writeRes.json()).code]).toEqual([403, 'demo_read_only']);
    } finally {
      await demoApi.close();
      await fakeCheck.close();
      await db.pool('superuser').query('UPDATE instance_settings SET fixture = NULL');
    }
  });

  it('unknown routes under /api/* (including removed /api/instance and /api/settings/source-url) are not_found, with or without a session', async () => {
    for (const path of ['/api/nothing/here', '/api/instance', '/api/instance/source-url']) {
      const response = await api.request('GET', path);
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ code: 'not_found', message: 'Not found.' });
    }
    // The address of the code is no longer set (#131): its route is unknown.
    const removed = await api.request('PUT', '/api/settings/source-url', { body: { source_url: null } });
    expect(removed.status).toBe(404);
    expect(await removed.json()).toEqual({ code: 'not_found', message: 'Not found.' });
  });
});
