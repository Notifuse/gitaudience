import { Writable } from 'node:stream';
import { writeLastCompareStarredAt } from '@gitaudience/db/lifecycle/write';
import { countPeople, countPeopleMany } from '@gitaudience/db/people/read';
import {
  type Config,
  type ConfigDraft,
  exportQuerySchema,
  type Fact,
  labelListViewSchema,
  type PeopleWhere,
  type PersonListItem,
  type PersonListView,
  personListViewSchema,
  type SavedFilterListView,
  type StoredFactValue,
  type StoredPayload,
  savedFilterListViewSchema,
  savedFilterViewSchema,
  searchPeopleOutputSchema,
} from '@gitaudience/shared';
import {
  ensureDefaultProjectId,
  excludePerson,
  makeAudienceStar,
  makeCompareRepo,
  makeEnrichment,
  makeGithubRepo,
  makePayload,
  makePerson,
  makePersonEmail,
  makeStar,
  makeStarredRead,
  makeTargetProfileVersion,
  type PersonRow,
  removePersonEmail,
  setOverride,
} from '@test/factories/index.js';
import { logIn, TEST_ROOT_EMAIL } from '@test/support/api.js';
import { publishV1, putDraft, testConfig, testDraftProfiles } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ExportService } from '../export/export.service.js';

/**
 * The list of the stargazers (fiche 19, model §6 bis, v16 #106, #107,
 * #109): each filter alone and combined, the search (by email on the rows
 * not removed only, by words and trigrams), the emails, the pages, the
 * two sorts, the saved filters and their problems, the rights.
 */

const MEMBER_EMAIL = 'colleague@example.test';
const DAY = 24 * 60 * 60 * 1000;

let t: EnrichmentTest;
let member: string;
let owner: number;

const superuser = () => t.db.pool('superuser');
const now = () => t.api.clock.now();

beforeAll(async () => {
  t = await startEnrichmentTest();
  await superuser().query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(t.api, MEMBER_EMAIL);
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  owner = rows[0]?.id ?? 0;
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset({ publish: false });
  await superuser().query('TRUNCATE saved_filters, companies, labels RESTART IDENTITY');
  await superuser().query(`DELETE FROM pgboss.job WHERE name = 'people.bulk'`);
});

/** « Trouver des clients » with a `list` and a `text` fact of the person (#106). */
function listConfig(): Config {
  const config = testConfig();
  const extra: Fact[] = [
    {
      key: 'languages',
      label: 'Languages',
      description: 'The languages the person writes.',
      type: 'list',
      scope: 'person',
    },
    {
      key: 'headline',
      label: 'Headline',
      description: 'What the person says of itself.',
      type: 'text',
      scope: 'person',
    },
  ];
  return { ...config, facts: [...config.facts, ...extra] };
}

async function publish(draft: ConfigDraft = { ...listConfig(), draft_profiles: testDraftProfiles() }): Promise<void> {
  await publishV1(t.api, t.owner, superuser(), draft);
}

const P = '/api/projects/project-1';

/** A new published version (`POST /api/projects/:slug/config/publish`). */
async function publishNext(config: Config): Promise<void> {
  const draftRevision = await putDraft(t.api, t.owner, { ...config, draft_profiles: [] });
  const response = await t.api.request('POST', `${P}/config/publish`, {
    cookie: t.owner,
    body: { draft_revision: draftRevision },
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

async function profileIds(): Promise<number[]> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
  return rows.map((row) => row.id);
}

type Level = 'high' | 'medium' | 'low' | 'unknown';

interface Spec {
  login?: string;
  name?: string;
  starred?: Date;
  country?: string;
  email?: string;
  suspect?: boolean;
  /** Enriched (`done`) with these facts; never enriched without `facts`. */
  facts?: Record<string, StoredFactValue>;
  employer?: StoredPayload['employer'];
  scores?: Record<number, Level>;
  versions?: Record<number, number>;
  /** When the enrichment is saved (its `scored_at`). */
  savedAt?: Date;
}

async function person(spec: Spec = {}): Promise<PersonRow> {
  const made = await makePerson(
    t.writer,
    {
      ...(spec.login === undefined ? {} : { login: spec.login }),
      ...(spec.name === undefined ? {} : { name: spec.name }),
      ...(spec.starred === undefined ? {} : { firstStarredAt: spec.starred }),
      ...(spec.country === undefined ? {} : { countryCode: spec.country }),
      ...(spec.email === undefined ? {} : { email: spec.email }),
      ...(spec.suspect === undefined ? {} : { suspectAuto: spec.suspect }),
    },
    { now: now() },
  );
  if (spec.facts !== undefined || spec.scores !== undefined) {
    const scores: StoredPayload['profile_scores'] = {};
    for (const [id, level] of Object.entries(spec.scores ?? {})) scores[id] = { level };
    await makeEnrichment(
      t.writer,
      {
        personId: made.id,
        payload: makePayload({
          ...(spec.employer === undefined ? {} : { employer: spec.employer }),
          facts: spec.facts ?? {},
          profile_scores: scores,
        }),
        profileVersions: Object.fromEntries(
          Object.entries(spec.versions ?? {}).map(([id, version]) => [String(id), version]),
        ),
      },
      { now: spec.savedAt ?? now() },
    );
  }
  return made;
}

const choice = (value: string): StoredFactValue => ({ value, source: 's1' });
const yesNo = (value: boolean): StoredFactValue => ({ value, source: 's1' });
const unknown: StoredFactValue = { value: 'unknown' };
const multi = (...keys: string[]): StoredFactValue => ({ values: keys.map((key) => ({ key, source: 's1' })) });
const texts = (...values: string[]): StoredFactValue => ({ values: values.map((value) => ({ value, source: 's1' })) });

interface Query {
  filter?: unknown;
  q?: string;
  sort?: string;
  page?: string;
}

function path(base: string, query: Query): string {
  const params = new URLSearchParams();
  if (query.filter !== undefined) params.set('filter', JSON.stringify(query.filter));
  if (query.q !== undefined) params.set('q', query.q);
  if (query.sort !== undefined) params.set('sort', query.sort);
  if (query.page !== undefined) params.set('page', query.page);
  const text = params.toString();
  return text === '' ? base : `${base}?${text}`;
}

async function answer(method: string, url: string, cookie = t.owner, body?: unknown) {
  const target = url.startsWith('/api/projects/') ? url : url.replace(/^\/api\//, `${P}/`);
  const response = await t.api.request(method, target, { cookie, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown), text };
}

async function list(query: Query = {}, cookie = t.owner): Promise<PersonListView> {
  const got = await answer('GET', path('/api/people', query), cookie);
  expect(got.status, got.text).toBe(200);
  return personListViewSchema.parse(got.body);
}

async function refused(query: Query): Promise<string> {
  const got = await answer('GET', path('/api/people', query));
  expect(got.status, got.text).toBe(400);
  return z.object({ code: z.string() }).parse(got.body).code;
}

const logins = (view: PersonListView) => view.items.map((item) => item.login).sort();
const filtered = async (filter: unknown, q?: string) =>
  logins(await list({ filter, ...(q === undefined ? {} : { q }) }));

async function label(people: readonly PersonRow[], text: string): Promise<void> {
  const got = await answer('POST', '/api/people/bulk/label', t.owner, {
    target: { person_ids: people.map((item) => item.id) },
    label: text,
  });
  expect(got.status, got.text).toBe(200);
}

/** Every page of a query, in order (the last one incomplete), and the total. */
async function allPages(query: Query): Promise<{ ids: number[]; total: number }> {
  const first = await list({ ...query, page: '1' });
  const ids = first.items.map((item) => item.personId);
  for (let page = 2; page <= first.pages; page += 1) {
    ids.push(...(await list({ ...query, page: String(page) })).items.map((item) => item.personId));
  }
  return { ids, total: first.total };
}

// ---------------------------------------------------------------------------
// T19.1 the filters
// ---------------------------------------------------------------------------

describe('T19.1 the filters of the list, alone and combined (v16)', () => {
  /** The people of the filters, built once per test. */
  async function world() {
    await publish();
    const [founders, agencies] = await profileIds();
    if (founders === undefined || agencies === undefined) throw new Error('two profiles');
    const acme = { name: 'Acme', domain: 'acme.example', source: 's1' } as const;
    const globex = { name: 'Globex', domain: 'globex.example', source: 's1' } as const;
    const at = (days: number) => new Date(now().getTime() - days * DAY);
    const a = await person({
      login: 'ada',
      country: 'FR',
      starred: at(10),
      employer: acme,
      facts: {
        roles: multi('backend', 'student'),
        seniority: choice('senior'),
        decision_maker: yesNo(true),
        expressed_need: unknown,
        languages: texts('French', 'English'),
        company_size: choice('51-200'),
        industry: choice('saas'),
      },
      scores: { [founders]: 'high' },
      versions: { [founders]: 1 },
    });
    const b = await person({
      login: 'bob',
      country: 'DE',
      starred: at(20),
      employer: globex,
      facts: {
        roles: multi('cto'),
        seniority: choice('lead'),
        decision_maker: yesNo(false),
        company_size: choice('11-50'),
      },
      scores: { [founders]: 'medium', [agencies]: 'low' },
      versions: { [founders]: 1, [agencies]: 1 },
    });
    const c = await person({
      login: 'cyd',
      starred: at(30),
      facts: { seniority: choice('junior'), decision_maker: unknown, languages: texts('Spanish') },
    });
    // Never enriched.
    const d = await person({ login: 'dan', starred: at(40) });
    // Never enriched, a correction of an owner on decision_maker (E15).
    const e = await person({ login: 'eve', starred: at(50) });
    await setOverride(
      t.writer,
      { personId: e.id, field: 'facts.decision_maker', entry: { value: true }, actor: owner },
      { now: now() },
    );
    // Suspect: out of the default audience.
    const f = await person({ login: 'fay', suspect: true, starred: at(60), facts: { seniority: choice('senior') } });
    // A company value of an earlier employer without a decision (company_facts_pending), then one with `clear`.
    const g = await person({ login: 'gus', starred: at(70), employer: acme, facts: { company_size: choice('1') } });
    await setOverride(
      t.writer,
      {
        personId: g.id,
        field: 'employer',
        entry: { value: { name: 'Globex', domain: 'globex.example' } },
        actor: owner,
      },
      { now: now() },
    );
    const h = await person({ login: 'hal', starred: at(80), employer: acme, facts: { company_size: choice('1') } });
    await setOverride(
      t.writer,
      {
        personId: h.id,
        field: 'employer',
        entry: { value: { name: 'Globex', domain: 'globex.example' } },
        actor: owner,
      },
      { now: now() },
    );
    await setOverride(
      t.writer,
      {
        personId: h.id,
        field: 'company_facts',
        entry: [
          {
            decision: 'clear',
            from_employer_key: 'acme.example',
            from_employers: [{ name: 'Acme', domain: 'acme.example' }],
            to_employer_key: 'globex.example',
            to_employer: { name: 'Globex', domain: 'globex.example' },
            by: owner,
            at: now().toISOString(),
          },
        ],
        actor: owner,
      },
      { now: now() },
    );

    // Comparison repositories of the project: C1 (a and b starred it, b's list still pending) and C2 (a and c starred it >30d ago).
    const github1 = await makeGithubRepo(t.writer, { fullName: 'rival/tool' });
    const github2 = await makeGithubRepo(t.writer, { fullName: 'rival/other' });
    const c1 = await makeCompareRepo(t.writer, {
      projectId: a.projectId,
      fullName: 'rival/tool',
      githubRepoId: github1.id,
    });
    const c2 = await makeCompareRepo(t.writer, {
      projectId: a.projectId,
      fullName: 'rival/other',
      githubRepoId: github2.id,
    });
    for (const starred of [a, b, c]) await makeStar(t.writer, { projectId: starred.projectId, personId: starred.id });
    await makeStarredRead(t.writer, { personId: a.id, state: 'complete' });
    await makeStarredRead(t.writer, { personId: b.id, state: 'pending' });
    await makeStarredRead(t.writer, { personId: c.id, state: 'complete' });
    // Exactly 30 days before now: still recent (model §4.6, inclusive).
    await makeAudienceStar(t.writer, { personId: a.id, repoId: github1.id, starredAt: at(30) });
    await makeAudienceStar(t.writer, { personId: b.id, repoId: github1.id, starredAt: at(1) });
    await makeAudienceStar(t.writer, { personId: a.id, repoId: github2.id, starredAt: at(35) });
    await makeAudienceStar(t.writer, { personId: c.id, repoId: github2.id, starredAt: at(35) });
    // i: a star on C1 31 days ago, its list read.
    const i = await person({ login: 'ivy', starred: at(90) });
    await makeStarredRead(t.writer, { personId: i.id, state: 'complete' });
    await makeAudienceStar(t.writer, { personId: i.id, repoId: github1.id, starredAt: new Date(at(30).getTime() - 1) });
    await t.writer.transaction((tx) => writeLastCompareStarredAt(tx, a.projectId, [a.id, b.id, c.id, i.id]));
    await label([a, b], 'vip');
    await label([c], 'later');
    return { founders, agencies, a, b, c, d, e, f, g, h, i, c1, c2 };
  }

  it('T19.1 repos, labels, countries, states, recent_alternative_star (bounds: exactly 30 days, null), suspects', async () => {
    const w = await world();
    expect(await filtered({})).toEqual(['ada', 'bob', 'cyd', 'dan', 'eve', 'gus', 'hal', 'ivy']);
    expect(await filtered({ suspects: 'only' })).toEqual(['fay']);
    // A star on a comparison repository counts only when the list is read (#96 (8)).
    expect(await filtered({ repos: { mode: 'any', ids: [w.c1.id, w.c2.id] } })).toEqual(['ada', 'cyd', 'ivy']);
    expect(await filtered({ repos: { mode: 'any', ids: [w.c1.id] } })).toEqual(['ada', 'ivy']);
    expect(await filtered({ repos: { mode: 'all', ids: [w.c1.id, w.c2.id] } })).toEqual(['ada']);
    expect(await filtered({ repos: { mode: 'none', ids: [w.c1.id] } })).toEqual(['cyd']);
    expect(await filtered({ repos: { mode: 'none', ids: [w.c2.id] } })).toEqual(['ivy']);
    expect(await filtered({ repos: { mode: 'exact', ids: [w.c2.id] } })).toEqual(['cyd']);
    expect(await filtered({ labels: ['vip'] })).toEqual(['ada', 'bob']);
    expect(await filtered({ labels: ['vip', 'later'] })).toEqual(['ada', 'bob', 'cyd']);
    expect(await filtered({ countries: ['FR'] })).toEqual(['ada']);
    expect(await filtered({ countries: ['DE', 'unknown'] })).toEqual(['bob', 'cyd', 'dan', 'eve', 'gus', 'hal', 'ivy']);
    expect(await filtered({ states: ['pending'] })).toEqual(['dan', 'eve', 'ivy']);
    expect(await filtered({ states: ['done'], countries: ['FR', 'DE'] })).toEqual(['ada', 'bob']);
    expect(await filtered({ recent_alternative_star: true })).toEqual(['ada']);
    expect(await filtered({ recent_alternative_star: false })).toEqual([
      'bob',
      'cyd',
      'dan',
      'eve',
      'gus',
      'hal',
      'ivy',
    ]);
    expect(await filtered({ recent_alternative_star: true, labels: ['vip'], countries: ['DE'] })).toEqual([]);
    expect(await refused({ filter: { repos: { mode: 'any', ids: [999] } } })).toBe('validation');
  });

  it('T19.1 the facts by type: bool, choice and an ordered range, multi, list (case and spaces), unknown, not_searched, a removed option, a never enriched person and its correction', async () => {
    await world();
    expect(await filtered({ facts: { decision_maker: { values: ['true'] } } })).toEqual(['ada', 'eve']);
    expect(await filtered({ facts: { decision_maker: { values: ['false'] } } })).toEqual(['bob']);
    expect(await filtered({ facts: { decision_maker: { unknown: true } } })).toEqual(['cyd']);
    // A never enriched person answers not_searched for each fact without a row, its correction for the other.
    expect(await filtered({ facts: { decision_maker: { not_searched: true } } })).toEqual(['dan', 'gus', 'hal', 'ivy']);
    expect(await filtered({ facts: { seniority: { not_searched: true } } })).toEqual([
      'dan',
      'eve',
      'gus',
      'hal',
      'ivy',
    ]);
    expect(await filtered({ facts: { decision_maker: { values: ['true'], unknown: true } } })).toEqual([
      'ada',
      'cyd',
      'eve',
    ]);
    expect(await filtered({ facts: { seniority: { values: ['senior'] } } })).toEqual(['ada']);
    expect(await filtered({ facts: { seniority: { range: { from: 'senior' } } } })).toEqual(['ada', 'bob']);
    expect(await filtered({ facts: { seniority: { range: { to: 'mid' } } } })).toEqual(['cyd']);
    expect(await filtered({ facts: { seniority: { range: { from: 'junior', to: 'senior' } } } })).toEqual([
      'ada',
      'cyd',
    ]);
    expect(await filtered({ facts: { roles: { values: ['cto', 'backend'] } } })).toEqual(['ada', 'bob']);
    expect(await filtered({ facts: { languages: { values: ['  FRENCH '] } } })).toEqual(['ada']);
    expect(await filtered({ facts: { languages: { values: ['spanish', 'german'] } } })).toEqual(['cyd']);
    expect(await filtered({ facts: { expressed_need: { unknown: true } } })).toEqual(['ada']);
    // Two facts: AND.
    expect(
      await filtered({ facts: { decision_maker: { values: ['true'] }, seniority: { not_searched: true } } }),
    ).toEqual(['eve']);
    // A removed option stays filterable (« {libellé} (retirée) »), the published one too.
    const config = listConfig();
    await publishNext({
      ...config,
      facts: config.facts.map((fact) =>
        fact.key === 'roles'
          ? { ...fact, options: (fact.options ?? []).filter((option) => option.key !== 'student') }
          : fact,
      ),
    });
    expect(await filtered({ facts: { roles: { values: ['student'] } } })).toEqual(['ada']);
    const ada = (await list({ q: 'ada' })).items[0];
    expect(ada?.facts.roles).toEqual({ state: 'known', value: ['backend', 'student'], removed: true });
  });

  it('T19.1 a company fact: eligible value only (an earlier employer without a decision does not answer; after clear, unknown and not not_searched)', async () => {
    await world();
    expect(await filtered({ facts: { company_size: { values: ['51-200'] } } })).toEqual(['ada']);
    expect(await filtered({ facts: { company_size: { values: ['1'] } } })).toEqual([]);
    expect(await filtered({ facts: { company_size: { unknown: true } } })).toEqual(['gus', 'hal']);
    expect(await filtered({ facts: { company_size: { not_searched: true } } })).toEqual(['cyd', 'dan', 'eve', 'ivy']);
    expect(await filtered({ facts: { company_size: { range: { from: '11-50', to: '51-200' } } } })).toEqual([
      'ada',
      'bob',
    ]);
  });

  it('T19.1 a correction set on a fact never searched answers its value and no longer not_searched', async () => {
    await publish();
    const p = await person({ login: 'pat' });
    expect(await filtered({ facts: { seniority: { not_searched: true } } })).toEqual(['pat']);
    await setOverride(
      t.writer,
      { personId: p.id, field: 'facts.seniority', entry: { value: 'lead' }, actor: owner },
      { now: now() },
    );
    expect(await filtered({ facts: { seniority: { not_searched: true } } })).toEqual([]);
    expect(await filtered({ facts: { seniority: { values: ['lead'] } } })).toEqual(['pat']);
  });

  it('T19.1 text contains (case, spaces, LIKE escaping, email), known: true, and multi-criteria validation details.paths (#129)', async () => {
    await publish();
    await person({
      login: 'ada',
      facts: {
        headline: choice('Building 100% Open_Source\\Tools — contact ada@acme.example'),
        roles: multi('backend'),
      },
    });
    await person({
      login: 'bob',
      facts: {
        headline: choice('Building 1000 OpenXSource Tools'),
        roles: unknown,
      },
    });
    await person({
      login: 'cyd',
      facts: {
        headline: unknown,
      },
    });
    await person({ login: 'dan' });
    // contains: case-insensitive, collapses whitespace, escapes %, _ and \
    expect(await filtered({ facts: { headline: { contains: '  open_source\\tools ' } } })).toEqual(['ada']);
    expect(await filtered({ facts: { headline: { contains: '100%' } } })).toEqual(['ada']);
    expect(await filtered({ facts: { headline: { contains: '1000' } } })).toEqual(['bob']);
    expect(await filtered({ facts: { headline: { contains: 'ada@acme.example' } } })).toEqual(['ada']);
    // contains OR unknown / not_searched
    expect(await filtered({ facts: { headline: { contains: '100%', unknown: true } } })).toEqual(['ada', 'cyd']);
    expect(await filtered({ facts: { headline: { contains: '100%', not_searched: true } } })).toEqual(['ada', 'dan']);
    // known: true on text and multi; short-circuits contains when both present
    expect(await filtered({ facts: { headline: { known: true } } })).toEqual(['ada', 'bob']);
    expect(await filtered({ facts: { headline: { known: true, contains: 'zzz_never_matches' } } })).toEqual([
      'ada',
      'bob',
    ]);
    expect(await filtered({ facts: { roles: { known: true } } })).toEqual(['ada']);
    // Multi-criteria validation collects ALL invalid paths in details.paths + details.path = paths[0]
    const invalid = await answer(
      'GET',
      path('/api/people', {
        filter: {
          facts: { unknown_fact: { unknown: true }, roles: { contains: 'cto' } },
          profiles: { 999: { min: 'high' } },
          repos: { mode: 'any', ids: [888] },
        },
      }),
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body).toMatchObject({
      code: 'validation',
      details: {
        path: 'facts.unknown_fact',
        paths: ['facts.unknown_fact', 'facts.roles.contains', 'profiles.999', 'repos.ids'],
      },
    });
  });

  it('T19.1 a criterion that does not go with the type → validation; contains on non-text or < 3 alphanumerics → validation', async () => {
    await publish();
    const cases: unknown[] = [
      { facts: { seniority: { values: ['nope'] } } },
      { facts: { decision_maker: { values: ['yes'] } } },
      { facts: { headline: { values: ['x'] } } },
      { facts: { roles: { range: { from: 'cto' } } } },
      { facts: { employment: { range: { from: 'employee' } } } },
      { facts: { seniority: { range: { from: 'chief' } } } },
      { facts: { roles: { contains: 'founder' } } },
      { facts: { seniority: { contains: 'senior' } } },
      { facts: { headline: { contains: 'ab' } } },
      { facts: { headline: { contains: '---' } } },
      { facts: { headline: { contains: 'a-b' } } },
      { facts: { unknown_fact: { unknown: true } } },
      { facts: { seniority: {} } },
      { roles: ['cto'] },
      { profiles: { 999: { min: 'high' } } },
    ];
    for (const filter of cases) expect([filter, await refused({ filter })]).toEqual([filter, 'validation']);
  });

  it('T19.1 with nothing written between two reads, the pages up to the last (incomplete) give each person once, equal first_starred_at included', async () => {
    await publish();
    const base = now().getTime() - 100 * DAY;
    for (let n = 0; n < 120; n += 1) await person({ starred: new Date(base + Math.floor(n / 7) * DAY) });
    const { ids, total } = await allPages({});
    expect(total).toBe(120);
    expect(ids).toHaveLength(120);
    expect(new Set(ids).size).toBe(120);
    const last = await list({ page: '3' });
    expect(last.items).toHaveLength(20);
  });
});

// ---------------------------------------------------------------------------
// T19.2, T19.3 the search and the emails
// ---------------------------------------------------------------------------

describe('T19.2 the search', () => {
  it('T19.2 by email: exact, case ignored, on the rows not removed only (from_github and crawl), never people.email; a login by its start', async () => {
    await publish();
    const alice = await person({ login: 'alice', name: 'Alice Martin', email: 'alice@acme.example' });
    await makePersonEmail(t.writer, { personId: alice.id, emailNorm: 'alice@acme.example', fromGithub: true });
    await makePersonEmail(t.writer, {
      personId: alice.id,
      emailNorm: 'p.martin@globex.example',
      fromGithub: false,
      crawlSourceUrl: 'https://globex.example/team',
    });
    // An address on the profile without a row of person_emails is never searched.
    await person({ login: 'lena', email: 'lena@initech.example' });
    expect(await filtered({}, 'Alice@ACME.example')).toEqual(['alice']);
    expect(await filtered({}, ' p.martin@globex.example ')).toEqual(['alice']);
    expect(await filtered({}, 'lena@initech.example')).toEqual([]);
    expect(await filtered({}, 'alice@acme')).toEqual([]);
    // Removed by an owner (E21): no longer found, even still on the GitHub profile.
    await removePersonEmail(t.writer, { personId: alice.id, emailNorm: 'alice@acme.example', actor: owner });
    expect(await filtered({}, 'alice@acme.example')).toEqual([]);
    const { rows } = await superuser().query('SELECT email FROM people WHERE id = $1', [alice.id]);
    expect(rows).toEqual([{ email: 'alice@acme.example' }]);
    expect(await filtered({}, 'p.martin@globex.example')).toEqual(['alice']);
    // Words by prefix, trigrams of the login and the name.
    expect(await filtered({}, 'alic')).toEqual(['alice']);
    expect(await filtered({}, 'mart')).toEqual(['alice']);
    expect(await filtered({}, 'lice')).toEqual(['alice']);
    expect(await filtered({}, 'le')).toEqual(['lena']);
    expect(await filtered({}, 'zz')).toEqual([]);
    expect(await filtered({ countries: ['FR'] }, 'alic')).toEqual([]);
  });
});

describe('T19.3 the emails of the list', () => {
  it('T19.3 a member sees the addresses not removed, the address of GitHub first, then by first_seen_at', async () => {
    await publish();
    const p = await person({ login: 'mia' });
    const seen = (minutes: number) => new Date(now().getTime() - minutes * 60_000);
    await makePersonEmail(t.writer, {
      personId: p.id,
      emailNorm: 'z@crawl.example',
      fromGithub: false,
      crawlSourceUrl: 'https://crawl.example',
      firstSeenAt: seen(300),
    });
    await makePersonEmail(t.writer, {
      personId: p.id,
      emailNorm: 'a@crawl.example',
      fromGithub: false,
      crawlSourceUrl: 'https://crawl.example',
      firstSeenAt: seen(200),
    });
    await makePersonEmail(t.writer, { personId: p.id, emailNorm: 'mia@github.example', firstSeenAt: seen(100) });
    await makePersonEmail(t.writer, {
      personId: p.id,
      emailNorm: 'gone@crawl.example',
      fromGithub: false,
      crawlSourceUrl: 'https://crawl.example',
      firstSeenAt: seen(400),
    });
    await removePersonEmail(t.writer, { personId: p.id, emailNorm: 'gone@crawl.example', actor: owner });
    const item = (await list({}, member)).items[0];
    expect(item?.emails).toEqual(['mia@github.example', 'z@crawl.example', 'a@crawl.example']);
  });
});

// ---------------------------------------------------------------------------
// T19.6, T19.9 deletion and pages
// ---------------------------------------------------------------------------

describe('T19.6 a person deleted', () => {
  it('T19.6 is no longer in the list from the validation of its deletion', async () => {
    await publish();
    const kept = await person({ login: 'kept' });
    const gone = await person({ login: 'gone' });
    expect(logins(await list())).toEqual(['gone', 'kept']);
    await excludePerson(t.writer, gone.id, { now: now() });
    expect(logins(await list())).toEqual(['kept']);
    expect((await list()).total).toBe(1);
    expect(kept.id).not.toBe(gone.id);
  });
});

describe('T19.9 the contract of page', () => {
  it('T19.9 absent → 1; 0, -1 or 1.5 → validation; beyond the last → empty with the total; no result → pages = 0', async () => {
    await publish();
    for (let n = 0; n < 3; n += 1) await person();
    const first = await list();
    expect([first.page, first.pageSize, first.total, first.pages, first.items.length]).toEqual([1, 50, 3, 1, 3]);
    for (const page of ['0', '-1', '1.5', 'x', ''])
      expect([page, await refused({ page })]).toEqual([page, 'validation']);
    const beyond = await list({ page: '2' });
    expect([beyond.items, beyond.total, beyond.pages, beyond.page]).toEqual([[], 3, 1, 2]);
    const none = await list({ filter: { countries: ['JP'] } });
    expect([none.total, none.pages, none.items]).toEqual([0, 0, []]);
    expect(await refused({ sort: 'other' })).toBe('validation');
    const unknownParameter = await answer('GET', '/api/people?lang=fr');
    expect(unknownParameter.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// T19.14, T19.15 the target profiles
// ---------------------------------------------------------------------------

/** 120 people: 70 scored for P (levels mixed, scores to recompute, `unknown`, equal `scored_at`, a correction before any score), 50 not. */
async function scoredWorld() {
  await publish();
  const [p, q] = await profileIds();
  if (p === undefined || q === undefined) throw new Error('two profiles');
  const levels: Level[] = ['high', 'medium', 'low', 'unknown'];
  const base = now().getTime() - 200 * DAY;
  const made: PersonRow[] = [];
  for (let n = 0; n < 69; n += 1) {
    made.push(
      await person({
        starred: new Date(base + n * DAY),
        facts: {},
        scores: { [p]: levels[n % 4] ?? 'high', ...(n % 5 === 0 ? { [q]: 'high' as const } : {}) },
        versions: { [p]: 1, [q]: 1 },
        // Groups of three people saved at the same moment: equal scored_at.
        savedAt: new Date(now().getTime() - Math.floor(n / 3) * 60_000),
      }),
    );
  }
  // A correction set before any score: its scored_at is null.
  const corrected = await person({ starred: new Date(base + 69 * DAY) });
  await setOverride(
    t.writer,
    {
      personId: corrected.id,
      field: `profiles.${p}`,
      entry: { level: 'medium', reason: null, profile_version: 1 },
      actor: owner,
    },
    { now: now() },
  );
  made.push(corrected);
  // 50 not scored for P, some with equal first stars.
  for (let n = 0; n < 50; n += 1) made.push(await person({ starred: new Date(base + Math.floor(n / 4) * DAY) }));
  // A new version of P: its scores of version 1 are « à recalculer ».
  await makeTargetProfileVersion(t.writer, p, { publishedBy: owner });
  return { p, q, made };
}

async function expectedScoreOrder(profileId: number): Promise<number[]> {
  const { rows } = await superuser().query<{ person_id: number; rank: number; scored_at: Date | null }>(
    'SELECT person_id, effective_level_rank AS rank, scored_at FROM person_profile_scores WHERE profile_id = $1',
    [profileId],
  );
  return rows
    .sort(
      (a, b) =>
        b.rank - a.rank ||
        (a.scored_at === null ? (b.scored_at === null ? 0 : 1) : b.scored_at === null ? -1 : 0) ||
        (b.scored_at?.getTime() ?? 0) - (a.scored_at?.getTime() ?? 0) ||
        b.person_id - a.person_id,
    )
    .map((row) => row.person_id);
}

async function expectedStarOrder(ids: readonly number[]): Promise<number[]> {
  const { rows } = await superuser().query<{ person_id: number }>(
    `SELECT person_id FROM person_facts WHERE person_id = ANY($1::int[]) ORDER BY first_starred_at DESC, person_id DESC`,
    [ids],
  );
  return rows.map((row) => row.person_id);
}

describe('T19.14 the sort by the score of a profile (#107)', () => {
  it('T19.14 first the 70 scored in the order of the index, then the 50 others by first star; page 2 mixes them; each person once; both segments filtered; an archived or unknown profile, or another sort → validation', async () => {
    const { p, made } = await scoredWorld();
    const scored = await expectedScoreOrder(p);
    expect(scored).toHaveLength(70);
    const others = await expectedStarOrder(made.map((item) => item.id).filter((id) => !scored.includes(id)));
    expect(others).toHaveLength(50);
    const { ids, total } = await allPages({ sort: `profile:${p}` });
    expect(total).toBe(120);
    expect(ids).toEqual([...scored, ...others]);
    const second = await list({ sort: `profile:${p}`, page: '2' });
    expect(second.items.map((item) => item.personId)).toEqual([...scored.slice(50), ...others.slice(0, 30)]);
    // The score of P shown, with « à recalculer ».
    const firstItem = (await list({ sort: `profile:${p}` })).items[0];
    expect(firstItem?.profiles[String(p)]).toEqual({ level: 'high', stale: true, reason: null, source: 'agent' });

    // With a filter: both segments are filtered.
    const labelled = [made[0], made[1], made[69], made[70], made[119]].flatMap((item) =>
      item === undefined ? [] : [item],
    );
    await label(labelled, 'pick');
    const picked = await list({ sort: `profile:${p}`, filter: { labels: ['pick'] } });
    const pickedIds = labelled.map((item) => item.id);
    expect(picked.total).toBe(5);
    expect(picked.items.map((item) => item.personId)).toEqual([
      ...scored.filter((id) => pickedIds.includes(id)),
      ...others.filter((id) => pickedIds.includes(id)),
    ]);

    expect(await refused({ sort: 'profile:999' })).toBe('validation');
    expect(await refused({ sort: 'name' })).toBe('validation');
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [p, now()]);
    expect(await refused({ sort: `profile:${p}` })).toBe('validation');
  });
});

describe('T19.15 the filter by a target profile (#107)', () => {
  it('T19.15 min medium gives high and medium, « à recalculer » included; fresh_only leaves them out; no score does not answer; two profiles AND; archived or unknown → validation', async () => {
    await publish();
    const [p, q] = await profileIds();
    if (p === undefined || q === undefined) throw new Error('two profiles');
    await person({ login: 'high1', facts: {}, scores: { [p]: 'high', [q]: 'low' }, versions: { [p]: 1, [q]: 1 } });
    await person({ login: 'med1', facts: {}, scores: { [p]: 'medium' }, versions: { [p]: 1 } });
    await person({ login: 'low1', facts: {}, scores: { [p]: 'low', [q]: 'high' }, versions: { [p]: 1, [q]: 1 } });
    await person({ login: 'unk1', facts: {}, scores: { [p]: 'unknown' }, versions: { [p]: 1 } });
    await person({ login: 'none' });
    // A new version of P; then a score of the version 2.
    await makeTargetProfileVersion(t.writer, p, { publishedBy: owner });
    await person({ login: 'high2', facts: {}, scores: { [p]: 'high' }, versions: { [p]: 2 } });
    expect(await filtered({ profiles: { [p]: { min: 'medium' } } })).toEqual(['high1', 'high2', 'med1']);
    expect(await filtered({ profiles: { [p]: { min: 'medium', fresh_only: true } } })).toEqual(['high2']);
    expect(await filtered({ profiles: { [p]: { min: 'high' } } })).toEqual(['high1', 'high2']);
    expect(await filtered({ profiles: { [p]: { min: 'low' } } })).toEqual(['high1', 'high2', 'low1', 'med1']);
    expect(await filtered({ profiles: { [p]: { min: 'low' }, [q]: { min: 'high' } } })).toEqual(['low1']);
    expect(await refused({ filter: { profiles: { 999: { min: 'low' } } } })).toBe('validation');
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [q, now()]);
    expect(await refused({ filter: { profiles: { [q]: { min: 'low' } } } })).toBe('validation');
  });

  it('T19.15 a saved filter on a profile archived since, a fact or an option removed since, is flagged in problems with its reason and not applied', async () => {
    await publish();
    const [p, q] = await profileIds();
    if (p === undefined || q === undefined) throw new Error('two profiles');
    await person({ login: 'one', facts: { roles: multi('student') }, scores: { [p]: 'high' }, versions: { [p]: 1 } });
    const save = async (name: string, filter: unknown) => {
      const got = await answer('POST', '/api/saved-filters', member, { name, filter });
      expect(got.status, got.text).toBe(201);
      return savedFilterViewSchema.parse(got.body);
    };
    const byProfile = await save('By profile', { profiles: { [q]: { min: 'low' } } });
    const byOption = await save('Students', { facts: { roles: { values: ['student'] } } });
    const byFact = await save('Need', { facts: { expressed_need: { values: ['true'] } } });
    const valid = await save('Strong P', { profiles: { [p]: { min: 'high' } } });
    expect([byProfile.count, byOption.count, byFact.count, valid.count]).toEqual([0, 1, 0, 1]);
    expect(byOption.problems).toEqual([]);

    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [q, now()]);
    const config = listConfig();
    await publishNext({
      ...config,
      facts: config.facts
        .filter((fact) => fact.key !== 'expressed_need')
        .map((fact) =>
          fact.key === 'roles'
            ? { ...fact, options: (fact.options ?? []).filter((option) => option.key !== 'student') }
            : fact,
        ),
    });
    const got = await answer('GET', '/api/saved-filters', member);
    expect(got.status, got.text).toBe(200);
    const view: SavedFilterListView = savedFilterListViewSchema.parse(got.body);
    const byId = new Map(view.items.map((item) => [item.id, item]));
    expect(byId.get(byProfile.id)).toMatchObject({ count: null, problems: [{ kind: 'profile', key: String(q) }] });
    expect(byId.get(byOption.id)).toMatchObject({ count: null, problems: [{ kind: 'option', key: 'roles.student' }] });
    expect(byId.get(byFact.id)).toMatchObject({ count: null, problems: [{ kind: 'fact', key: 'expressed_need' }] });
    expect(byId.get(valid.id)).toMatchObject({ count: 1, problems: [] });
    expect(view.builtinCounts).toEqual({ all: 1, toReview: 0, pending: 0 });
  });
});

describe('a saved filter that holds an address removed (fiche 19, model §6 bis, E21)', () => {
  it('T19.15 shown masked (name, values, a known label by its labels.id, lists deduplicated), flagged removed_email and not applied (count null)', async () => {
    await publish();
    const lena = await person({ login: 'lena' });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example' });
    const labelled = await answer('POST', '/api/people/bulk/label', t.owner, {
      target: { person_ids: [lena.id] },
      label: 'ask lena@acme.example',
    });
    expect(labelled.status, labelled.text).toBe(200);
    const saved = await answer('POST', '/api/saved-filters', t.owner, {
      name: 'Mail lena@acme.example',
      filter: {
        labels: ['ask lena@acme.example', 'champion'],
        facts: {
          languages: { values: ['lena@acme.example', 'LENA@acme.example', 'Go'] },
          headline: { contains: 'ask lena@acme.example', known: true },
        },
      },
    });
    expect(saved.status, saved.text).toBe(201);
    await removePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example', actor: owner });
    const { rows } = await superuser().query<{ id: string }>(
      `SELECT id FROM labels WHERE label = 'ask lena@acme.example'`,
    );
    const got = await answer('GET', '/api/saved-filters');
    expect(got.status, got.text).toBe(200);
    expect(got.text.toLowerCase()).not.toContain('lena@acme');
    const view = savedFilterListViewSchema.parse(got.body);
    expect(view.items).toEqual([
      {
        id: expect.any(Number),
        name: 'Mail [email removed]',
        filter: {
          labels: [rows[0]?.id, 'champion'],
          facts: {
            languages: { values: ['[email removed]', 'Go'] },
            headline: { contains: 'ask [email removed]', known: true },
          },
        },
        count: null,
        problems: [{ kind: 'removed_email', key: '' }],
      },
    ]);
  });
});

describe('a saved filter whose raw value holds an address removed that its JSON would hide (fiche 19, E21)', () => {
  it('T19.15 an address with a double quote, found in the raw value of a fact: masked, flagged removed_email, not applied', async () => {
    await publish();
    const quoted = 'a"b@acme.example';
    const lena = await person({ login: 'lena' });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: quoted });
    const saved = await answer('POST', '/api/saved-filters', t.owner, {
      name: 'Quoted',
      filter: { facts: { languages: { values: [quoted, 'Go'] } } },
    });
    expect(saved.status, saved.text).toBe(201);
    await removePersonEmail(t.writer, { personId: lena.id, emailNorm: quoted, actor: owner });
    const view = savedFilterListViewSchema.parse((await answer('GET', '/api/saved-filters')).body);
    expect(view.items).toEqual([
      {
        id: expect.any(Number),
        name: 'Quoted',
        filter: { facts: { languages: { values: ['[email removed]', 'Go'] } } },
        count: null,
        problems: [{ kind: 'removed_email', key: '' }],
      },
    ]);
  });
});

describe('an unreadable saved filter whose name holds an address removed (fiche 19, E21)', () => {
  it('T19.15 its name masked, flagged unreadable and removed_email (key empty), filter and count null', async () => {
    await publish();
    const lena = await person({ login: 'lena' });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example' });
    await superuser().query(
      `INSERT INTO saved_filters (project_id, name, filter, created_by)
       VALUES ((SELECT id FROM projects ORDER BY id LIMIT 1), 'Mail lena@acme.example', '{"roles": ["cto"]}', $1)`,
      [owner],
    );
    await removePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example', actor: owner });
    const got = await answer('GET', '/api/saved-filters');
    expect(got.text.toLowerCase()).not.toContain('lena@acme');
    expect(savedFilterListViewSchema.parse(got.body).items).toEqual([
      {
        id: expect.any(Number),
        name: 'Mail [email removed]',
        filter: null,
        count: null,
        problems: [
          { kind: 'unreadable', key: '' },
          { kind: 'removed_email', key: '' },
        ],
      },
    ]);
  });
});

describe('T16.6 a saved filter become invalid (v16)', () => {
  it('T16.6 a removed fact, a removed option, an archived profile, an unreadable JSON: flagged with its reason, never applied by halves', async () => {
    await publish();
    const [p] = await profileIds();
    if (p === undefined) throw new Error('a profile');
    await person({
      login: 'one',
      facts: { roles: multi('student', 'cto') },
      scores: { [p]: 'high' },
      versions: { [p]: 1 },
    });
    const save = async (filter: unknown) => {
      const got = await answer('POST', '/api/saved-filters', t.owner, { name: 'Segment', filter });
      expect(got.status, got.text).toBe(201);
      return savedFilterViewSchema.parse(got.body).id;
    };
    // Half valid: the option cto stays, the option student goes; the whole filter is not applied.
    const mixed = await save({ facts: { roles: { values: ['cto', 'student'] } }, profiles: { [p]: { min: 'low' } } });
    await superuser().query(
      `INSERT INTO saved_filters (project_id, name, filter, created_by)
       VALUES ((SELECT id FROM projects ORDER BY id LIMIT 1), 'Old', '{"roles": ["cto"]}', $1)`,
      [owner],
    );
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [p, now()]);
    const config = listConfig();
    await publishNext({
      ...config,
      facts: config.facts.map((fact) =>
        fact.key === 'roles'
          ? { ...fact, options: (fact.options ?? []).filter((option) => option.key !== 'student') }
          : fact,
      ),
    });
    const view = savedFilterListViewSchema.parse((await answer('GET', '/api/saved-filters')).body);
    expect(view.items.find((item) => item.id === mixed)).toMatchObject({
      count: null,
      problems: [
        { kind: 'option', key: 'roles.student' },
        { kind: 'profile', key: String(p) },
      ],
    });
    expect(view.items.find((item) => item.name === 'Old')).toEqual({
      id: expect.any(Number),
      name: 'Old',
      filter: null,
      count: null,
      problems: [{ kind: 'unreadable', key: '' }],
    });
  });
});

describe('T17.12 the eligibility in the filter fact.<key> of the list (fiche 19)', () => {
  it('T17.12 a company value of an employer that is no longer the current one, or whose employer_key is null, does not answer its value', async () => {
    await publish();
    const moved = await person({
      login: 'moved',
      employer: { name: 'Acme', domain: 'acme.example', source: 's1' },
      facts: { industry: choice('fintech') },
    });
    await setOverride(
      t.writer,
      {
        personId: moved.id,
        field: 'employer',
        entry: { value: { name: 'Globex', domain: 'globex.example' } },
        actor: owner,
      },
      { now: now() },
    );
    await person({ login: 'nobody', employer: 'unknown', facts: { industry: choice('fintech') } });
    await person({
      login: 'stays',
      employer: { name: 'Acme', domain: 'acme.example', source: 's1' },
      facts: { industry: choice('fintech') },
    });
    expect(await filtered({ facts: { industry: { values: ['fintech'] } } })).toEqual(['stays']);
    expect(await filtered({ facts: { industry: { unknown: true } } })).toEqual(['moved', 'nobody']);
  });
});

// ---------------------------------------------------------------------------
// The other routes of the screen
// ---------------------------------------------------------------------------

describe('the labels, the saved filters and the rights (fiche 19)', () => {
  it('GET /api/people/labels gives the labels set in binary order; a member reads the list, labels and saves a segment', async () => {
    await publish();
    const one = await person({ login: 'one' });
    const two = await person({ login: 'two' });
    const got = await answer('POST', '/api/people/bulk/label', member, {
      target: { person_ids: [one.id, two.id] },
      label: 'Zeta',
    });
    expect([got.status, got.body]).toEqual([200, { mode: 'page', updated: 2 }]);
    await label([one], 'alpha');
    await label([one], 'Beta');
    const labels = await answer('GET', '/api/people/labels', member);
    // A label without a removed address keeps its text as its value of filter.
    expect(labels.body).toEqual({
      items: ['Beta', 'Zeta', 'alpha'].map((text) => ({ label: text, value: text })),
    });
    const { rows: ids } = await superuser().query<{ label: string; id: string }>(
      'SELECT label, id FROM labels ORDER BY label',
    );
    expect(ids.map((row) => row.label).sort()).toEqual(['Beta', 'Zeta', 'alpha'].sort());
    expect((await list({ filter: { labels: ['Zeta'] } }, member)).total).toBe(2);
    const item: PersonListItem | undefined = (await list({ q: 'one' }, member)).items[0];
    expect(item?.labels).toEqual(['Beta', 'Zeta', 'alpha']);
    const unknownLabelInput = await answer('POST', '/api/people/bulk/label', member, {
      target: { person_ids: [one.id] },
      label: '',
    });
    expect(unknownLabelInput.status).toBe(400);
    const name = await answer('POST', '/api/saved-filters', member, { name: 'a\nb', filter: {} });
    expect(name.status).toBe(400);
  });

  it('PersonListItem: one key per published person fact, the scores of the active profiles, no orgs nor company fact', async () => {
    await publish();
    const [p] = await profileIds();
    if (p === undefined) throw new Error('a profile');
    await person({
      login: 'one',
      facts: { seniority: choice('senior'), company_size: choice('11-50') },
      scores: { [p]: 'medium' },
      versions: { [p]: 1 },
    });
    const item = (await list({}, member)).items[0];
    expect(Object.keys(item?.facts ?? {}).sort()).toEqual(
      ['decision_maker', 'employment', 'expressed_need', 'headline', 'languages', 'roles', 'seniority'].sort(),
    );
    expect(item?.facts.seniority).toEqual({ state: 'known', value: 'senior' });
    expect(item?.facts.roles).toEqual({ state: 'not_searched' });
    expect(item?.profiles).toEqual({ [String(p)]: { level: 'medium', stale: false, reason: null, source: 'agent' } });
    const raw = JSON.stringify((await answer('GET', '/api/people', member)).body);
    expect(raw).not.toContain('orgs');
    expect(raw).not.toContain('company_size');
  });
});

// ---------------------------------------------------------------------------
// T19.16 the export sorted by a profile, T19.17 the same states everywhere
// ---------------------------------------------------------------------------

/** A destination that keeps what the export writes. */
function collector(): { stream: Writable; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  return { stream, text: () => chunks.join('') };
}

/** The rows of a CSV of the export (RFC 4180), the BOM left out. */
function csvRows(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const body = text.replace(/^﻿/, '');
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (quoted) {
      if (char === '"' && body[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\r' && body[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else cell += char;
  }
  const [header = [], ...lines] = rows;
  return lines.map((cells) => Object.fromEntries(header.map((name, index) => [name, cells[index] ?? ''])));
}

async function exportText(query: Record<string, unknown>, batch: number): Promise<string> {
  const service = t.api.app.get(ExportService);
  const prepared = await service.prepare(exportQuerySchema.parse(query));
  const out = collector();
  await service.stream(prepared, out.stream, batch);
  return out.text();
}

describe('T19.16 the export sorted by the score of a profile', () => {
  it('T19.16 by batches of 7: the order of the list, no line twice or missing across batches, equal scored_at, non-null then null scored_at, and from the first segment to the second', async () => {
    const { p } = await scoredWorld();
    const { ids } = await allPages({ sort: `profile:${p}` });
    const { rows } = await superuser().query<{ id: number; github_id: string }>(
      'SELECT id, github_id FROM people WHERE id = ANY($1::int[])',
      [ids],
    );
    const githubIds = new Map(rows.map((row) => [row.id, String(row.github_id)]));
    const exported = csvRows(await exportText({ sort: `profile:${p}` }, 7)).map((row) => row['GitHub ID']);
    expect(exported).toEqual(ids.map((id) => githubIds.get(id)));
    const filtered = csvRows(
      await exportText({ sort: `profile:${p}`, filter: JSON.stringify({ states: ['pending'] }) }, 7),
    );
    expect(filtered).toHaveLength(51);
  });
});

describe('T19.17 search_people and the same state of each fact everywhere (#106, #107)', () => {
  async function search(args: Record<string, unknown>) {
    const reader = await t.agent(await t.token('read'));
    return reader.call('search_people', args);
  }

  it('T19.17 with 0 published fact and 0 profile: facts and profiles empty; a bio with an address goes out masked', async () => {
    await person({ login: 'early' });
    await superuser().query(`UPDATE people SET bio = 'Mail lena.k@acme-mail.example now' WHERE login = 'early'`);
    const got = await search({});
    expect(got.isError, got.text).toBe(false);
    const people = z.array(z.record(z.string(), z.unknown())).parse(got.value.people);
    expect(people[0]).toMatchObject({ login: 'early', facts: {}, profiles: {} });
    expect(got.text).not.toContain('lena.k');
    expect(got.text).not.toContain('acme-mail.example');
  });

  it('T19.17 a never enriched person corrected on decision_maker: known true there, not_searched for the two others, in REST, in MCP and in the export; the filters, the refusals and the closed output', async () => {
    const base = listConfig();
    const config: Config = {
      ...base,
      facts: base.facts.filter(
        (fact) => fact.scope === 'company' || ['roles', 'seniority', 'decision_maker'].includes(fact.key),
      ),
    };
    await publish({ ...config, draft_profiles: [] });
    const x = await person({ login: 'xena', country: 'FR' });
    await setOverride(
      t.writer,
      { personId: x.id, field: 'facts.decision_maker', entry: { value: true }, actor: owner },
      { now: now() },
    );
    await person({
      login: 'yann',
      country: 'DE',
      facts: {
        seniority: choice('senior'),
        decision_maker: unknown,
        roles: multi('cto', 'backend'),
        company_size: choice('1'),
      },
    });

    // REST: one key per published person fact, its state.
    const xena = (await list({ q: 'xena' })).items[0];
    expect(xena?.facts).toEqual({
      roles: { state: 'not_searched' },
      seniority: { state: 'not_searched' },
      decision_maker: { state: 'known', value: true },
    });
    expect(xena?.profiles).toEqual({});
    expect(await filtered({ facts: { decision_maker: { not_searched: true } } })).toEqual([]);
    expect(await filtered({ facts: { seniority: { not_searched: true } } })).toEqual(['xena']);

    // MCP: the same states.
    const all = await search({});
    expect(all.isError, all.text).toBe(false);
    const output = z
      .object({ people: z.array(z.object({ login: z.string(), facts: z.unknown(), profiles: z.unknown() }).loose()) })
      .parse(all.value);
    expect(output.people.find((item) => item.login === 'xena')).toMatchObject({
      facts: {
        roles: { state: 'not_searched' },
        seniority: { state: 'not_searched' },
        decision_maker: { state: 'known', value: true },
      },
      profiles: {},
    });
    expect(output.people.find((item) => item.login === 'yann')).toMatchObject({
      facts: {
        roles: { state: 'known', value: ['cto', 'backend'] },
        seniority: { state: 'known', value: 'senior' },
        decision_maker: { state: 'unknown' },
      },
    });
    expect(JSON.stringify(all.value)).not.toContain('company_size');
    const loginsOf = (got: Awaited<ReturnType<typeof search>>) =>
      z
        .object({ people: z.array(z.object({ login: z.string() }).loose()) })
        .parse(got.value)
        .people.map((item) => item.login)
        .sort();
    expect(loginsOf(await search({ filter: { facts: { decision_maker: { not_searched: true } } } }))).toEqual([]);
    expect(loginsOf(await search({ filter: { facts: { seniority: { not_searched: true } } } }))).toEqual(['xena']);
    expect(loginsOf(await search({ filter: { facts: { decision_maker: { unknown: true } } } }))).toEqual(['yann']);
    expect(loginsOf(await search({ filter: { facts: { roles: { values: ['cto'] } } } }))).toEqual(['yann']);
    expect(loginsOf(await search({ filter: { facts: { decision_maker: { values: ['true'] } } } }))).toEqual(['xena']);
    expect(loginsOf(await search({ filter: { country: 'FR' } }))).toEqual(['xena']);
    expect(loginsOf(await search({ filter: { country: 'unknown' } }))).toEqual([]);
    expect(loginsOf(await search({ filter: { recent_alternative_star: false } }))).toEqual(['xena', 'yann']);
    expect(loginsOf(await search({ filter: { recent_alternative_star: true } }))).toEqual([]);
    expect(loginsOf(await search({ query: 'xen' }))).toEqual(['xena']);
    // A query that names an email: no search, no result (#93).
    for (const query of ['xena@acme.example', 'xena＠acme', 'xena%40acme']) {
      const named = await search({ query });
      expect(named.value).toEqual({ people: [], total: 0, next_cursor: null });
    }

    // Refusals: a company fact, an unknown fact, a v15 criterion, an unknown profile, a bad cursor.
    for (const args of [
      { filter: { facts: { company_size: { values: ['1'] } } } },
      { filter: { facts: { nope: { unknown: true } } } },
      { filter: { repos: [1] } },
      { filter: { roles: ['cto'] } },
      { filter: { signals: ['x'] } },
      { filter: { profiles: { 999: 'high' } } },
      { filter: { facts: { seniority: { values: ['chief'] } } } },
      { filter: { facts: { roles: { known: true } } } },
      { filter: { facts: { roles: { contains: 'cto' } } } },
      { cursor: 'not-a-cursor' },
      { limit: 51 },
      { labels: ['vip'] },
    ]) {
      const got = await search(args);
      expect([args, got.value.code]).toEqual([args, 'validation']);
    }

    // The export: true and not_searched.
    const exported = csvRows(await exportText({ q: 'xena' }, 50));
    expect(exported[0]).toMatchObject({ 'Decision maker': 'true', Roles: 'not_searched', Seniority: 'not_searched' });

    // No email, emails, labels, notes, orgs nor dossier at any level of the output, even added by the service.
    await label([x], 'vip');
    await makePersonEmail(t.writer, { personId: x.id, emailNorm: 'xena@acme.example' });
    const text = (await search({})).text;
    for (const key of ['"email"', '"emails"', '"labels"', '"notes"', '"orgs"', '"crawl_dossier"', 'vip', 'xena@']) {
      expect(text).not.toContain(key);
    }
    const stripped = searchPeopleOutputSchema.parse({
      people: [
        {
          login: 'x',
          name: null,
          bio: null,
          company: null,
          location: null,
          country_code: null,
          first_starred_at: now().toISOString(),
          employer: { name: 'Acme', domain: null, email: 'a@b.example' },
          facts: {},
          profiles: {},
          email: 'a@b.example',
          emails: ['a@b.example'],
          labels: ['vip'],
          notes: 'n',
          orgs: ['o'],
          crawl_dossier: {},
        },
      ],
      total: 1,
      next_cursor: null,
    });
    expect(JSON.stringify(stripped)).not.toMatch(/email|labels|notes|orgs|crawl_dossier/);
  });

  it('T19.17 profiles: the minimal level, scores « à recalculer » included; the output gives level and stale; the cursor pages without a gap', async () => {
    await publish();
    const [p] = await profileIds();
    if (p === undefined) throw new Error('a profile');
    const base = now().getTime() - 10 * DAY;
    await person({ login: 'hi1', starred: new Date(base), facts: {}, scores: { [p]: 'high' }, versions: { [p]: 1 } });
    await person({ login: 'lo1', starred: new Date(base), facts: {}, scores: { [p]: 'low' }, versions: { [p]: 1 } });
    for (let n = 0; n < 5; n += 1) await person({ login: `none${n}`, starred: new Date(base + n * DAY) });
    await makeTargetProfileVersion(t.writer, p, { publishedBy: owner });
    const reader = await t.agent(await t.token('read'));
    const medium = await reader.call('search_people', { filter: { profiles: { [p]: 'medium' } } });
    expect(medium.value).toMatchObject({
      total: 1,
      people: [{ login: 'hi1', profiles: { [String(p)]: { level: 'high', stale: true } } }],
      next_cursor: null,
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof reader.call>> = await reader.call('search_people', {
        limit: 2,
        ...(cursor === null ? {} : { cursor }),
      });
      const parsed = z
        .object({
          people: z.array(z.object({ login: z.string() }).loose()),
          total: z.number(),
          next_cursor: z.string().nullable(),
        })
        .parse(page.value);
      expect(parsed.total).toBe(7);
      seen.push(...parsed.people.map((item) => item.login));
      cursor = parsed.next_cursor;
    } while (cursor !== null);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it('T19.17 a refused filter never names the key nor the id sent: by the schema of the tool or by the published facts and profiles, its segment is * (model §4.9)', async () => {
    await publish();
    for (const args of [
      { filter: { facts: { secret_probe_xyz: { values: [123] } } } },
      { filter: { facts: { secret_probe_xyz: { unknown: true } } } },
      { filter: { profiles: { 987654321: 'top' } } },
      { filter: { profiles: { 987654321: 'high' } } },
    ]) {
      const got = await search(args);
      expect([args, got.value.code]).toEqual([args, 'validation']);
      for (const text of [got.text, JSON.stringify(got.value)]) {
        expect(text).not.toContain('secret_probe_xyz');
        expect(text).not.toContain('987654321');
      }
    }
    const typed = await search({ filter: { facts: { secret_probe_xyz: { values: [123] } } } });
    expect(typed.value).toMatchObject({ details: { issues: [{ path: 'filter.facts.*.values.0' }] } });
  });

  it('T19.17 a filter refused by the published facts and profiles, or a cursor that does not decode: details.issues as on every tool of /mcp, the message telling the reason apart (model §4.9)', async () => {
    await publish();
    const issuesOf = async (args: Record<string, unknown>) => {
      const got = await search(args);
      expect([args, got.value.code]).toEqual([args, 'validation']);
      return z
        .strictObject({ issues: z.array(z.strictObject({ path: z.string(), message: z.string() })).max(20) })
        .parse(got.value.details).issues;
    };
    expect(await issuesOf({ filter: { facts: { secret_probe_xyz: { unknown: true } } } })).toEqual([
      { path: 'filter.facts.*', message: 'not a fact of the published configuration' },
    ]);
    expect(await issuesOf({ filter: { facts: { company_size: { values: ['1'] } } } })).toEqual([
      { path: 'filter.facts.*', message: 'a company fact cannot be filtered here' },
    ]);
    expect(await issuesOf({ filter: { facts: { seniority: { values: ['chief'] } } } })).toEqual([
      { path: 'filter.facts.*.values', message: 'not a value of this fact' },
    ]);
    expect(await issuesOf({ filter: { profiles: { 987654321: 'high' } } })).toEqual([
      { path: 'filter.profiles.*', message: 'not an active profile' },
    ]);
    // Two refusals under filter.facts stay two issues, each with its reason.
    expect(
      await issuesOf({ filter: { facts: { secret_probe_xyz: { unknown: true }, company_size: { values: ['1'] } } } }),
    ).toEqual([
      { path: 'filter.facts.*', message: 'not a fact of the published configuration' },
      { path: 'filter.facts.*', message: 'a company fact cannot be filtered here' },
    ]);
    // A key __proto__ and a key reserved elsewhere (country): refused, never named.
    for (const facts of [JSON.parse('{"__proto__": {"unknown": true}}'), { country: { unknown: true } }]) {
      const issues = await issuesOf({ filter: { facts } });
      expect(issues.length).toBeGreaterThan(0);
      for (const issue of issues) expect(issue.path).toMatch(/^filter\.facts(\.\*)?$/);
      expect(JSON.stringify(issues)).not.toMatch(/__proto__|country/);
    }
    // A cursor with the shape of a cursor that does not decode: the same message as the schema of the cursor.
    expect(await issuesOf({ cursor: 'bm90LWEtY3Vyc29y' })).toEqual([
      { path: 'cursor', message: 'a cursor given by search_people' },
    ]);
  });
});

describe('T14.11 search_people gives no email (#69, #93)', () => {
  it('T14.11 no answer of search_people holds an address, in the text as in the structured content, even when the bio, the company, the blog or the name hold one', async () => {
    await publish();
    const p = await person({ login: 'lena', name: 'Lena lena.k@acme-mail.example', email: 'lena.k@acme-mail.example' });
    await superuser().query(
      `UPDATE people SET bio = 'Reach lena.k@acme-mail.example', company = 'lena.k@acme-mail.example inc',
         blog = 'https://acme.example/?e=lena.k%40acme-mail.example', location = 'lena.k＠acme-mail.example' WHERE id = $1`,
      [p.id],
    );
    await makePersonEmail(t.writer, { personId: p.id, emailNorm: 'lena.k@acme-mail.example' });
    const reader = await t.agent(await t.token('read'));
    for (const args of [{}, { query: 'lena' }, { filter: { facts: { nope: { unknown: true } } } }]) {
      const got = await reader.call('search_people', args);
      for (const text of [got.text, JSON.stringify(got.value)]) {
        expect(text).not.toContain('lena.k');
        expect(text).not.toContain('acme-mail.example');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Review of step 8
// ---------------------------------------------------------------------------

describe('the review of step 8 (fiche 19)', () => {
  it('E21: an address removed by an owner appears in no label of the catalog of the labels', async () => {
    await publish();
    const lena = await person({ login: 'lena' });
    await makePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example' });
    await label([lena], 'Ask Lena@Acme.example');
    await removePersonEmail(t.writer, { personId: lena.id, emailNorm: 'lena@acme.example', actor: owner });
    const got = await answer('GET', '/api/people/labels', member);
    const view = labelListViewSchema.parse(got.body);
    expect(view.items.map((item) => item.label)).toEqual(['Ask [email removed]']);
    expect(got.text.toLowerCase()).not.toContain('lena@acme.example');
    // Its value of filter is the identifier of the label, never derived from its text; it finds the person.
    const value = view.items[0]?.value ?? '';
    const { rows } = await superuser().query<{ id: string }>(
      `SELECT id FROM labels WHERE label = 'Ask Lena@Acme.example'`,
    );
    expect(value).toBe(rows[0]?.id);
    expect(value).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await filtered({ labels: [value] })).toEqual(['lena']);
    // Its raw text answers as a label that does not exist: no result, never a refusal that would tell it apart.
    expect(await filtered({ labels: ['Ask Lena@Acme.example'] })).toEqual([]);
    expect(await filtered({ labels: ['Ask Nobody@Acme.example'] })).toEqual([]);
    expect(await filtered({ labels: ['Ask Lena@Acme.example', value] })).toEqual(['lena']);
  });

  it('a range reversed or bounded by an option removed since → validation; a criterion that names nothing answers nobody (FALSE, never `()`)', async () => {
    await publish();
    await person({ login: 'ada', facts: { seniority: choice('senior') } });
    expect(await refused({ filter: { facts: { seniority: { range: { from: 'lead', to: 'junior' } } } } })).toBe(
      'validation',
    );
    const config = listConfig();
    await publishNext({
      ...config,
      facts: config.facts.map((fact) =>
        fact.key === 'seniority' ? { ...fact, options: (fact.options ?? []).filter((o) => o.key !== 'mid') } : fact,
      ),
    });
    expect(await refused({ filter: { facts: { seniority: { range: { from: 'mid' } } } } })).toBe('validation');
    expect(await filtered({ facts: { seniority: { values: ['mid'] } } })).toEqual([]);
    const projectId = await ensureDefaultProjectId(t.writer);
    const empty = await countPeople(t.writer, projectId, {
      population: 'audience',
      search: { kind: 'none' },
      facts: [
        {
          fact: 'seniority',
          scope: 'person',
          values: [],
          known: false,
          contains: null,
          unknown: false,
          notSearched: false,
        },
      ],
    });
    expect(empty).toBe(0);
  });

  it('U+0000 or a lone surrogate in the search or a value → validation, in REST and in MCP', async () => {
    await publish();
    await person({ login: 'ada' });
    // In a query string (UTF-8), U+0000 travels; a lone surrogate cannot (it becomes U+FFFD), a JSON body carries it.
    const nul = 'a\u0000b';
    expect(await refused({ q: nul })).toBe('validation');
    expect(await refused({ filter: { facts: { languages: { values: [nul] } } } })).toBe('validation');
    const exported = await t.api.request('GET', `${P}/export.csv?q=${encodeURIComponent(nul)}`, { cookie: t.owner });
    expect(exported.status).toBe(400);
    for (const bad of [nul, 'a\uD800b']) {
      const bulk = await answer('POST', '/api/people/bulk/label', t.owner, {
        target: { all: true, q: bad },
        label: 'x',
      });
      expect(bulk.status).toBe(400);
      const saved = await answer('POST', '/api/saved-filters', t.owner, {
        name: 'S',
        filter: { facts: { languages: { values: [bad] } } },
      });
      expect(saved.status).toBe(400);
    }
    const reader = await t.agent(await t.token('read'));
    for (const args of [{ query: nul }, { query: 'a\uD800b' }, { filter: { facts: { roles: { values: [nul] } } } }]) {
      expect((await reader.call('search_people', args)).value.code).toBe('validation');
    }
  });

  it('the counts of the saved filters in one statement give each filter its own count', async () => {
    await publish();
    await person({ login: 'ada', country: 'FR', facts: { seniority: choice('senior') } });
    await person({ login: 'bob', country: 'DE' });
    await person({ login: 'cyd', suspect: true });
    const wheres = [
      { population: 'audience', search: { kind: 'none' } },
      { population: 'audience', search: { kind: 'none' }, countries: ['FR'] },
      { population: 'suspects', search: { kind: 'none' } },
      {
        population: 'audience',
        search: { kind: 'none' },
        facts: [
          {
            fact: 'seniority',
            scope: 'person',
            values: [],
            known: false,
            contains: null,
            unknown: false,
            notSearched: true,
          },
        ],
      },
    ] as const satisfies readonly PeopleWhere[];
    const projectId = await ensureDefaultProjectId(t.writer);
    const one = await countPeopleMany(t.writer, projectId, wheres);
    const each = await Promise.all(wheres.map((where) => countPeople(t.writer, projectId, where)));
    expect(one).toEqual(each);
    expect(one).toEqual([2, 1, 1, 1]);
  });
});
