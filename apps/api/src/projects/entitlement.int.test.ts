import { createDb } from '@gitaudience/db';
import { raiseAlert } from '@gitaudience/db/alerts/write';
import {
  CHECK_ORIGIN,
  checkRepoUrl,
  entitlementStatusViewSchema,
  PROJECT_ONBOARDING_DONE,
  projectListViewSchema,
  projectViewSchema,
} from '@gitaudience/shared';
import { makeGithubApp, makeMember, makePersonInState, makeProject } from '@test/factories/index.js';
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
import { publishV1, resetConfig } from '@test/support/config.js';
import { workerSource } from '@test/support/env.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { CHECK_ENDPOINT } from '../infra/tokens.js';
import { type CheckEndpoint, HARDCODED_CHECK_ENDPOINT } from './check-endpoints.js';
import { EntitlementService } from './entitlement.service.js';

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

async function errorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { code?: string };
  return body.code;
}

let db: TestDatabase;
let api: TestApi;
let fakeCheck: FakeCheckServer;
let clock: TestClock;
let ownerCookie: string;
let memberCookie: string;

beforeAll(async () => {
  db = await createTestDatabase();
  clock = new TestClock(TEST_NOW);
  fakeCheck = await startFakeCheck({ now: () => clock.now() });
  api = await startTestApi(db, { clock, checkEndpoint: fakeCheck.endpoint, env: { LOG_LEVEL: 'error' } });
  ownerCookie = await logIn(api, TEST_ROOT_EMAIL);
  await makeMember(createDb(db.pool('worker')), { email: 'member@example.test', role: 'member' });
  memberCookie = await logIn(api, 'member@example.test');
});

afterAll(async () => {
  await api.close();
  await fakeCheck.close();
  await db.drop();
});

beforeEach(async () => {
  clock.reset(TEST_NOW);
  fakeCheck.reset();
  api.app.get(EntitlementService).clearCache();
  const sql = db.pool('superuser');
  await sql.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
  await sql.query('UPDATE instance_settings SET fixture = NULL');
  await sql.query(
    'TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, people, excluded_people, alerts, api_tokens, sync_runs RESTART IDENTITY CASCADE',
  );
});

async function seedProject(opts: {
  slug: string;
  repoFullName: string;
  repoGithubId: number;
  ownerGithubId?: number;
  stargazerCount?: number;
  status?: 'free' | 'badge' | 'sponsor';
}) {
  const writer = createDb(db.pool('worker'));
  const ownerId = opts.ownerGithubId ?? 700_001;
  fakeCheck.setRepo(opts.repoFullName, {
    repoId: opts.repoGithubId,
    ownerId,
    stargazerCount: opts.stargazerCount ?? 100,
    status: opts.status ?? 'free',
  });
  const project = await makeProject(writer, {
    slug: opts.slug,
    repoFullName: opts.repoFullName,
    repoGithubId: opts.repoGithubId,
    repoOwnerGithubId: ownerId,
    stargazerCountApi: opts.stargazerCount ?? 100,
    mcpServerName: `gitaudience-${opts.slug}`,
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
  await resetConfig(db.pool('superuser'), PROJECT_ONBOARDING_DONE, project.id);
  await publishV1(api, ownerCookie, db.pool('superuser'), undefined, true, project.slug);
  api.app.get(EntitlementService).clearCache();
  fakeCheck.clearRequests();
  return project;
}

/** Fast bulk insert of N processed `done` people (via worker/superuser) to exercise > 500 states quickly. */
async function seedProcessedPeople(projectId: number, count: number, startGithubId = 10_000): Promise<void> {
  const sql = db.pool('superuser');
  await sql.query(
    `WITH nums AS (
       SELECT generate_series(1, $2) AS i
     ),
     ins_people AS (
       INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
       SELECT $1, $3 + i, 'user_' || ($3 + i), true,
              $4::timestamptz - (i || ' minutes')::interval,
              $4::timestamptz - (i || ' minutes')::interval,
              'done', NULL, true
       FROM nums
       RETURNING id, first_starred_at
     )
     INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
     SELECT id, $1, true, false, false, first_starred_at, 'done', $4::timestamptz
     FROM ins_people`,
    [projectId, count, startGithubId, clock.now().toISOString()],
  );
}

describe('check.gitaudience.com client, verifier & entitlement cache (fiches 00, 04, 25, 26)', () => {
  it('T00.19 api uses the single hardcoded prod endpoint and ignores CHECK_TARGET, CHECK_SERVICE_URL and CHECK_PUBLIC_URL', async () => {
    for (const env of [
      {},
      { CHECK_TARGET: 'dev' },
      { CHECK_SERVICE_URL: 'https://evil.example', CHECK_PUBLIC_URL: 'https://evil.example' },
    ]) {
      const prodApi = await startTestApi(db, { checkEndpoint: null, env });
      try {
        const endpoint = prodApi.app.get<CheckEndpoint>(CHECK_ENDPOINT);
        expect(endpoint).toEqual(HARDCODED_CHECK_ENDPOINT);
        expect(endpoint.origin).toBe(CHECK_ORIGIN);
      } finally {
        await prodApi.close();
      }
    }
  });

  it('T04.25 sends only the normalized public repo URL to check with no cookies, github_id or audience data', async () => {
    await seedProject({ slug: 'orbit', repoFullName: 'Acme/Orbit', repoGithubId: 55_001, status: 'badge' });
    await makePersonInState(createDb(db.pool('worker')), 'done', {
      projectId: 1,
      githubId: 999_888,
      login: 'secret_dev',
    });
    fakeCheck.clearRequests();

    const res = await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie });
    expect(res.status).toBe(200);

    const calls = fakeCheck.checkRequests();
    const call = calls[0];
    if (call === undefined) throw new Error('expected 1 check call');
    expect(calls).toHaveLength(1);
    expect(call.repo).toBe('https://github.com/acme/orbit');
    expect(call.headers.cookie).toBeUndefined();
    expect(JSON.stringify(call)).not.toContain('999888');
    expect(JSON.stringify(call)).not.toContain('secret_dev');
    expect(JSON.stringify(call)).not.toContain('55001');
  });

  it('T04.27 never sends a repository with an open repo_private alert to check.gitaudience.com', async () => {
    const project = await seedProject({
      slug: 'secret',
      repoFullName: 'acme/secret',
      repoGithubId: 55_002,
      status: 'badge',
    });
    await raiseAlert(
      createDb(db.pool('worker')),
      new RecordingJobSink(),
      { scope: { projectId: project.id }, kind: 'repo_private', key: 'repo_private', detail: {} },
      clock.now(),
    );
    fakeCheck.clearRequests();

    const viewRes = await api.request('GET', '/api/projects/secret', { cookie: ownerCookie });
    expect(viewRes.status).toBe(200);
    const view = projectViewSchema.parse(await viewRes.json());
    expect(view.limit.state).toBe('unknown');

    const forceRes = await api.request('POST', '/api/projects/secret/entitlement/check', {
      cookie: ownerCookie,
      body: { force: true },
    });
    expect(forceRes.status).toBe(503);
    expect(await errorCode(forceRes)).toBe('entitlement_check_unavailable');
    expect(fakeCheck.checkRequests()).toHaveLength(0);
  });

  it('T04.28 tampering with people alone leaves person_facts.shown=true and does not free quota; DEMO_MODE refuses non-empty or github_apps DB', async () => {
    const project = await seedProject({
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 55_003,
      status: 'free',
    });
    await seedProcessedPeople(project.id, 505);

    // Attacker tries to reset only `people` columns back to pending / enrichment_counted=false without touching person_facts.
    await db
      .pool('superuser')
      .query(
        `UPDATE people SET enrich_state = 'pending', pending_reason = 'new', enrichment_counted = false WHERE project_id = $1`,
        [project.id],
      );

    const viewRes = await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie });
    expect(viewRes.status).toBe(200);
    const view = projectViewSchema.parse(await viewRes.json());
    expect(view.limit.used).toBe(505);
    expect(view.limit.blockedByLimit).toBe(true);

    // Blocked route still refuses with 403 project_limit_exceeded.
    const blockedRes = await api.request('GET', '/api/projects/orbit/people', { cookie: ownerCookie });
    expect(blockedRes.status).toBe(403);
    expect(await errorCode(blockedRes)).toBe('project_limit_exceeded');

    // DEMO_MODE=true refuses to start on a non-empty non-demo database.
    await expect(
      bootstrapApi({
        source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
        port: 0,
        consoleDir: null,
      }),
    ).rejects.toThrow(/not marked demo/);

    // Even when marked `demo`, DEMO_MODE refuses a DB that contains a row in `github_apps`.
    await db.pool('superuser').query(`UPDATE instance_settings SET fixture = $1::jsonb`, [
      JSON.stringify({
        scenario: 'demo',
        seed: 1,
        now: clock.now().toISOString(),
        stage: 'full',
        generator_version: 25,
      }),
    ]);
    await makeGithubApp(createDb(db.pool('worker')), { ownerGithubId: 12_345, ownerLogin: 'acme' });
    await expect(
      bootstrapApi({
        source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
        port: 0,
        consoleDir: null,
      }),
    ).rejects.toThrow(/github_apps/);
  });

  it('T25.3 POST /entitlement/check (force=false) calls fake-check when cache absent or >= 1 h and reuses cache < 1 h', async () => {
    await seedProject({ slug: 'orbit', repoFullName: 'acme/orbit', repoGithubId: 55_010, status: 'free' });
    fakeCheck.clearRequests();

    const first = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: ownerCookie,
      body: { force: false },
    });
    expect(first.status).toBe(200);
    expect(entitlementStatusViewSchema.parse(await first.json())).toMatchObject({ state: 'free', reason: null });
    expect(fakeCheck.checkRequests()).toHaveLength(1);

    // 30 minutes later: cache reused, 0 extra HTTP calls.
    clock.advance(30 * MINUTE);
    const second = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: ownerCookie,
      body: { force: false },
    });
    expect(second.status).toBe(200);
    expect(fakeCheck.checkRequests()).toHaveLength(1);

    // 31 more minutes (61 min total >= 1 h): refreshes from fake-check.
    fakeCheck.setRepo('acme/orbit', { repoId: 55_010, ownerId: 700_001, stargazerCount: 100, status: 'badge' });
    clock.advance(31 * MINUTE);
    const third = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: ownerCookie,
      body: { force: false },
    });
    expect(third.status).toBe(200);
    expect(entitlementStatusViewSchema.parse(await third.json())).toMatchObject({
      state: 'unlimited',
      reason: 'badge',
    });
    expect(fakeCheck.checkRequests()).toHaveLength(2);
  });

  it('T25.4 POST /entitlement/check (force=true) works for owner & member, enforces 10s anti-burst and returns 503 on failure', async () => {
    await seedProject({
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 55_011,
      status: 'free',
    });
    fakeCheck.clearRequests();

    // Owner restores README badge and member triggers force=true (`annotate`) within the 1h TTL.
    fakeCheck.setRepo('acme/orbit', { repoId: 55_011, ownerId: 700_001, stargazerCount: 100, status: 'badge' });
    const forced = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: memberCookie,
      body: { force: true },
    });
    expect(forced.status).toBe(200);
    expect(entitlementStatusViewSchema.parse(await forced.json())).toMatchObject({
      state: 'unlimited',
      reason: 'badge',
      blockedByLimit: false,
      canTrim: false,
    });
    expect(fakeCheck.checkRequests()).toHaveLength(1);

    // 10s anti-burst: a second force:true 2s later does not hit fake-check again.
    clock.advance(2_000);
    const burst = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: ownerCookie,
      body: { force: true },
    });
    expect(burst.status).toBe(200);
    expect(fakeCheck.checkRequests()).toHaveLength(1);

    // After 11s with fake-check failing -> 503 entitlement_check_unavailable.
    clock.advance(11_000);
    fakeCheck.setFailure('wrong_key');
    const failed = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: ownerCookie,
      body: { force: true },
    });
    expect(failed.status).toBe(503);
    expect(await errorCode(failed)).toBe('entitlement_check_unavailable');
  });

  it('T25.11 Choice 1: blocked project gates normal routes, keeps @AllowWhenLimitBlocked routes open, and force=true unblocks immediately', async () => {
    const project = await seedProject({
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 55_012,
      status: 'free',
    });
    await seedProcessedPeople(project.id, 505);
    fakeCheck.clearRequests();

    // Project is blocked: normal routes return 403 project_limit_exceeded while @AllowWhenLimitBlocked() routes stay accessible.
    expect((await api.request('GET', '/api/projects/orbit/people', { cookie: ownerCookie })).status).toBe(403);
    expect((await api.request('GET', '/api/projects/orbit/reports/dashboard', { cookie: ownerCookie })).status).toBe(
      403,
    );
    expect(
      (
        await api.request('POST', '/api/projects/orbit/tokens', {
          cookie: ownerCookie,
          body: { name: 't', scope: 'read' },
        })
      ).status,
    ).toBe(403);
    expect((await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).status).toBe(200);
    expect((await api.request('GET', '/api/projects/orbit/alerts', { cookie: ownerCookie })).status).toBe(200);
    expect((await api.request('GET', '/api/projects/orbit/tokens', { cookie: ownerCookie })).status).toBe(200);
    const list = projectListViewSchema.parse(
      await (await api.request('GET', '/api/projects', { cookie: ownerCookie })).json(),
    );
    expect(list.projects[0]?.blockedByLimit).toBe(true);

    // Restoring the README badge + clicking "Vérifier" (force=true) unblocks all project routes immediately.
    fakeCheck.setRepo('acme/orbit', { repoId: 55_012, ownerId: 700_001, stargazerCount: 505, status: 'badge' });
    const forced = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: memberCookie,
      body: { force: true },
    });
    expect(forced.status).toBe(200);
    expect(entitlementStatusViewSchema.parse(await forced.json())).toMatchObject({
      state: 'unlimited',
      reason: 'badge',
      blockedByLimit: false,
      canTrim: false,
    });
    expect((await api.request('GET', '/api/projects/orbit/people', { cookie: memberCookie })).status).toBe(200);
  });

  it('T25.5 sponsorship keyed by numeric owner_id unlocks multiple projects (even after login rename) while another owner stays free', async () => {
    const sponsorOwnerId = 888_100;
    const otherOwnerId = 888_200;
    await seedProject({
      slug: 'alpha',
      repoFullName: 'acme-old/alpha',
      repoGithubId: 60_001,
      ownerGithubId: sponsorOwnerId,
      status: 'free',
    });
    await seedProject({
      slug: 'beta',
      repoFullName: 'acme-renamed/beta',
      repoGithubId: 60_002,
      ownerGithubId: sponsorOwnerId,
      status: 'free',
    });
    await seedProject({
      slug: 'gamma',
      repoFullName: 'other/gamma',
      repoGithubId: 60_003,
      ownerGithubId: otherOwnerId,
      status: 'free',
    });
    fakeCheck.setSponsorOwner(sponsorOwnerId, true);

    const viewA = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/alpha', { cookie: ownerCookie })).json(),
    );
    const viewB = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/beta', { cookie: ownerCookie })).json(),
    );
    const viewG = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/gamma', { cookie: ownerCookie })).json(),
    );

    expect(viewA.limit).toMatchObject({ state: 'unlimited', reason: 'sponsor' });
    expect(viewB.limit).toMatchObject({ state: 'unlimited', reason: 'sponsor' });
    expect(viewG.limit).toMatchObject({ state: 'free', reason: null });
    fakeCheck.setSponsorOwner(sponsorOwnerId, false);
  });

  it('T26.2 T26.3 rejects unsigned, wrong-key, tampered, malformed and invalid-schema responses from fake-check (-> unknown)', async () => {
    await seedProject({ slug: 'orbit', repoFullName: 'acme/orbit', repoGithubId: 55_020, status: 'badge' });

    for (const mode of ['unsigned', 'wrong_key', 'tampered_payload', 'malformed_json', 'invalid_schema'] as const) {
      api.app.get(EntitlementService).clearCache();
      fakeCheck.setFailure(mode);
      const res = await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie });
      expect(res.status, mode).toBe(200);
      const view = projectViewSchema.parse(await res.json());
      expect(view.limit.state, mode).toBe('unknown');
    }
  });

  it('T26.4 repo transfer (repo_full_name change) immediately invalidates old cached badge without waiting for TTL or 48h grace', async () => {
    const project = await seedProject({
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 55_030,
      status: 'badge',
    });
    const before = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(before.limit).toMatchObject({ state: 'unlimited', reason: 'badge' });

    // Repo transferred to neworg/orbit (without badge).
    await db
      .pool('superuser')
      .query(`UPDATE projects SET repo_full_name = 'neworg/orbit', repo_owner_login = 'neworg' WHERE id = $1`, [
        project.id,
      ]);
    fakeCheck.setRepo('neworg/orbit', { repoId: 55_030, ownerId: 700_999, stargazerCount: 100, status: 'free' });

    // 1 minute later (well inside 1h TTL and 48h grace): old cache is evicted immediately and new repo is checked.
    clock.advance(MINUTE);
    const after = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(after.limit).toMatchObject({ state: 'free', reason: null });
  });

  it('T26.5 outage keeps < 48h valid cache unlimited, force:true returns 503 without overwriting cache, and >= 48h flips to unknown', async () => {
    await seedProject({ slug: 'orbit', repoFullName: 'acme/orbit', repoGithubId: 55_040, status: 'badge' });
    const initial = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(initial.limit).toMatchObject({ state: 'unlimited', reason: 'badge' });

    // Outage starts; 2h later lazy refresh fails, but cached < 48h envelope keeps unlimited.
    fakeCheck.setFailure('http_500');
    clock.advance(2 * HOUR);
    const duringOutage = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(duringOutage.limit).toMatchObject({ state: 'unlimited', reason: 'badge' });

    // force:true returns 503 WITHOUT erasing the < 48h valid cache.
    const forced = await api.request('POST', '/api/projects/orbit/entitlement/check', {
      cookie: ownerCookie,
      body: { force: true },
    });
    expect(forced.status).toBe(503);
    expect(await errorCode(forced)).toBe('entitlement_check_unavailable');

    const stillCached = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(stillCached.limit).toMatchObject({ state: 'unlimited', reason: 'badge' });

    // After 48h total, cache expires -> unknown.
    clock.advance(46 * HOUR);
    const expired = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(expired.limit).toMatchObject({ state: 'unknown', reason: null });
  });

  it('T26.6 export.csv performs a live check bypassing 1h TTL, updates RAM cache, and falls back to < 48h cache on outage', async () => {
    const project = await seedProject({
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 55_050,
      status: 'badge',
    });
    await makePersonInState(createDb(db.pool('worker')), 'done', {
      projectId: project.id,
      githubId: 77_001,
      login: 'done1',
    });
    await makePersonInState(createDb(db.pool('worker')), 'pending', {
      projectId: project.id,
      githubId: 77_002,
      login: 'pend1',
    });

    // Populate cache as badge.
    await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie });
    expect(fakeCheck.checkRequests()).toHaveLength(1);

    // 5 minutes later (within 1h TTL), badge is removed on fake-check.
    clock.advance(5 * MINUTE);
    fakeCheck.setRepo('acme/orbit', { repoId: 55_050, ownerId: 700_001, stargazerCount: 2, status: 'free' });

    // Export calls fake-check LIVE -> detects `free` immediately -> exports only `done` (not `pending`).
    const csvFree = await api.request('GET', '/api/projects/orbit/export.csv', { cookie: ownerCookie });
    expect(csvFree.status).toBe(200);
    expect(fakeCheck.checkRequests()).toHaveLength(2);
    const bodyFree = await csvFree.text();
    expect(bodyFree).toContain('done1');
    expect(bodyFree).not.toContain('pend1');

    // Badge restored, export detects `badge` live -> exports both `done` and `pending`.
    fakeCheck.setRepo('acme/orbit', { repoId: 55_050, ownerId: 700_001, stargazerCount: 2, status: 'badge' });
    const csvBadge = await api.request('GET', '/api/projects/orbit/export.csv', { cookie: ownerCookie });
    expect(csvBadge.status).toBe(200);
    const bodyBadge = await csvBadge.text();
    expect(bodyBadge).toContain('done1');
    expect(bodyBadge).toContain('pend1');

    // Outage starts while valid < 48h `badge` cache is in RAM -> export falls back to `< 48h` cache (`unlimited`).
    fakeCheck.setFailure('http_500');
    const csvOutage = await api.request('GET', '/api/projects/orbit/export.csv', { cookie: ownerCookie });
    expect(csvOutage.status).toBe(200);
    expect(await csvOutage.text()).toContain('pend1');
  });

  it('T26.10 DEMO_MODE=true fixes entitlement to unlimited (reason=demo) in api and worker with zero calls to check', async () => {
    const project = await seedProject({
      slug: 'demo-proj',
      repoFullName: 'n8n-io/n8n',
      repoGithubId: 55_060,
      status: 'free',
    });
    await db.pool('superuser').query(`UPDATE instance_settings SET fixture = $1::jsonb`, [
      JSON.stringify({
        scenario: 'demo',
        seed: 1,
        now: clock.now().toISOString(),
        stage: 'full',
        generator_version: 25,
      }),
    ]);
    fakeCheck.clearRequests();

    const demoApi = await bootstrapApi({
      source: { DATABASE_URL: db.url('api'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
      port: 0,
      consoleDir: null,
      clock,
      checkEndpoint: fakeCheck.endpoint,
    });
    const demoWorker = await bootstrapWorker({
      source: { DATABASE_URL: db.url('worker'), PUBLIC_URL: TEST_PUBLIC_URL, DEMO_MODE: 'true', LOG_LEVEL: 'silent' },
      clock,
      checkEndpoint: fakeCheck.endpoint,
    });
    try {
      const base = (await demoApi.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
      const viewRes = await fetch(`${base}/api/projects/demo-proj`);
      expect(viewRes.status).toBe(200);
      const view = projectViewSchema.parse(await viewRes.json());
      expect(view.limit).toMatchObject({ state: 'unlimited', reason: 'demo', blockedByLimit: false });

      // Write route and /mcp refused with 403 demo_read_only.
      const checkWrite = await fetch(`${base}/api/projects/demo-proj/entitlement/check`, {
        method: 'POST',
        headers: { Origin: TEST_PUBLIC_URL, 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false }),
      });
      expect(checkWrite.status).toBe(403);
      expect(await errorCode(checkWrite)).toBe('demo_read_only');

      const mcpRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
      expect(mcpRes.status).toBe(403);
      expect(await errorCode(mcpRes)).toBe('demo_read_only');

      // Worker EntitlementService also returns unlimited (demo) with 0 HTTP calls.
      const workerState = await demoWorker.get(EntitlementService).evaluate(project.id, 'live');
      expect(workerState).toEqual({ state: 'unlimited', reason: 'demo' });
      expect(fakeCheck.checkRequests()).toHaveLength(0);
    } finally {
      await demoWorker.close();
      await demoApi.close();
    }
  });

  it('T26.13 enforces repo_id match and stargazer_count band (decoy small/large -> free mismatch; viral spike refreshed -> unlimited)', async () => {
    const project = await seedProject({
      slug: 'orbit',
      repoFullName: 'acme/orbit',
      repoGithubId: 55_070,
      status: 'badge',
    });
    await seedProcessedPeople(project.id, 600);
    // Mark one own_repo sync_run complete so band verification activates.
    await db
      .pool('superuser')
      .query(
        `INSERT INTO sync_runs (project_id, kind, started_at, finished_at, status) VALUES ($1, 'own_repo', $2, $2, 'complete')`,
        [project.id, clock.now().toISOString()],
      );

    // 1. Wrong repo_id -> rejected as unknown.
    fakeCheck.setRepo('acme/orbit', { repoId: 99_999, ownerId: 700_001, stargazerCount: 600, status: 'badge' });
    const wrongId = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(wrongId.limit).toMatchObject({ state: 'unknown', reason: null });

    // 2. Small decoy repo (stargazer_count=10 vs 600 local) -> triggers 1 refresh, still out of band -> free (mismatch).
    api.app.get(EntitlementService).clearCache();
    fakeCheck.setRepo('acme/orbit', { repoId: 55_070, ownerId: 700_001, stargazerCount: 10, status: 'badge' });
    const smallDecoy = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(smallDecoy.limit).toMatchObject({ state: 'free', reason: 'mismatch', blockedByLimit: true });

    // 3. Large decoy repo (stargazer_count=5000 vs 600 local: min = 2450) -> free (mismatch).
    api.app.get(EntitlementService).clearCache();
    fakeCheck.setRepo('acme/orbit', { repoId: 55_070, ownerId: 700_001, stargazerCount: 5_000, status: 'badge' });
    const largeDecoy = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(largeDecoy.limit).toMatchObject({ state: 'free', reason: 'mismatch', blockedByLimit: true });

    // 4. Viral spike: initially cached at stargazer_count=600 (unlimited), then local stars jump to 900;
    //    fake-check now reports 920 -> automatic live refresh absorbs spike and keeps unlimited!
    api.app.get(EntitlementService).clearCache();
    fakeCheck.setRepo('acme/orbit', { repoId: 55_070, ownerId: 700_001, stargazerCount: 600, status: 'badge' });
    const beforeSpike = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(beforeSpike.limit).toMatchObject({ state: 'unlimited', reason: 'badge' });

    await seedProcessedPeople(project.id, 300, 20_000); // localStarCount is now 900 (> max(ceil(1.15*600)+50, 700) = 740)
    fakeCheck.setRepo('acme/orbit', { repoId: 55_070, ownerId: 700_001, stargazerCount: 920, status: 'badge' });
    fakeCheck.clearRequests();
    const afterSpike = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(afterSpike.limit).toMatchObject({ state: 'unlimited', reason: 'badge' });
    expect(fakeCheck.checkRequests()).toHaveLength(1);
  });

  it('T26.14 monotonic clock 48h expiry with frozen wall clock and > 5 min wall-clock rollback immediately invalidate cache', async () => {
    await seedProject({ slug: 'orbit', repoFullName: 'acme/orbit', repoGithubId: 55_080, status: 'badge' });

    // 1. Cache valid badge, turn fake-check offline, advance ONLY monotonic clock by 48h while wall clock stays frozen.
    const ok1 = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(ok1.limit.state).toBe('unlimited');

    fakeCheck.setFailure('http_500');
    clock.advanceMonotonic(48 * HOUR);
    const monoExpired = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(monoExpired.limit.state).toBe('unknown');

    // 2. Re-populate fresh cache, then roll wall clock backward by 6 minutes -> immediately invalidated to unknown.
    fakeCheck.setFailure(null);
    api.app.get(EntitlementService).clearCache();
    clock.reset(TEST_NOW);
    const ok2 = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(ok2.limit.state).toBe('unlimited');

    clock.advanceMonotonic(MINUTE);
    clock.setWall(new Date(TEST_NOW.getTime() - 6 * MINUTE));
    const rolledBack = projectViewSchema.parse(
      await (await api.request('GET', '/api/projects/orbit', { cookie: ownerCookie })).json(),
    );
    expect(rolledBack.limit.state).toBe('unknown');
  });

  it('T26.10 worker rejects DEMO_MODE=true with SECRET_KEY set', async () => {
    await expect(
      bootstrapWorker({
        source: workerSource(db, { DEMO_MODE: 'true' }),
      }),
    ).rejects.toThrow(/SECRET_KEY/);
  });
});

// Sanity helper unused-import check: checkRepoUrl exercised via fakeCheck.
void checkRepoUrl;
