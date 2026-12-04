import { createDb, type Executor } from '@gitaudience/db';
import { archiveTargetProfile } from '@gitaudience/db/config/write';
import {
  buildPayloadSchema,
  CONFIG_DRAFT_BODY_MAX_BYTES,
  type Config,
  type ConfigDraft,
  configBounds,
  configDraftInputSchema,
  configDraftSavedViewSchema,
  configPublishViewSchema,
  configVersionViewSchema,
  type Fact,
  ONBOARDING_DONE,
  type StoredPayload,
  startingInstructions,
  type TargetProfileView,
  targetProfileViewSchema,
} from '@gitaudience/shared';
import { makeCompareRepo, makeEnrichment, makePayload, makePerson, makeProject } from '@test/factories/index.js';
import { logIn, startTestApi, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import {
  DEFAULT_TEST_PROJECT_SLUG,
  publishV1,
  readState,
  recomputeJobs,
  resetConfig,
  TEST_SUMMARY,
  testConfig,
  testDraftProfiles,
  worstCompactDraftInput,
} from '@test/support/config.js';
import { diff, snapshot } from '@test/support/db-diff.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../infra/db/unit-of-work.js';

/**
 * Fiche 16 (v17): per-project routes of the configuration and of the target
 * profiles (`/api/projects/:slug/config/*`), through the api, its session,
 * role, scope and limit guards, plus cross-project isolation.
 */

const SLUG = DEFAULT_TEST_PROJECT_SLUG;
const OTHER_SLUG = 'project-2';
const BASE_PATH = `/api/projects/${SLUG}`;
const OTHER_PATH = `/api/projects/${OTHER_SLUG}`;

let db: TestDatabase;
let superuser: pg.Pool;
let api: TestApi;
let owner: string;
let member: string;
let ownerId: number;
let projectId: number;
let otherProjectId: number;
const MEMBER_EMAIL = 'colleague@example.test';

const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  api = await startTestApi(db, { env: { LOG_LEVEL: 'silent' } });
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await superuser.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(api, MEMBER_EMAIL);
  const { rows } = await superuser.query<{ id: number }>('SELECT id FROM members WHERE email = $1', [TEST_ROOT_EMAIL]);
  ownerId = rows[0]?.id ?? 0;

  projectId = (
    await makeProject(writer(), {
      slug: SLUG,
      repoFullName: 'acme/project-1',
      repoGithubId: 600_001,
      onboardingStep: ONBOARDING_DONE,
    })
  ).id;
  otherProjectId = (
    await makeProject(writer(), {
      slug: OTHER_SLUG,
      repoFullName: 'beta/project-2',
      repoGithubId: 600_002,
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
  await resetConfig(superuser, ONBOARDING_DONE);
});

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

async function call(method: string, path: string, body?: unknown, cookie = owner): Promise<Answer> {
  const response = await api.request(method, path, { cookie, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : JSON.parse(text) };
}

interface Stored {
  config_version: number | null;
  config_draft: ConfigDraft | null;
  config_draft_revision: number;
  profiles_revision: number;
  highlighted_reports: string[] | null;
}

async function stored(pid = projectId): Promise<Stored> {
  const { rows } = await superuser.query<Stored>(
    `SELECT config_version, config_draft, config_draft_revision, profiles_revision, highlighted_reports
       FROM projects WHERE id = $1`,
    [pid],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no project ${pid}`);
  return row;
}

async function count(table: string, pid = projectId): Promise<number> {
  const { rows } = await superuser.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`,
    [pid],
  );
  return rows[0]?.n ?? 0;
}

/** Everything a refused write on a project must leave as it was. */
async function configRows(pid = projectId) {
  const [settings, versions, profiles, profileVersions] = await Promise.all([
    stored(pid),
    superuser.query('SELECT * FROM config_versions WHERE project_id = $1 ORDER BY version', [pid]),
    superuser.query('SELECT * FROM target_profiles WHERE project_id = $1 ORDER BY id', [pid]),
    superuser.query(
      `SELECT v.* FROM target_profile_versions v
         JOIN target_profiles p ON p.id = v.profile_id
        WHERE p.project_id = $1
        ORDER BY v.profile_id, v.version`,
      [pid],
    ),
  ]);
  return { settings, versions: versions.rows, profiles: profiles.rows, profileVersions: profileVersions.rows };
}

/** `PUT /api/projects/:slug/config/draft` after onboarding (no revision needed): its new revision. */
async function saveDraft(draft: ConfigDraft, slug = SLUG): Promise<number> {
  const answer = await call('PUT', `/api/projects/${slug}/config/draft`, draft);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return configDraftSavedViewSchema.parse(answer.body).draftRevision;
}

/** Writes `config` as the draft and publishes it: the answer of the publication. */
async function publish(config: Config, slug = SLUG): Promise<Answer> {
  const draftRevision = await saveDraft(config, slug);
  return call('POST', `/api/projects/${slug}/config/publish`, { draft_revision: draftRevision });
}

async function published(config: Config, slug = SLUG) {
  const answer = await publish(config, slug);
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  return configPublishViewSchema.parse(answer.body);
}

function factOf(config: Config, key: string): Fact {
  const fact = config.facts.find((item) => item.key === key);
  if (fact === undefined) throw new Error(`no fact ${key}`);
  return fact;
}

function withoutFact(config: Config, key: string): Config {
  return { ...config, facts: config.facts.filter((fact) => fact.key !== key) };
}

function withoutOption(config: Config, key: string, option: string): Config {
  return {
    ...config,
    facts: config.facts.map((fact) =>
      fact.key === key ? { ...fact, options: (fact.options ?? []).filter((item) => item.key !== option) } : fact,
    ),
  };
}

function profile(answer: Answer): TargetProfileView {
  expect([200, 201], JSON.stringify(answer.body)).toContain(answer.status);
  return targetProfileViewSchema.parse(answer.body);
}

async function profileIds(slug = SLUG): Promise<{ founders: number; agencies: number }> {
  const { profiles } = await readState(api, owner, slug);
  const founders = profiles.find((item) => item.displayOrder === 1)?.id;
  const agencies = profiles.find((item) => item.displayOrder === 2)?.id;
  if (founders === undefined || agencies === undefined) throw new Error('the profiles v1 are missing');
  return { founders, agencies };
}

describe('T16.7 rights: a member reads, only an owner writes (model §2.1)', () => {
  it('T16.7 a member reads the configuration, the draft, a version and the target profiles, and can write none of them (forbidden_role, nothing changes)', async () => {
    await publishV1(api, owner, superuser);
    await saveDraft({ ...testConfig(), instructions: 'Changed.' });
    const { founders } = await profileIds();

    const state = await readState(api, member);
    expect(state.published?.version).toBe(1);
    expect(state.draft?.instructions).toBe('Changed.');
    expect(state.profiles.map((item) => item.name)).toEqual(testDraftProfiles().map((item) => item.name));
    const version = await call('GET', `${BASE_PATH}/config/versions/1`, undefined, member);
    expect(version.status).toBe(200);
    expect(configVersionViewSchema.parse(version.body).config.project.summary).toBe(TEST_SUMMARY);

    const before = await configRows();
    const input = { name: 'Other', description: '', focus: [{ fact_key: 'roles' }] };
    const writes: [string, string, unknown][] = [
      ['PUT', `${BASE_PATH}/config/draft`, testConfig()],
      ['DELETE', `${BASE_PATH}/config/draft`, undefined],
      ['POST', `${BASE_PATH}/config/draft/import`, { draft_revision: state.draftRevision, data: testConfig() }],
      ['POST', `${BASE_PATH}/config/publish`, { draft_revision: state.draftRevision }],
      ['POST', `${BASE_PATH}/config/profiles`, input],
      ['PUT', `${BASE_PATH}/config/profiles/${founders}`, input],
      ['POST', `${BASE_PATH}/config/profiles/${founders}/archive`, undefined],
      ['POST', `${BASE_PATH}/config/profiles/${founders}/reactivate`, undefined],
    ];
    for (const [method, path, body] of writes) {
      const answer = await call(method, path, body, member);
      expect([method, path, answer.status, answer.body.code]).toEqual([method, path, 403, 'forbidden_role']);
    }
    expect(await configRows()).toEqual(before);
  });
});

describe('T16.9 publication and revision of the draft (fiche 16, #84, #123)', () => {
  it('T16.9 without a body or without draft_revision: validation; at the current revision without a draft: no_draft', async () => {
    await publishV1(api, owner, superuser);
    const { draftRevision } = await readState(api, owner);
    for (const body of [undefined, {}, { draft_revision: '1' }, { draft_revision: -1 }]) {
      const answer = await call('POST', `${BASE_PATH}/config/publish`, body);
      expect([answer.status, answer.body.code]).toEqual([400, 'validation']);
    }
    const answer = await call('POST', `${BASE_PATH}/config/publish`, { draft_revision: draftRevision });
    expect([answer.status, answer.body.code]).toEqual([409, 'no_draft']);
    expect(await count('config_versions')).toBe(1);
  });

  it('T16.9 a draft_revision that is no longer that of the draft (another owner wrote it meanwhile): draft_outdated, neither a version nor the draft changes', async () => {
    await publishV1(api, owner, superuser);
    const screen = await saveDraft({ ...testConfig(), instructions: 'Mine.' });
    await saveDraft({ ...testConfig(), instructions: 'The other owner.' });
    const before = await configRows();
    const answer = await call('POST', `${BASE_PATH}/config/publish`, { draft_revision: screen });
    expect([answer.status, answer.body.code]).toEqual([409, 'draft_outdated']);
    expect(await configRows()).toEqual(before);
    expect(before.settings.config_draft?.instructions).toBe('The other owner.');
  });

  it('T16.9 the revision goes up by 1 at each PUT, each import, each cancellation of an existing draft and each publication', async () => {
    await publishV1(api, owner, superuser);
    let revision = (await stored()).config_draft_revision;
    const step = async (expected: number) => {
      revision += expected;
      expect((await stored()).config_draft_revision).toBe(revision);
    };
    await saveDraft({ ...testConfig(), instructions: 'A' });
    await step(1);
    await saveDraft({ ...testConfig(), instructions: 'B' });
    await step(1);
    const imported = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: revision,
      data: { project: { summary: 'Other.' }, alternatives: [], facts: testConfig().facts },
    });
    expect(imported.status).toBe(200);
    expect(imported.body).toEqual({ draftRevision: revision + 1 });
    await step(1);
    expect((await call('DELETE', `${BASE_PATH}/config/draft`)).status).toBe(204);
    await step(1);
    expect((await call('DELETE', `${BASE_PATH}/config/draft`)).status).toBe(204);
    await step(0);
    await published({ ...testConfig(), instructions: 'C' });
    await step(2);
  });

  it('T16.9 a draft equal to the published version, alternatives in another order, is removed; the same with two facts swapped is kept', async () => {
    const v1: Config = {
      ...testConfig(),
      alternatives: ['Flowpine', 'Taskmeld'],
    };
    await publishV1(api, owner, superuser, { ...v1, draft_profiles: testDraftProfiles() });
    await saveDraft({ ...v1, alternatives: ['Taskmeld', 'Flowpine'] });
    expect((await stored()).config_draft).toBeNull();
    const [first, second, ...rest] = v1.facts;
    if (first === undefined || second === undefined) throw new Error('two facts expected');
    await saveDraft({ ...v1, facts: [second, first, ...rest] });
    expect((await stored()).config_draft?.facts.map((fact) => fact.key).slice(0, 2)).toEqual([second.key, first.key]);
  });

  it('T16.9 during the onboarding (onboarding_step < 9, including step 8), a PUT without draft_revision: validation; with a stale one: draft_outdated, the draft unchanged', async () => {
    for (const step of [3, 8]) {
      await resetConfig(superuser, step, projectId);
      const first = await call('PUT', `${BASE_PATH}/config/draft`, { ...testConfig(), draft_revision: 0 });
      expect(first.status).toBe(200);
      const before = await configRows();
      const without = await call('PUT', `${BASE_PATH}/config/draft`, { ...testConfig(), instructions: 'Other.' });
      expect([step, without.status, without.body.code, without.body.details]).toEqual([
        step,
        400,
        'validation',
        { check: 'draft_revision' },
      ]);
      const stale = await call('PUT', `${BASE_PATH}/config/draft`, {
        ...testConfig(),
        instructions: 'Other.',
        draft_revision: 0,
      });
      expect([step, stale.status, stale.body.code]).toEqual([step, 409, 'draft_outdated']);
      expect(await configRows()).toEqual(before);
    }
  });

  it('T16.9 after the onboarding (onboarding_step = 9), a PUT with the current draft_revision is written, with a stale one draft_outdated and nothing written, without one the last writer wins', async () => {
    await publishV1(api, owner, superuser);
    const read = (await stored()).config_draft_revision;
    const current = await call('PUT', `${BASE_PATH}/config/draft`, {
      ...testConfig(),
      instructions: 'Read.',
      draft_revision: read,
    });
    expect([current.status, current.body]).toEqual([200, { draftRevision: read + 1 }]);
    await saveDraft({ ...testConfig(), instructions: 'Another tab.' });
    const before = await configRows();
    const stale = await call('PUT', `${BASE_PATH}/config/draft`, {
      ...testConfig(),
      instructions: 'Stale drawer.',
      draft_revision: read + 1,
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'draft_outdated']);
    expect(await configRows()).toEqual(before);
    expect(before.settings.config_draft?.instructions).toBe('Another tab.');
    expect(await saveDraft({ ...testConfig(), instructions: 'Last writer.' })).toBe(read + 3);
    expect((await stored()).config_draft?.instructions).toBe('Last writer.');
  });

  it('T16.9 without a published version, POST /api/projects/:slug/config/publish: validation (onboarding_step), nothing written', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 9 WHERE id = $1', [projectId]);
    const draftRevision = await saveDraft(testConfig());
    const before = await configRows();
    const answer = await call('POST', `${BASE_PATH}/config/publish`, { draft_revision: draftRevision });
    expect([answer.status, answer.body.code, answer.body.details]).toEqual([
      400,
      'validation',
      { check: 'onboarding_step' },
    ]);
    expect(await configRows()).toEqual(before);
  });

  it('a publication answers the version, its date, the enrichments made before it, the profiles reduced and the pending parts applied (#146); a stored draft the schema of the publication refuses: validation', async () => {
    await publishV1(api, owner, superuser);
    const answer = await published({ ...testConfig(), instructions: 'v2' });
    expect(answer).toEqual({
      version: 2,
      publishedAt: api.clock.now().toISOString(),
      configPublished: true,
      enrichmentsBefore: 0,
      revisedProfiles: [],
      createdProfiles: [],
      archivedProfiles: [],
      reactivatedProfiles: [],
      compareRepos: { added: [], removed: [] },
      highlightedReports: false,
    });
    await saveDraft({ ...testConfig(), instructions: 'v3' });
    await superuser.query(
      `UPDATE projects SET config_draft = jsonb_set(config_draft, '{project,summary}', '""') WHERE id = $1`,
      [projectId],
    );
    const { draftRevision } = await readState(api, owner);
    const refused = await call('POST', `${BASE_PATH}/config/publish`, { draft_revision: draftRevision });
    expect([refused.status, refused.body.code]).toEqual([400, 'validation']);
    expect(await count('config_versions')).toBe(2);
  });

  it('GET /api/projects/:slug/config/versions/:version: a version, its date and its author; an unknown version: not_found', async () => {
    await publishV1(api, owner, superuser);
    const version = configVersionViewSchema.parse((await call('GET', `${BASE_PATH}/config/versions/1`)).body);
    expect(version.publishedBy).toEqual({ id: ownerId, email: TEST_ROOT_EMAIL });
    const missing = await call('GET', `${BASE_PATH}/config/versions/9`);
    expect([missing.status, missing.body.code]).toEqual([404, 'not_found']);
    expect((await call('GET', `${BASE_PATH}/config/versions/abc`)).status).toBe(400);
  });
});

describe('T16.14 type and scope of a fact already published (#106, per-project isolation)', () => {
  it('T16.14 a key of the published version with another type or scope: validation fact_type_changed on that project, while another project may use the same key with another type', async () => {
    await publishV1(api, owner, superuser);
    await saveDraft({ ...testConfig(), instructions: 'Kept.' });
    const before = await configRows();
    const config = testConfig();
    const changed: Config = {
      ...config,
      facts: config.facts.map((fact) => {
        if (fact.key === 'decision_maker') return { ...fact, type: 'text' };
        if (fact.key === 'industry') return { ...fact, scope: 'person' };
        return fact;
      }),
    };
    const answer = await call('PUT', `${BASE_PATH}/config/draft`, changed);
    expect([answer.status, answer.body.code, answer.body.details]).toEqual([
      400,
      'validation',
      { check: 'fact_type_changed', keys: ['decision_maker', 'industry'] },
    ]);
    expect(await configRows()).toEqual(before);

    // Another project can freely use `decision_maker` as `text` and `industry` as `person`.
    const otherAnswer = await call('PUT', `${OTHER_PATH}/config/draft`, changed);
    expect(otherAnswer.status).toBe(200);
  });

  it('T16.14 a key removed in v2 then taken again by the draft of v3 with another type: the same refusal; a new key of another type is accepted', async () => {
    await publishV1(api, owner, superuser);
    await published(withoutFact(testConfig(), 'expressed_need'));
    const back = { ...factOf(testConfig(), 'expressed_need'), type: 'text' as const };
    const others = withoutFact(testConfig(), 'expressed_need').facts;
    const answer = await call('PUT', `${BASE_PATH}/config/draft`, { ...testConfig(), facts: [...others, back] });
    expect([answer.status, answer.body.details]).toEqual([
      400,
      { check: 'fact_type_changed', keys: ['expressed_need'] },
    ]);
    const fresh = { ...back, key: 'stated_need', label: 'Stated need' };
    expect(
      (await call('PUT', `${BASE_PATH}/config/draft`, { ...testConfig(), facts: [...others, fresh] })).status,
    ).toBe(200);
  });

  it('T16.14 before the first publication, changing the type of a fact of the draft is accepted', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 4 WHERE id = $1', [projectId]);
    expect((await call('PUT', `${BASE_PATH}/config/draft`, { ...testConfig(), draft_revision: 0 })).status).toBe(200);
    const changed = testConfig();
    changed.facts = changed.facts.map((fact) => (fact.key === 'decision_maker' ? { ...fact, type: 'text' } : fact));
    expect((await call('PUT', `${BASE_PATH}/config/draft`, { ...changed, draft_revision: 1 })).status).toBe(200);
  });

  it('T16.14 GET /api/projects/:slug/config gives publishedFacts of the project, removed keys included, sorted by key, and [] without a published version', async () => {
    expect((await readState(api, owner)).publishedFacts).toEqual([]);
    await publishV1(api, owner, superuser);
    await published(withoutFact(testConfig(), 'expressed_need'));
    const facts = (await readState(api, owner)).publishedFacts;
    expect(facts.map((fact) => fact.key)).toEqual([...testConfig().facts.map((fact) => fact.key)].sort());
    expect(facts.find((fact) => fact.key === 'expressed_need')).toEqual({
      key: 'expressed_need',
      type: 'bool',
      scope: 'person',
    });
    expect((await readState(api, owner, OTHER_SLUG)).publishedFacts).toEqual([]);
  });
});

describe('T16.25 GET /api/projects/:slug/config gives the facts and options removed with their last published label (isolated per project)', () => {
  it('T16.25 [] and [] without a published version; after v1 to v4 the removed fact and options with the labels of the last version holding them, sorted and isolated per project', async () => {
    const before = await readState(api, owner);
    expect([before.removedFacts, before.removedOptions]).toEqual([[], []]);
    const a: Fact = {
      key: 'a',
      label: 'Taille',
      description: '',
      type: 'choice',
      scope: 'person',
      options: [
        { key: 's', label: 'S' },
        { key: 'm', label: 'M' },
        { key: 'l', label: 'L' },
      ],
    };
    const b: Fact = {
      key: 'b',
      label: 'Bees',
      description: '',
      type: 'multi',
      scope: 'person',
      options: [
        { key: 'x', label: 'X' },
        { key: 'y', label: 'Y' },
      ],
    };
    const base = testConfig();
    const v1: Config = { ...base, facts: [...base.facts, a, b] };
    await publishV1(api, owner, superuser, { ...v1, draft_profiles: testDraftProfiles() });
    await publishV1(api, owner, superuser, { ...base, draft_profiles: testDraftProfiles() }, true, OTHER_SLUG);
    expect((await readState(api, owner)).removedOptions).toEqual([]);

    const renamedA: Fact = {
      ...a,
      options: (a.options ?? []).map((o) => (o.key === 's' ? { ...o, label: 'Petite' } : o)),
    };
    await published({ ...base, facts: [...base.facts, renamedA, { ...b, label: 'Bees v2' }] });
    const withoutS: Fact = { ...a, options: (a.options ?? []).filter((o) => o.key !== 's') };
    await published({ ...base, facts: [...base.facts, withoutS] });
    await published({ ...base, instructions: 'Version 4.', facts: [...base.facts, withoutS] });

    const state = await readState(api, owner);
    expect(state.published?.version).toBe(4);
    expect(state.removedFacts).toEqual([{ key: 'b', label: 'Bees v2' }]);
    expect(state.removedOptions).toEqual([
      { factKey: 'a', key: 's', label: 'Petite' },
      { factKey: 'b', key: 'x', label: 'X' },
      { factKey: 'b', key: 'y', label: 'Y' },
    ]);
    const read = await readState(api, member);
    expect([read.removedFacts, read.removedOptions]).toEqual([state.removedFacts, state.removedOptions]);

    // Second project is completely unaffected.
    const otherState = await readState(api, owner, OTHER_SLUG);
    expect([otherState.removedFacts, otherState.removedOptions]).toEqual([[], []]);

    // `s` put back in v5 leaves removedOptions.
    await published({
      ...base,
      facts: [...base.facts, { ...a, options: [...(withoutS.options ?? []), { key: 's', label: 'Small' }] }],
    });
    expect((await readState(api, owner)).removedOptions).toEqual([
      { factKey: 'b', key: 'x', label: 'X' },
      { factKey: 'b', key: 'y', label: 'Y' },
    ]);
  });
});

describe('T16.16 a publication rewrites no data of a person (#106, #111)', () => {
  it('T16.16 after a version that removes an option and a fact, no row of person_fact_values, person_facts, person_profile_scores, people or enrichments changes; a payload follows the new version', async () => {
    await publishV1(api, owner, superuser);
    const { founders } = await profileIds();
    const worker: Executor = createDb(db.pool('worker'));
    const person = await makePerson(worker, { projectId });
    const payload: StoredPayload = makePayload({
      profile_scores: { [String(founders)]: { level: 'low' } },
    });
    await makeEnrichment(worker, {
      projectId,
      personId: person.id,
      configVersion: 1,
      profileVersions: { [founders]: 1 },
      payload,
    });
    const before = await snapshot(superuser);

    const v2 = withoutFact(withoutOption(testConfig(), 'roles', 'backend'), 'industry');
    expect((await published(v2)).enrichmentsBefore).toBe(1);
    const changes = diff(before, await snapshot(superuser));
    const touched = ['person_fact_values', 'person_facts', 'person_profile_scores', 'people', 'enrichments'];
    expect(changes.filter((change) => touched.includes(change.table))).toEqual([]);

    const profiles = [{ id: founders, focus: [{ fact_key: 'decision_maker' }] }];
    const schema = buildPayloadSchema(v2, profiles);
    expect(schema.safeParse(payload).success).toBe(false);
    const { industry: _industry, ...facts } = payload.facts;
    const next = { ...payload, facts: { ...facts, roles: { values: [{ key: 'cto', source: 's1' }] } } };
    expect(schema.safeParse(next).success).toBe(true);
  });

  it('T16.16 (#111) a publication that removes `industry` removes fact:industry from projects.highlighted_reports in its transaction without touching another project; nothing when refused; re-adding the fact does not bring it back', async () => {
    await publishV1(api, owner, superuser);
    await publishV1(api, owner, superuser, undefined, true, OTHER_SLUG);
    const reports = ['fact:roles', 'fact:industry', 'overlap'];
    expect((await call('PUT', `${BASE_PATH}/highlighted-reports`, { highlighted_reports: reports })).status).toBe(200);
    expect((await call('PUT', `${OTHER_PATH}/highlighted-reports`, { highlighted_reports: reports })).status).toBe(200);

    const refused = await publish(
      withoutFact(
        withoutOption(
          withoutOption(withoutFact(testConfig(), 'competitor_tool'), 'roles', 'agency'),
          'roles',
          'freelance',
        ),
        'industry',
      ),
    );
    expect([refused.status, refused.body.code]).toEqual([409, 'profile_without_facts']);
    expect((await stored()).highlighted_reports).toEqual(reports);

    await published(withoutFact(testConfig(), 'industry'));
    expect((await stored()).highlighted_reports).toEqual(['fact:roles', 'overlap']);
    expect((await stored(otherProjectId)).highlighted_reports).toEqual(reports);
    await published(testConfig());
    expect((await stored()).highlighted_reports).toEqual(['fact:roles', 'overlap']);
  });
});

describe('T16.1 an atomic publication', () => {
  it('T16.1 a failure in the middle leaves neither a version, nor a new version of a profile, nor a changed draft, nor a changed profiles_revision', async () => {
    await publishV1(api, owner, superuser);
    const draftRevision = await saveDraft(withoutOption(testConfig(), 'roles', 'founder'));
    await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
    const before = await configRows();
    await superuser.query(`
      CREATE FUNCTION test_fail_profile_version() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected failure'; END $$;
      CREATE TRIGGER test_fail_profile_version BEFORE INSERT ON target_profile_versions
        FOR EACH ROW EXECUTE FUNCTION test_fail_profile_version();`);
    try {
      const answer = await call('POST', `${BASE_PATH}/config/publish`, { draft_revision: draftRevision });
      expect(answer.status).toBe(500);
    } finally {
      await superuser.query(`DROP TRIGGER test_fail_profile_version ON target_profile_versions;
        DROP FUNCTION test_fail_profile_version();`);
    }
    expect(await configRows()).toEqual(before);
    expect(await recomputeJobs(superuser)).toBe(0);
  });
});

describe('T16.18 target profiles (#107, per-project cap and isolation)', () => {
  const input = (name: string, focus: { fact_key: string; option_key?: string }[] = [{ fact_key: 'roles' }]) => ({
    name,
    description: `The people ${name} aims at.`,
    focus,
  });

  async function versions(id: number) {
    const { rows } = await superuser.query<{ version: number; name: string; published_by: number; published_at: Date }>(
      'SELECT version, name, published_by, published_at FROM target_profile_versions WHERE profile_id = $1 ORDER BY version',
      [id],
    );
    return rows;
  }

  async function profileRow(id: number) {
    const { rows } = await superuser.query<{ current_version: number; current_name: string; archived_at: Date | null }>(
      'SELECT current_version, current_name, archived_at FROM target_profiles WHERE id = $1',
      [id],
    );
    return rows[0];
  }

  it('T16.18 a creation writes version 1 and current_name; an edit writes version 2; an edit without change writes nothing; each write raises profiles_revision', async () => {
    await publishV1(api, owner, superuser);
    let revision = (await stored()).profiles_revision;
    const created = profile(await call('POST', `${BASE_PATH}/config/profiles`, input('Data  teams')));
    expect([created.version, created.name, created.displayOrder, created.archivedAt]).toEqual([
      1,
      'Data  teams',
      3,
      null,
    ]);
    expect(await profileRow(created.id)).toEqual({ current_version: 1, current_name: 'Data teams', archived_at: null });
    revision += 1;
    expect((await stored()).profiles_revision).toBe(revision);

    api.clock.advance(60_000);
    const edited = profile(await call('PUT', `${BASE_PATH}/config/profiles/${created.id}`, input('Data teams')));
    expect(edited.version).toBe(2);
    expect(await versions(created.id)).toEqual([
      expect.objectContaining({ version: 1, name: 'Data  teams', published_by: ownerId }),
      { version: 2, name: 'Data teams', published_by: ownerId, published_at: api.clock.now() },
    ]);
    revision += 1;
    expect((await stored()).profiles_revision).toBe(revision);
    for (const change of [
      { ...input('Data teams'), description: 'Other.' },
      input('Data teams', [{ fact_key: 'roles', option_key: 'data' }]),
    ]) {
      expect(profile(await call('PUT', `${BASE_PATH}/config/profiles/${created.id}`, change)).version).toBe(
        edited.version + 1,
      );
      edited.version += 1;
      revision += 1;
      expect((await stored()).profiles_revision).toBe(revision);
    }
    const same = profile(
      await call(
        'PUT',
        `${BASE_PATH}/config/profiles/${created.id}`,
        input('Data teams', [{ fact_key: 'roles', option_key: 'data' }]),
      ),
    );
    expect(same.version).toBe(edited.version);
    expect((await stored()).profiles_revision).toBe(revision);
    expect(await versions(created.id)).toHaveLength(4);
  });

  it('T16.18 cap of 5 active profiles per project (a 2nd project can also hold 5 with the same names), cross-project profile id -> 404, focus and bounds validated', async () => {
    await publishV1(api, owner, superuser);
    await publishV1(api, owner, superuser, undefined, true, OTHER_SLUG);
    profile(await call('POST', `${BASE_PATH}/config/profiles`, input('Third')));
    profile(await call('POST', `${BASE_PATH}/config/profiles`, input('Fourth')));
    const before = await configRows();
    const options = factOf(testConfig(), 'industry').options ?? [];
    const refused = [
      input(' founders AND  ctos of small companies'),
      input('A', [{ fact_key: 'stage' }]),
      input('A', [{ fact_key: 'roles', option_key: 'astronaut' }]),
      input('A', [{ fact_key: 'decision_maker', option_key: 'yes' }]),
      input('A', [{ fact_key: 'roles' }, { fact_key: 'roles' }]),
      input('A', [{ fact_key: 'roles' }, { fact_key: 'roles', option_key: 'cto' }]),
      input(
        'A',
        options
          .slice(0, 20)
          .map((option): { fact_key: string; option_key?: string } => ({
            fact_key: 'industry',
            option_key: option.key,
          }))
          .concat({ fact_key: 'roles' }),
      ),
      { ...input('A'), description: 'd'.repeat(1001) },
    ];
    for (const body of refused) {
      const answer = await call('POST', `${BASE_PATH}/config/profiles`, body);
      expect([JSON.stringify(body).slice(0, 60), answer.status, answer.body.code]).toEqual([
        JSON.stringify(body).slice(0, 60),
        400,
        'validation',
      ]);
    }
    const fifth = profile(await call('POST', `${BASE_PATH}/config/profiles`, input('Fifth')));
    const sixth = await call('POST', `${BASE_PATH}/config/profiles`, input('Sixth'));
    expect([sixth.status, sixth.body.code]).toEqual([400, 'validation']);
    expect((await configRows()).profiles).toHaveLength(before.profiles.length + 1);

    // Project 2 has its own cap of 5 and its own name namespace; project 1's id is 404 on project 2.
    for (const name of ['Third', 'Fourth', 'Fifth']) {
      profile(await call('POST', `${OTHER_PATH}/config/profiles`, input(name)));
    }
    expect((await call('POST', `${OTHER_PATH}/config/profiles`, input('Sixth'))).status).toBe(400);
    expect((await call('PUT', `${OTHER_PATH}/config/profiles/${fifth.id}`, input('Stolen'))).status).toBe(404);
    expect((await call('POST', `${OTHER_PATH}/config/profiles/${fifth.id}/archive`)).status).toBe(404);
    expect((await call('POST', `${OTHER_PATH}/config/profiles/${fifth.id}/reactivate`)).status).toBe(404);
  });

  it('T16.18 an archived profile is no longer active, keeps its notes, is edited and reactivated; its name can be taken by a new profile, whose reactivation is then refused', async () => {
    await publishV1(api, owner, superuser);
    const { founders } = await profileIds();
    let revision = (await stored()).profiles_revision;
    const archived = profile(await call('POST', `${BASE_PATH}/config/profiles/${founders}/archive`));
    expect(archived.archivedAt).toBe(api.clock.now().toISOString());
    revision += 1;
    expect((await stored()).profiles_revision).toBe(revision);
    const again = profile(await call('POST', `${BASE_PATH}/config/profiles/${founders}/archive`));
    expect(again.archivedAt).toBe(archived.archivedAt);
    expect((await stored()).profiles_revision).toBe(revision);
    const { profiles } = await readState(api, owner);
    expect(profiles.map((item) => [item.id, item.archivedAt === null])).toEqual([
      [expect.any(Number), true],
      [founders, false],
    ]);

    const edited = profile(
      await call('PUT', `${BASE_PATH}/config/profiles/${founders}`, {
        ...input(archived.name),
        focus: [{ fact_key: 'decision_maker' }],
      }),
    );
    expect([edited.version, edited.archivedAt]).toEqual([2, archived.archivedAt]);
    revision += 1;
    expect((await stored()).profiles_revision).toBe(revision);

    const reactivated = profile(await call('POST', `${BASE_PATH}/config/profiles/${founders}/reactivate`));
    expect(reactivated.archivedAt).toBeNull();
    revision += 1;
    expect((await stored()).profiles_revision).toBe(revision);

    profile(await call('POST', `${BASE_PATH}/config/profiles/${founders}/archive`));
    profile(await call('POST', `${BASE_PATH}/config/profiles`, input(archived.name.toUpperCase())));
    const taken = await call('POST', `${BASE_PATH}/config/profiles/${founders}/reactivate`);
    expect([taken.status, taken.body.code]).toEqual([400, 'validation']);
    const missing = await call('POST', `${BASE_PATH}/config/profiles/9999/archive`);
    expect([missing.status, missing.body.code]).toEqual([404, 'not_found']);
    expect((await call('PUT', `${BASE_PATH}/config/profiles/9999`, input('Z'))).status).toBe(404);
  });

  it('without a published version, a creation is refused (validation)', async () => {
    const answer = await call('POST', `${BASE_PATH}/config/profiles`, input('Early'));
    expect([answer.status, answer.body.code]).toEqual([400, 'validation']);
    expect(await count('target_profiles')).toBe(0);
  });
});

describe('T16.19 removal of a fact or an option at the publication (#107)', () => {
  it('T16.19 a profile citing the removed fact and another fact is reduced; one citing a removed option loses it; one citing the whole fact does not change; an archived one is not revised', async () => {
    await publishV1(api, owner, superuser);
    const { founders, agencies } = await profileIds();
    const sizes = profile(
      await call('POST', `${BASE_PATH}/config/profiles`, {
        name: 'Sizes',
        description: '',
        focus: [{ fact_key: 'company_size' }, { fact_key: 'roles', option_key: 'data' }],
      }),
    );
    const archived = profile(
      await call('POST', `${BASE_PATH}/config/profiles`, {
        name: 'Old',
        description: '',
        focus: [{ fact_key: 'expressed_need' }, { fact_key: 'roles' }],
      }),
    );
    profile(await call('POST', `${BASE_PATH}/config/profiles/${archived.id}/archive`));
    await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);

    const v2 = withoutOption(
      withoutOption(withoutFact(testConfig(), 'expressed_need'), 'company_size', '11-50'),
      'roles',
      'agency',
    );
    const answer = await published(v2);
    expect(answer.revisedProfiles).toEqual([
      { id: founders, version: 2 },
      { id: agencies, version: 2 },
    ]);
    const { profiles } = await readState(api, owner);
    const byId = new Map(profiles.map((item) => [item.id, item]));
    expect(byId.get(founders)?.focus).toEqual([
      { fact_key: 'roles', option_key: 'founder' },
      { fact_key: 'roles', option_key: 'cto' },
      { fact_key: 'decision_maker' },
      { fact_key: 'company_size', option_key: '51-200' },
    ]);
    expect(byId.get(agencies)?.focus).toEqual([
      { fact_key: 'roles', option_key: 'freelance' },
      { fact_key: 'competitor_tool' },
    ]);
    expect(byId.get(sizes.id)?.version).toBe(1);
    expect(byId.get(archived.id)?.version).toBe(1);
    expect(await recomputeJobs(superuser)).toBe(1);

    const outdated = await call('POST', `${BASE_PATH}/config/profiles/${archived.id}/reactivate`);
    expect([outdated.status, outdated.body.code, outdated.body.details]).toEqual([
      409,
      'profile_focus_outdated',
      { missing: [{ fact_key: 'expressed_need' }] },
    ]);
    profile(
      await call('PUT', `${BASE_PATH}/config/profiles/${archived.id}`, {
        name: 'Old',
        description: '',
        focus: [{ fact_key: 'roles' }],
      }),
    );
    expect(profile(await call('POST', `${BASE_PATH}/config/profiles/${archived.id}/reactivate`)).archivedAt).toBeNull();
  });

  it('T16.19 an active profile that would lose its last reference: profile_without_facts with details.profiles, nothing published, no job', async () => {
    await publishV1(api, owner, superuser);
    const { agencies } = await profileIds();
    await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
    const v2 = withoutFact(
      withoutOption(withoutOption(testConfig(), 'roles', 'agency'), 'roles', 'freelance'),
      'competitor_tool',
    );
    const draftRevision = await saveDraft(v2);
    const before = await configRows();
    const answer = await call('POST', `${BASE_PATH}/config/publish`, { draft_revision: draftRevision });
    expect([answer.status, answer.body.code, answer.body.details]).toEqual([
      409,
      'profile_without_facts',
      { profiles: [{ id: agencies, name: 'Agencies and freelancers' }] },
    ]);
    expect(await configRows()).toEqual(before);
    expect(await recomputeJobs(superuser)).toBe(0);
  });

  it('T16.19 a publication that touches no profile sends no companies.recompute; one that reduces a profile sends it in its transaction', async () => {
    await publishV1(api, owner, superuser);
    await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
    await published({ ...testConfig(), instructions: 'Other.' });
    expect(await recomputeJobs(superuser)).toBe(0);
    await published(withoutOption(testConfig(), 'roles', 'founder'));
    expect(await recomputeJobs(superuser)).toBe(1);
  });
});

describe('T17.15 deposits of companies.recompute at a publication (part of fiche 16)', () => {
  it('T17.15 a publication of the configuration that reduces a focus sends it once, in its transaction; one without a profile touched does not', async () => {
    await publishV1(api, owner, superuser);
    await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
    await published({ ...testConfig(), instructions: 'No profile touched.' });
    expect(await recomputeJobs(superuser)).toBe(0);
    await published(withoutOption(withoutOption(testConfig(), 'roles', 'founder'), 'roles', 'agency'));
    expect(await recomputeJobs(superuser)).toBe(1);
  });
});

describe('T03.11 a publication of a target profile sends companies.recompute (fiche 03)', () => {
  it('T03.11 a new version, an archiving and a reactivation each send it in their transaction, and nothing when it rolls back', async () => {
    await publishV1(api, owner, superuser);
    const { founders } = await profileIds();
    const writes: [string, string, unknown][] = [
      [
        'PUT',
        `${BASE_PATH}/config/profiles/${founders}`,
        { name: 'Founders', description: '', focus: [{ fact_key: 'roles' }] },
      ],
      ['POST', `${BASE_PATH}/config/profiles/${founders}/archive`, undefined],
      ['POST', `${BASE_PATH}/config/profiles/${founders}/reactivate`, undefined],
    ];
    for (const [method, path, body] of writes) {
      await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
      expect((await call(method, path, body)).status).toBe(200);
      expect([path, await recomputeJobs(superuser)]).toEqual([path, 1]);
    }

    await superuser.query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);
    const uow = api.app.get(UnitOfWork);
    await expect(
      uow.run(async ({ tx, jobs }) => {
        await archiveTargetProfile(tx, jobs, projectId, founders, api.clock.now());
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await recomputeJobs(superuser)).toBe(0);
    expect((await readState(api, owner)).profiles.find((item) => item.id === founders)?.archivedAt).toBeNull();
  });
});

describe('T16.22 POST /api/projects/:slug/config/draft/import (#110, #123, #146)', () => {
  const data = (extra: Record<string, unknown> = {}) => ({
    project: { summary: 'Imported product.' },
    compare_repos: ['rival/ignored-one', 'rival/ignored-two'],
    alternatives: ['Flowpine'],
    facts: testConfig().facts.slice(0, 3),
    profiles: [{ name: 'Imported', description: '', focus: [{ fact_key: 'roles' }] }],
    ...extra,
  });

  it('T16.22 at the current revision the draft is replaced and the revision goes up by 1, nothing published; at another revision: draft_outdated, nothing written; before the first publication: validation (onboarding_step, #146)', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 4 WHERE id = $1', [projectId]);
    const early = await call('POST', `${BASE_PATH}/config/draft/import`, { draft_revision: 0, data: data() });
    expect([early.status, early.body.code, early.body.details]).toEqual([
      400,
      'validation',
      { check: 'onboarding_step' },
    ]);
    expect((await stored()).config_draft_revision).toBe(0);

    await publishV1(api, owner, superuser);
    const revision = (await stored()).config_draft_revision;
    const answer = await call('POST', `${BASE_PATH}/config/draft/import`, { draft_revision: revision, data: data() });
    expect([answer.status, answer.body]).toEqual([200, { draftRevision: revision + 1 }]);
    const draft = (await stored()).config_draft;
    expect(draft?.project.summary).toBe('Imported product.');
    expect(draft?.facts.map((fact) => fact.key)).toEqual(['roles', 'seniority', 'employment']);
    expect(draft?.instructions).toBe(testConfig().instructions);
    expect(await count('config_versions')).toBe(1);

    const before = await configRows();
    const stale = await call('POST', `${BASE_PATH}/config/draft/import`, { draft_revision: revision, data: data() });
    expect([stale.status, stale.body.code]).toEqual([409, 'draft_outdated']);
    expect(await configRows()).toEqual(before);
  });

  it('T16.22 a data refused: validation with details.issues by path; a body without draft_revision: validation', async () => {
    const answer = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: 0,
      data: data({
        facts: [{ key: 'size', label: 'Size', description: '', type: 'number', scope: 'company' }],
        profiles: [{ name: 'P', description: '', focus: [{ fact_key: 'has_budget' }] }],
      }),
    });
    expect([answer.status, answer.body.code]).toEqual([400, 'validation']);
    const details = answer.body.details as { issues: { path: string; message: string }[] };
    expect(details.issues.map((issue) => issue.path)).toEqual(['facts[0].type', 'profiles[0].focus']);
    expect(details.issues[1]?.message).toBe('"has_budget" is not the key of a fact of "facts"');
    expect((await call('POST', `${BASE_PATH}/config/draft/import`, { data: data() })).status).toBe(400);
    expect((await stored()).config_draft_revision).toBe(0);
  });

  it('T16.22 with a published version (Consignes after v1): project, alternatives and facts replaced, profiles and compare_repos kept as pending parts of the draft, applied at the publication (existing compare_repos unchanged, 0 lookup jobs at the import, #146); fact_type_changed checked', async () => {
    await publishV1(api, owner, superuser);
    const existingCompare = await makeCompareRepo(writer(), { projectId, fullName: 'kept/competitor' });
    await superuser.query('DELETE FROM pgboss.job');
    const before = await configRows();
    const { draftRevision } = await readState(api, owner);
    const answer = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: draftRevision,
      data: data(),
    });
    expect(answer.status).toBe(200);
    const after = await configRows();
    const draft = after.settings.config_draft;
    expect(draft?.project.summary).toBe('Imported product.');
    expect(draft?.alternatives).toEqual(['Flowpine']);
    expect(draft?.instructions).toBe(testConfig().instructions);
    expect(draft).not.toHaveProperty('draft_profiles');
    expect(draft).not.toHaveProperty('compare_repos');
    expect(draft).toMatchObject({
      pending_profiles: [{ name: 'Imported', description: '', focus: [{ fact_key: 'roles' }] }],
      pending_compare_repos: ['rival/ignored-one', 'rival/ignored-two'],
    });
    expect([after.versions, after.profiles, after.profileVersions, after.settings.config_version]).toEqual([
      before.versions,
      before.profiles,
      before.profileVersions,
      1,
    ]);

    // `compare_repos` untouched and zero `github.repo_lookup` jobs enqueued.
    const { rows: compareAfter } = await superuser.query<{ id: number; full_name: string }>(
      'SELECT id, full_name FROM compare_repos WHERE project_id = $1 ORDER BY id',
      [projectId],
    );
    expect(compareAfter).toEqual([{ id: existingCompare.id, full_name: 'kept/competitor' }]);
    const { rows: lookupJobs } = await superuser.query(`SELECT id FROM pgboss.job WHERE name = 'github.repo_lookup'`);
    expect(lookupJobs).toEqual([]);

    const roles = { ...factOf(testConfig(), 'roles'), type: 'list' as const, options: undefined };
    const { options: _options, ...list } = roles;
    const refused = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: after.settings.config_draft_revision,
      data: data({ facts: [list] }),
    });
    expect([refused.status, refused.body.details]).toEqual([400, { check: 'fact_type_changed', keys: ['roles'] }]);
  });
});

describe('review of step 3: bounds of the bodies and of the texts', () => {
  async function rawPut(text: string) {
    const response = await fetch(`${api.base}${BASE_PATH}/config/draft`, {
      method: 'PUT',
      headers: { Cookie: owner, Origin: 'http://localhost:3000', 'Content-Type': 'application/json' },
      body: text,
    });
    return response.status;
  }

  it('T16.9 PUT /api/projects/:slug/config/draft takes the worst normalized draft (labels trimmed) the schema accepts, in compact JSON, under its body limit (200)', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 4 WHERE id = $1', [projectId]);
    const worst = worstCompactDraftInput();
    expect(configDraftInputSchema.safeParse(worst).success).toBe(true);
    const text = JSON.stringify(worstCompactDraftInput(0));
    expect(new TextEncoder().encode(JSON.stringify(worst)).length).toBeLessThan(CONFIG_DRAFT_BODY_MAX_BYTES);
    expect(await rawPut(text)).toBe(200);
    expect((await stored()).config_draft_revision).toBe(1);
  });

  it('T16.9 PUT /api/projects/:slug/config/draft refuses a body above its limit (413), nothing written', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 4 WHERE id = $1', [projectId]);
    const text = JSON.stringify({ ...testConfig(), draft_revision: 0 });
    const over = `${text}${' '.repeat(CONFIG_DRAFT_BODY_MAX_BYTES + 1 - new TextEncoder().encode(text).length)}`;
    expect(new TextEncoder().encode(over).length).toBe(CONFIG_DRAFT_BODY_MAX_BYTES + 1);
    expect(await rawPut(over)).toBe(413);
    expect((await stored()).config_draft_revision).toBe(0);
  });

  it('T16.8 a draft or an import with U+0000 or lone surrogate in a text: validation (400), nothing written', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 4 WHERE id = $1', [projectId]);
    const before = await configRows();
    const draft = await call('PUT', `${BASE_PATH}/config/draft`, {
      ...testConfig(),
      instructions: 'a\u0000b',
      draft_revision: 0,
    });
    expect([draft.status, draft.body.code]).toEqual([400, 'validation']);
    const lone = await call('PUT', `${BASE_PATH}/config/draft`, {
      ...testConfig(),
      instructions: 'a\uD800b',
      draft_revision: 0,
    });
    expect([lone.status, lone.body.code]).toEqual([400, 'validation']);
    const facts = testConfig().facts.map((fact, k) => (k === 0 ? { ...fact, description: 'a\u0000b' } : fact));
    const imported = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: 0,
      data: { project: { summary: '' }, alternatives: [], facts },
    });
    expect([imported.status, imported.body.code]).toEqual([400, 'validation']);
    expect(await configRows()).toEqual(before);
  });

  it('T16.22 T16.9 an import whose data is 1,574 bytes above importBytesMax as received (compact JSON): validation, one error without a path, never 413 (body of 4 MiB on both import routes, #146)', async () => {
    await superuser.query('UPDATE projects SET onboarding_step = 4 WHERE id = $1', [projectId]);
    const target = configBounds.importBytesMax + 1574;
    const facts = Array.from({ length: 30 }, (_, k) => ({
      key: `fact_${k}`,
      label: `${' '.repeat(Math.floor(target / 31))}Fact ${k}`,
      description: '',
      type: 'bool',
      scope: 'person',
    }));
    const data = { project: { summary: '' }, alternatives: [], facts, profiles: [] };
    data.project.summary = ' '.repeat(target - new TextEncoder().encode(JSON.stringify(data)).length);
    expect(new TextEncoder().encode(JSON.stringify(data)).length).toBe(target);
    const message = `The JSON is larger than ${configBounds.importBytesMax / (1024 * 1024)} MB.`;
    const answer = await call('POST', `${BASE_PATH}/config/draft/import`, { draft_revision: 0, data });
    expect([answer.status, answer.body.code, answer.body.details]).toEqual([
      400,
      'validation',
      { issues: [{ path: '', message }] },
    ]);
    await superuser.query('UPDATE projects SET onboarding_step = 2 WHERE id = $1', [projectId]);
    const step2 = await call('POST', `${BASE_PATH}/onboarding/ai-import`, { ai_goals: ['customers'], data });
    expect([step2.status, step2.body.details]).toEqual([400, { issues: [{ path: '', message }] }]);
  });
});

describe('review of step 3: the sources of an import (fiche 16)', () => {
  const data = {
    project: { summary: 'Imported product.' },
    alternatives: [],
    facts: testConfig().facts.slice(0, 2),
  };

  async function importNow() {
    const { draftRevision } = await readState(api, owner);
    return call('POST', `${BASE_PATH}/config/draft/import`, { draft_revision: draftRevision, data });
  }

  it('T16.22 the instructions and sub-agents of a draft that the schema no longer accepts are kept', async () => {
    await publishV1(api, owner, superuser);
    await saveDraft({ ...testConfig(), instructions: 'Old draft.' });
    await superuser.query(
      `UPDATE projects SET config_draft = jsonb_set(config_draft, '{facts,0,description}', to_jsonb(repeat('d', 301))) WHERE id = $1`,
      [projectId],
    );
    const answer = await importNow();
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect((await stored()).config_draft?.instructions).toBe('Old draft.');
  });

  it('T16.22 T16.29 the sub-agents kept from a draft stored with a retired light model become the defaults of their roles (#142)', async () => {
    await publishV1(api, owner, superuser);
    await saveDraft({ ...testConfig(), instructions: 'Old draft.' });
    await superuser.query(
      `UPDATE projects SET config_draft = jsonb_set(config_draft, '{subagents}', $1::jsonb) WHERE id = $2`,
      [
        JSON.stringify({
          crawl: { model: 'haiku', effort: 'low' },
          decision: { model: 'sonnet', effort: 'medium' },
          parallel: 2,
          web_search: false,
        }),
        projectId,
      ],
    );
    const answer = await importNow();
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    const draft = (await stored()).config_draft;
    expect(draft?.instructions).toBe('Old draft.');
    expect(draft?.subagents).toEqual({
      crawl: { model: 'sonnet', effort: 'medium' },
      decision: { model: 'sonnet', effort: 'medium' },
      parallel: 2,
      web_search: false,
    });
  });

  it('T16.22 T16.29 an imported JSON that gives sub-agents (a light model) applies them, the light model brought back to the default of its role for the client of the project (#142, #146)', async () => {
    await publishV1(api, owner, superuser);
    const { draftRevision } = await readState(api, owner);
    const answer = await call('POST', `${BASE_PATH}/config/draft/import`, {
      draft_revision: draftRevision,
      data: { ...data, subagents: { crawl: { model: 'haiku' }, decision: { model: 'haiku' }, parallel: 4 } },
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect((await stored()).config_draft?.subagents).toEqual({
      crawl: { model: 'sonnet', effort: 'medium' },
      decision: { model: 'opus', effort: 'medium' },
      parallel: 4,
      web_search: false,
    });
  });

  it('T16.22 a published fact the schema no longer accepts, replaced by the import, does not make it fail', async () => {
    await publishV1(api, owner, superuser);
    await superuser.query(
      `UPDATE config_versions SET config = jsonb_set(config, '{facts,0,description}', to_jsonb(repeat('d', 301))) WHERE project_id = $1`,
      [projectId],
    );
    const answer = await importNow();
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
    expect((await stored()).config_draft?.instructions).toBe(testConfig().instructions);
  });

  it('T16.22 the draft that results from the import is validated: instructions kept that the schema refuses give validation, nothing written', async () => {
    await publishV1(api, owner, superuser);
    await saveDraft({ ...testConfig(), instructions: 'Old draft.' });
    await superuser.query(
      `UPDATE projects SET config_draft = jsonb_set(config_draft, '{instructions}', to_jsonb(repeat('i', 8001))) WHERE id = $1`,
      [projectId],
    );
    const before = await configRows();
    const answer = await importNow();
    expect([answer.status, answer.body.code]).toEqual([400, 'validation']);
    expect(await configRows()).toEqual(before);
  });

  it('T16.22 without a language of the member, the starting instructions of step 2 follow Accept-Language across all 6 supported locales, else en (the import of Consignes needs a published version, #146, #152)', async () => {
    const importWith = async (language: string | null) => {
      await resetConfig(superuser, 2, projectId);
      const response = await api.request('POST', `${BASE_PATH}/onboarding/ai-import`, {
        cookie: owner,
        body: { ai_goals: ['customers'], data },
        ...(language === null ? {} : { headers: { 'Accept-Language': language } }),
      });
      expect(response.status).toBe(200);
      return (await stored()).config_draft?.instructions ?? '';
    };
    await superuser.query('UPDATE members SET locale = NULL WHERE email = $1', [TEST_ROOT_EMAIL]);
    expect(await importWith('de-DE,de;q=0.9,fr-FR;q=0.8,en;q=0.7')).toBe(startingInstructions(['customers'], 'de'));
    expect(await importWith('fr-FR,en;q=0.7')).toBe(startingInstructions(['customers'], 'fr'));
    expect(await importWith('es-ES, it')).toBe(startingInstructions(['customers'], 'es'));
    expect(await importWith('pt-BR,pt;q=0.9,en;q=0.7')).toBe(startingInstructions(['customers'], 'pt-BR'));
    expect(await importWith('zh-Hans-CN,zh;q=0.9,en;q=0.7')).toBe(startingInstructions(['customers'], 'zh-CN'));
    expect(await importWith('ja, it')).toBe(startingInstructions(['customers'], 'en'));
    expect(await importWith(null)).toBe(startingInstructions(['customers'], 'en'));
    await superuser.query(`UPDATE members SET locale = 'en' WHERE email = $1`, [TEST_ROOT_EMAIL]);
    expect(await importWith('fr')).toBe(startingInstructions(['customers'], 'en'));
  });
});

describe('review of step 3: profiles_revision and the snapshot of GET /api/projects/:slug/config', () => {
  it('T16.18 a publication that touches no profile leaves profiles_revision; one that reduces a profile raises it by 1', async () => {
    await publishV1(api, owner, superuser);
    const before = (await stored()).profiles_revision;
    await published({ ...testConfig(), instructions: 'No profile touched.' });
    expect((await stored()).profiles_revision).toBe(before);
    await published(withoutOption(withoutOption(testConfig(), 'roles', 'founder'), 'roles', 'agency'));
    expect((await stored()).profiles_revision).toBe(before + 1);
  });

  it('GET /api/projects/:slug/config reads the profiles and profilesRevision in one snapshot, even when a write commits between its reads', async () => {
    await publishV1(api, owner, superuser);
    const { founders } = await profileIds();
    const revision = (await stored()).profiles_revision;
    const writerConn = await superuser.connect();
    try {
      await writerConn.query('BEGIN');
      await writerConn.query('LOCK TABLE target_profiles IN ACCESS EXCLUSIVE MODE');
      const reading = readState(api, member);
      await someoneWaitsOnALock();
      await writerConn.query('UPDATE target_profiles SET archived_at = now() WHERE id = $1', [founders]);
      await writerConn.query('UPDATE projects SET profiles_revision = profiles_revision + 1 WHERE id = $1', [
        projectId,
      ]);
      await writerConn.query('COMMIT');
      const state = await reading;
      const archived = state.profiles.find((item) => item.id === founders)?.archivedAt !== null;
      expect([state.profilesRevision, archived]).toEqual(archived ? [revision + 1, true] : [revision, false]);
    } finally {
      writerConn.release();
    }
  });
});

/** Waits until a backend of this database waits on a lock, without a fixed delay. */
async function someoneWaitsOnALock(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await superuser.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('no backend waits on a lock');
}
