import type { Executor } from '@gitaudience/db';
import { createDb } from '@gitaudience/db';
import {
  type ConfigExport,
  configBounds,
  configDraftSavedViewSchema,
  configExportSchema,
  configPublishViewSchema,
  importSchema,
  jsonBytes,
  ONBOARDING_DONE,
  PROJECT_ONBOARDING_AI_IMPORT_STEP,
  parseImport,
} from '@gitaudience/shared';
import { makeCompareRepo, makeProject } from '@test/factories/index.js';
import { logIn, startTestApi, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import {
  DEFAULT_TEST_PROJECT_SLUG,
  publishV1,
  readState,
  recomputeJobs,
  resetConfig,
  testConfig,
  testDraftProfiles,
  worstCompactDraftInput,
} from '@test/support/config.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GithubService } from '../github/github.service.js';
import { ProjectsService } from '../projects/projects.service.js';
import { ConfigService } from './config.service.js';

/**
 * Decision #146 (fiche 16): the complete import of the configuration in
 * Consignes (every part optional, pending profiles, compare repositories and
 * highlighted reports applied at the publication by `ConfigPublicationService`)
 * and « Download the config » (`GET /api/projects/:slug/config/export`).
 */

const SLUG = DEFAULT_TEST_PROJECT_SLUG;
const OTHER_SLUG = 'project-2';
const BASE_PATH = `/api/projects/${SLUG}`;
const OTHER_PATH = `/api/projects/${OTHER_SLUG}`;
const MEMBER_EMAIL = 'colleague@example.test';

let db: TestDatabase;
let superuser: pg.Pool;
let api: TestApi;
let owner: string;
let member: string;
let projectId: number;
let otherProjectId: number;

const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  api = await startTestApi(db, { env: { LOG_LEVEL: 'silent' } });
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await superuser.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(api, MEMBER_EMAIL);
  projectId = (
    await makeProject(writer(), {
      slug: SLUG,
      repoFullName: 'acme/project-1',
      repoGithubId: 610_001,
      onboardingStep: ONBOARDING_DONE,
    })
  ).id;
  otherProjectId = (
    await makeProject(writer(), {
      slug: OTHER_SLUG,
      repoFullName: 'beta/project-2',
      repoGithubId: 610_002,
      onboardingStep: ONBOARDING_DONE,
    })
  ).id;
});
afterAll(async () => {
  await api.close();
  await db.drop();
});
beforeEach(async () => {
  await superuser.query('DELETE FROM compare_repos');
  await superuser.query('DELETE FROM pgboss.job');
  await superuser.query(
    `UPDATE projects SET agent_client = 'claude', repo_full_name = slug_repo.name
      FROM (VALUES ($1::int, 'acme/project-1'), ($2::int, 'beta/project-2')) AS slug_repo(id, name)
     WHERE projects.id = slug_repo.id`,
    [projectId, otherProjectId],
  );
  await resetConfig(superuser, ONBOARDING_DONE);
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface Answer {
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
  text: string;
}

async function call(method: string, path: string, body?: unknown, cookie: string | null = owner): Promise<Answer> {
  const response = await api.request(method, path, {
    ...(cookie === null ? {} : { cookie }),
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : JSON.parse(text), headers: response.headers, text };
}

interface StoredProject {
  config_version: number | null;
  config_draft: Record<string, unknown> | null;
  config_draft_revision: number;
  profiles_revision: number;
  highlighted_reports: string[] | null;
}

async function stored(pid = projectId): Promise<StoredProject> {
  const { rows } = await superuser.query<StoredProject>(
    `SELECT config_version, config_draft, config_draft_revision, profiles_revision, highlighted_reports
       FROM projects WHERE id = $1`,
    [pid],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no project ${pid}`);
  return row;
}

/** Everything a refused write must leave as it was. */
async function rows(pid = projectId) {
  const [settings, versions, profiles, profileVersions, compare] = await Promise.all([
    stored(pid),
    superuser.query('SELECT * FROM config_versions WHERE project_id = $1 ORDER BY version', [pid]),
    superuser.query('SELECT * FROM target_profiles WHERE project_id = $1 ORDER BY id', [pid]),
    superuser.query(
      `SELECT v.* FROM target_profile_versions v JOIN target_profiles p ON p.id = v.profile_id
        WHERE p.project_id = $1 ORDER BY v.profile_id, v.version`,
      [pid],
    ),
    superuser.query('SELECT * FROM compare_repos WHERE project_id = $1 ORDER BY id', [pid]),
  ]);
  return {
    settings,
    versions: versions.rows,
    profiles: profiles.rows,
    profileVersions: profileVersions.rows,
    compare: compare.rows,
  };
}

async function jobs(name?: string): Promise<{ name: string; data: Record<string, unknown> }[]> {
  const { rows: found } = await superuser.query<{ name: string; data: Record<string, unknown> }>(
    `SELECT name, data FROM pgboss.job ${name === undefined ? '' : 'WHERE name = $1'} ORDER BY created_on, id`,
    name === undefined ? [] : [name],
  );
  return found;
}

async function profilesOf(pid = projectId) {
  const { rows: found } = await superuser.query<{
    id: number;
    name: string;
    version: number;
    archived: boolean;
    description: string;
    focus: unknown;
  }>(
    `SELECT p.id, v.name, p.current_version AS version, p.archived_at IS NOT NULL AS archived, v.description, v.focus
       FROM target_profiles p JOIN target_profile_versions v ON v.profile_id = p.id AND v.version = p.current_version
      WHERE p.project_id = $1 ORDER BY p.id`,
    [pid],
  );
  return found;
}

async function compareRepos(pid = projectId) {
  const { rows: found } = await superuser.query<{ id: number; full_name: string; github_id: string | null }>(
    'SELECT id, full_name, github_id FROM compare_repos WHERE project_id = $1 ORDER BY id',
    [pid],
  );
  return found;
}

async function exportOf(slug = SLUG, cookie = owner): Promise<ConfigExport> {
  const answer = await call('GET', `/api/projects/${slug}/config/export`, undefined, cookie);
  expect(answer.status, answer.text).toBe(200);
  return configExportSchema.parse(answer.body);
}

async function importData(data: unknown, slug = SLUG): Promise<Answer> {
  const { draftRevision } = await readState(api, owner, slug);
  return call('POST', `/api/projects/${slug}/config/draft/import`, { draft_revision: draftRevision, data });
}

async function imported(data: unknown, slug = SLUG): Promise<number> {
  const answer = await importData(data, slug);
  expect(answer.status, answer.text).toBe(200);
  return configDraftSavedViewSchema.parse(answer.body).draftRevision;
}

async function publishDraft(slug = SLUG): Promise<Answer> {
  const { draftRevision } = await readState(api, owner, slug);
  return call('POST', `/api/projects/${slug}/config/publish`, { draft_revision: draftRevision });
}

async function publishedDraft(slug = SLUG) {
  const answer = await publishDraft(slug);
  expect(answer.status, answer.text).toBe(201);
  return configPublishViewSchema.parse(answer.body);
}

async function saveDraft(draft: Record<string, unknown>, slug = SLUG): Promise<Answer> {
  return call('PUT', `/api/projects/${slug}/config/draft`, draft);
}

/** The two profiles of v1: « Founders and CTOs of small companies », then « Agencies and freelancers ». */
async function v1Profiles(pid = projectId): Promise<{ founders: number; agencies: number }> {
  const found = await profilesOf(pid);
  const founders = found.find((item) => item.name === testDraftProfiles()[0]?.name)?.id;
  const agencies = found.find((item) => item.name === testDraftProfiles()[1]?.name)?.id;
  if (founders === undefined || agencies === undefined) throw new Error('the profiles of v1 are missing');
  return { founders, agencies };
}

function fileProfiles(ids: { founders: number; agencies: number }) {
  const [founders, agencies] = testDraftProfiles();
  if (founders === undefined || agencies === undefined) throw new Error('two profiles expected');
  return { founders: { id: ids.founders, ...founders }, agencies: { id: ids.agencies, ...agencies } };
}

describe('T16.34 GET /api/projects/:slug/config/export (#146)', () => {
  it('T16.34 T16.7 owner and member download gitaudience-<slug>.json: the published version (not the draft), the active profiles with their id in display_order, compare_repos, highlighted_reports (null as []) and agent_client, nothing else', async () => {
    await publishV1(api, owner, superuser);
    const { founders, agencies } = await v1Profiles();
    await makeCompareRepo(writer(), { projectId, fullName: 'rival/one' });
    await makeCompareRepo(writer(), { projectId, fullName: 'rival/two' });
    expect((await saveDraft({ ...testConfig(), instructions: 'Draft only.' })).status).toBe(200);
    expect((await call('POST', `${BASE_PATH}/config/profiles/${agencies}/archive`)).status).toBe(200);

    for (const cookie of [owner, member]) {
      const answer = await call('GET', `${BASE_PATH}/config/export`, undefined, cookie);
      expect(answer.status).toBe(200);
      expect(answer.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(answer.headers.get('content-disposition')).toBe('attachment; filename="gitaudience-project-1.json"');
      expect(answer.headers.get('cache-control')).toBe('no-store');
      expect(answer.text).toBe(`${JSON.stringify(answer.body, null, 2)}\n`);
      const file = configExportSchema.parse(answer.body);
      const config = testConfig();
      const founder = testDraftProfiles()[0];
      expect(file).toEqual({
        project: config.project,
        alternatives: config.alternatives,
        facts: config.facts,
        instructions: config.instructions,
        agent_client: 'claude',
        subagents: config.subagents,
        profiles: [{ id: founders, ...founder }],
        compare_repos: ['rival/one', 'rival/two'],
        highlighted_reports: [],
      });
      expect(Object.keys(answer.body).sort()).toEqual(
        [
          'agent_client',
          'alternatives',
          'compare_repos',
          'facts',
          'highlighted_reports',
          'instructions',
          'profiles',
          'project',
          'subagents',
        ].sort(),
      );
      for (const secret of [TEST_ROOT_EMAIL, MEMBER_EMAIL, 'published_by', 'publishedBy', 'mcp_server_name', '@']) {
        expect(answer.text.includes(secret), secret).toBe(false);
      }
    }
    await superuser.query(`UPDATE projects SET highlighted_reports = '["overlap","fact:roles"]' WHERE id = $1`, [
      projectId,
    ]);
    expect((await exportOf()).highlighted_reports).toEqual(['overlap', 'fact:roles']);
  });

  it('T16.34 more than 20 compare repositories: 200 with all of them', async () => {
    await publishV1(api, owner, superuser);
    for (let k = 0; k < 25; k += 1) await makeCompareRepo(writer(), { projectId, fullName: `rival/repo-${k}` });
    expect((await exportOf()).compare_repos).toHaveLength(25);
  });

  it('T16.34 a retired light model of a Codex or Antigravity project is exported as the default of its role for that client', async () => {
    await publishV1(api, owner, superuser);
    await superuser.query(
      `UPDATE config_versions SET config = jsonb_set(config, '{subagents,crawl}', '{"model":"haiku","effort":"low"}')
        WHERE project_id = $1`,
      [projectId],
    );
    await superuser.query(`UPDATE projects SET agent_client = 'codex' WHERE id = $1`, [projectId]);
    const codex = await exportOf();
    expect([codex.agent_client, codex.subagents.crawl]).toEqual([
      'codex',
      { model: 'gpt-6.2-astra', effort: 'medium' },
    ]);
    await superuser.query(`UPDATE projects SET agent_client = 'agy' WHERE id = $1`, [projectId]);
    expect((await exportOf()).subagents.crawl).toEqual({ model: 'pro' });
  });

  it('T16.34 another slug, an unfinished project for a member, an owner without a published version: 404; without a session: 401', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 5 WHERE id = $1', [otherProjectId]);
    expect((await call('GET', `${OTHER_PATH}/config/export`, undefined, member)).status).toBe(404);
    const owned = await call('GET', `${OTHER_PATH}/config/export`, undefined, owner);
    expect([owned.status, owned.body.code]).toEqual([404, 'not_found']);
    expect((await call('GET', '/api/projects/unknown/config/export')).status).toBe(404);
    expect((await call('GET', `${BASE_PATH}/config/export`, undefined, null)).status).toBe(401);
  });
});

describe('T16.32 POST /api/projects/:slug/config/draft/import after the first publication (#146)', () => {
  it('T16.32 each part absent is kept, each part given replaces that of the draft', async () => {
    await publishV1(api, owner, superuser);
    expect((await saveDraft({ ...testConfig(), instructions: 'Draft.' })).status).toBe(200);
    await imported({ project: { summary: 'New product.' } });
    let draft = (await stored()).config_draft;
    expect(draft).toMatchObject({ instructions: 'Draft.', project: { summary: 'New product.' } });
    expect(draft?.facts).toEqual(testConfig().facts);

    await imported({ alternatives: ['Flowpine', 'Acme Flow'] });
    await imported({ facts: testConfig().facts.slice(0, 3) });
    await imported({ instructions: 'Imported.' });
    const subagents = { ...testConfig().subagents, parallel: 2 };
    await imported({ subagents });
    draft = (await stored()).config_draft;
    expect(draft).toEqual({
      project: { summary: 'New product.' },
      alternatives: ['Flowpine', 'Acme Flow'],
      facts: testConfig().facts.slice(0, 3),
      instructions: 'Imported.',
      subagents,
    });
    expect((await stored()).config_version).toBe(1);
  });

  it('T16.32 the real case: a JSON that only changes the description of a profile leaves a draft equal to the published configuration, with the profile pending, given back by GET …/config', async () => {
    await publishV1(api, owner, superuser);
    const file = await exportOf();
    const before = await rows();
    const [first, ...rest] = file.profiles;
    if (first === undefined) throw new Error('a profile expected');
    await imported({ ...file, profiles: [{ ...first, description: 'Changed description.' }, ...rest] });
    const after = await rows();
    const { pending_profiles: pending, ...config } = after.settings.config_draft ?? {};
    expect(config).toEqual({
      project: file.project,
      alternatives: file.alternatives,
      facts: file.facts,
      instructions: file.instructions,
      subagents: file.subagents,
    });
    expect(pending).toEqual([{ ...first, description: 'Changed description.' }, ...rest]);
    expect([after.versions, after.profiles, after.profileVersions]).toEqual([
      before.versions,
      before.profiles,
      before.profileVersions,
    ]);
    const state = await readState(api, member);
    expect(state.draft?.pending_profiles?.[0]?.description).toBe('Changed description.');
    expect(state.compareRepos).toEqual([]);
    expect(state.highlightedReports).toBeNull();

    // A second import that brings the profiles back to the state of the project removes the pending part.
    await imported({ profiles: file.profiles });
    expect((await stored()).config_draft).toBeNull();
  });

  it('T16.32 the references of the profiles are checked against the facts of the draft obtained; an imported light model becomes the default of the client; another agent_client keeps the sub-agents', async () => {
    await publishV1(api, owner, superuser);
    const before = await rows();
    const refused = await importData({
      profiles: [{ name: 'Missing', description: '', focus: [{ fact_key: 'absent' }] }],
    });
    expect([refused.status, refused.body.code, refused.body.details]).toEqual([
      400,
      'validation',
      { issues: [{ path: 'profiles[0].focus', message: '"absent" is not the key of a fact of "facts"' }] },
    ]);
    const withoutFact = await importData({
      facts: testConfig().facts.filter((fact) => fact.key !== 'decision_maker'),
      profiles: [{ name: 'Deciders', description: '', focus: [{ fact_key: 'decision_maker' }] }],
    });
    expect(withoutFact.status).toBe(400);
    expect(await rows()).toEqual(before);

    const light = { crawl: { model: 'haiku' }, decision: { model: 'opus' }, parallel: 3, web_search: false };
    await imported({ subagents: light });
    expect((await stored()).config_draft?.subagents).toEqual({
      crawl: { model: 'opus', effort: 'medium' },
      decision: { model: 'opus' },
      parallel: 3,
      web_search: false,
    });
    await imported({ subagents: { ...light, parallel: 9 }, agent_client: 'codex' });
    expect((await stored()).config_draft?.subagents).toMatchObject({ parallel: 3 });
  });

  it('T16.32 PUT …/config/draft keeps the pending parts and refuses a body that carries them; PUT …/config/draft and PUT …/agent-client pass after the removal of a fact a pending profile cites; DELETE …/config/draft removes them', async () => {
    await publishV1(api, owner, superuser);
    await imported({
      profiles: [{ name: 'Industry', description: '', focus: [{ fact_key: 'industry' }] }],
      compare_repos: ['rival/new'],
      highlighted_reports: ['overlap'],
    });
    const pending = (await stored()).config_draft;
    expect(pending).toMatchObject({
      pending_profiles: [{ name: 'Industry' }],
      pending_compare_repos: ['rival/new'],
      pending_highlighted_reports: ['overlap'],
    });

    const refused = await saveDraft({ ...testConfig(), pending_compare_repos: [] });
    expect([refused.status, refused.body.code]).toEqual([400, 'validation']);
    const facts = testConfig().facts.filter((fact) => fact.key !== 'industry');
    expect((await saveDraft({ ...testConfig(), facts })).status).toBe(200);
    expect((await stored()).config_draft).toMatchObject({
      facts,
      pending_profiles: [{ name: 'Industry' }],
      pending_compare_repos: ['rival/new'],
      pending_highlighted_reports: ['overlap'],
    });
    const client = await call('PUT', `${BASE_PATH}/agent-client`, { agent_client: 'codex' });
    expect(client.status, client.text).toBe(200);
    expect((await stored()).config_draft).toMatchObject({ pending_profiles: [{ name: 'Industry' }] });

    expect((await call('DELETE', `${BASE_PATH}/config/draft`)).status).toBe(204);
    expect((await stored()).config_draft).toBeNull();
  });

  it('T16.32 a revision no longer current: draft_outdated; a project without a published version: validation (onboarding_step), nothing written', async () => {
    await publishV1(api, owner, superuser);
    const { draftRevision } = await readState(api, owner);
    await saveDraft({ ...testConfig(), instructions: 'Other owner.' });
    const before = await rows();
    const stale = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: draftRevision,
      data: { instructions: 'Mine.' },
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'draft_outdated']);
    expect(await rows()).toEqual(before);

    await resetConfig(superuser, 4, projectId);
    const early = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: 0,
      data: { instructions: 'Too early.' },
    });
    expect([early.status, early.body.code, early.body.details]).toEqual([
      400,
      'validation',
      { check: 'onboarding_step' },
    ]);
    expect((await stored()).config_draft).toBeNull();
  });
});

describe('T16.33 POST /api/projects/:slug/config/publish of an import (ConfigPublicationService, #146)', () => {
  it('T16.33 profiles created, changed, reactivated and archived in one publication: profiles_revision + 1 once, one companies.recompute, no version of the configuration', async () => {
    await publishV1(api, owner, superuser);
    const ids = await v1Profiles();
    expect((await call('POST', `${BASE_PATH}/config/profiles/${ids.agencies}/archive`)).status).toBe(200);
    await superuser.query('DELETE FROM pgboss.job');
    const before = await stored();
    const file = fileProfiles(ids);
    await imported({
      profiles: [
        { ...file.founders, name: 'Founders renamed' },
        { name: file.agencies.name, description: 'Reactivated and changed.', focus: file.agencies.focus },
        { name: 'Deciders', description: '', focus: [{ fact_key: 'decision_maker' }] },
      ],
    });
    const view = await publishedDraft();
    const deciders = (await profilesOf()).find((item) => item.name === 'Deciders');
    expect(view).toMatchObject({
      version: 1,
      configPublished: false,
      enrichmentsBefore: 0,
      createdProfiles: [{ id: deciders?.id, name: 'Deciders' }],
      archivedProfiles: [],
      reactivatedProfiles: [{ id: ids.agencies, name: file.agencies.name }],
      compareRepos: { added: [], removed: [] },
      highlightedReports: false,
    });
    expect(view.revisedProfiles).toEqual([
      { id: ids.founders, version: 2 },
      { id: ids.agencies, version: 2 },
    ]);
    const after = await stored();
    expect([after.config_version, after.config_draft, after.profiles_revision]).toEqual([
      1,
      null,
      before.profiles_revision + 1,
    ]);
    expect(await recomputeJobs(superuser)).toBe(1);
    expect((await profilesOf()).map((item) => [item.name, item.version, item.archived])).toEqual([
      ['Founders renamed', 2, false],
      [file.agencies.name, 2, false],
      ['Deciders', 1, false],
    ]);

    await imported({ profiles: [{ ...file.founders, name: 'Founders renamed' }] });
    const archived = await publishedDraft();
    expect(archived.archivedProfiles.map((item) => item.name)).toEqual([file.agencies.name, 'Deciders']);
    expect((await profilesOf()).filter((item) => !item.archived).map((item) => item.name)).toEqual([
      'Founders renamed',
    ]);
  });

  it('T16.33 crossed renamings (R1): a swap of two names, a chain, and a renaming with the reactivation of its old name', async () => {
    await publishV1(api, owner, superuser);
    const ids = await v1Profiles();
    const file = fileProfiles(ids);
    await imported({
      profiles: [
        { ...file.founders, name: file.agencies.name },
        { ...file.agencies, name: file.founders.name },
      ],
    });
    await publishedDraft();
    expect((await profilesOf()).map((item) => [item.id, item.name])).toEqual([
      [ids.founders, file.agencies.name],
      [ids.agencies, file.founders.name],
    ]);

    await imported({
      profiles: [
        { ...file.founders, name: file.founders.name },
        { ...file.agencies, name: 'Gamma' },
      ],
    });
    await publishedDraft();
    expect((await profilesOf()).map((item) => item.name)).toEqual([file.founders.name, 'Gamma']);

    // Archive the founders, create an active profile under the same name, then rename it and reactivate the old one.
    expect((await call('POST', `${BASE_PATH}/config/profiles/${ids.founders}/archive`)).status).toBe(200);
    const created = await call('POST', `${BASE_PATH}/config/profiles`, {
      name: file.founders.name,
      description: 'Same name, newer.',
      focus: [{ fact_key: 'decision_maker' }],
    });
    expect(created.status).toBe(201);
    const newer = Number(created.body.id);
    await imported({
      profiles: [
        { id: newer, name: 'Founders 2', description: 'Same name, newer.', focus: [{ fact_key: 'decision_maker' }] },
        { ...file.founders },
      ],
    });
    const view = await publishedDraft();
    expect(view.reactivatedProfiles).toEqual([{ id: ids.founders, name: file.founders.name }]);
    expect(view.archivedProfiles).toEqual([{ id: ids.agencies, name: 'Gamma' }]);
    expect((await profilesOf()).filter((item) => !item.archived).map((item) => [item.id, item.name])).toEqual([
      [ids.founders, file.founders.name],
      [newer, 'Founders 2'],
    ]);
  });

  it('T16.33 compare repositories by difference: kept (same id, github_id), removed, added with github.repo_lookup, the repository of the project removed even at the publication, one sync.compare_star_recompute', async () => {
    await publishV1(api, owner, superuser);
    const kept = await makeCompareRepo(writer(), { projectId, fullName: 'rival/kept', githubId: 91_001 });
    const gone = await makeCompareRepo(writer(), { projectId, fullName: 'rival/gone' });
    await superuser.query('DELETE FROM pgboss.job');
    await imported({ compare_repos: ['Rival/Kept', 'rival/new', 'ACME/project-1', 'rival/renamed'] });
    expect((await stored()).config_draft?.pending_compare_repos).toEqual(['Rival/Kept', 'rival/new', 'rival/renamed']);
    await superuser.query(`UPDATE projects SET repo_full_name = 'rival/renamed' WHERE id = $1`, [projectId]);
    const view = await publishedDraft();
    expect([view.configPublished, view.compareRepos]).toEqual([
      false,
      { added: ['rival/new'], removed: ['rival/gone'] },
    ]);
    const after = await compareRepos();
    expect(after.map((row) => [row.full_name, row.github_id === null ? null : Number(row.github_id)])).toEqual([
      ['rival/kept', 91_001],
      ['rival/new', null],
    ]);
    expect(after[0]?.id).toBe(kept.id);
    expect(after.some((row) => row.id === gone.id)).toBe(false);
    expect(await jobs('github.repo_lookup')).toEqual([
      { name: 'github.repo_lookup', data: { kind: 'compare', compare_repo_id: after[1]?.id } },
    ]);
    expect(await jobs('sync.compare_star_recompute')).toEqual([
      { name: 'sync.compare_star_recompute', data: { project_id: projectId } },
    ]);
  });

  it('T16.33 highlighted reports: written, then the fact: keys of absent facts removed by writePublication when the configuration changes; kept as written when only pending parts are applied', async () => {
    await publishV1(api, owner, superuser);
    await imported({ highlighted_reports: ['fact:gone', 'overlap'] });
    const only = await publishedDraft();
    expect([only.configPublished, only.version, only.enrichmentsBefore, only.highlightedReports]).toEqual([
      false,
      1,
      0,
      true,
    ]);
    const kept = await stored();
    expect([kept.highlighted_reports, kept.config_version, kept.profiles_revision]).toEqual([
      ['fact:gone', 'overlap'],
      1,
      1,
    ]);

    await imported({
      facts: testConfig().facts.filter((fact) => fact.key !== 'industry'),
      highlighted_reports: ['fact:industry', 'fact:roles', 'overlap'],
    });
    const both = await publishedDraft();
    expect([both.configPublished, both.version]).toEqual([true, 2]);
    expect((await stored()).highlighted_reports).toEqual(['fact:roles', 'overlap']);
  });

  it('T16.33 pending profiles that no longer change anything: no profile write, profiles_revision unchanged, no companies.recompute', async () => {
    await publishV1(api, owner, superuser);
    const ids = await v1Profiles();
    const file = fileProfiles(ids);
    await imported({ profiles: [{ ...file.founders, description: 'Changed.' }, file.agencies] });
    const edited = await call('PUT', `${BASE_PATH}/config/profiles/${ids.founders}`, {
      name: file.founders.name,
      description: 'Changed.',
      focus: file.founders.focus,
    });
    expect(edited.status).toBe(200);
    await superuser.query('DELETE FROM pgboss.job');
    const before = await stored();
    const view = await publishedDraft();
    expect([view.revisedProfiles, view.createdProfiles, view.archivedProfiles]).toEqual([[], [], []]);
    expect((await stored()).profiles_revision).toBe(before.profiles_revision);
    expect(await recomputeJobs(superuser)).toBe(0);
  });

  it('T16.33 a fact and the profile citing it removed by one import: accepted; an option of a fact not yet published turned into text is removed from the focus', async () => {
    await publishV1(api, owner, superuser);
    const ids = await v1Profiles();
    const file = fileProfiles(ids);
    await imported({
      facts: testConfig().facts.filter((fact) => fact.key !== 'competitor_tool'),
      profiles: [file.founders],
    });
    const view = await publishedDraft();
    expect([view.configPublished, view.archivedProfiles]).toEqual([
      true,
      [{ id: ids.agencies, name: file.agencies.name }],
    ]);

    const stage = {
      key: 'stage',
      label: 'Stage',
      description: '',
      type: 'choice' as const,
      scope: 'company' as const,
      options: [{ key: 'seed', label: 'Seed' }],
    };
    const facts = [...testConfig().facts.filter((fact) => fact.key !== 'competitor_tool'), stage];
    await imported({
      facts,
      profiles: [
        file.founders,
        {
          name: 'Seed deciders',
          description: '',
          focus: [{ fact_key: 'stage', option_key: 'seed' }, { fact_key: 'decision_maker' }],
        },
      ],
    });
    const { options: _options, ...asText } = { ...stage, type: 'text' as const };
    const draft = (await stored()).config_draft ?? {};
    const saved = await saveDraft({
      project: draft.project,
      alternatives: draft.alternatives,
      facts: [...facts.slice(0, -1), asText],
      instructions: draft.instructions,
      subagents: draft.subagents,
    });
    expect(saved.status, saved.text).toBe(200);
    await publishedDraft();
    const seed = (await profilesOf()).find((item) => item.name === 'Seed deciders');
    expect(seed?.focus).toEqual([{ fact_key: 'decision_maker' }]);
  });

  it('T16.33 a pending profile that loses its last reference: 409 profile_without_facts, and neither reports, nor compare repositories, nor github.repo_lookup, nor profile, nor version written', async () => {
    await publishV1(api, owner, superuser);
    const ids = await v1Profiles();
    const file = fileProfiles(ids);
    await imported({
      profiles: [file.founders, { name: 'Only industry', description: '', focus: [{ fact_key: 'industry' }] }],
      compare_repos: ['rival/new'],
      highlighted_reports: ['overlap'],
    });
    const draft = (await stored()).config_draft ?? {};
    const facts = testConfig().facts.filter((fact) => fact.key !== 'industry');
    expect(
      (
        await saveDraft({
          project: draft.project,
          alternatives: draft.alternatives,
          facts,
          instructions: draft.instructions,
          subagents: draft.subagents,
        })
      ).status,
    ).toBe(200);
    await superuser.query('DELETE FROM pgboss.job');
    const before = await rows();
    const refused = await publishDraft();
    expect([refused.status, refused.body.code, refused.body.details]).toEqual([
      409,
      'profile_without_facts',
      { profiles: [{ id: null, name: 'Only industry' }] },
    ]);
    expect(await rows()).toEqual(before);
    expect(await jobs()).toEqual([]);
  });
});

describe('T01.9 ConfigPublicationService passes one transaction to ConfigService, ProjectsService and GithubService (#146)', () => {
  it('T01.9 an error injected in GithubService.syncCompareRepos rolls back the reports, the profiles, the version and the github.repo_lookup jobs', async () => {
    await publishV1(api, owner, superuser);
    const ids = await v1Profiles();
    await imported({
      facts: testConfig().facts.filter((fact) => fact.key !== 'industry'),
      profiles: [fileProfiles(ids).founders],
      compare_repos: ['rival/new'],
      highlighted_reports: ['overlap'],
    });
    const config = api.app.get(ConfigService);
    const projects = api.app.get(ProjectsService);
    const github = api.app.get(GithubService);
    const executors: Executor[] = [];
    const lock = config.lockDraftForPublication.bind(config);
    const publish = config.publish.bind(config);
    const highlighted = projects.setHighlightedReports.bind(projects);
    const sync = github.syncCompareRepos.bind(github);
    vi.spyOn(config, 'lockDraftForPublication').mockImplementation(async (tx, ...rest) => {
      executors.push(tx);
      return lock(tx, ...rest);
    });
    vi.spyOn(projects, 'setHighlightedReports').mockImplementation(async (tx, ...rest) => {
      executors.push(tx);
      return highlighted(tx, ...rest);
    });
    vi.spyOn(config, 'publish').mockImplementation(async (tx, ...rest) => {
      executors.push(tx);
      return publish(tx, ...rest);
    });
    vi.spyOn(github, 'syncCompareRepos').mockImplementationOnce(async (tx, ...rest) => {
      executors.push(tx);
      await sync(tx, ...rest);
      throw new Error('injected syncCompareRepos failure');
    });
    await superuser.query('DELETE FROM pgboss.job');
    const before = await rows();
    const failed = await publishDraft();
    expect(failed.status).toBe(500);
    expect(executors).toHaveLength(4);
    expect(new Set(executors).size).toBe(1);
    expect(await rows()).toEqual(before);
    expect(await jobs()).toEqual([]);

    const view = await publishedDraft();
    expect([view.configPublished, view.highlightedReports, view.compareRepos.added]).toEqual([
      true,
      true,
      ['rival/new'],
    ]);
  });
});

describe('T16.35 round trip: export, then import (#146)', () => {
  it('T16.35 the export imported as it is into the same project changes nothing: no draft, no version, the same profiles, compare repositories and reports, no job', async () => {
    await publishV1(api, owner, superuser);
    await makeCompareRepo(writer(), { projectId, fullName: 'rival/one', githubId: 92_001 });
    await superuser.query(`UPDATE projects SET highlighted_reports = '["fact:roles","overlap"]' WHERE id = $1`, [
      projectId,
    ]);
    await superuser.query('DELETE FROM pgboss.job');
    const file = await exportOf();
    const before = await rows();
    const revision = await imported(file);
    const after = await rows();
    expect(after.settings.config_draft).toBeNull();
    expect(revision).toBe(before.settings.config_draft_revision + 1);
    expect({ ...after, settings: { ...after.settings, config_draft_revision: 0 } }).toEqual({
      ...before,
      settings: { ...before.settings, config_draft_revision: 0 },
    });
    expect(await jobs()).toEqual([]);
  });

  it('T16.35 the export of A at step 2 of a project B of the same client gives the configuration of A (ids ignored, the repository of B removed); of another client, the default sub-agents of B', async () => {
    await publishV1(api, owner, superuser);
    await makeCompareRepo(writer(), { projectId, fullName: 'rival/one' });
    await makeCompareRepo(writer(), { projectId, fullName: 'beta/project-2' });
    await superuser.query(`UPDATE projects SET highlighted_reports = '["overlap"]' WHERE id = $1`, [projectId]);
    const file = await exportOf();
    const custom = { ...file, subagents: { ...file.subagents, parallel: 2 } };

    for (const client of ['claude', 'codex'] as const) {
      await resetConfig(superuser, 2, otherProjectId);
      await superuser.query(`UPDATE projects SET agent_client = $1 WHERE id = $2`, [client, otherProjectId]);
      const answer = await call('POST', `${OTHER_PATH}/onboarding/ai-import`, {
        ai_goals: ['customers'],
        data: custom,
      });
      expect(answer.status, answer.text).toBe(200);
      const draft = (await stored(otherProjectId)).config_draft;
      expect(draft).toEqual({
        project: file.project,
        alternatives: file.alternatives,
        facts: file.facts,
        instructions: file.instructions,
        subagents:
          client === 'claude'
            ? custom.subagents
            : {
                crawl: { model: 'gpt-6.2-astra', effort: 'medium' },
                decision: { model: 'gpt-6.2-astra', effort: 'medium' },
                parallel: 5,
                web_search: false,
              },
        draft_profiles: file.profiles.map(({ id: _id, ...profile }) => profile),
      });
      expect((await compareRepos(otherProjectId)).map((row) => row.full_name)).toEqual(['rival/one']);
      expect((await stored(otherProjectId)).highlighted_reports).toEqual(['overlap']);
      const { rows: step } = await superuser.query<{ onboarding_step: number }>(
        'SELECT onboarding_step FROM projects WHERE id = $1',
        [otherProjectId],
      );
      expect(step[0]?.onboarding_step).toBe(PROJECT_ONBOARDING_AI_IMPORT_STEP);
    }
  });

  it('T16.35 the export of A imported in Consignes of a published project C: profiles read by name, none of A touched', async () => {
    await publishV1(api, owner, superuser);
    await publishV1(api, owner, superuser, undefined, true, OTHER_SLUG);
    const file = await exportOf();
    const aBefore = await profilesOf(projectId);
    const cBefore = await profilesOf(otherProjectId);
    expect(file.profiles.map((item) => item.id).some((id) => cBefore.some((profile) => profile.id === id))).toBe(false);
    await imported({ ...file, profiles: [{ ...file.profiles[0], description: 'Changed in C.' }] }, OTHER_SLUG);
    const view = await publishedDraft(OTHER_SLUG);
    expect(view.revisedProfiles.map((item) => item.id)).toEqual([cBefore[0]?.id]);
    expect(await profilesOf(projectId)).toEqual(aBefore);
  });

  it('T16.35 the worst compact export passes importSchema and fits under importBytesMax', () => {
    const { draft_revision: _revision, draft_profiles: worstProfiles, ...config } = worstCompactDraftInput();
    const key = (index: number) => `f${'z'.repeat(75)}${`${index}`.padStart(4, '0')}`;
    const file = {
      ...config,
      agent_client: 'claude',
      // `as`: worstCompactDraftInput gives its draft profiles as an array of plain objects (Record<string, unknown>).
      profiles: (worstProfiles as Record<string, unknown>[]).map((profile, index) => ({
        id: 2_147_483_647 - index,
        ...profile,
      })),
      compare_repos: Array.from(
        { length: configBounds.compareReposMax },
        (_, k) => `${'o'.repeat(37)}${`${k}`.padStart(2, '0')}/${'r'.repeat(100)}`,
      ),
      // 32 `fact:` keys of 80 characters: the longest list a project may hold, absent facts included (R4).
      highlighted_reports: Array.from({ length: 32 }, (_, k) => `fact:${key(k)}`),
    };
    expect(configExportSchema.safeParse(file).success).toBe(true);
    expect(jsonBytes(file)).toBeLessThanOrEqual(configBounds.importBytesMax);
    const parsed = importSchema.safeParse(file);
    expect(parsed.success, JSON.stringify(parsed.error?.issues.slice(0, 3))).toBe(true);
    // Its indented form, as the download writes it, passes the check of the console too.
    expect(parseImport(`${JSON.stringify(file, null, 2)}\n`, 'en').success).toBe(true);
  });
});

describe('T04.32 import and export of the configuration (#146)', () => {
  it('T04.32 a multi-line or control-character model or effort in imported sub-agents: validation, nothing written', async () => {
    await publishV1(api, owner, superuser);
    const before = await rows();
    for (const crawl of [{ model: 'sonnet\ntools: Bash' }, { model: 'sonnet', effort: 'high\u0007' }]) {
      const answer = await importData({ subagents: { ...testConfig().subagents, crawl } });
      expect([answer.status, answer.body.code]).toEqual([400, 'validation']);
    }
    expect(await rows()).toEqual(before);
  });

  it('T04.32 an id of a profile of another project is neither changed nor named in the answer; the downloaded file holds no email, token nor member id', async () => {
    await publishV1(api, owner, superuser);
    await publishV1(api, owner, superuser, undefined, true, OTHER_SLUG);
    const foreign = await v1Profiles(otherProjectId);
    const otherBefore = await rows(otherProjectId);
    const own = fileProfiles(await v1Profiles());
    const answer = await importData({
      profiles: [
        own.founders,
        own.agencies,
        { id: foreign.agencies, name: 'Brand new', description: '', focus: [{ fact_key: 'decision_maker' }] },
      ],
    });
    expect([answer.status, answer.body]).toEqual([200, { draftRevision: expect.any(Number) }]);
    const view = await publishDraft();
    expect(view.status).toBe(201);
    expect(view.text.includes(`"id":${foreign.agencies},`)).toBe(false);
    expect(await rows(otherProjectId)).toEqual(otherBefore);
    const created = configPublishViewSchema.parse(view.body).createdProfiles;
    expect(created.map((item) => item.name)).toEqual(['Brand new']);
    expect(created[0]?.id).not.toBe(foreign.agencies);

    const { rows: members } = await superuser.query<{ id: number }>('SELECT id FROM members');
    const text = (await call('GET', `${BASE_PATH}/config/export`)).text;
    for (const secret of [TEST_ROOT_EMAIL, MEMBER_EMAIL, 'token', 'gat_', 'published']) {
      expect(text.includes(secret), secret).toBe(false);
    }
    expect(Object.keys(configExportSchema.parse(JSON.parse(text)))).not.toContain('members');
    expect(members.length).toBeGreaterThan(0);
  });
});
