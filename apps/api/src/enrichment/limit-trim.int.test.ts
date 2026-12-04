import { createDb } from '@gitaudience/db';
import { FREE_TIER_LIMIT, PROJECT_ONBOARDING_DONE, trimExcessViewSchema, trimRunViewSchema } from '@gitaudience/shared';
import {
  makeCompany,
  makeLock,
  makeLockDossier,
  makeMember,
  makePerson,
  makePersonEmail,
  makePersonInState,
  makeProject,
  removePersonEmail,
} from '@test/factories/index.js';
import { FakeAgent, minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { type FakeCheckServer, startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, type TestApi, TestClock } from '@test/support/api.js';
import { publishV1, resetConfig } from '@test/support/config.js';
import { workerSource } from '@test/support/env.js';
import { SequenceIds } from '@test/support/ids.js';
import { eventually, makeJob, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CompaniesJobs } from '../companies/companies.jobs.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { EntitlementService } from '../projects/entitlement.service.js';
import { EnrichmentJobs } from './enrichment.jobs.js';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

async function errorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { code?: string };
  return body.code;
}

let db: TestDatabase;
let api: TestApi;
let worker: Awaited<ReturnType<typeof bootstrapWorker>>;
let fakeCheck: FakeCheckServer;
let clock: TestClock;
let ids: SequenceIds;
let ownerCookie: string;
let memberCookie: string;
let ownerMemberId: number;
const agents: FakeAgent[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  clock = new TestClock(TEST_NOW);
  ids = new SequenceIds();
  fakeCheck = await startFakeCheck({ now: () => clock.now() });
  api = await startTestApi(db, { clock, ids, checkEndpoint: fakeCheck.endpoint, env: { LOG_LEVEL: 'error' } });
  worker = await bootstrapWorker({
    source: workerSource(db, { LOG_LEVEL: 'error' }),
    clock,
    ids,
    checkEndpoint: fakeCheck.endpoint,
  });
  await stopLiveWork(worker);
  ownerCookie = await logIn(api, TEST_ROOT_EMAIL);
  const { rows } = await db
    .pool('superuser')
    .query<{ id: number }>('SELECT id FROM members WHERE email = $1', [TEST_ROOT_EMAIL]);
  const ownerRow = rows[0];
  if (ownerRow === undefined) throw new Error('missing owner');
  ownerMemberId = ownerRow.id;
  await makeMember(createDb(db.pool('worker')), { email: 'member@example.test', role: 'member' });
  memberCookie = await logIn(api, 'member@example.test');
});

afterAll(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  await worker.close();
  await api.close();
  await fakeCheck.close();
  await db.drop();
});

beforeEach(async () => {
  for (const agent of agents.splice(0)) await agent.close();
  clock.reset(TEST_NOW);
  fakeCheck.reset();
  api.app.get(EntitlementService).clearCache();
  worker.get(EntitlementService).clearCache();
  const sql = db.pool('superuser');
  await sql.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
  await sql.query(
    'TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, people, excluded_people, enrichments, locks, lock_dossiers, alerts, api_tokens, sync_runs, companies RESTART IDENTITY CASCADE',
  );
  await sql.query('DELETE FROM pgboss.job');
});

async function setupProject(
  opts: {
    slug?: string;
    repoFullName?: string;
    repoGithubId?: number;
    status?: 'free' | 'badge' | 'sponsor';
    phase?: 'calibration' | 'open';
    stargazerCount?: number;
  } = {},
) {
  const slug = opts.slug ?? 'orbit';
  const repoFullName = opts.repoFullName ?? `acme/${slug}`;
  const repoGithubId = opts.repoGithubId ?? 91_001;
  fakeCheck.setRepo(repoFullName, {
    repoId: repoGithubId,
    ownerId: 777_001,
    stargazerCount: opts.stargazerCount ?? 1_000,
    status: opts.status ?? 'free',
  });
  const writer = createDb(db.pool('worker'));
  const project = await makeProject(writer, {
    slug,
    repoFullName,
    repoGithubId,
    repoOwnerGithubId: 777_001,
    stargazerCountApi: opts.stargazerCount ?? 1_000,
    mcpServerName: `gitaudience-${slug}`,
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
  await resetConfig(db.pool('superuser'), PROJECT_ONBOARDING_DONE, project.id);
  await db
    .pool('superuser')
    .query(`UPDATE projects SET enrichment_phase = $1, calibration_seed = NULL WHERE id = $2`, [
      opts.phase ?? 'open',
      project.id,
    ]);
  await publishV1(api, ownerCookie, db.pool('superuser'), undefined, true, project.slug);
  api.app.get(EntitlementService).clearCache();
  worker.get(EntitlementService).clearCache();
  fakeCheck.clearRequests();
  await db.pool('superuser').query('DELETE FROM pgboss.job');
  return project;
}

async function connectAgent(projectId: number, scope: 'agent' | 'read' = 'agent'): Promise<FakeAgent> {
  const token = await makeMcpToken(db, scope, projectId);
  const agent = await FakeAgent.connect(`${api.base}/mcp`, token);
  agents.push(agent);
  return agent;
}

/**
 * Bulk inserts N people (`pending` or `done` with `enrichment_counted`), with strictly decreasing
 * `first_starred_at` (`baseTime - (offset + i) * 1 minute`) so rank 1..N is deterministic.
 */
async function bulkSeedPeople(opts: {
  projectId: number;
  count: number;
  startGithubId: number;
  state: 'pending' | 'done' | 'to_review' | 'skipped' | 'error';
  counted: boolean;
  startMinuteOffset?: number;
  suspectAuto?: boolean;
  suspectOverride?: boolean | null;
  withEnrichment?: boolean;
}): Promise<number[]> {
  const sql = db.pool('superuser');
  const offset = opts.startMinuteOffset ?? 0;
  const pendingReason = opts.state === 'pending' ? (opts.counted ? 'relaunch' : 'new') : null;
  const skipReason = opts.state === 'skipped' ? 'no_public_info' : null;
  const { rows } = await sql.query<{ id: number }>(
    `WITH nums AS (
       SELECT generate_series(0, $2 - 1) AS i
     ),
     ins AS (
       INSERT INTO people (
         project_id, github_id, login, in_audience, suspect_auto, suspect_override,
         first_starred_at, queue_at, enrich_state, pending_reason, skip_reason, enrichment_counted
       )
       SELECT $1, $3 + i, 'u_' || ($3 + i), true, $7, $8,
              $4::timestamptz - (($5 + i) || ' minutes')::interval,
              $4::timestamptz - (($5 + i) || ' minutes')::interval,
              $6, $9, $10, $11
       FROM nums
       RETURNING id, first_starred_at, suspect_effective
     ),
     ins_facts AS (
       INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
       SELECT id, $1, true, suspect_effective, false, first_starred_at, $6,
              CASE WHEN $6 IN ('done', 'to_review') THEN $4::timestamptz ELSE NULL END
       FROM ins
     )
     SELECT id FROM ins ORDER BY id ASC`,
    [
      opts.projectId,
      opts.count,
      opts.startGithubId,
      clock.now().toISOString(),
      offset,
      opts.state,
      opts.suspectAuto ?? false,
      opts.suspectOverride ?? null,
      pendingReason,
      skipReason,
      opts.counted,
    ],
  );
  const idsCreated = rows.map((r) => r.id);
  if (opts.withEnrichment && idsCreated.length > 0) {
    const payload = JSON.stringify({
      employer: { name: 'Acme', domain: 'acme.example', source: 's1' },
      facts: {},
      profile_scores: {},
      summary: 'Seeded summary.',
      flags: [],
      confidence: 'high',
    });
    const dossier = JSON.stringify({
      pages_attempted: [],
      pages_visited: [],
      sources: [{ source_id: 's1', url: 'https://acme.example/', kind: 'page', notes: 'Acme' }],
      emails: [],
      emails_truncated: false,
      public_accounts: [],
    });
    await sql.query(
      `WITH ins_e AS (
         INSERT INTO enrichments (project_id, person_id, lock_id, created_at, config_version, profile_versions, payload, crawl_dossier, review_state)
         SELECT $1, id, gen_random_uuid(), $2::timestamptz, 1, '{}'::jsonb, $3::jsonb, $4::jsonb,
                CASE WHEN $5 = 'to_review' THEN 'to_review' ELSE 'ok' END
         FROM unnest($6::int[]) AS id
         RETURNING id, person_id
       )
       UPDATE people p SET current_enrichment_id = e.id
       FROM ins_e e WHERE p.id = e.person_id AND $5 = 'done'`,
      [opts.projectId, clock.now().toISOString(), payload, dossier, opts.state, idsCreated],
    );
  }
  return idsCreated;
}

describe('Free tier 500 limit, free_window, Control 4 bis, MCP block & E22 trim (fiches 03, 14, 25, 26)', () => {
  it('T14.42 free_window & next_people: serves only top 500, returns limit_reached at 500 while still allowing re-enrichment (Branch A)', async () => {
    const project = await setupProject({ status: 'free' });
    // 498 already done (ranks 1..498), 2 uncounted pending inside window (ranks 499..500), 5 uncounted pending outside window (ranks 501..505).
    await bulkSeedPeople({
      projectId: project.id,
      count: 498,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 10,
    });
    await bulkSeedPeople({
      projectId: project.id,
      count: 2,
      startGithubId: 20_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 508,
    });
    await bulkSeedPeople({
      projectId: project.id,
      count: 5,
      startGithubId: 30_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 510,
    });

    const agent = await connectAgent(project.id);
    const instructions = await agent.instructions();
    expect(instructions.project_slug).toBe('orbit');
    expect(instructions.repo_full_name).toBe('acme/orbit');
    expect(instructions.limit).toEqual({ state: 'free', used: 498, max: 500 });

    // Asking for 5 returns ONLY the 2 remaining slots inside free_window (not the 5 outside window!).
    const batch1 = await agent.nextOutput(5, instructions);
    expect(batch1.people.map((p) => p.login)).toEqual(['u_20000', 'u_20001']);
    expect(batch1.limit_reached).toBeUndefined();

    // While those 2 locks are active (used 498 + inflight 2 = 500), another next_people returns limit_reached: true.
    const whileInflight = await agent.nextOutput(5, instructions);
    expect(whileInflight.people).toEqual([]);
    expect(whileInflight.limit_reached).toBe(true);
    expect(whileInflight.limit).toEqual({ state: 'free', used: 498, max: 500 });

    // Complete those 2 people -> used reaches 500.
    for (const lock of batch1.people) {
      const person = await agent.person(lock);
      await agent.saveDossier(lock, minimalDossier(person));
      const read = await agent.dossier(lock);
      const saved = await agent.save(lock, instructions, minimalPayload(read));
      expect(saved.isError).toBe(false);
    }

    // Even if a BRAND NEW stargazer arrives (newer than all 500!), used = 500 -> remaining = 0 -> limit_reached: true!
    await bulkSeedPeople({
      projectId: project.id,
      count: 1,
      startGithubId: 40_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 0,
    });
    const atLimit = await agent.nextOutput(5, instructions);
    expect(atLimit.people).toEqual([]);
    expect(atLimit.limit_reached).toBe(true);
    expect(atLimit.limit).toEqual({ state: 'free', used: 500, max: 500 });

    // Branch A: relaunching an already-counted person is still served at used = 500 without consuming a new slot.
    const { rows: countedRows } = await db
      .pool('superuser')
      .query<{ id: number; login: string }>(
        `SELECT id, login FROM people WHERE project_id = $1 AND enrich_state = 'done' ORDER BY id ASC LIMIT 1`,
        [project.id],
      );
    const countedTarget = countedRows[0];
    if (countedTarget === undefined) throw new Error('missing counted person');
    const relaunched = await api.request('POST', `/api/projects/orbit/people/${countedTarget.id}/relaunch`, {
      cookie: ownerCookie,
    });
    expect(relaunched.status).toBe(200);

    const branchA = await agent.nextOutput(5, instructions);
    expect(branchA.people.map((p) => p.login)).toEqual([countedTarget.login]);
    expect(branchA.limit_reached).toBeUndefined();
  });

  it('T14.43 Control 4 bis blocks save_enrichment, skip_person and refused_3 (E5) at used = 500, closing lock failed without counting', async () => {
    const project = await setupProject({ status: 'free' });
    // Seed 499 done + 3 pending inside window; simulate 3 concurrent locks taken before hitting 500 (e.g. while temporarily unlimited).
    fakeCheck.setRepo('acme/orbit', { repoId: 91_001, ownerId: 777_001, stargazerCount: 1_000, status: 'badge' });
    await bulkSeedPeople({
      projectId: project.id,
      count: 499,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 10,
    });
    await bulkSeedPeople({
      projectId: project.id,
      count: 4,
      startGithubId: 20_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 1,
    });

    const agent = await connectAgent(project.id);
    const instructions = await agent.instructions();
    const { people: locks } = await agent.nextOutput(4, instructions);
    const [lock0, lock1, lock2, lock3] = locks;
    if (!lock0 || !lock1 || !lock2 || !lock3) throw new Error('expected 4 locks');

    // Deposit dossiers for lock0, lock1, lock3 while active.
    for (const activeLock of [lock0, lock1, lock3]) {
      const p = await agent.person(activeLock);
      await agent.saveDossier(activeLock, minimalDossier(p));
      await agent.dossier(activeLock);
    }

    // Flip project back to `free` (live via force check).
    fakeCheck.setRepo('acme/orbit', { repoId: 91_001, ownerId: 777_001, stargazerCount: 1_000, status: 'free' });
    await api.request('POST', '/api/projects/orbit/entitlement/check', { cookie: ownerCookie, body: { force: true } });

    // Lock 0 succeeds -> used becomes 500!
    const context = await agent.context(lock0);
    const ok500 = await agent.save(lock0, instructions, minimalPayload(context));
    expect(ok500.isError).toBe(false);

    // Lock 1 (save_enrichment) hits Control 4 bis -> project_limit_exceeded, lock closed `failed`, dossier deleted, person still pending & uncounted.
    const saveBlocked = await agent.save(lock1, instructions, minimalPayload(context));
    expect(saveBlocked.isError).toBe(true);
    expect(saveBlocked.value).toMatchObject({ code: 'project_limit_exceeded' });

    // Lock 2 (skip_person) hits Control 4 bis -> project_limit_exceeded, lock closed `failed`, person still pending & uncounted.
    const skipBlocked = await agent.skip(lock2, 'no_public_info');
    expect(skipBlocked.isError).toBe(true);
    expect(skipBlocked.value).toMatchObject({ code: 'project_limit_exceeded' });

    // Lock 3 (3rd schema refusal / refused_3 E5): pre-set refusals = 2, send invalid payload -> Control 4 bis closes lock failed WITHOUT running E5.
    await db.pool('superuser').query(`UPDATE locks SET refusals = 2 WHERE lock_id = $1`, [lock3.lock_id]);
    const refused3Blocked = await agent.save(lock3, instructions, { invalid: true });
    expect(refused3Blocked.isError).toBe(true);
    expect(refused3Blocked.value).toMatchObject({ code: 'project_limit_exceeded' });

    // Verify all 3 blocked locks are closed `failed`, dossiers gone, and all 3 people remain `pending` with `enrichment_counted = false`.
    const { rows: lockRows } = await db
      .pool('superuser')
      .query<{ lock_id: string; status: string }>(
        `SELECT lock_id::text, status FROM locks WHERE lock_id = ANY($1::uuid[])`,
        [[lock1.lock_id, lock2.lock_id, lock3.lock_id]],
      );
    expect(lockRows.every((r) => r.status === 'failed')).toBe(true);
    const { rows: dossierRows } = await db
      .pool('superuser')
      .query(`SELECT 1 FROM lock_dossiers WHERE lock_id = ANY($1::uuid[])`, [
        [lock1.lock_id, lock2.lock_id, lock3.lock_id],
      ]);
    expect(dossierRows).toHaveLength(0);
    const { rows: pendingRows } = await db
      .pool('superuser')
      .query<{ enrich_state: string; enrichment_counted: boolean }>(
        `SELECT enrich_state, enrichment_counted FROM people WHERE project_id = $1 AND login = ANY($2::text[])`,
        [project.id, [lock1.login, lock2.login, lock3.login]],
      );
    expect(pendingRows).toEqual([
      { enrich_state: 'pending', enrichment_counted: false },
      { enrich_state: 'pending', enrichment_counted: false },
      { enrich_state: 'pending', enrichment_counted: false },
    ]);
  });

  it('T14.44 MCP blocks all agent and read tools/call with project_limit_exceeded when used > 500 while keeping initialize and tools/list open', async () => {
    const project = await setupProject({ status: 'free' });
    await bulkSeedPeople({ projectId: project.id, count: 505, startGithubId: 10_000, state: 'done', counted: true });

    const agentClient = await connectAgent(project.id, 'agent');
    const readClient = await connectAgent(project.id, 'read');

    // initialize (already succeeded in connectAgent) and tools/list still work.
    expect((await agentClient.listTools()).length).toBeGreaterThan(0);
    expect((await readClient.listTools()).length).toBeGreaterThan(0);

    // Every tools/call on both scopes returns isError project_limit_exceeded.
    const instrErr = await agentClient.call('get_instructions', {});
    expect(instrErr.isError).toBe(true);
    expect(instrErr.value).toMatchObject({ code: 'project_limit_exceeded' });

    const nextErr = await agentClient.call('next_people', {
      n: 1,
      config_version: 1,
      profiles_revision: 0,
      mcp_server_name: 'gitaudience-orbit',
    });
    expect(nextErr.isError).toBe(true);
    expect(nextErr.value).toMatchObject({ code: 'project_limit_exceeded' });

    const searchErr = await readClient.call('search_people', {});
    expect(searchErr.isError).toBe(true);
    expect(searchErr.value).toMatchObject({ code: 'project_limit_exceeded' });

    const statsErr = await readClient.call('get_audience_stats', {});
    expect(statsErr.isError).toBe(true);
    expect(statsErr.value).toMatchObject({ code: 'project_limit_exceeded' });

    // Restore badge + force check -> MCP immediately unblocked.
    fakeCheck.setRepo('acme/orbit', { repoId: 91_001, ownerId: 777_001, stargazerCount: 505, status: 'badge' });
    await api.request('POST', '/api/projects/orbit/entitlement/check', { cookie: ownerCookie, body: { force: true } });
    const unblocked = await agentClient.call('get_instructions', {});
    expect(unblocked.isError).toBe(false);
  });

  it('T14.45 calibration draw in free/unknown draws exclusively within free_window (top 500), never picking #501+', async () => {
    const project = await setupProject({ status: 'free', phase: 'calibration' });
    await db
      .pool('superuser')
      .query(
        `INSERT INTO sync_runs (project_id, kind, started_at, finished_at, status) VALUES ($1, 'own_repo', $2, $2, 'complete')`,
        [project.id, clock.now().toISOString()],
      );
    // 500 recent inside free_window (first_starred_at within 20 days), plus 200 older outside free_window (still within 6 months!).
    const insideIds = await bulkSeedPeople({
      projectId: project.id,
      count: 500,
      startGithubId: 10_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 10,
    });
    const outsideIds = await bulkSeedPeople({
      projectId: project.id,
      count: 200,
      startGithubId: 50_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 10_000, // ~7 days ago, well within 6 months, but strictly outside top 500
    });
    const insideSet = new Set(insideIds);
    const outsideSet = new Set(outsideIds);

    // Worker calibration_draw.
    const jobs = worker.get(EnrichmentJobs);
    await jobs.calibrationDraw(makeJob('enrichment.calibration_draw', { project_id: project.id }));

    const { rows: drawn1 } = await db
      .pool('superuser')
      .query<{ id: number }>(`SELECT id FROM people WHERE project_id = $1 AND calibration`, [project.id]);
    expect(drawn1).toHaveLength(50);
    expect(drawn1.every((r) => insideSet.has(r.id))).toBe(true);
    expect(drawn1.some((r) => outsideSet.has(r.id))).toBe(false);

    // API redraw route also respects free_window.
    const redrawRes = await api.request('POST', '/api/projects/orbit/enrichment/calibration/redraw', {
      cookie: ownerCookie,
    });
    expect(redrawRes.status).toBe(200);
    const { rows: drawn2 } = await db
      .pool('superuser')
      .query<{ id: number }>(`SELECT id FROM people WHERE project_id = $1 AND calibration`, [project.id]);
    expect(drawn2).toHaveLength(50);
    expect(drawn2.every((r) => insideSet.has(r.id))).toBe(true);
  });

  it('T14.45 in free/unknown, with nobody in the 6 months, the draw takes the most recent of free_window, ties broken by github_id descending (model §4.2)', async () => {
    const project = await setupProject({ status: 'free', phase: 'calibration' });
    await db
      .pool('superuser')
      .query(
        `INSERT INTO sync_runs (project_id, kind, started_at, finished_at, status) VALUES ($1, 'own_repo', $2, $2, 'complete')`,
        [project.id, clock.now().toISOString()],
      );
    // 60 people of the window, all starred the same instant, a year ago: the order of their ids follows their github_id.
    await bulkSeedPeople({ projectId: project.id, count: 60, startGithubId: 20_000, state: 'pending', counted: false });
    const yearAgo = new Date(clock.now().getTime() - 400 * DAY).toISOString();
    const sql = db.pool('superuser');
    await sql.query('UPDATE people SET first_starred_at = $2, queue_at = $2 WHERE project_id = $1', [
      project.id,
      yearAgo,
    ]);
    await sql.query('UPDATE person_facts SET first_starred_at = $2 WHERE project_id = $1', [project.id, yearAgo]);

    await worker
      .get(EnrichmentJobs)
      .calibrationDraw(makeJob('enrichment.calibration_draw', { project_id: project.id }));

    const { rows } = await sql.query<{ github_id: string }>(
      'SELECT github_id FROM people WHERE project_id = $1 AND calibration ORDER BY github_id',
      [project.id],
    );
    expect(rows.map((row) => Number(row.github_id))).toEqual(Array.from({ length: 50 }, (_, n) => 20_010 + n));
  });

  it('T14.46 suspect_auto bots do not consume free_window slots; manual suspect_override & excluded humans keep their slots without shifting #501 in', async () => {
    const project = await setupProject({ status: 'free' });
    // 498 normal humans (minutes 10..507, done/counted), 20 suspect_auto bots (minutes 1..20, newer than all humans!),
    // 1 suspect_auto bot manually unmarked (suspect_override=false, minute 21),
    // 1 manual suspect human (suspect_auto=false, suspect_override=true, minute 508),
    // 1 human who gets excluded via E20 (minute 509),
    // 1 extra pending human at slot #501 (minute 510, outside 500-slot window!).
    await bulkSeedPeople({
      projectId: project.id,
      count: 20,
      startGithubId: 1_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 1,
      suspectAuto: true,
    });
    const unmarkedBotIds = await bulkSeedPeople({
      projectId: project.id,
      count: 1,
      startGithubId: 1_999,
      state: 'pending',
      counted: false,
      startMinuteOffset: 21,
      suspectAuto: true,
      suspectOverride: false,
    });
    await bulkSeedPeople({
      projectId: project.id,
      count: 498,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 30,
    });
    await bulkSeedPeople({
      projectId: project.id,
      count: 1,
      startGithubId: 20_001,
      state: 'pending',
      counted: false,
      startMinuteOffset: 530,
      suspectAuto: false,
      suspectOverride: true, // occupies slot #499
    });
    const toExcludeIds = await bulkSeedPeople({
      projectId: project.id,
      count: 1,
      startGithubId: 20_002,
      state: 'pending',
      counted: false,
      startMinuteOffset: 531, // occupies slot #500 even after E20 exclusion!
    });
    const outside501Ids = await bulkSeedPeople({
      projectId: project.id,
      count: 1,
      startGithubId: 20_003,
      state: 'pending',
      counted: false,
      startMinuteOffset: 532, // #501: outside window!
    });

    // Exclude person #500 via REST E20.
    const exclRes = await api.request('DELETE', `/api/projects/orbit/people/${toExcludeIds[0]}`, {
      cookie: ownerCookie,
      body: { confirmation: 'u_20002' },
    });
    expect(exclRes.status).toBe(200);

    // used = 498 (so remaining = 2), yet slots 1..500 are occupied by 498 done + 1 manual suspect + 1 excluded human.
    // Neither the unmarked suspect_auto bot nor human #501 may enter free_window!
    const agent = await connectAgent(project.id);
    const instructions = await agent.instructions();
    const served = await agent.nextOutput(5, instructions);
    expect(served.people).toEqual([]);
    expect(unmarkedBotIds).toHaveLength(1);
    expect(outside501Ids).toHaveLength(1);

    // Verify that if a 499th human inside the window IS pending (replacing the manual suspect via clearing override),
    // the 20 suspect_auto bots did NOT push them out of the window!
    await db.pool('superuser').query(`UPDATE people SET suspect_override = NULL WHERE github_id = 20001`);
    const servedInside = await agent.nextOutput(5, instructions);
    expect(servedInside.people.map((p) => p.login)).toEqual(['u_20001']);
  });

  it('T25.6 POST /enrichment/trim enforces owner role, slug confirmation, state guards (unknown 503, unlimited/<=500 409) and double-call idempotence', async () => {
    const project = await setupProject({ status: 'free' });
    await bulkSeedPeople({ projectId: project.id, count: 400, startGithubId: 10_000, state: 'done', counted: true });

    // Member -> 403 forbidden_role.
    const asMember = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: memberCookie,
      body: { confirmation: 'orbit' },
    });
    expect(asMember.status).toBe(403);
    expect(await errorCode(asMember)).toBe('forbidden_role');

    // used <= 500 -> 409 invalid_transition.
    const under500 = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(under500.status).toBe(409);
    expect(await errorCode(under500)).toBe('invalid_transition');

    // Add 120 more -> used = 520.
    await bulkSeedPeople({
      projectId: project.id,
      count: 120,
      startGithubId: 20_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 500,
    });

    // State unlimited -> 409 invalid_transition.
    fakeCheck.setRepo('acme/orbit', { repoId: 91_001, ownerId: 777_001, stargazerCount: 520, status: 'badge' });
    await api.request('POST', '/api/projects/orbit/entitlement/check', { cookie: ownerCookie, body: { force: true } });
    const whenUnlimited = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(whenUnlimited.status).toBe(409);
    expect(await errorCode(whenUnlimited)).toBe('invalid_transition');

    // State unknown -> 503 entitlement_check_unavailable.
    api.app.get(EntitlementService).clearCache();
    fakeCheck.setFailure('http_500');
    const whenUnknown = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(whenUnknown.status).toBe(503);
    expect(await errorCode(whenUnknown)).toBe('entitlement_check_unavailable');

    // Confirmed free > 500: wrong confirmation -> 400 validation.
    fakeCheck.setFailure(null);
    api.app.get(EntitlementService).clearCache();
    fakeCheck.setRepo('acme/orbit', { repoId: 91_001, ownerId: 777_001, stargazerCount: 520, status: 'free' });
    const badConfirm = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'wrong-slug' },
    });
    expect(badConfirm.status).toBe(400);
    expect(await errorCode(badConfirm)).toBe('validation');

    // Valid call -> 202 { runId, expected: 20 }; second call while running -> 200 same { runId, expected: 20 }.
    const first = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(first.status).toBe(202);
    const body1 = trimExcessViewSchema.parse(await first.json());
    expect(body1.expected).toBe(20);

    const second = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(second.status).toBe(200);
    const body2 = trimExcessViewSchema.parse(await second.json());
    expect(body2).toEqual(body1);

    const { rows: queuedJobs } = await db
      .pool('superuser')
      .query(`SELECT name FROM pgboss.job WHERE name = 'enrichment.trim_excess'`);
    expect(queuedJobs).toHaveLength(1);
  });

  it('T25.7 T25.8 T25.12 enrichment.trim_excess keeps exact top 500, resets 250 excess with E22, preserves notes/labels/emails and unblocks Choice 2', async () => {
    const project = await setupProject({ status: 'free' });
    const otherProject = await setupProject({
      slug: 'other',
      repoFullName: 'acme/other',
      repoGithubId: 91_099,
      status: 'badge',
    });
    const writer = createDb(db.pool('worker'));
    await makeCompany(writer, { projectId: otherProject.id, name: 'Other Co', domain: 'other.example' });
    await makeCompany(writer, { projectId: project.id, name: 'Acme', domain: 'acme.example' });

    // 750 processed across states: 500 done (top 500, minutes 1..500), then 250 older:
    // 100 done, 50 to_review, 50 skipped, 40 error, 10 pending relaunched (enrichment_counted=true),
    // plus 100 uncounted pending (minutes 900..999).
    const top500Ids = await bulkSeedPeople({
      projectId: project.id,
      count: 500,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 1,
      withEnrichment: true,
    });
    const excessDone = await bulkSeedPeople({
      projectId: project.id,
      count: 100,
      startGithubId: 20_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 600,
      withEnrichment: true,
    });
    const excessReview = await bulkSeedPeople({
      projectId: project.id,
      count: 50,
      startGithubId: 21_000,
      state: 'to_review',
      counted: true,
      startMinuteOffset: 700,
      withEnrichment: true,
    });
    const excessSkipped = await bulkSeedPeople({
      projectId: project.id,
      count: 50,
      startGithubId: 22_000,
      state: 'skipped',
      counted: true,
      startMinuteOffset: 750,
    });
    const excessError = await bulkSeedPeople({
      projectId: project.id,
      count: 40,
      startGithubId: 23_000,
      state: 'error',
      counted: true,
      startMinuteOffset: 800,
    });
    const excessRelaunched = await bulkSeedPeople({
      projectId: project.id,
      count: 10,
      startGithubId: 24_000,
      state: 'pending',
      counted: true,
      startMinuteOffset: 840,
    });
    await bulkSeedPeople({
      projectId: project.id,
      count: 100,
      startGithubId: 30_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 900,
    });

    // Attach notes, labels, calibration=true, active lock + lock_dossier, GitHub email, crawl-only email, and removed E21 email on excess[0].
    const sampleExcessId = excessDone[0];
    if (sampleExcessId === undefined) throw new Error('missing sample excess person');
    await db
      .pool('superuser')
      .query(
        `UPDATE people SET calibration = true, overrides = '{"employer":{"name":"Manual","domain":null,"by":1,"at":"2026-11-17T09:00:00Z"}}'::jsonb WHERE id = $1`,
        [sampleExcessId],
      );
    await makeLockDossier(writer, { personId: sampleExcessId }, { now: clock.now() });
    await db
      .pool('superuser')
      .query(
        `INSERT INTO person_notes (person_id, body, updated_by, updated_at) VALUES ($1, 'Keep this team note', $2, $3)`,
        [sampleExcessId, ownerMemberId, clock.now()],
      );
    await db
      .pool('superuser')
      .query(`INSERT INTO person_labels (project_id, person_id, label) VALUES ($1, $2, 'vip')`, [
        project.id,
        sampleExcessId,
      ]);
    await makePersonEmail(writer, {
      personId: sampleExcessId,
      projectId: project.id,
      emailNorm: 'gh@example.com',
      fromGithub: true,
      crawlSourceUrl: 'https://acme.example/',
    });
    await makePersonEmail(writer, {
      personId: sampleExcessId,
      projectId: project.id,
      emailNorm: 'crawl@example.com',
      fromGithub: false,
      crawlSourceUrl: 'https://acme.example/',
    });
    await makePersonEmail(writer, {
      personId: sampleExcessId,
      projectId: project.id,
      emailNorm: 'removed@example.com',
      fromGithub: false,
      crawlSourceUrl: 'https://acme.example/',
    });
    await removePersonEmail(
      writer,
      { personId: sampleExcessId, emailNorm: 'removed@example.com', actor: ownerMemberId },
      { now: clock.now() },
    );

    // Start Choice 2 via API (blocked before trim).
    expect((await api.request('GET', '/api/projects/orbit/people', { cookie: ownerCookie })).status).toBe(403);
    const startRes = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(startRes.status).toBe(202);
    const { runId, expected } = trimExcessViewSchema.parse(await startRes.json());
    expect(expected).toBe(250);

    // Run handler twice (idempotence).
    const jobs = worker.get(EnrichmentJobs);
    await runJobTwice(
      (job) => jobs.trimExcess(job),
      makeJob('enrichment.trim_excess', { project_id: project.id, run_id: runId, actor: ownerMemberId }),
    );

    const statusRes = await api.request('GET', `/api/projects/orbit/enrichment/trim/${runId}`, { cookie: ownerCookie });
    expect(statusRes.status).toBe(200);
    expect(trimRunViewSchema.parse(await statusRes.json())).toEqual({
      runId,
      status: 'complete',
      expected: 250,
      done: 250,
      error: null,
    });

    // Exact top 500 kept; 250 excess reset to pending/uncounted with enrichments/locks/dossiers deleted.
    const { rows: keptCount } = await db
      .pool('superuser')
      .query<{ n: number }>(`SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND processed`, [project.id]);
    expect(keptCount[0]?.n).toBe(500);
    const { rows: keptIds } = await db
      .pool('superuser')
      .query<{ id: number }>(`SELECT id FROM people WHERE project_id = $1 AND processed ORDER BY id ASC`, [project.id]);
    expect(keptIds.map((r) => r.id)).toEqual(top500Ids);

    const allExcessIds = [...excessDone, ...excessReview, ...excessSkipped, ...excessError, ...excessRelaunched];
    const { rows: excessCheck } = await db.pool('superuser').query<{
      processed: boolean;
      shown: boolean;
      calibration: boolean;
      overrides: unknown;
      enrich_state: string;
    }>(
      `SELECT p.processed, f.shown, p.calibration, p.overrides, p.enrich_state
       FROM people p JOIN person_facts f ON f.person_id = p.id
       WHERE p.id = ANY($1::int[])`,
      [allExcessIds],
    );
    expect(excessCheck).toHaveLength(250);
    expect(
      excessCheck.every(
        (r) =>
          !r.processed &&
          !r.shown &&
          !r.calibration &&
          r.enrich_state === 'pending' &&
          JSON.stringify(r.overrides) === '{}',
      ),
    ).toBe(true);

    // Enrichments, locks, lock_dossiers deleted on trimmed people.
    expect(
      (await db.pool('superuser').query(`SELECT 1 FROM enrichments WHERE person_id = ANY($1::int[])`, [allExcessIds]))
        .rows,
    ).toHaveLength(0);
    expect(
      (await db.pool('superuser').query(`SELECT 1 FROM locks WHERE person_id = ANY($1::int[])`, [allExcessIds])).rows,
    ).toHaveLength(0);
    expect(
      (await db.pool('superuser').query(`SELECT 1 FROM lock_dossiers WHERE person_id = ANY($1::int[])`, [allExcessIds]))
        .rows,
    ).toHaveLength(0);

    // T25.8 preserved data on sampleExcessId: notes, labels, GitHub email (crawl_source_url nulled), E21 removed trace intact, crawl-only deleted.
    expect(
      (
        await db
          .pool('superuser')
          .query<{ body: string }>(`SELECT body FROM person_notes WHERE person_id = $1`, [sampleExcessId])
      ).rows,
    ).toEqual([{ body: 'Keep this team note' }]);
    expect(
      (
        await db
          .pool('superuser')
          .query<{ label: string }>(`SELECT label FROM person_labels WHERE person_id = $1`, [sampleExcessId])
      ).rows,
    ).toEqual([{ label: 'vip' }]);
    const { rows: emails } = await db.pool('superuser').query<{
      email_norm: string;
      from_github: boolean;
      crawl_source_url: string | null;
      removed_at: Date | null;
    }>(
      `SELECT email_norm, from_github, crawl_source_url, removed_at FROM person_emails WHERE person_id = $1 ORDER BY email_norm`,
      [sampleExcessId],
    );
    expect(
      emails.map((e) => ({
        email: e.email_norm,
        gh: e.from_github,
        src: e.crawl_source_url,
        removed: e.removed_at !== null,
      })),
    ).toEqual([
      { email: 'gh@example.com', gh: true, src: null, removed: false },
      { email: 'removed@example.com', gh: false, src: null, removed: true },
    ]);

    // companies.recompute job queued for project only (not otherProject), and running it preserves otherProject companies.
    const { rows: recomputeJobs } = await db
      .pool('superuser')
      .query<{ data: { project_id: number } }>(`SELECT data FROM pgboss.job WHERE name = 'companies.recompute'`);
    expect(recomputeJobs.some((j) => j.data.project_id === project.id)).toBe(true);
    expect(recomputeJobs.some((j) => j.data.project_id === otherProject.id)).toBe(false);
    await worker.get(CompaniesJobs).recompute(makeJob('companies.recompute', { project_id: project.id }));
    expect(
      (await db.pool('superuser').query(`SELECT key FROM companies WHERE project_id = $1`, [otherProject.id])).rows,
    ).toEqual([{ key: 'other.example' }]);

    // T25.12 project is automatically unblocked after returning to 500!
    expect((await api.request('GET', '/api/projects/orbit/people', { cookie: ownerCookie })).status).toBe(200);
  });

  it('T25.8 E22 purge preserves notes, labels, GitHub emails and E21 removed markers while clearing overrides and crawl-only emails', async () => {
    const project = await setupProject({ status: 'free' });
    const writer = createDb(db.pool('worker'));
    await bulkSeedPeople({
      projectId: project.id,
      count: 500,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 1,
      withEnrichment: true,
    });
    const [excessId] = await bulkSeedPeople({
      projectId: project.id,
      count: 1,
      startGithubId: 20_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 600,
      withEnrichment: true,
    });
    if (excessId === undefined) throw new Error('missing excess person');
    await db
      .pool('superuser')
      .query(
        `UPDATE people SET calibration = true, overrides = '{"employer":{"name":"Manual","domain":null,"by":1,"at":"2026-11-17T09:00:00Z"}}'::jsonb WHERE id = $1`,
        [excessId],
      );
    await makeLockDossier(writer, { personId: excessId }, { now: clock.now() });
    await db
      .pool('superuser')
      .query(`INSERT INTO person_notes (person_id, body, updated_by, updated_at) VALUES ($1, 'Keep note', $2, $3)`, [
        excessId,
        ownerMemberId,
        clock.now(),
      ]);
    await db
      .pool('superuser')
      .query(`INSERT INTO person_labels (project_id, person_id, label) VALUES ($1, $2, 'vip')`, [project.id, excessId]);
    await makePersonEmail(writer, {
      personId: excessId,
      projectId: project.id,
      emailNorm: 'gh@example.com',
      fromGithub: true,
      crawlSourceUrl: 'https://acme.example/',
    });
    await makePersonEmail(writer, {
      personId: excessId,
      projectId: project.id,
      emailNorm: 'crawl@example.com',
      fromGithub: false,
      crawlSourceUrl: 'https://acme.example/',
    });
    await makePersonEmail(writer, {
      personId: excessId,
      projectId: project.id,
      emailNorm: 'removed@example.com',
      fromGithub: false,
      crawlSourceUrl: 'https://acme.example/',
    });
    await removePersonEmail(
      writer,
      { personId: excessId, emailNorm: 'removed@example.com', actor: ownerMemberId },
      { now: clock.now() },
    );

    const startRes = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(startRes.status).toBe(202);
    const { runId } = trimExcessViewSchema.parse(await startRes.json());
    await worker
      .get(EnrichmentJobs)
      .trimExcess(makeJob('enrichment.trim_excess', { project_id: project.id, run_id: runId, actor: ownerMemberId }));

    const { rows: notes } = await db
      .pool('superuser')
      .query<{ body: string }>(`SELECT body FROM person_notes WHERE person_id = $1`, [excessId]);
    expect(notes).toEqual([{ body: 'Keep note' }]);
    const { rows: labels } = await db
      .pool('superuser')
      .query<{ label: string }>(`SELECT label FROM person_labels WHERE person_id = $1`, [excessId]);
    expect(labels).toEqual([{ label: 'vip' }]);
    const { rows: emails } = await db.pool('superuser').query<{
      email_norm: string;
      from_github: boolean;
      crawl_source_url: string | null;
      removed_at: Date | null;
    }>(
      `SELECT email_norm, from_github, crawl_source_url, removed_at FROM person_emails WHERE person_id = $1 ORDER BY email_norm`,
      [excessId],
    );
    expect(
      emails.map((e) => ({
        email: e.email_norm,
        gh: e.from_github,
        src: e.crawl_source_url,
        removed: e.removed_at !== null,
      })),
    ).toEqual([
      { email: 'gh@example.com', gh: true, src: null, removed: false },
      { email: 'removed@example.com', gh: false, src: null, removed: true },
    ]);
  });

  it('T25.12 Choice 2: trim_excess unblocks a blocked free project automatically once processed drops to 500', async () => {
    const project = await setupProject({ status: 'free' });
    await bulkSeedPeople({
      projectId: project.id,
      count: 520,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 1,
      withEnrichment: true,
    });
    expect((await api.request('GET', '/api/projects/orbit/people', { cookie: ownerCookie })).status).toBe(403);

    const startRes = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    expect(startRes.status).toBe(202);
    const { runId, expected } = trimExcessViewSchema.parse(await startRes.json());
    expect(expected).toBe(20);
    await worker
      .get(EnrichmentJobs)
      .trimExcess(makeJob('enrichment.trim_excess', { project_id: project.id, run_id: runId, actor: ownerMemberId }));

    const doneView = trimRunViewSchema.parse(
      await (await api.request('GET', `/api/projects/orbit/enrichment/trim/${runId}`, { cookie: ownerCookie })).json(),
    );
    expect(doneView).toMatchObject({ status: 'complete', done: 20, expected: 20 });
    expect((await api.request('GET', '/api/projects/orbit/people', { cookie: ownerCookie })).status).toBe(200);
  });

  it('T26.11 enrichment.trim_excess refuses to delete anything when live check fails even with cached free', async () => {
    const project = await setupProject({ status: 'free' });
    await bulkSeedPeople({ projectId: project.id, count: 520, startGithubId: 100_000, state: 'done', counted: true });

    // Cache valid `free` in worker, then take fake-check offline before starting trim_excess -> stops incomplete without deleting anything!
    await worker.get(EntitlementService).evaluate(project.id, 'live');
    const start1 = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    const { runId: run1 } = trimExcessViewSchema.parse(await start1.json());

    fakeCheck.setFailure('http_500');
    await worker
      .get(EnrichmentJobs)
      .trimExcess(makeJob('enrichment.trim_excess', { project_id: project.id, run_id: run1, actor: ownerMemberId }));
    const status1 = trimRunViewSchema.parse(
      await (await api.request('GET', `/api/projects/orbit/enrichment/trim/${run1}`, { cookie: ownerCookie })).json(),
    );
    expect(status1).toMatchObject({ status: 'incomplete', done: 0, error: 'check_unavailable' });
    expect(
      (
        await db
          .pool('superuser')
          .query<{ n: number }>(`SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND processed`, [
            project.id,
          ])
      ).rows[0]?.n,
    ).toBe(520);
  });

  it('T25.9 enrichment.trim_excess stops immediately on entitlement change between 1,000-row slices without deleting remaining slices', async () => {
    const project = await setupProject({ status: 'free' });
    await bulkSeedPeople({ projectId: project.id, count: 2_300, startGithubId: 100_000, state: 'done', counted: true });

    const start2 = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    const { runId: run2 } = trimExcessViewSchema.parse(await start2.json());

    const svc = worker.get(EntitlementService);
    const origEval = svc.evaluateLiveForTrim.bind(svc);
    let trimChecks = 0;
    const savedMethod = svc.evaluateLiveForTrim;
    svc.evaluateLiveForTrim = async (pid: number) => {
      trimChecks += 1;
      if (trimChecks === 2) {
        fakeCheck.setRepo('acme/orbit', { repoId: 91_001, ownerId: 777_001, stargazerCount: 2_300, status: 'badge' });
      }
      return origEval(pid);
    };
    try {
      await worker
        .get(EnrichmentJobs)
        .trimExcess(makeJob('enrichment.trim_excess', { project_id: project.id, run_id: run2, actor: ownerMemberId }));
    } finally {
      svc.evaluateLiveForTrim = savedMethod;
    }

    const status2 = trimRunViewSchema.parse(
      await (await api.request('GET', `/api/projects/orbit/enrichment/trim/${run2}`, { cookie: ownerCookie })).json(),
    );
    expect(status2).toMatchObject({ status: 'incomplete', done: 1_000, error: 'entitlement_changed' });
    expect(
      (
        await db
          .pool('superuser')
          .query<{ n: number }>(`SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND processed`, [
            project.id,
          ])
      ).rows[0]?.n,
    ).toBe(1_300);
  });

  it('T03.14 enrichment.trim_excess runs through pg-boss in slices of 1,000, is idempotent on replay, and stops cleanly on deleted project', async () => {
    const project = await setupProject({ status: 'free' });
    await bulkSeedPeople({ projectId: project.id, count: 1_300, startGithubId: 100_000, state: 'done', counted: true });

    const start3 = await api.request('POST', '/api/projects/orbit/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'orbit' },
    });
    const { runId: run3 } = trimExcessViewSchema.parse(await start3.json());

    // Run through the real pg-boss queue for T03.14.
    const jobs = worker.get(EnrichmentJobs);
    await jobs.onApplicationBootstrap();
    try {
      await eventually(async () => {
        const { rows } = await db
          .pool('superuser')
          .query<{ status: string }>(`SELECT status FROM sync_runs WHERE id = $1`, [run3]);
        return rows[0]?.status === 'complete';
      }, 15_000);
    } finally {
      await stopLiveWork(worker);
    }

    expect(
      (
        await db
          .pool('superuser')
          .query<{ n: number }>(`SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND processed`, [
            project.id,
          ])
      ).rows[0]?.n,
    ).toBe(500);
    // Replay is idempotent.
    await jobs.trimExcess(
      makeJob('enrichment.trim_excess', { project_id: project.id, run_id: run3, actor: ownerMemberId }),
    );
    expect(
      (
        await db
          .pool('superuser')
          .query<{ n: number }>(`SELECT count(*)::int AS n FROM people WHERE project_id = $1 AND processed`, [
            project.id,
          ])
      ).rows[0]?.n,
    ).toBe(500);

    // T03.15: deleted project stops cleanly without error.
    await jobs.trimExcess(
      makeJob('enrichment.trim_excess', { project_id: 999_999, run_id: 999_999, actor: ownerMemberId }),
    );
  });

  it('T25.14 E20 exclusion preserves used=500; trim_excess slice 0 resets excluded_people.counted=false while keeping rows, window_starred_at and all 50 enriched people', async () => {
    const project = await setupProject({ status: 'free' });
    const done500 = await bulkSeedPeople({
      projectId: project.id,
      count: 500,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 10,
    });
    await bulkSeedPeople({
      projectId: project.id,
      count: 10,
      startGithubId: 20_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 600,
    });

    // Exclude 50 counted people via REST E20 -> used stays 500!
    for (let i = 0; i < 50; i += 1) {
      const res = await api.request('DELETE', `/api/projects/orbit/people/${done500[i]}`, {
        cookie: ownerCookie,
        body: { confirmation: `u_${10_000 + i}` },
      });
      expect(res.status).toBe(200);
    }

    const agent = await connectAgent(project.id);
    const instructions = await agent.instructions();
    expect(instructions.limit).toEqual({ state: 'free', used: 500, max: 500 });
    const next = await agent.nextOutput(5, instructions);
    expect(next.people).toEqual([]);
    expect(next.limit_reached).toBe(true);

    // Part 2: formerly unlimited project with 520 counted exclusions + 50 enriched people switched to `free`.
    const p2 = await setupProject({ slug: 'excl', repoFullName: 'acme/excl', repoGithubId: 91_055, status: 'free' });
    const kept50 = await bulkSeedPeople({
      projectId: p2.id,
      count: 50,
      startGithubId: 50_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 10,
    });
    await db.pool('superuser').query(
      `INSERT INTO excluded_people (project_id, github_id, excluded_by, excluded_at, counted, window_starred_at)
       SELECT $1, 80000 + i, $2, $3::timestamptz, true, $3::timestamptz - (i || ' minutes')::interval
       FROM generate_series(1, 520) AS i`,
      [p2.id, ownerMemberId, clock.now().toISOString()],
    );

    const startRes = await api.request('POST', '/api/projects/excl/enrichment/trim', {
      cookie: ownerCookie,
      body: { confirmation: 'excl' },
    });
    expect(startRes.status).toBe(202);
    const { runId } = trimExcessViewSchema.parse(await startRes.json());
    await worker
      .get(EnrichmentJobs)
      .trimExcess(makeJob('enrichment.trim_excess', { project_id: p2.id, run_id: runId, actor: ownerMemberId }));

    // All 520 rows in excluded_people remain with window_starred_at intact, counted = false.
    const { rows: exclCheck } = await db
      .pool('superuser')
      .query<{ total: number; counted: number; with_window: number }>(
        `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE counted)::int AS counted,
              count(*) FILTER (WHERE window_starred_at IS NOT NULL)::int AS with_window
       FROM excluded_people WHERE project_id = $1`,
        [p2.id],
      );
    expect(exclCheck[0]).toEqual({ total: 520, counted: 0, with_window: 520 });

    // All 50 enriched people stay intact and project unblocks at used = 50!
    const { rows: stillDone } = await db
      .pool('superuser')
      .query<{ id: number }>(`SELECT id FROM people WHERE project_id = $1 AND processed ORDER BY id ASC`, [p2.id]);
    expect(stillDone.map((r) => r.id)).toEqual(kept50);
    expect((await api.request('GET', '/api/projects/excl/people', { cookie: ownerCookie })).status).toBe(200);
  });

  it('T25.15 E15 manual override on uncounted pending counts toward 500, throws 403 at 500; on counted person PUT & DELETE remain allowed', async () => {
    const project = await setupProject({ status: 'free' });
    const doneIds = await bulkSeedPeople({
      projectId: project.id,
      count: 499,
      startGithubId: 10_000,
      state: 'done',
      counted: true,
      startMinuteOffset: 10,
    });
    const pendingIds = await bulkSeedPeople({
      projectId: project.id,
      count: 2,
      startGithubId: 20_000,
      state: 'pending',
      counted: false,
      startMinuteOffset: 1,
    });

    // First manual override on uncounted pending #1 -> succeeds, sets enrichment_counted = true, used becomes 500!
    const first = await api.request('PUT', `/api/projects/orbit/people/${pendingIds[0]}/overrides/employer`, {
      cookie: ownerCookie,
      body: { value: { name: 'Manual Corp', domain: 'manual.example' } },
    });
    expect(first.status).toBe(200);
    const { rows: p1 } = await db
      .pool('superuser')
      .query<{ enrichment_counted: boolean }>(`SELECT enrichment_counted FROM people WHERE id = $1`, [pendingIds[0]]);
    expect(p1[0]?.enrichment_counted).toBe(true);

    // Second manual override on uncounted pending #2 at used = 500 -> 403 project_limit_exceeded!
    const second = await api.request('PUT', `/api/projects/orbit/people/${pendingIds[1]}/overrides/employer`, {
      cookie: ownerCookie,
      body: { value: { name: 'Blocked Corp', domain: 'blocked.example' } },
    });
    expect(second.status).toBe(403);
    expect(await errorCode(second)).toBe('project_limit_exceeded');

    // Already counted person at used = 500 -> PUT override and DELETE override remain allowed; DELETE does not free a slot.
    const onCounted = await api.request('PUT', `/api/projects/orbit/people/${doneIds[0]}/overrides/employer`, {
      cookie: ownerCookie,
      body: { value: { name: 'Updated Corp', domain: 'updated.example' } },
    });
    expect(onCounted.status).toBe(200);

    const removeOnP1 = await api.request('DELETE', `/api/projects/orbit/people/${pendingIds[0]}/overrides/employer`, {
      cookie: ownerCookie,
    });
    expect(removeOnP1.status).toBe(200);

    // Slot was NOT freed by removing override -> pending #2 is still refused at used = 500.
    const stillBlocked = await api.request('PUT', `/api/projects/orbit/people/${pendingIds[1]}/overrides/employer`, {
      cookie: ownerCookie,
      body: { value: { name: 'Still Blocked', domain: 'blocked.example' } },
    });
    expect(stillBlocked.status).toBe(403);
    expect(await errorCode(stillBlocked)).toBe('project_limit_exceeded');
  });
});

// Keep imports referenced.
void FREE_TIER_LIMIT;
void MINUTE;
void DAY;
void makeLock;
void makePerson;
void makePersonInState;
