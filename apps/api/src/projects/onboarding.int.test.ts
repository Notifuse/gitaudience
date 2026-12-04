import { createDb, type Executor } from '@gitaudience/db';
import {
  type ConfigDraft,
  DEFAULT_SUBAGENTS,
  defaultHighlightedReports,
  importPrompt,
  ONBOARDING_DONE,
  onboardingProgressViewSchema,
  onboardingPublishViewSchema,
  projectOnboardingAiImportViewSchema,
  projectViewSchema,
  startingInstructions,
} from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeGithubRepo, makePerson, makePersonInState, makeProject, makeSyncRun } from '@test/factories/index.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import {
  putDraft,
  readState,
  recomputeJobs,
  resetConfig,
  TEST_SUMMARY,
  testConfig,
  testDraftProfiles,
} from '@test/support/config.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '../config/config.service.js';
import { EnrichmentJobs } from '../enrichment/enrichment.jobs.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { GithubService } from '../github/github.service.js';
import type { IdGenerator } from '../infra/ids.js';
import { ProjectsService } from './projects.service.js';

/**
 * Fiche 21 & Fiche 01 (v17, #123): 7-step project onboarding server flows,
 * mandatory step 2 AI configuration (`POST /api/projects/:slug/onboarding/ai-import`),
 * step 6 initial publication (`POST /api/projects/:slug/onboarding/publish`),
 * step progression (`PUT /api/projects/:slug/onboarding-step`), step 7 sync
 * progress (`GET /api/projects/:slug/onboarding/progress`) and transactional
 * coordination in `OnboardingService` (`T01.9`, `T21.3`, `T21.4`, `T21.6`,
 * `T21.17`, `T21.20`, `T21.23`, `T16.16`, `T16.22`, `T16.24`, `T17.15`).
 */

const SLUG = 'hookbox';
const OTHER_SLUG = 'beacon';
const REPO_FULL_NAME = 'acme/hookbox';
const MEMBER_EMAIL = 'colleague@example.test';
const DAY = 86_400_000;

class ChosenSeeds implements IdGenerator {
  seeds: string[] = [];
  lockId(): string {
    throw new Error('no lock');
  }
  capability(): string {
    throw new Error('no capability');
  }
  labelId(): string {
    throw new Error('no label');
  }
  calibrationSeed(): string {
    return this.seeds.shift() ?? 'seed-default';
  }
}

let db: TestDatabase;
let superuser: pg.Pool;
let api: TestApi;
let worker: INestApplicationContext;
let enrichmentJobs: EnrichmentJobs;
let owner: string;
let member: string;
let projectId: number;
let otherProjectId: number;
const seeds = new ChosenSeeds();

const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  api = await startTestApi(db, { env: { LOG_LEVEL: 'silent' } });
  worker = await bootstrapWorker({ source: workerSource(db), clock: api.clock, ids: seeds });
  enrichmentJobs = worker.get(EnrichmentJobs);
  await stopLiveWork(worker);
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await superuser.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(api, MEMBER_EMAIL);
});

afterAll(async () => {
  await worker.close();
  await api.close();
  await db.drop();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  seeds.seeds = [];
  api.clock.set(TEST_NOW);
  await superuser.query(
    'TRUNCATE projects, compare_repos, github_repos, people, sync_runs, alerts, api_tokens RESTART IDENTITY CASCADE',
  );
  await superuser.query('DELETE FROM pgboss.job');
  await superuser.query('UPDATE instance_settings SET github_points_per_hour = NULL');
  await superuser.query('UPDATE members SET locale = NULL WHERE email = $1', [TEST_ROOT_EMAIL]);

  const first = await makeProject(writer(), {
    slug: SLUG,
    repoFullName: REPO_FULL_NAME,
    repoGithubId: 500_001,
    onboardingStep: 2,
  });
  const second = await makeProject(writer(), {
    slug: OTHER_SLUG,
    repoFullName: 'beta/beacon',
    repoGithubId: 500_002,
    onboardingStep: ONBOARDING_DONE,
  });
  projectId = first.id;
  otherProjectId = second.id;
});

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  cookie = owner,
  headers?: Record<string, string>,
): Promise<Answer> {
  const response = await api.request(method, path, {
    cookie,
    ...(body === undefined ? {} : { body }),
    ...(headers === undefined ? {} : { headers }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : JSON.parse(text) };
}

function validAiData(overrides: Record<string, unknown> = {}) {
  const base = testConfig();
  return {
    project: { summary: TEST_SUMMARY },
    compare_repos: ['rival/alpha', 'https://github.com/rival/beta.git', 'ACME/HookBox', 'RIVAL/ALPHA'],
    alternatives: ['RivalOne'],
    facts: base.facts,
    profiles: testDraftProfiles(),
    ...overrides,
  };
}

const draftOf = (profiles = testDraftProfiles()): ConfigDraft => ({ ...testConfig(), draft_profiles: profiles });

async function projectState(pid = projectId) {
  const [proj, versions, profiles, profileVersions, compare, jobs] = await Promise.all([
    superuser.query<{
      onboarding_step: number;
      ai_goals: string[] | null;
      config_version: number | null;
      config_draft: ConfigDraft | null;
      config_draft_revision: number;
      profiles_revision: number;
      highlighted_reports: string[] | null;
    }>(
      `SELECT onboarding_step, ai_goals, config_version, config_draft, config_draft_revision,
              profiles_revision, highlighted_reports
         FROM projects WHERE id = $1`,
      [pid],
    ),
    superuser.query('SELECT version FROM config_versions WHERE project_id = $1 ORDER BY version', [pid]),
    superuser.query(
      'SELECT id, current_version, current_name, display_order, archived_at FROM target_profiles WHERE project_id = $1 ORDER BY id',
      [pid],
    ),
    superuser.query(
      `SELECT v.profile_id, v.version, v.name, v.description, v.focus
         FROM target_profile_versions v
         JOIN target_profiles p ON p.id = v.profile_id
        WHERE p.project_id = $1
        ORDER BY v.profile_id, v.version`,
      [pid],
    ),
    superuser.query<{ id: number; full_name: string; github_id: number | null; github_repo_id: number | null }>(
      'SELECT id, full_name, github_id, github_repo_id FROM compare_repos WHERE project_id = $1 ORDER BY id',
      [pid],
    ),
    superuser.query<{ name: string; data: Record<string, unknown> }>(
      'SELECT name, data FROM pgboss.job ORDER BY name, data::text',
    ),
  ]);
  return {
    project: proj.rows[0],
    versions: versions.rows,
    profiles: profiles.rows,
    profileVersions: profileVersions.rows,
    compareRepos: compare.rows,
    jobs: jobs.rows,
  };
}

async function publishStep6(draftRevision: number, cookie = owner, slug = SLUG): Promise<Answer> {
  return call('POST', `/api/projects/${slug}/onboarding/publish`, { draft_revision: draftRevision }, cookie);
}

async function putStep(step: number, cookie = owner, slug = SLUG): Promise<Answer> {
  return call('PUT', `/api/projects/${slug}/onboarding-step`, { step }, cookie);
}

async function getProgress(cookie = owner, slug = SLUG) {
  const response = await api.request('GET', `/api/projects/${slug}/onboarding/progress`, { cookie });
  expect(response.status).toBe(200);
  return onboardingProgressViewSchema.parse(await response.json());
}

describe('T21.6 & T16.22 step 2 mandatory AI import (POST /api/projects/:slug/onboarding/ai-import)', () => {
  it('T21.6 refuses 0 goals, duplicate goals, unknown goals, invalid data, and skipping step 2 without import', async () => {
    const before = await projectState();

    // Impossible to skip step 2 via PUT onboarding-step.
    for (const step of [3, 4, 5, 6, 7, 8, 9]) {
      const skipped = await putStep(step);
      expect([step, skipped.status, skipped.body.code, skipped.body.details]).toEqual([
        step,
        400,
        'validation',
        { check: 'onboarding_step' },
      ]);
    }

    // 0 goals, duplicates, unknown goal, missing fields.
    for (const body of [
      { ai_goals: [], data: validAiData() },
      { ai_goals: ['customers', 'customers'], data: validAiData() },
      { ai_goals: ['custom'], data: validAiData() },
      { data: validAiData() },
      { ai_goals: ['customers'], data: validAiData(), extra: true },
    ]) {
      const refused = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, body);
      expect([refused.status, refused.body.code]).toEqual([400, 'validation']);
    }

    // Invalid import JSON returns path-indexed issues in the member's locale.
    const invalidFr = await call(
      'POST',
      `/api/projects/${SLUG}/onboarding/ai-import`,
      {
        ai_goals: ['customers'],
        data: validAiData({
          facts: [{ key: 'size', label: 'Size', description: '', type: 'number', scope: 'company' }],
          profiles: [{ name: 'P', description: '', focus: [{ fact_key: 'missing' }] }],
        }),
      },
      owner,
      { 'Accept-Language': 'fr-FR,en;q=0.5' },
    );
    expect([invalidFr.status, invalidFr.body.code]).toEqual([400, 'validation']);
    const details = invalidFr.body.details as { issues: Array<{ path: string; message: string }> };
    expect(details.issues.map((issue) => issue.path)).toEqual(['facts[0].type', 'profiles[0].focus']);
    expect(details.issues[0]?.message).toContain('permis');

    // Member receives forbidden_role.
    const byMember = await call(
      'POST',
      `/api/projects/${SLUG}/onboarding/ai-import`,
      { ai_goals: ['customers'], data: validAiData() },
      member,
    );
    expect([byMember.status, byMember.body.code]).toEqual([403, 'forbidden_role']);

    expect(await projectState()).toEqual(before);
  });

  it('T21.6 & T16.22 valid step 2 import stores canonical ai_goals, combined instructions, default highlighted_reports, filtered compare_repos + github.repo_lookup jobs and advances to step 3', async () => {
    // Verify the generated prompt names repo_full_name, all selected goals, gitaudience-<slug>.txt and clickable link rule.
    const promptFr = importPrompt('fr', {
      repoFullName: REPO_FULL_NAME,
      slug: SLUG,
      goals: ['community', 'customers'],
    });
    expect(promptFr).toContain(REPO_FULL_NAME);
    expect(promptFr).toContain(`gitaudience-${SLUG}.txt`);
    expect(promptFr).toContain('lien cliquable');
    expect(promptFr).toContain('sans recopier le JSON');
    expect(promptFr).toContain('Trouver des clients');
    expect(promptFr).toContain('Animer une communauté');

    // Pre-populate one compare repo in github_repos catalog to verify immediate github_repo_id link.
    const knownCatalog = await makeGithubRepo(writer(), { githubId: 888_001, fullName: 'rival/alpha' });

    const answer = await call(
      'POST',
      `/api/projects/${SLUG}/onboarding/ai-import`,
      { ai_goals: ['community', 'customers'], data: validAiData() },
      owner,
      { 'Accept-Language': 'fr-FR' },
    );
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const view = projectOnboardingAiImportViewSchema.parse(answer.body);
    expect(view.onboardingStep).toBe(3);
    expect(view.draftRevision).toBe(1);
    expect(view.compareRepos.map((repo) => [repo.fullName, repo.lookupPending, repo.githubRepoId])).toEqual([
      ['rival/alpha', true, knownCatalog.id],
      ['rival/beta', true, null],
    ]);

    const after = await projectState();
    expect(after.project?.onboarding_step).toBe(3);
    expect(after.project?.ai_goals).toEqual(['customers', 'community']);
    expect(after.project?.highlighted_reports).toEqual(
      defaultHighlightedReports(
        ['customers', 'community'],
        testConfig().facts.map((fact) => fact.key),
      ),
    );
    expect(after.project?.config_draft?.instructions).toBe(startingInstructions(['customers', 'community'], 'fr'));
    expect(after.project?.config_draft?.subagents).toEqual(DEFAULT_SUBAGENTS);
    expect(after.project?.config_draft?.draft_profiles).toEqual(testDraftProfiles());
    expect(after.project?.config_version).toBeNull();

    // Own project repo (`ACME/HookBox`) and duplicate (`RIVAL/ALPHA`) filtered out locally; lookup jobs enqueued.
    expect(after.compareRepos.map((row) => row.full_name)).toEqual(['rival/alpha', 'rival/beta']);
    const lookupJobs = after.jobs.filter((job) => job.name === 'github.repo_lookup');
    expect(lookupJobs.map((job) => job.data)).toEqual(
      after.compareRepos.map((row) => ({ kind: 'compare', compare_repo_id: row.id })),
    );
    // Nothing published yet.
    expect(after.versions).toEqual([]);
    expect(after.profiles).toEqual([]);
  });

  it('T21.6 re-importing at step 2 from a later pre-publish step updates goals, instructions, highlighted_reports (without roles) and compare_repos without regressing onboarding_step; refused after publish', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 5 WHERE id = $1', [projectId]);
    await superuser.query(`UPDATE members SET locale = 'en' WHERE email = $1`, [TEST_ROOT_EMAIL]);

    const first = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['traction'],
      data: validAiData({
        facts: testConfig().facts.filter((fact) => fact.key !== 'roles'),
        profiles: [],
        compare_repos: ['other/tool'],
      }),
    });
    expect(first.status).toBe(200);
    const parsed = projectOnboardingAiImportViewSchema.parse(first.body);
    expect(parsed.onboardingStep).toBe(5);
    const mid = await projectState();
    expect(mid.project?.onboarding_step).toBe(5);
    expect(mid.project?.ai_goals).toEqual(['traction']);
    expect(mid.project?.highlighted_reports).toEqual(['overlap', 'companies']);
    expect(mid.project?.config_draft?.instructions).toBe(startingInstructions(['traction'], 'en'));
    expect(mid.compareRepos.map((row) => row.full_name)).toEqual(['other/tool']);

    // Re-import with all 3 goals and empty compare_repos replaces previous compare_repos without regressing step.
    const second = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['community', 'traction', 'customers'],
      data: validAiData({ compare_repos: [] }),
    });
    expect(second.status).toBe(200);
    expect(projectOnboardingAiImportViewSchema.parse(second.body).onboardingStep).toBe(5);
    const replaced = await projectState();
    expect(replaced.project?.ai_goals).toEqual(['customers', 'traction', 'community']);
    expect(replaced.project?.highlighted_reports).toEqual(['fact:roles', 'overlap', 'companies']);
    expect(replaced.compareRepos).toEqual([]);

    // Once published (step >= 7), ai-import is refused so published projects use Consignes /config/draft/import.
    await superuser.query('UPDATE projects SET onboarding_step = 6 WHERE id = $1', [projectId]);
    const published = await publishStep6(replaced.project?.config_draft_revision ?? 0);
    expect(published.status).toBe(201);
    const afterPublish = await projectState();
    const late = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['customers'],
      data: validAiData(),
    });
    expect([late.status, late.body.code, late.body.details]).toEqual([400, 'validation', { check: 'onboarding_step' }]);
    expect(await projectState()).toEqual(afterPublish);
  });
});

describe('T21.6 step 2 import of the new parts of the format (#146)', () => {
  it('T21.6 a JSON that gives instructions, subagents and highlighted_reports applies them; profile ids are ignored; subagents of another client are not applied', async () => {
    const subagents = {
      crawl: { model: 'opus', effort: 'high' },
      decision: { model: 'haiku' },
      parallel: 3,
      web_search: false,
    };
    const [first, second] = testDraftProfiles();
    if (first === undefined || second === undefined) throw new Error('two profiles expected');
    const answer = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['customers'],
      data: validAiData({
        instructions: 'Copied instructions.',
        subagents,
        highlighted_reports: ['companies'],
        profiles: [{ id: 99_999, ...first }, second],
      }),
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const state = await projectState();
    expect(state.project?.config_draft).toMatchObject({
      instructions: 'Copied instructions.',
      subagents: { ...subagents, decision: { model: 'opus', effort: 'medium' } },
      draft_profiles: [first, second],
    });
    const { rows } = await superuser.query<{ highlighted_reports: string[] }>(
      'SELECT highlighted_reports FROM projects WHERE id = $1',
      [projectId],
    );
    expect(rows[0]?.highlighted_reports).toEqual(['companies']);

    const other = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['customers'],
      data: validAiData({ subagents, agent_client: 'codex' }),
    });
    expect(other.status).toBe(200);
    expect((await projectState()).project?.config_draft?.subagents).toEqual(DEFAULT_SUBAGENTS);
  });
});

describe('T01.9 OnboardingService transactional coordination (ProjectsModule)', () => {
  it('T01.9 importInitial passes the same tx to ConfigService.importDraft, GithubService.replaceCompareRepos and ProjectsService.recordAiImport; any failure rolls back all writes and jobs', async () => {
    const config = api.app.get(ConfigService);
    const github = api.app.get(GithubService);
    const projects = api.app.get(ProjectsService);

    const executors: Executor[] = [];
    const origImportDraft = config.importDraft.bind(config);
    const origReplace = github.replaceCompareRepos.bind(github);
    vi.spyOn(config, 'importDraft').mockImplementation(async (tx, ...rest) => {
      executors.push(tx);
      return origImportDraft(tx, ...rest);
    });
    vi.spyOn(github, 'replaceCompareRepos').mockImplementation(async (tx, ...rest) => {
      executors.push(tx);
      return origReplace(tx, ...rest);
    });
    vi.spyOn(projects, 'recordAiImport').mockImplementationOnce(async (tx) => {
      executors.push(tx);
      throw new Error('injected recordAiImport failure');
    });

    const before = await projectState();
    const failed = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['customers'],
      data: validAiData(),
    });
    expect(failed.status).toBe(500);
    expect(executors).toHaveLength(3);
    expect(executors[0]).toBe(executors[1]);
    expect(executors[1]).toBe(executors[2]);
    expect(await projectState()).toEqual(before);

    // Without error, all writes and lookup jobs commit together.
    const succeeded = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['customers'],
      data: validAiData(),
    });
    expect(succeeded.status).toBe(200);
    const after = await projectState();
    expect(after.project?.onboarding_step).toBe(3);
    expect(after.project?.ai_goals).toEqual(['customers']);
    expect(after.compareRepos).toHaveLength(2);
    expect(after.jobs.filter((job) => job.name === 'github.repo_lookup')).toHaveLength(2);
  });

  it('T01.9 publishAndAdvance passes the same tx to ConfigService.publishInitial and ProjectsService.advanceOnboarding; failure in advanceOnboarding rolls back v1, profiles, profiles_revision and companies.recompute', async () => {
    await resetConfig(superuser, 6, projectId);
    const config = api.app.get(ConfigService);
    const projects = api.app.get(ProjectsService);
    const executors: Executor[] = [];
    const origPublishInitial = config.publishInitial.bind(config);
    vi.spyOn(config, 'publishInitial').mockImplementation(async (tx, ...rest) => {
      executors.push(tx);
      return origPublishInitial(tx, ...rest);
    });
    vi.spyOn(projects, 'advanceOnboarding').mockImplementationOnce(async (tx) => {
      executors.push(tx);
      throw new Error('injected advanceOnboarding failure');
    });

    const draftRevision = await putDraft(api, owner, draftOf(), SLUG);
    const before = await projectState();
    expect((await publishStep6(draftRevision)).status).toBe(500);
    expect(executors).toHaveLength(2);
    expect(executors[0]).toBe(executors[1]);
    expect(await projectState()).toEqual(before);
    expect(await recomputeJobs(superuser)).toBe(0);

    // Without error, all writes are visible together after COMMIT.
    expect((await publishStep6(draftRevision)).status).toBe(201);
    const after = await projectState();
    expect([after.project?.config_version, after.project?.profiles_revision, after.project?.onboarding_step]).toEqual([
      1, 1, 7,
    ]);
    expect(after.profiles).toHaveLength(2);
    expect(await recomputeJobs(superuser)).toBe(1);
  });
});

describe('T21.17, T16.16, T16.24 & T17.15 step 6 publication (POST /api/projects/:slug/onboarding/publish)', () => {
  beforeEach(async () => {
    await resetConfig(superuser, 6, projectId);
  });

  it('T21.17 with a valid draft and two draft_profiles at step 6, one transaction writes config v1, 2 profiles v1, profiles_revision + 1, cleans highlighted_reports, removes draft and writes onboarding_step = 7', async () => {
    const draftRevision = await putDraft(api, owner, draftOf(), SLUG);
    const answer = await publishStep6(draftRevision);
    expect([answer.status, onboardingPublishViewSchema.parse(answer.body)]).toEqual([
      201,
      { version: 1, onboardingStep: 7 },
    ]);
    const after = await projectState();
    expect(after.project).toMatchObject({
      config_version: 1,
      config_draft: null,
      config_draft_revision: draftRevision + 1,
      profiles_revision: 1,
      onboarding_step: 7,
      highlighted_reports: null,
    });
    expect(after.versions).toEqual([{ version: 1 }]);
    const profiles = testDraftProfiles();
    expect(
      after.profiles.map((row) => [row.current_version, row.current_name, row.display_order, row.archived_at]),
    ).toEqual(profiles.map((profile, index) => [1, profile.name, index + 1, null]));
    expect(after.profileVersions.map(({ profile_id: _id, ...row }) => row)).toEqual(
      profiles.map((profile) => ({
        version: 1,
        name: profile.name,
        description: profile.description,
        focus: profile.focus,
      })),
    );
    const state = await readState(api, owner, SLUG);
    expect(state.published?.config.project.summary).toBe(TEST_SUMMARY);
    expect(state.profiles.map((profile) => profile.name)).toEqual(profiles.map((profile) => profile.name));
  });

  it('T21.17 replayed at step 7, 8 or 9 answers 200 with current step without creating anything or regressing', async () => {
    const draftRevision = await putDraft(api, owner, draftOf(), SLUG);
    expect((await publishStep6(draftRevision)).status).toBe(201);
    for (const current of [7, 8, 9]) {
      await superuser.query('UPDATE projects SET onboarding_step = $1 WHERE id = $2', [current, projectId]);
      const before = await projectState();
      const replay = await publishStep6(draftRevision);
      expect([replay.status, replay.body]).toEqual([200, { version: 1, onboardingStep: current }]);
      expect(await projectState()).toEqual(before);
    }
  });

  it('T21.17 & T16.24 stale draft_revision -> draft_outdated; no draft -> no_draft; empty summary -> validation; empty focus -> profile_without_facts; nothing written and step stays 6', async () => {
    const cases: [ConfigDraft | null, (revision: number) => number, number, string, unknown][] = [
      [draftOf(), (revision) => revision - 1, 409, 'draft_outdated', undefined],
      [null, (revision) => revision, 409, 'no_draft', undefined],
      [{ ...draftOf(), project: { summary: '' } }, (revision) => revision, 400, 'validation', undefined],
      [
        draftOf([...testDraftProfiles(), { name: 'Orphan', description: '', focus: [] }]),
        (revision) => revision,
        409,
        'profile_without_facts',
        { profiles: [{ index: 2, name: 'Orphan' }] },
      ],
    ];
    for (const [draft, revisionOf, status, code, details] of cases) {
      await resetConfig(superuser, 6, projectId);
      const revision = draft === null ? 0 : await putDraft(api, owner, draft, SLUG);
      const before = await projectState();
      const answer = await publishStep6(revisionOf(revision));
      expect([code, answer.status, answer.body.code, answer.body.details]).toEqual([code, status, code, details]);
      expect(await projectState()).toEqual(before);
      expect(before.project?.onboarding_step).toBe(6);
    }
  });

  it('T21.17 zero facts and zero profiles publish cleanly without profiles_revision bump or companies.recompute', async () => {
    const draftRevision = await putDraft(
      api,
      owner,
      {
        ...testConfig(),
        facts: [],
        draft_profiles: [],
      },
      SLUG,
    );
    const answer = await publishStep6(draftRevision);
    expect([answer.status, answer.body]).toEqual([201, { version: 1, onboardingStep: 7 }]);
    const after = await projectState();
    expect(after.profiles).toEqual([]);
    expect(after.project?.profiles_revision).toBe(0);
    expect(await recomputeJobs(superuser)).toBe(0);
  });

  it('T21.17 two simultaneous calls on two connections wait on projects FOR UPDATE and publish only one version', async () => {
    const draftRevision = await putDraft(api, owner, draftOf(), SLUG);
    const holder = await superuser.connect();
    let committed = false;
    let answers: Promise<Answer[]> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      answers = Promise.all([publishStep6(draftRevision), publishStep6(draftRevision)]);
      await backendsWaitingOnALock(2);
      await holder.query('COMMIT');
      committed = true;
      expect((await answers).map((answer) => answer.status).sort()).toEqual([200, 201]);
    } finally {
      if (!committed) await holder.query('ROLLBACK').catch(() => undefined);
      await Promise.allSettled([answers]);
      holder.release();
    }
    const after = await projectState();
    expect(after.versions).toEqual([{ version: 1 }]);
    expect(after.profiles).toHaveLength(2);
  });

  it('T21.17 a member receives forbidden_role and nothing changes', async () => {
    const draftRevision = await putDraft(api, owner, draftOf(), SLUG);
    const before = await projectState();
    const answer = await publishStep6(draftRevision, member);
    expect([answer.status, answer.body.code]).toEqual([403, 'forbidden_role']);
    expect(await projectState()).toEqual(before);
  });

  it('T16.16 & T17.15 step 6 publish removes absent fact: keys from highlighted_reports in writePublication without touching another project, and sends companies.recompute once', async () => {
    await superuser.query('UPDATE projects SET highlighted_reports = $1::jsonb WHERE id = $2', [
      JSON.stringify(['fact:roles', 'fact:budget', 'overlap', 'fact:industry']),
      projectId,
    ]);
    await superuser.query('UPDATE projects SET highlighted_reports = $1::jsonb WHERE id = $2', [
      JSON.stringify(['fact:budget', 'overlap']),
      otherProjectId,
    ]);
    const draftRevision = await putDraft(api, owner, draftOf(), SLUG);
    expect(await recomputeJobs(superuser)).toBe(0);
    expect((await publishStep6(draftRevision)).status).toBe(201);
    expect((await projectState(projectId)).project?.highlighted_reports).toEqual([
      'fact:roles',
      'overlap',
      'fact:industry',
    ]);
    expect((await projectState(otherProjectId)).project?.highlighted_reports).toEqual(['fact:budget', 'overlap']);
    expect(await recomputeJobs(superuser)).toBe(1);
  });
});

describe('T21.3 & T21.20 onboarding step progression and resumption (2..9)', () => {
  it('T21.3 & T21.20 full progression 2 -> ai-import -> 3 -> 4 -> 5 -> 6 -> publish -> 7 -> 8 -> 9, refusing every skip and never regressing', async () => {
    const viewStep = async () =>
      projectViewSchema.parse((await call('GET', `/api/projects/${SLUG}`)).body).onboardingStep;

    expect(await viewStep()).toBe(2);
    // Member cannot see unfinished project (404 on GET, 403 on write).
    expect((await call('GET', `/api/projects/${SLUG}`, undefined, member)).status).toBe(404);
    expect((await putStep(4, member)).status).toBe(403);

    // Step 2 -> 3 via ai-import only.
    expect((await putStep(3)).status).toBe(400);
    expect((await putStep(4)).status).toBe(400);
    expect((await publishStep6(0)).status).toBe(400);
    const imported = await call('POST', `/api/projects/${SLUG}/onboarding/ai-import`, {
      ai_goals: ['customers'],
      data: validAiData(),
    });
    expect(imported.status).toBe(200);
    expect(await viewStep()).toBe(3);

    // At step 3: 5, 6, 7, 8, 9 and 3 refused; 4 accepted.
    for (const refused of [3, 5, 6, 7, 8, 9]) {
      const answer = await putStep(refused);
      expect([refused, answer.status, answer.body.code, answer.body.details]).toEqual([
        refused,
        400,
        'validation',
        { check: 'onboarding_step' },
      ]);
    }
    expect((await publishStep6(1)).status).toBe(400);
    expect(projectViewSchema.parse((await putStep(4)).body).onboardingStep).toBe(4);
    expect(await viewStep()).toBe(4);

    // At step 4: 6, 7, 8, 9 refused; 5 accepted; 4 replayed without regressing.
    expect((await putStep(6)).status).toBe(400);
    expect((await publishStep6(1)).status).toBe(400);
    expect(projectViewSchema.parse((await putStep(5)).body).onboardingStep).toBe(5);
    expect(projectViewSchema.parse((await putStep(4)).body).onboardingStep).toBe(5);

    // At step 5: publish still refused; 6 accepted.
    expect((await publishStep6(1)).status).toBe(400);
    expect(projectViewSchema.parse((await putStep(6)).body).onboardingStep).toBe(6);

    // At step 6: config/publish refused without published v1; PUT 7, 8, 9 refused; Back to 4 does not regress.
    const earlyConfigPublish = await call('POST', `/api/projects/${SLUG}/config/publish`, { draft_revision: 1 });
    expect([earlyConfigPublish.status, earlyConfigPublish.body.code, earlyConfigPublish.body.details]).toEqual([
      400,
      'validation',
      { check: 'onboarding_step' },
    ]);
    for (const refused of [3, 7, 8, 9]) {
      const answer = await putStep(refused);
      expect([refused, answer.status, answer.body.details]).toEqual([refused, 400, { check: 'onboarding_step' }]);
    }
    expect(projectViewSchema.parse((await putStep(4)).body).onboardingStep).toBe(6);

    // Step 6 -> 7 via onboarding/publish (without any /mcp call).
    const pub = await publishStep6(1);
    expect([pub.status, pub.body]).toEqual([201, { version: 1, onboardingStep: 7 }]);
    expect(await viewStep()).toBe(7);

    // At step 7, only completion and the legacy step 8 can advance, and both require calibration.
    for (const refused of [3, 7]) {
      const answer = await putStep(refused);
      expect([refused, answer.status, answer.body.details]).toEqual([refused, 400, { check: 'onboarding_step' }]);
    }
    expect(projectViewSchema.parse((await putStep(6)).body).onboardingStep).toBe(7);
    expect((await projectState()).versions).toEqual([{ version: 1 }]);
    for (const step of [8, 9]) {
      const blockedAt7 = await putStep(step);
      expect([blockedAt7.status, blockedAt7.body.code, blockedAt7.body.details]).toEqual([
        400,
        'validation',
        { check: 'calibration_processed' },
      ]);
    }
    expect(await viewStep()).toBe(7);

    await makePersonInState(writer(), 'done', { projectId, calibration: true }, { now: TEST_NOW });
    expect(projectViewSchema.parse((await putStep(8)).body).onboardingStep).toBe(8);
    expect(projectViewSchema.parse((await putStep(6)).body).onboardingStep).toBe(8);
    expect(projectViewSchema.parse((await putStep(8)).body).onboardingStep).toBe(8);
    expect((await projectState()).versions).toEqual([{ version: 1 }]);

    // A legacy project already at step 8 can complete even if its calibration data was removed.
    await superuser.query('DELETE FROM people WHERE project_id = $1', [projectId]);
    expect(projectViewSchema.parse((await putStep(9)).body).onboardingStep).toBe(9);
    expect(projectViewSchema.parse((await putStep(8)).body).onboardingStep).toBe(9);
    expect(projectViewSchema.parse((await putStep(9)).body).onboardingStep).toBe(9);
    expect((await call('GET', `/api/projects/${SLUG}`, undefined, member)).status).toBe(200);

    // Invalid step payloads (outside 2..9) refused by schema.
    for (const body of [{ step: 0 }, { step: 1 }, { step: 10 }, { step: 4.5 }, { step: '4' }, { step: 4, extra: 1 }]) {
      expect((await call('PUT', `/api/projects/${SLUG}/onboarding-step`, body)).status).toBe(400);
    }

    // DB CHECK refuses values outside 2..9.
    await expect(superuser.query('UPDATE projects SET onboarding_step = 1 WHERE id = $1', [projectId])).rejects.toThrow(
      /onboarding_step/,
    );
    await expect(
      superuser.query('UPDATE projects SET onboarding_step = 10 WHERE id = $1', [projectId]),
    ).rejects.toThrow(/onboarding_step/);
  });

  it('T21.30 direct completion from calibration requires a processed calibration person in this project, accepts all processed states, and allows replays', async () => {
    await resetConfig(superuser, 6, projectId);
    const rev = await putDraft(api, owner, draftOf(), SLUG);
    expect((await publishStep6(rev)).status).toBe(201);

    // Pending calibration person, processed non-calibration person on same project, and processed calibration person on another project do not unlock completion.
    await makePerson(writer(), { projectId, calibration: true }, { now: TEST_NOW });
    await makePersonInState(writer(), 'done', { projectId, calibration: false }, { now: TEST_NOW });
    await makePersonInState(writer(), 'done', { projectId: otherProjectId, calibration: true }, { now: TEST_NOW });
    const refused = await putStep(9);
    expect([refused.status, refused.body.code, refused.body.details]).toEqual([
      400,
      'validation',
      { check: 'calibration_processed' },
    ]);
    expect((await projectState()).project?.onboarding_step).toBe(7);

    // Each of the four processed states unlocks completion.
    for (const state of ['done', 'to_review', 'skipped', 'error'] as const) {
      await superuser.query('DELETE FROM people WHERE project_id = $1', [projectId]);
      await superuser.query('UPDATE projects SET onboarding_step = 7 WHERE id = $1', [projectId]);
      await makePerson(writer(), { projectId, calibration: true }, { now: TEST_NOW });
      expect((await putStep(9)).status, `${state}: before`).toBe(400);

      await makePersonInState(writer(), state, { projectId, calibration: true }, { now: TEST_NOW });
      const accepted = await putStep(9);
      expect([state, accepted.status, projectViewSchema.parse(accepted.body).onboardingStep]).toEqual([state, 200, 9]);
    }

    // Both consoles may finish at once. The result is complete even if the old console sends step 8 last.
    for (const steps of [
      [9, 9],
      [9, 8],
      [8, 9],
    ]) {
      await superuser.query('UPDATE projects SET onboarding_step = 7 WHERE id = $1', [projectId]);
      const responses = await Promise.all(steps.map((step) => putStep(step)));
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      expect((await projectState()).project?.onboarding_step).toBe(9);
    }

    // A repeat submission succeeds even after calibration people have been removed.
    await superuser.query('DELETE FROM people WHERE project_id = $1', [projectId]);
    expect(projectViewSchema.parse((await putStep(9)).body).onboardingStep).toBe(9);
  });
});

describe('T21.4 & T21.23 step 7 progress (GET /api/projects/:slug/onboarding/progress)', () => {
  it('T21.4 reads project sync_runs without reading pg-boss tables, computes estimatedSeconds (#114), and isolates projects', async () => {
    await makePerson(writer(), { projectId });
    await makePerson(writer(), { projectId });
    await makePerson(writer(), { projectId, suspectAuto: true });
    // Noise on another project must never appear in SLUG progress.
    await makePerson(writer(), { projectId: otherProjectId });
    await makeSyncRun(writer(), {
      projectId: otherProjectId,
      kind: 'own_repo',
      status: 'complete',
      done: 9,
      expected: 9,
      startedAt: TEST_NOW,
      finishedAt: TEST_NOW,
    });

    const empty = await getProgress(owner, SLUG);
    expect(empty.ownRepo).toEqual({ projectId, fullName: REPO_FULL_NAME, run: null });
    expect(empty.starred).toBeNull();
    expect(empty.people).toEqual({ unique: 3, suspects: 1 });
    expect(empty.calibrationDrawn).toBe(false);
    expect(empty.calibrationCount).toBe(0);

    // Older failed pass ignored in favor of newer complete pass.
    await makeSyncRun(writer(), {
      projectId,
      kind: 'own_repo',
      status: 'failed',
      done: 1,
      expected: 9,
      startedAt: new Date(TEST_NOW.getTime() - 7_200_000),
      finishedAt: new Date(TEST_NOW.getTime() - 7_100_000),
    });
    await makeSyncRun(writer(), {
      projectId,
      kind: 'own_repo',
      status: 'complete',
      done: 3,
      expected: 3,
      startedAt: new Date(TEST_NOW.getTime() - 3_600_000),
      finishedAt: new Date(TEST_NOW.getTime() - 3_000_000),
    });
    // 2 lots of 10 done, 600 requests: 300/lot, 8 lots left -> 2,400 requests; 0.8 * 1000 = 800 req/h -> 10,800 s.
    await superuser.query('UPDATE instance_settings SET github_points_per_hour = 1000');
    await makeSyncRun(writer(), {
      projectId,
      kind: 'starred_new',
      status: 'running',
      done: 2,
      expected: 10,
      cost: 600,
      startedAt: new Date(TEST_NOW.getTime() - 300_000),
      finishedAt: null,
    });
    await superuser.query(`UPDATE projects SET calibration_seed = 'seed' WHERE id = $1`, [projectId]);

    // pg-boss is never read: api role loses schema usage for this request.
    await superuser.query('REVOKE USAGE ON SCHEMA pgboss FROM gitaudience');
    try {
      const seen = await getProgress(owner, SLUG);
      expect(seen.ownRepo).toEqual({
        projectId,
        fullName: REPO_FULL_NAME,
        run: { status: 'complete', done: 3, expected: 3 },
      });
      expect(seen.starred).toEqual({
        status: 'running',
        lotsDone: 2,
        lotsExpected: 10,
        cost: 600,
        estimatedSeconds: 10_800,
        pausedUntil: null,
      });
      expect(seen.calibrationDrawn).toBe(true);
    } finally {
      await superuser.query('GRANT USAGE ON SCHEMA pgboss TO gitaudience');
    }

    // Estimated seconds boundary cases (#114).
    await superuser.query(`UPDATE sync_runs SET done = 0, cost = 0 WHERE project_id = $1 AND kind = 'starred_new'`, [
      projectId,
    ]);
    expect((await getProgress()).starred?.estimatedSeconds).toBeNull();
    await superuser.query(`UPDATE sync_runs SET done = 1, cost = 0 WHERE project_id = $1 AND kind = 'starred_new'`, [
      projectId,
    ]);
    expect((await getProgress()).starred?.estimatedSeconds).toBeNull();
    await superuser.query('UPDATE instance_settings SET github_points_per_hour = NULL');
    await superuser.query(
      `UPDATE sync_runs SET done = 1, expected = 4, cost = 5000 WHERE project_id = $1 AND kind = 'starred_new'`,
      [projectId],
    );
    // 3 lots * 5000 / 4000 * 3600 = 13500 s.
    expect((await getProgress()).starred?.estimatedSeconds).toBe(13_500);
    await superuser.query('UPDATE instance_settings SET github_points_per_hour = 8000');
    expect((await getProgress()).starred?.estimatedSeconds).toBe(13_500);
    await superuser.query('UPDATE instance_settings SET github_points_per_hour = 2500');
    expect((await getProgress()).starred?.estimatedSeconds).toBe(27_000);
    await superuser.query(`UPDATE sync_runs SET done = 4 WHERE project_id = $1 AND kind = 'starred_new'`, [projectId]);
    expect((await getProgress()).starred?.estimatedSeconds).toBeNull();
    await superuser.query(
      `UPDATE sync_runs SET done = 1, status = 'failed', finished_at = started_at WHERE project_id = $1 AND kind = 'starred_new'`,
      [projectId],
    );
    expect((await getProgress()).starred).toMatchObject({
      status: 'failed',
      estimatedSeconds: null,
      pausedUntil: null,
    });
  });

  it('T21.4 starred.pausedUntil is null outside a quota pause, exposes the resume ISO timestamp while waiting for GitHub REST quota (without reading pg-boss), and clears once resumed or closed', async () => {
    const resumeAt = new Date(TEST_NOW.getTime() + 45 * 60_000);
    const resumeIso = resumeAt.toISOString();
    await makeSyncRun(writer(), {
      projectId,
      kind: 'starred_new',
      status: 'running',
      done: 1,
      expected: 4,
      cost: 4_000,
      startedAt: new Date(TEST_NOW.getTime() - 300_000),
      finishedAt: null,
    });

    // Running normally (no quota pause): pausedUntil is null.
    expect((await getProgress(owner, SLUG)).starred?.pausedUntil).toBeNull();

    // Worker recorded a quota pause in sync_runs.detail.paused_until: API exposes it without touching pg-boss.
    await superuser.query(
      `UPDATE sync_runs SET detail = detail || $2::jsonb WHERE project_id = $1 AND kind = 'starred_new'`,
      [projectId, JSON.stringify({ paused_until: resumeIso })],
    );
    await superuser.query('REVOKE USAGE ON SCHEMA pgboss FROM gitaudience');
    try {
      expect((await getProgress(owner, SLUG)).starred?.pausedUntil).toBe(resumeIso);

      // Once the clock reaches or passes paused_until, pausedUntil becomes null again.
      api.clock.set(resumeAt);
      expect((await getProgress(owner, SLUG)).starred?.pausedUntil).toBeNull();
      api.clock.set(new Date(resumeAt.getTime() + 60_000));
      expect((await getProgress(owner, SLUG)).starred?.pausedUntil).toBeNull();
    } finally {
      await superuser.query('GRANT USAGE ON SCHEMA pgboss TO gitaudience');
    }

    // Even if paused_until is in the future, a closed pass never reports pausedUntil.
    api.clock.set(TEST_NOW);
    await superuser.query(
      `UPDATE sync_runs SET status = 'complete', done = 4, finished_at = $2 WHERE project_id = $1 AND kind = 'starred_new'`,
      [projectId, TEST_NOW],
    );
    expect((await getProgress(owner, SLUG)).starred?.pausedUntil).toBeNull();
  });

  it('T21.23 calibrationCount is 0 before draw and after redraw on empty audience, 50 on a large pool, 12 on a 12-person pool, isolated per project, and 404/200 for member by onboarding_step', async () => {
    // Member receives 404 while project is unfinished, 200 on finished project.
    expect((await call('GET', `/api/projects/${SLUG}/onboarding/progress`, undefined, member)).status).toBe(404);
    expect((await call('GET', `/api/projects/${OTHER_SLUG}/onboarding/progress`, undefined, member)).status).toBe(200);

    // Before draw: 0 and false.
    expect(await getProgress()).toMatchObject({
      calibrationDrawn: false,
      calibrationCount: 0,
      calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
    });

    // Redraw on an empty audience before any draw leaves calibrationDrawn false and calibrationCount 0.
    expect((await call('POST', `/api/projects/${SLUG}/enrichment/calibration/redraw`, {})).status).toBe(200);
    expect(await getProgress(owner, SLUG)).toMatchObject({
      calibrationDrawn: false,
      calibrationCount: 0,
      calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
    });

    // Large pool (60 people) on project 1 + 15 people on project 2: draw on project 1 picks 50, project 2 stays 0.
    await makeSyncRun(writer(), { projectId, kind: 'own_repo', status: 'complete' });
    for (let k = 0; k < 60; k += 1) {
      await makePerson(writer(), {
        projectId,
        firstStarredAt: new Date(TEST_NOW.getTime() - (k + 1) * DAY),
      });
    }
    for (let k = 0; k < 15; k += 1) {
      await makePerson(writer(), {
        projectId: otherProjectId,
        firstStarredAt: new Date(TEST_NOW.getTime() - (k + 1) * DAY),
      });
    }
    seeds.seeds = ['seed-50', 'seed-12'];
    await enrichmentJobs.calibrationDraw(makeJob('calibration.draw', { project_id: projectId }));
    expect(await getProgress(owner, SLUG)).toMatchObject({
      calibrationDrawn: true,
      calibrationCount: 50,
      calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
    });
    expect(await getProgress(owner, OTHER_SLUG)).toMatchObject({
      calibrationDrawn: false,
      calibrationCount: 0,
      calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
    });

    // Pool of 12 people on project 1: redraw picks 12, and member reads 200 once onboarding_step = 9.
    await superuser.query('DELETE FROM people WHERE project_id = $1', [projectId]);
    for (let k = 0; k < 12; k += 1) {
      await makePerson(writer(), {
        projectId,
        firstStarredAt: new Date(TEST_NOW.getTime() - (k + 1) * DAY),
      });
    }
    await superuser.query('UPDATE projects SET onboarding_step = $1 WHERE id = $2', [ONBOARDING_DONE, projectId]);
    expect((await call('POST', `/api/projects/${SLUG}/enrichment/calibration/redraw`, {})).status).toBe(200);
    expect(await getProgress(member, SLUG)).toMatchObject({
      calibrationDrawn: true,
      calibrationCount: 12,
      calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
    });

    // Breakdown counts every processed state in calibration only (ignoring non-calibration and other project).
    await superuser.query('DELETE FROM people WHERE project_id = $1', [projectId]);
    await makePerson(writer(), { projectId, calibration: true }, { now: TEST_NOW });
    await makePersonInState(writer(), 'done', { projectId, calibration: true }, { now: TEST_NOW });
    await makePersonInState(writer(), 'done', { projectId, calibration: true }, { now: TEST_NOW });
    await makePersonInState(writer(), 'to_review', { projectId, calibration: true }, { now: TEST_NOW });
    await makePersonInState(writer(), 'skipped', { projectId, calibration: true }, { now: TEST_NOW });
    await makePersonInState(writer(), 'error', { projectId, calibration: true }, { now: TEST_NOW });
    // Noise: non-calibration processed on same project + calibration processed on other project.
    await makePersonInState(writer(), 'done', { projectId, calibration: false }, { now: TEST_NOW });
    await makePersonInState(writer(), 'done', { projectId: otherProjectId, calibration: true }, { now: TEST_NOW });

    await superuser.query('REVOKE USAGE ON SCHEMA pgboss FROM gitaudience');
    try {
      expect(await getProgress(member, SLUG)).toMatchObject({
        calibrationDrawn: true,
        calibrationCount: 6,
        calibrationProgress: { processed: 5, enriched: 2, toReview: 1, skipped: 1, error: 1 },
      });
    } finally {
      await superuser.query('GRANT USAGE ON SCHEMA pgboss TO gitaudience');
    }
  });

  it('T21.23 calibrationDrawn and calibrationCount are read in one snapshot', async () => {
    const people: number[] = [];
    for (let k = 0; k < 12; k += 1) {
      const person = await makePerson(writer(), {
        projectId,
        firstStarredAt: new Date(TEST_NOW.getTime() - (k + 1) * DAY),
      });
      people.push(person.id);
    }
    const holder = await superuser.connect();
    let reading: ReturnType<typeof getProgress> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE people IN ACCESS EXCLUSIVE MODE');
      await holder.query('UPDATE people SET calibration = true WHERE id = ANY($1::int[])', [people]);
      await holder.query(`UPDATE projects SET calibration_seed = 'alpha' WHERE id = $1`, [projectId]);
      reading = getProgress(owner, SLUG);
      await backendsWaitingOnALock(1);
      await holder.query('COMMIT');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect(await reading).toMatchObject({ calibrationDrawn: true, calibrationCount: 12 });
  });
});

/** Waits until `count` backends of this database wait on a lock, without a fixed delay. */
async function backendsWaitingOnALock(count: number): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await superuser.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) >= count) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`fewer than ${count} backends wait on a lock`);
}
