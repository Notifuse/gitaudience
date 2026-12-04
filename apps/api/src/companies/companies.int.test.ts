import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import {
  type CompaniesSummaryView,
  type CompanyDetailView,
  type CompanyListView,
  type Config,
  companiesSummaryViewSchema,
  companyDetailViewSchema,
  companyListViewSchema,
  EMPLOYER_KEY_MAX,
  employerKey,
  type StoredFactValue,
  type StoredPayload,
} from '@gitaudience/shared';
import {
  ensureDefaultProjectId,
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubRepo,
  makePayload,
  makePerson,
  makePersonEmail,
  makeProject,
  makeStar,
  makeStarredRead,
  type PersonRow,
  removePersonEmail,
} from '@test/factories/index.js';
import { startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, TestClock } from '@test/support/api.js';
import { publishV1, putDraft, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * The routes of the screen Entreprises (fiche 17, v16): the list and its
 * filters `fact.<key>`, the summary and its cards « par {fait} », the panel
 * of a company, the best stargazer computed at read time (#95, #16 amended
 * by #107), and the rights (every member reads).
 */

const MEMBER_EMAIL = 'colleague@example.test';

/** « Trouver des clients » with a `company` fact of each type it lacks: `bool`, `text`, `multi` (#106). */
function screenConfig(): Config {
  const config = testConfig();
  return {
    ...config,
    facts: [
      ...config.facts,
      {
        key: 'self_hosted',
        label: 'Self-hosted',
        description: 'The company runs its own tools.',
        type: 'bool',
        scope: 'company',
      },
      {
        key: 'main_product',
        label: 'Main product',
        description: 'The product the company sells.',
        type: 'text',
        scope: 'company',
      },
      {
        key: 'stack',
        label: 'Stack',
        description: 'The languages of its engineering team.',
        type: 'multi',
        scope: 'company',
        options: [
          { key: 'go', label: 'Go' },
          { key: 'rust', label: 'Rust' },
          { key: 'python', label: 'Python' },
        ],
      },
    ],
  };
}

let t: EnrichmentTest;
let member: string;
let founders: number;
let agencies: number;

const superuser = () => t.db.pool('superuser');

beforeAll(async () => {
  t = await startEnrichmentTest();
  await superuser().query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(t.api, MEMBER_EMAIL);
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset({ publish: false });
  await superuser().query('TRUNCATE companies RESTART IDENTITY');
  await publishV1(t.api, t.owner, superuser(), { ...screenConfig(), draft_profiles: testDraftProfiles() });
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
  founders = rows[0]?.id ?? 0;
  agencies = rows[1]?.id ?? 0;
});

interface Answer {
  status: number;
  body: unknown;
}

async function get(path: string, cookie = t.owner): Promise<Answer> {
  const target = path.startsWith('/api/projects/') ? path : path.replace(/^\/api\//, `/api/projects/${t.slug}/`);
  const response = await t.api.request('GET', target, { cookie });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

async function list(query = '', cookie = t.owner): Promise<CompanyListView> {
  const answer = await get(`/api/companies${query}`, cookie);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return companyListViewSchema.parse(answer.body);
}

async function panel(key: string, query = ''): Promise<CompanyDetailView> {
  const answer = await get(`/api/companies/${encodeURIComponent(key)}${query}`);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return companyDetailViewSchema.parse(answer.body);
}

async function summary(cookie = t.owner): Promise<CompaniesSummaryView> {
  const answer = await get('/api/companies/summary', cookie);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return companiesSummaryViewSchema.parse(answer.body);
}

const recompute = async () => {
  const projectId = await ensureDefaultProjectId(t.writer);
  return t.writer.transaction((tx) => recomputeCompanies(tx, projectId, t.api.clock.now()));
};

type Level = 'high' | 'medium' | 'low' | 'unknown';

interface Employee {
  domain: string;
  facts?: Record<string, StoredFactValue>;
  founders?: Level;
  agencies?: Level;
  /** Scores of other profiles (version 1), by id. */
  others?: Record<number, Level>;
  /** `people.first_starred_at`. */
  starred?: string;
  login?: string;
  /** `people.name`. */
  name?: string;
  /** The name of the employer; by default the domain without its suffix, capitalised. */
  employerName?: string;
  countryCode?: string;
}

/** A person of the audience in `done`, employed by `domain`, with these company facts and scores (version 1). */
async function employee(values: Employee): Promise<PersonRow> {
  const person = await makePerson(t.writer, {
    ...(values.starred === undefined ? {} : { firstStarredAt: new Date(values.starred) }),
    ...(values.login === undefined ? {} : { login: values.login }),
    ...(values.name === undefined ? {} : { name: values.name }),
    ...(values.countryCode === undefined ? {} : { countryCode: values.countryCode }),
  });
  const scores: StoredPayload['profile_scores'] = {};
  const versions: Record<string, number> = {};
  if (values.founders !== undefined) {
    scores[founders] = { level: values.founders };
    versions[founders] = 1;
  }
  if (values.agencies !== undefined) {
    scores[agencies] = { level: values.agencies };
    versions[agencies] = 1;
  }
  for (const [id, level] of Object.entries(values.others ?? {})) {
    scores[id] = { level };
    versions[id] = 1;
  }
  const name = values.domain.split('.')[0] ?? values.domain;
  await makeEnrichment(t.writer, {
    personId: person.id,
    payload: makePayload({
      employer: {
        name: values.employerName ?? name.charAt(0).toUpperCase() + name.slice(1),
        domain: values.domain,
        source: 's1',
      },
      facts: values.facts ?? {},
      profile_scores: scores,
    }),
    profileVersions: versions,
  });
  return person;
}

/**
 * E14 (an owner relaunches the person): `done` → `pending`, its projections
 * kept. The route of fiche 20 comes with the v16 step 9: the event of the
 * table, as that route will apply it.
 */
async function relaunch(person: PersonRow): Promise<void> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  await t.writer.transaction((tx) =>
    applyPersonEvent(tx, new RecordingJobSink(), {
      projectId: person.projectId,
      personId: person.id,
      event: { type: 'relaunched', actor: rows[0]?.id ?? 0 },
      now: t.api.clock.now(),
    }),
  );
}

const choice = (value: string): StoredFactValue => ({ value, source: 's1' });
const yesNo = (value: boolean): StoredFactValue => ({ value, source: 's1' });
const multi = (...keys: string[]): StoredFactValue => ({ values: keys.map((key) => ({ key, source: 's1' })) });
const texts = (...values: string[]): StoredFactValue => ({ values: values.map((value) => ({ value, source: 's1' })) });

const keysOf = (view: CompanyListView) => view.items.map((item) => item.key);

describe('T17.14 the best stargazer (#95, #16 amended by #107)', () => {
  it('T17.14 the highest rank on an active profile; then the most profiles at that rank, then first_starred_at DESC, then person_id DESC', async () => {
    // acme: b has two profiles at the rank 3, a and c one.
    await employee({ domain: 'acme.example', founders: 'high', starred: '2026-06-01T00:00:00Z', login: 'a' });
    await employee({
      domain: 'acme.example',
      founders: 'high',
      agencies: 'high',
      starred: '2026-05-01T00:00:00Z',
      login: 'b',
    });
    await employee({ domain: 'acme.example', founders: 'high', starred: '2026-07-01T00:00:00Z', login: 'c' });
    // globex: same rank, one profile each: the most recent star.
    await employee({ domain: 'globex.example', founders: 'medium', starred: '2026-08-01T00:00:00Z', login: 'g1' });
    await employee({ domain: 'globex.example', agencies: 'medium', starred: '2026-09-01T00:00:00Z', login: 'g2' });
    await employee({ domain: 'globex.example', founders: 'low', starred: '2026-10-01T00:00:00Z', login: 'g3' });
    // initech: same star date: the latest person.
    await employee({ domain: 'initech.example', founders: 'low', starred: '2026-06-01T00:00:00Z', login: 'i1' });
    await employee({ domain: 'initech.example', founders: 'low', starred: '2026-06-01T00:00:00Z', login: 'i2' });
    await recompute();
    const best = Object.fromEntries((await list()).items.map((item) => [item.key, item.best]));
    expect(best['acme.example']).toMatchObject({
      login: 'b',
      // The first profile in display_order at the best rank.
      profile: { profileId: founders, name: 'Founders and CTOs of small companies', level: 'high' },
    });
    expect(best['globex.example']).toMatchObject({ login: 'g2', profile: { profileId: agencies, level: 'medium' } });
    expect(best['initech.example']).toMatchObject({ login: 'i2', profile: { profileId: founders, level: 'low' } });
  });

  it('T17.14 a person pending with an older better score is not chosen; a score to recompute or of an archived profile is ignored', async () => {
    const created = await t.api.request('POST', `/api/projects/${t.slug}/config/profiles`, {
      cookie: t.owner,
      body: { name: 'Third', description: 'A third profile.', focus: [{ fact_key: 'roles' }] },
    });
    expect(created.status).toBe(201);
    const third = ((await created.json()) as { id: number }).id;
    await employee({ domain: 'acme.example', founders: 'medium', starred: '2026-06-01T00:00:00Z', login: 'kept' });
    const pending = await employee({ domain: 'acme.example', founders: 'high', starred: '2026-07-01T00:00:00Z' });
    await relaunch(pending);
    await employee({ domain: 'globex.example', agencies: 'low', starred: '2026-06-01T00:00:00Z', login: 'low' });
    await employee({ domain: 'globex.example', founders: 'high', starred: '2026-07-01T00:00:00Z', login: 'outdated' });
    await employee({ domain: 'initech.example', agencies: 'low', starred: '2026-06-01T00:00:00Z', login: 'active' });
    await employee({
      domain: 'initech.example',
      others: { [third]: 'high' },
      starred: '2026-07-01T00:00:00Z',
      login: 'archived',
    });
    await recompute();
    const before = Object.fromEntries((await list()).items.map((item) => [item.key, item.best?.login]));
    expect(before).toEqual({ 'acme.example': 'kept', 'globex.example': 'outdated', 'initech.example': 'archived' });

    // A new version of founders: its scores are to recompute (globex); the third profile archived (initech).
    const edit = { name: 'Founders v2', description: 'Founders, again.', focus: [{ fact_key: 'roles' }] };
    const put = await t.api.request('PUT', `/api/projects/${t.slug}/config/profiles/${founders}`, {
      cookie: t.owner,
      body: edit,
    });
    expect(put.status).toBe(200);
    expect(
      (await t.api.request('POST', `/api/projects/${t.slug}/config/profiles/${third}/archive`, { cookie: t.owner }))
        .status,
    ).toBe(200);
    const after = Object.fromEntries((await list()).items.map((item) => [item.key, item.best]));
    expect(after['globex.example']).toMatchObject({ login: 'low', profile: { profileId: agencies, level: 'low' } });
    expect(after['initech.example']).toMatchObject({ login: 'active', profile: { profileId: agencies, level: 'low' } });
    // acme: no up-to-date score any more (founders v2): the most recent person in done, without level.
    expect(after['acme.example']).toMatchObject({ login: 'kept', profile: null });
  });

  it('T17.14 without an up-to-date score in the company, or without an active profile: the most recent person in done, without level', async () => {
    await employee({ domain: 'acme.example', starred: '2026-06-01T00:00:00Z', login: 'older' });
    await employee({ domain: 'acme.example', starred: '2026-07-01T00:00:00Z', login: 'newer' });
    await employee({ domain: 'globex.example', founders: 'high', starred: '2026-06-01T00:00:00Z', login: 'scored' });
    await employee({ domain: 'globex.example', starred: '2026-08-01T00:00:00Z', login: 'recent' });
    await recompute();
    const best = Object.fromEntries((await list()).items.map((item) => [item.key, item.best]));
    expect(best['acme.example']).toMatchObject({ login: 'newer', profile: null });
    expect(best['globex.example']).toMatchObject({ login: 'scored', profile: { level: 'high' } });
    // Without an active profile.
    await superuser().query('UPDATE target_profiles SET archived_at = now()');
    const fallback = Object.fromEntries((await list()).items.map((item) => [item.key, item.best]));
    expect(fallback['globex.example']).toMatchObject({ login: 'recent', profile: null });
  });

  it('T17.14 the repository filter changes the choice; the panel follows the same order, the people not done after', async () => {
    const catalog = await makeGithubRepo(t.writer, { fullName: 'other/alternative' });
    const compare = await makeCompareRepo(t.writer, {
      projectId: t.projectId,
      fullName: 'other/alternative',
      githubRepoId: catalog.id,
    });
    const catalog2 = await makeGithubRepo(t.writer, { fullName: 'other/second' });
    const compare2 = await makeCompareRepo(t.writer, {
      projectId: t.projectId,
      fullName: 'other/second',
      githubRepoId: catalog2.id,
    });
    const a = await employee({
      domain: 'acme.example',
      founders: 'medium',
      starred: '2026-06-01T00:00:00Z',
      login: 'a',
    });
    const b = await employee({ domain: 'acme.example', founders: 'high', starred: '2026-05-01T00:00:00Z', login: 'b' });
    const c = await employee({
      domain: 'acme.example',
      founders: 'medium',
      starred: '2026-07-01T00:00:00Z',
      login: 'c',
    });
    const waiting = await makePerson(t.writer, { login: 'waiting', firstStarredAt: new Date('2026-09-01T00:00:00Z') });
    await employee({ domain: 'acme.example', starred: '2026-08-01T00:00:00Z', login: 'unscored' });
    // `waiting` carries the key of Acme without being done (an enrichment then a relaunch).
    await makeEnrichment(t.writer, { personId: waiting.id, payload: makePayload() });
    await relaunch(waiting);
    for (const person of [a, c, waiting]) {
      await makeStar(t.writer, { projectId: person.projectId, personId: person.id });
      await makeStarredRead(t.writer, { personId: person.id, state: 'complete' });
      await makeAudienceStar(t.writer, { personId: person.id, repoId: catalog2.id });
    }
    await makeStarredRead(t.writer, { personId: b.id, state: 'complete' });
    await makeAudienceStar(t.writer, { personId: b.id, repoId: catalog.id });
    await recompute();

    expect((await list()).items[0]?.best?.login).toBe('b');
    const secondView = await list(`?repo=${compare2.id}`);
    expect(secondView.items.map((item) => [item.key, item.stargazers, item.best?.login])).toEqual([
      ['acme.example', 3, 'c'],
    ]);
    expect((await list(`?repo=${compare.id}`)).items.map((item) => [item.stargazers, item.best?.login])).toEqual([
      [1, 'b'],
    ]);

    const view = await panel('acme.example');
    expect(view.people.map((person) => [person.login, person.done, person.profile?.level ?? null])).toEqual([
      ['b', true, 'high'],
      ['c', true, 'medium'],
      ['a', true, 'medium'],
      ['unscored', true, null],
      ['waiting', false, null],
    ]);
    expect(view.people.find((person) => person.login === 'a')?.repos).toEqual([compare2.id]);
    expect(view.people.find((person) => person.login === 'b')?.repos).toEqual([compare.id]);
    expect(view.repos).toEqual([compare.id, compare2.id].sort((x, y) => x - y));
    // The panel of the audience of a repository: its people only.
    expect((await panel('acme.example', `?repo=${compare2.id}`)).people.map((person) => person.login)).toEqual([
      'c',
      'a',
      'waiting',
    ]);
  });
});

describe('T17.16 the routes of the screen Entreprises', () => {
  async function threeCompanies() {
    await employee({
      domain: 'acme.example',
      facts: {
        company_size: choice('11-50'),
        industry: choice('saas'),
        self_hosted: yesNo(true),
        main_product: { value: 'Rocket  Launcher', source: 's1' },
        stack: multi('go', 'rust'),
        competitor_tool: texts('Flowpine'),
      },
      founders: 'high',
    });
    await employee({
      domain: 'acme.example',
      facts: { stack: multi('go'), competitor_tool: texts('flowpine', 'Zapline') },
    });
    await employee({
      domain: 'globex.example',
      facts: {
        company_size: choice('51-200'),
        industry: choice('fintech'),
        self_hosted: yesNo(false),
        main_product: { value: 'Other', source: 's1' },
        stack: multi('python'),
        competitor_tool: { value: 'unknown' },
      },
    });
    await employee({ domain: 'initech.example', facts: { industry: choice('saas') } });
    await recompute();
  }

  it('T17.16 fact.<key> filters by the value kept (choice, bool, text) or among the values kept (multi, list); unknown by the absence of the fact', async () => {
    await threeCompanies();
    expect(keysOf(await list())).toEqual(['acme.example', 'globex.example', 'initech.example']);
    expect(keysOf(await list('?fact.company_size=11-50'))).toEqual(['acme.example']);
    expect(keysOf(await list('?fact.industry=saas'))).toEqual(['acme.example', 'initech.example']);
    expect(keysOf(await list('?fact.self_hosted=true'))).toEqual(['acme.example']);
    expect(keysOf(await list('?fact.self_hosted=false'))).toEqual(['globex.example']);
    // Compared by valueNorm: case and spaces ignored.
    expect(keysOf(await list(`?fact.main_product=${encodeURIComponent(' rocket launcher ')}`))).toEqual([
      'acme.example',
    ]);
    expect(keysOf(await list('?fact.stack=rust'))).toEqual(['acme.example']);
    expect(keysOf(await list('?fact.stack=go'))).toEqual(['acme.example']);
    expect(keysOf(await list('?fact.competitor_tool=ZAPLINE'))).toEqual(['acme.example']);
    expect(keysOf(await list('?fact.competitor_tool=unknown'))).toEqual(['globex.example', 'initech.example']);
    expect(keysOf(await list('?fact.company_size=unknown&fact.industry=saas'))).toEqual(['initech.example']);
    // Search in the name or the domain, case ignored; the least number of stargazers.
    expect(keysOf(await list('?q=GLOB'))).toEqual(['globex.example']);
    expect(keysOf(await list('?min=2'))).toEqual(['acme.example']);
  });

  it('T17.16 a person fact, a key or an option absent from the published configuration, a bad yes / no and the v15 parameters → validation', async () => {
    await threeCompanies();
    const refused: Array<[string, Record<string, unknown> | undefined]> = [
      ['?fact.roles=founder', { key: 'roles', check: 'fact_not_company' }],
      ['?fact.headcount=large', { key: 'headcount', check: 'fact_not_published' }],
      ['?fact.company_size=huge', { key: 'company_size', check: 'option_not_published' }],
      ['?fact.self_hosted=yes', { key: 'self_hosted', check: 'bool_invalid' }],
      ['?fact.main_product=%20%20', { key: 'main_product', check: 'value_empty' }],
      // U+0000 (PostgreSQL would refuse it, 22021): refused by the schema. A lone surrogate cannot come through a
      // query string (its UTF-8 is decoded as U+FFFD): the unit tests of companiesQuerySchema cover it.
      ['?fact.main_product=a%00b', undefined],
      ['?fact.competitor_tool=%00', undefined],
      ['?q=acme%00', undefined],
      ['?fact.Bad-Key=x', undefined],
      ['?size=11-50', undefined],
      ['?industry=saas', undefined],
      ['?field.stage=startup', undefined],
      ['?page=0', undefined],
      ['?page=10001', undefined],
      ['?min=3', undefined],
    ];
    for (const [query, details] of refused) {
      const answer = await get(`/api/companies${query}`);
      expect([query, answer.status, answer.body]).toEqual([
        query,
        400,
        expect.objectContaining({ code: 'validation', ...(details === undefined ? {} : { details }) }),
      ]);
    }
    expect((await get('/api/companies/summary?x=1')).status).toBe(400);
    expect((await get('/api/companies/acme.example?q=x')).status).toBe(400);
    expect((await get('/api/companies?repo=999')).body).toMatchObject({ code: 'not_found' });
    expect((await get('/api/companies/acme.example?repo=999')).body).toMatchObject({ code: 'not_found' });
    expect((await get('/api/companies/unknown.example')).body).toMatchObject({ code: 'not_found' });
  });

  it('T17.16 the panel: the facts of the published configuration only, with voters, known and the counts of multi and list; the scores of the active profiles only', async () => {
    await threeCompanies();
    const view = await panel('acme.example');
    expect(view).toMatchObject({ key: 'acme.example', name: 'Acme', stargazers: 2, enrichedCount: 2 });
    const facts = Object.fromEntries(view.facts.map((entry) => [entry.key, entry.value]));
    expect(Object.keys(facts)).toEqual([
      'company_size',
      'industry',
      'competitor_tool',
      'self_hosted',
      'main_product',
      'stack',
    ]);
    expect(facts.company_size).toEqual({
      type: 'choice',
      value: { key: '11-50', label: '11–50', removed: false },
      voters: 2,
      known: 1,
    });
    expect(facts.self_hosted).toEqual({ type: 'bool', value: true, voters: 2, known: 1 });
    expect(facts.main_product).toEqual({ type: 'text', value: 'Rocket Launcher', voters: 2, known: 1 });
    expect(facts.stack).toEqual({
      type: 'multi',
      values: [
        { value: { key: 'go', label: 'Go', removed: false }, count: 2 },
        { value: { key: 'rust', label: 'Rust', removed: false }, count: 1 },
      ],
      voters: 2,
      known: 2,
    });
    expect(facts.competitor_tool).toEqual({
      type: 'list',
      values: [
        // Two observations at the same date: the form first in binary order is shown.
        { value: 'Flowpine', count: 2 },
        { value: 'Zapline', count: 1 },
      ],
      voters: 2,
      known: 2,
    });
    expect(view.profileScores).toEqual([
      {
        profileId: founders,
        name: 'Founders and CTOs of small companies',
        bestLevel: 'high',
        highCount: 1,
        mediumCount: 0,
      },
    ]);

    // A version 2 without self_hosted and without the option rust: the fact is no longer shown, the option is « (retiré) »;
    // an archived profile is no longer shown.
    const v2 = screenConfig();
    v2.facts = v2.facts
      .filter((fact) => fact.key !== 'self_hosted')
      .map((fact) =>
        fact.key === 'stack'
          ? { ...fact, options: (fact.options ?? []).filter((option) => option.key !== 'rust') }
          : fact,
      );
    const draftRevision = await putDraft(t.api, t.owner, v2);
    const published = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: draftRevision },
    });
    expect(published.status).toBe(201);
    expect(
      (await t.api.request('POST', `/api/projects/${t.slug}/config/profiles/${founders}/archive`, { cookie: t.owner }))
        .status,
    ).toBe(200);
    const after = await panel('acme.example');
    expect(after.facts.map((entry) => entry.key)).not.toContain('self_hosted');
    expect(after.facts.find((entry) => entry.key === 'stack')?.value).toMatchObject({
      values: [{ value: { key: 'go', removed: false } }, { value: { key: 'rust', label: 'Rust', removed: true } }],
    });
    expect(after.profileScores).toEqual([]);
    // The list shows the same facts.
    const item = (await list()).items.find((entry) => entry.key === 'acme.example');
    expect(item?.facts.map((entry) => entry.key)).toEqual(after.facts.map((entry) => entry.key));
  });

  it('T17.16 the summary: companies, Σ person_count, the date, the filters, a card per choice fact with every bar sorted by count then key', async () => {
    await threeCompanies();
    const view = await summary();
    expect(view).toMatchObject({ companies: 3, people: 4, computedAt: t.api.clock.now().toISOString() });
    expect(view.cards.map((card) => card.key)).toEqual(['company_size', 'industry']);
    expect(view.cards.find((card) => card.key === 'industry')).toEqual({
      key: 'industry',
      label: 'Industry',
      known: 3,
      bars: [
        { value: { key: 'saas', label: 'SaaS', removed: false }, count: 2 },
        { value: { key: 'fintech', label: 'Fintech', removed: false }, count: 1 },
      ],
    });
    expect(
      view.cards.find((card) => card.key === 'company_size')?.bars.map((bar) => [bar.value.key, bar.count]),
    ).toEqual([
      ['11-50', 1],
      ['51-200', 1],
    ]);
    const filters = Object.fromEntries(view.filters.map((filter) => [filter.key, filter]));
    expect(view.filters.map((filter) => filter.key)).toEqual([
      'company_size',
      'industry',
      'competitor_tool',
      'self_hosted',
      'main_product',
      'stack',
    ]);
    expect(filters.self_hosted?.values).toEqual([]);
    expect(filters.stack?.values.map((value) => value.value)).toEqual(['go', 'rust', 'python']);
    // A raw form (the one the most companies keep), reusable as it is as a filter (precision 119).
    expect(filters.competitor_tool?.values).toEqual([
      { value: 'Flowpine', label: 'Flowpine' },
      { value: 'Zapline', label: 'Zapline' },
    ]);
    expect(filters.main_product?.values).toEqual([
      { value: 'Other', label: 'Other' },
      { value: 'Rocket Launcher', label: 'Rocket Launcher' },
    ]);
  });

  it('T17.16 each value proposed, taken as it is as the value of fact.<key>, is accepted and gives the companies of the suggestion', async () => {
    await threeCompanies();
    const view = await summary();
    const expected: Record<string, Record<string, string[]>> = {
      competitor_tool: { Flowpine: ['acme.example'], Zapline: ['acme.example'] },
      main_product: { Other: ['globex.example'], 'Rocket Launcher': ['acme.example'] },
    };
    for (const filter of view.filters.filter((item) => item.type === 'text' || item.type === 'list')) {
      for (const { value } of filter.values) {
        const found = keysOf(await list(`?${new URLSearchParams({ [`fact.${filter.key}`]: value })}`));
        expect([filter.key, value, found]).toEqual([filter.key, value, expected[filter.key]?.[value]]);
      }
    }
  });

  it('T17.16 a fact stored with another type than the published one reads unknown: no value in the list nor the panel, fact.<key>=unknown finds the company, out of the aggregates of the fact; the card of the published fact stays', async () => {
    await threeCompanies();
    await superuser().query(
      `UPDATE companies SET facts = facts || '{"industry": {"type": "bool", "value": "true", "voters": 1, "known": 1}, "main_product": {"type": "choice", "value": "other", "voters": 1, "known": 1}}'::jsonb
       WHERE key = 'globex.example'`,
    );
    const view = await summary();
    expect(view.cards.find((card) => card.key === 'industry')).toEqual({
      key: 'industry',
      label: 'Industry',
      known: 2,
      bars: [{ value: { key: 'saas', label: 'SaaS', removed: false }, count: 2 }],
    });
    const filters = Object.fromEntries(view.filters.map((filter) => [filter.key, filter]));
    expect(filters.main_product?.values).toEqual([{ value: 'Rocket Launcher', label: 'Rocket Launcher' }]);
    expect(keysOf(await list('?fact.industry=unknown'))).toContain('globex.example');
    expect(keysOf(await list('?fact.industry=fintech'))).toEqual([]);
    const globex = (await list('?q=globex')).items.find((item) => item.key === 'globex.example');
    expect(globex?.facts.find((fact) => fact.key === 'industry')?.value ?? null).toBeNull();
    const detail = await panel('globex.example');
    expect(JSON.stringify(detail)).not.toContain('"Fintech"');
  });

  /** A person of lenak.example whose address lena.k@acme.example is removed (E21), cited in its texts. */
  async function removedAddress(): Promise<void> {
    const person = await employee({
      domain: 'lenak.example',
      employerName: 'Lena.K@Acme.example Consulting',
      name: 'Lena (lena.k@acme.example, kept@acme.example)',
      facts: {
        main_product: { value: 'Mail LENA.K@acme.example', source: 's1' },
        competitor_tool: texts('Ask lena.k%40acme.example', 'Plain'),
      },
      founders: 'high',
    });
    const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
      TEST_ROOT_EMAIL,
    ]);
    await makePersonEmail(t.writer, { personId: person.id, emailNorm: 'lena.k@acme.example', fromGithub: true });
    await removePersonEmail(t.writer, {
      personId: person.id,
      emailNorm: 'lena.k@acme.example',
      actor: rows[0]?.id ?? 0,
    });
    await recompute();
  }

  it('T17.16 an address removed from a person (E21) appears in no route of the screen: names of the companies, of the people and of the profiles, text and list values; an address not removed stays', async () => {
    await removedAddress();
    // A name of a profile is a free text of the team: the same rule.
    await superuser().query(
      `UPDATE target_profile_versions SET name = 'Founders (ask lena.k@acme.example)' WHERE profile_id = $1`,
      [founders],
    );
    for (const path of ['/api/companies', '/api/companies/summary', '/api/companies/lenak.example']) {
      const answer = await get(path);
      expect(answer.status, path).toBe(200);
      const text = JSON.stringify(answer.body).toLowerCase();
      expect(text, path).not.toContain('lena.k@acme.example');
      expect(text, path).not.toContain('lena.k%40acme.example');
    }
    const item = (await list()).items.find((entry) => entry.key === 'lenak.example');
    expect(item?.name).toBe('[email removed] Consulting');
    expect(item?.best?.name).toBe('Lena ([email removed], kept@acme.example)');
    expect(item?.best?.profile?.name).toBe('Founders (ask [email removed])');
    const detail = await panel('lenak.example');
    expect(detail.name).toBe('[email removed] Consulting');
    expect(detail.people.map((entry) => entry.name)).toEqual(['Lena ([email removed], kept@acme.example)']);
    expect(detail.profileScores.map((entry) => entry.name)).toEqual(['Founders (ask [email removed])']);
    const facts = Object.fromEntries(detail.facts.map((entry) => [entry.key, entry.value]));
    expect(facts.main_product).toMatchObject({ type: 'text', value: 'Mail [email removed]' });
    expect(facts.competitor_tool).toMatchObject({
      type: 'list',
      values: [
        { value: 'Ask [email removed]', count: 1 },
        { value: 'Plain', count: 1 },
      ],
    });
  });

  it('T17.16 a value proposed by a filter that holds an address removed (E21) is not proposed; the others, taken as they are as fact.<key>, find the company', async () => {
    await removedAddress();
    const view = await summary();
    const filters = Object.fromEntries(view.filters.map((filter) => [filter.key, filter.values]));
    expect(filters.main_product).toEqual([]);
    expect(filters.competitor_tool).toEqual([{ value: 'Plain', label: 'Plain' }]);
    expect(JSON.stringify(view)).not.toContain('[email removed]');
    expect(keysOf(await list(`?${new URLSearchParams({ 'fact.competitor_tool': 'Plain' })}`))).toEqual([
      'lenak.example',
    ]);
  });

  it('T17.16 every member reads the three routes (read); pages of 50, beyond the last page an empty list with its total', async () => {
    await threeCompanies();
    expect((await list('', member)).total).toBe(3);
    expect((await summary(member)).companies).toBe(3);
    expect((await get('/api/companies/acme.example', member)).status).toBe(200);
    expect(await list('?page=2')).toEqual({ items: [], total: 3, page: 2, pageSize: 50, pages: 1 });
    expect((await t.api.request('GET', `/api/projects/${t.slug}/companies`)).status).toBe(401);
  });

  it('T17.16 the panel of the longest key employerKey can give (a name of 120 characters that grow under NFKC) answers', async () => {
    const name = '\uFDFA'.repeat(120);
    const person = await makePerson(t.writer);
    await makeEnrichment(t.writer, {
      personId: person.id,
      payload: makePayload({ employer: { name, domain: null, source: 's1' }, facts: {} }),
    });
    await recompute();
    const key = employerKey({ name, domain: null }) ?? '';
    expect(key.length).toBe(EMPLOYER_KEY_MAX);
    expect((await panel(key)).stargazers).toBe(1);
    // One character more is no key: refused.
    expect((await get(`/api/companies/${encodeURIComponent(`${key}x`)}`)).status).toBe(400);
  });

  it('lists distinct ISO country codes per company ordered by frequency then code, and exposes them in the detail panel', async () => {
    await employee({ domain: 'acme.example', countryCode: 'FR' });
    await employee({ domain: 'acme.example', countryCode: 'FR' });
    await employee({ domain: 'acme.example', countryCode: 'US' });
    await employee({ domain: 'acme.example', countryCode: 'DE' });
    await employee({ domain: 'acme.example' });
    await employee({ domain: 'solo.example' });
    await recompute();

    const rows = await list();
    const byKey = Object.fromEntries(rows.items.map((item) => [item.key, item.countries]));
    expect(byKey).toEqual({
      'acme.example': ['FR', 'DE', 'US'],
      'solo.example': [],
    });
    expect((await panel('acme.example')).countries).toEqual(['FR', 'DE', 'US']);
    expect((await panel('solo.example')).countries).toEqual([]);
  });
});

describe('T17.18 Companies routes blocked when project exceeds free-tier limit', () => {
  it('T17.18 GET /companies, /companies/summary and /companies/:key return 403 project_limit_exceeded when blockedByLimit=true', async () => {
    const db = await createTestDatabase();
    const clock = new TestClock(TEST_NOW);
    const fakeCheck = await startFakeCheck({ now: () => clock.now() });
    const api = await startTestApi(db, { clock, checkEndpoint: fakeCheck.endpoint, env: { LOG_LEVEL: 'error' } });
    try {
      const ownerCookie = await logIn(api, TEST_ROOT_EMAIL);
      const sql = db.pool('superuser');
      await sql.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
      const { createDb } = await import('@gitaudience/db');
      fakeCheck.setRepo('acme/blocked-co', { repoId: 88_201, ownerId: 88_002, stargazerCount: 505, status: 'free' });
      const project = await makeProject(createDb(db.pool('worker')), {
        slug: 'blocked-co',
        repoFullName: 'acme/blocked-co',
        repoGithubId: 88_201,
        repoOwnerGithubId: 88_002,
        onboardingStep: 9,
        mcpServerName: 'gitaudience-blocked-co',
      });
      await publishV1(api, ownerCookie, sql, undefined, true, 'blocked-co');
      await sql.query(
        `WITH nums AS (SELECT generate_series(1, 505) AS i),
         ins AS (
           INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
           SELECT $1, 30000 + i, 'c_' || i, true, $2::timestamptz, $2::timestamptz, 'done', NULL, true
           FROM nums RETURNING id, first_starred_at
         )
         INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
         SELECT id, $1, true, false, false, first_starred_at, 'done', $2::timestamptz FROM ins`,
        [project.id, clock.now().toISOString()],
      );
      for (const path of [
        '/api/projects/blocked-co/companies',
        '/api/projects/blocked-co/companies/summary',
        '/api/projects/blocked-co/companies/acme.example',
      ]) {
        const res = await api.request('GET', path, { cookie: ownerCookie });
        expect(res.status, path).toBe(403);
        expect(((await res.json()) as { code: string }).code, path).toBe('project_limit_exceeded');
      }
    } finally {
      await api.close();
      await fakeCheck.close();
      await db.drop();
    }
  });
});
