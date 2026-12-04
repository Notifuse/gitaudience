import { createDb, type Executor } from '@gitaudience/db';
import { raiseAlert, resolveAlert } from '@gitaudience/db/alerts/write';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { refreshRepoCounts } from '@gitaudience/db/reports/write';
import { runSeed } from '@gitaudience/fixtures';
import {
  alertBannerViewSchema,
  type Config,
  companyListViewSchema,
  DEMO_PROJECT_SLUG,
  dashboardViewSchema,
  type Fact,
  type FactDistribution,
  factDistributionSchema,
  geoViewSchema,
  getAudienceStatsOutputSchema,
  overlapViewSchema,
  PROJECT_ONBOARDING_DONE,
  repoAudienceViewSchema,
  type StoredFactValue,
  topReposViewSchema,
} from '@gitaudience/shared';
import {
  excludePerson,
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
  makeTargetProfile,
  makeTargetProfileVersion,
  type PersonRow,
  removePersonEmail,
  setOverride,
} from '@test/factories/index.js';
import {
  type GoldenWorld,
  goldenCurve,
  goldenFacts,
  goldenKpis,
  goldenMonths,
  writeReportsGolden,
} from '@test/golden/reports.js';
import { logIn, TEST_ROOT_EMAIL } from '@test/support/api.js';
import { publishV1, putDraft, testConfig } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { demoApiSource } from '@test/support/env.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bootstrapApi } from '../entrypoints/api.js';
import { ReportsService } from './reports.service.js';

/**
 * The reports (fiche 18, v17 scoped per project): the dashboard, the audience
 * of a repository, the distributions by fact (#106), the counters of the target
 * profiles (#107), the overlap, the top of the repositories, the geography,
 * the banner of the alerts and the highlighted reports (#111), on golden
 * sets written by hand (`test/golden`), never by the generator.
 */

const MEMBER_EMAIL = 'colleague@example.test';

let t: EnrichmentTest;
let member: string;
let owner: number;

const superuser = () => t.db.pool('superuser');
const now = () => t.api.clock.now();
const projectBase = () => `/api/projects/${t.slug}`;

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
  await superuser().query('TRUNCATE companies, alerts RESTART IDENTITY');
  await superuser().query('DELETE FROM target_profiles');
});

interface Answer {
  status: number;
  body: unknown;
  text: string;
}

async function get(path: string, cookie = t.owner): Promise<Answer> {
  const response = await t.api.request('GET', path, { cookie });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text), text };
}

async function ok<S extends z.ZodType>(schema: S, path: string, cookie = t.owner): Promise<z.infer<S>> {
  const answer = await get(path, cookie);
  expect(answer.status, `${path}: ${answer.text}`).toBe(200);
  return schema.parse(answer.body);
}

const codeOf = (answer: Answer) => z.object({ code: z.string() }).parse(answer.body).code;

/** Publishes `facts` on `t.slug`: version 1 by onboarding (no profile), next ones by `POST /api/projects/:slug/config/publish`. */
async function publish(facts: Fact[]): Promise<number> {
  const config: Config = { ...testConfig(), facts };
  const { rows } = await superuser().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM config_versions WHERE project_id = $1',
    [t.projectId],
  );
  if ((rows[0]?.n ?? 0) === 0) {
    await publishV1(t.api, t.owner, superuser(), { ...config, draft_profiles: [] }, true, t.slug);
  } else {
    const draftRevision = await putDraft(t.api, t.owner, { ...config, draft_profiles: [] }, t.slug);
    const response = await t.api.request('POST', `${projectBase()}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: draftRevision },
    });
    expect(response.status, await response.clone().text()).toBe(201);
  }
  const { rows: version } = await superuser().query<{ v: number }>(
    'SELECT config_version AS v FROM projects WHERE id = $1',
    [t.projectId],
  );
  return version[0]?.v ?? 0;
}

const choice = (value: string): StoredFactValue => (value === 'unknown' ? { value } : { value, source: 's1' });
const yesNo = (value: boolean | 'unknown'): StoredFactValue =>
  value === 'unknown' ? { value } : { value, source: 's1' };
const multi = (...keys: string[]): StoredFactValue =>
  keys.length === 0 ? { value: 'unknown' } : { values: keys.map((key) => ({ key, source: 's1' })) };
const texts = (...values: string[]): StoredFactValue =>
  values.length === 0 ? { value: 'unknown' } : { values: values.map((value) => ({ value, source: 's1' })) };

interface EnrichedValues {
  facts: Record<string, StoredFactValue>;
  configVersion: number;
  employer?: { name: string; domain: string } | 'unknown';
  overrides?: Parameters<typeof makePerson>[1];
}

/** A person of the audience in `done`, with these facts, enriched with this version. */
async function enriched(values: EnrichedValues): Promise<PersonRow> {
  const person = await makePerson(t.writer, { projectId: t.projectId, ...values.overrides }, { now: now() });
  const employer = values.employer ?? { name: 'Acme', domain: 'acme.example' };
  await makeEnrichment(
    t.writer,
    {
      projectId: t.projectId,
      personId: person.id,
      configVersion: values.configVersion,
      payload: makePayload({
        employer: employer === 'unknown' ? 'unknown' : { ...employer, source: 's1' },
        facts: values.facts,
      }),
    },
    { now: now() },
  );
  return person;
}

/** E14 (an owner relaunches the person): `done` → `pending`, its projections kept. */
async function relaunch(personId: number): Promise<void> {
  const { rows } = await superuser().query<{ project_id: number }>('SELECT project_id FROM people WHERE id = $1', [
    personId,
  ]);
  await t.writer.transaction((tx) =>
    applyPersonEvent(tx, new RecordingJobSink(), {
      projectId: rows[0]?.project_id ?? t.projectId,
      personId,
      event: { type: 'relaunched', actor: owner },
      now: now(),
    }),
  );
}

async function fact(key: string, repo?: number): Promise<FactDistribution> {
  return ok(
    factDistributionSchema,
    `${projectBase()}/reports/fact?fact=${key}${repo === undefined ? '' : `&repo=${repo}`}`,
  );
}

/** The bars as `[kind or key, count]`, in their order. */
function bars(view: FactDistribution): Array<[string, number]> {
  return view.bars.map((bar) => [bar.kind === 'value' ? bar.key : bar.kind, bar.count]);
}

const recompute = () => t.writer.transaction((tx) => recomputeCompanies(tx, t.projectId, now()));
const refreshViews = () => t.writer.transaction((tx) => refreshRepoCounts(tx, now()));

// ---------------------------------------------------------------------------
// T18.1 to T18.6: the golden set of test/golden/reports.ts
// ---------------------------------------------------------------------------

describe('the golden set of the reports (T18.1 to T18.6)', () => {
  let g: GoldenWorld;

  beforeEach(async () => {
    await superuser().query(
      `UPDATE projects
       SET repo_full_name = 'acme/alpha', stargazer_count_api = 40, created_at = '2026-01-15T00:00:00.000Z'
       WHERE id = $1`,
      [t.projectId],
    );
    await publish(goldenFacts);
    g = await writeReportsGolden(t.writer, now(), t.projectId);
    await recompute();
  });

  const id = (name: string) => g.people[name] ?? 0;

  it('T18.1 the dashboard: KPI, order of the cards, curve, countries, top of the companies, overlap card, latest stargazers, for a member too', async () => {
    const view = await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`, member);
    expect(view.projectHasEnriched).toBe(true);
    expect(view.kpis).toEqual(goldenKpis);
    expect(view.highlighted).toEqual([]);
    expect(view.cards).toEqual(['overlap', 'companies', 'fact:roles', 'fact:decision_maker', 'fact:company_size']);
    expect(view.scope.own.map((repo) => repo.fullName)).toEqual(['acme/alpha']);
    expect(view.scope.compare.map((repo) => repo.fullName)).toEqual(['other/x', 'other/y']);
    expect(view.curve?.repo.fullName).toBe('acme/alpha');
    expect(view.curve?.trackedSince).toBe('2026-01-15T00:00:00.000Z');
    expect(view.curve?.points.map((point) => [point.at, point.value])).toEqual(goldenCurve);
    expect(view.curve?.scale).toBe(1);
    expect(view.curve?.tooFew).toEqual([]);
    expect(view.countries).toEqual({
      located: 12,
      top: [
        { code: 'FR', count: 5 },
        { code: 'US', count: 3 },
        { code: 'DE', count: 2 },
        { code: 'GB', count: 1 },
        { code: 'JP', count: 1 },
      ],
    });
    expect(view.companies).toEqual({
      people: 8,
      total: 3,
      top: [
        { key: 'acme.example', name: 'Acme', count: 3, hasPage: true },
        { key: 'initech.example', name: 'Initech', count: 3, hasPage: true },
        { key: 'globex.example', name: 'Globex', count: 2, hasPage: true },
      ],
    });
    expect(view.cohorts).toEqual({
      quarters: [
        { start: '2026-01-01T00:00:00.000Z', enriched: 0 },
        { start: '2026-04-01T00:00:00.000Z', enriched: 0 },
        { start: '2026-07-01T00:00:00.000Z', enriched: 3 },
        { start: '2026-10-01T00:00:00.000Z', enriched: 4 },
      ],
      byRole: {
        roles: [
          { key: 'founder', counts: [0, 0, 1, 2] },
          { key: 'cto', counts: [0, 0, 0, 2] },
          { key: 'backend', counts: [0, 0, 1, 1] },
        ],
        others: [0, 0, 1, 0],
      },
    });
    expect(view.overlap).toEqual({
      listsRead: 11,
      repos: [
        { repo: expect.objectContaining({ fullName: 'other/x' }), count: 7 },
        { repo: expect.objectContaining({ fullName: 'other/y' }), count: 5 },
      ],
    });
    expect(view.recent.map((person) => [person.login, person.starredAt.slice(0, 10), person.repos])).toEqual([
      ['g14', '2026-11-15', ['acme/alpha']],
      ['g1', '2026-11-10', ['acme/alpha']],
      ['g2', '2026-11-01', ['acme/alpha']],
      ['g3', '2026-10-20', ['acme/alpha']],
      ['g13', '2026-10-01', ['acme/alpha']],
      ['g4', '2026-09-15', ['acme/alpha']],
    ]);
    expect(view.recent[1]).toMatchObject({
      personId: id('g1'),
      name: 'Person g1',
      employerName: 'Acme',
      countryCode: 'FR',
      enrichState: 'done',
    });
    // The golden profile: g1 high, g2 medium, g10 (pending, relaunched with its score) low; g15 (suspect) left out.
    expect(view.profiles).toEqual({
      base: 14,
      profiles: [
        {
          profileId: g.profile,
          name: 'Golden profile',
          high: 1,
          medium: 1,
          low: 1,
          unknown: 0,
          stale: 0,
          unscored: 11,
        },
      ],
    });
  });

  it('T18.1 the distributions by fact of the dashboard (whole audience, enriched people only)', async () => {
    expect(bars(await fact('roles'))).toEqual([
      ['founder', 3],
      ['cto', 3],
      ['backend', 3],
      ['unknown', 1],
    ]);
    expect(await fact('roles')).toMatchObject({ type: 'multi', scope: 'person', base: 9, not_searched: 0 });
    expect(bars(await fact('decision_maker'))).toEqual([
      ['true', 5],
      ['false', 3],
      ['unknown', 1],
    ]);
    const size = await fact('company_size');
    expect([size.scope, size.base, bars(size)]).toEqual([
      'company',
      9,
      [
        ['small', 5],
        ['large', 3],
        ['unknown', 1],
      ],
    ]);
  });

  it('T18.1 the audience of the project repository: counts, months, people of a small group, « ce qui distingue », cohorts', async () => {
    const view = await ok(repoAudienceViewSchema, `${projectBase()}/reports/repo`);
    expect(view).toMatchObject({
      publicStars: 40,
      audience: 14,
      enriched: 9,
      stargazers: 15,
      suspects: 1,
      new30Days: 4,
      withEmployer: 8,
      listsRead: 11,
      coverage: { complete: 10, capped: 1, hidden: 1, pending: 2 },
      scale: 1,
      starredBefore: { before: 0, both: 0, own: null },
    });
    expect(view.months.map((point) => point.at)).toEqual(goldenMonths);
    expect(view.months.map((point) => point.value)).toEqual([1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 3]);
    expect(view.people?.map((person) => person.login)).toEqual([
      'g14',
      'g1',
      'g2',
      'g3',
      'g13',
      'g4',
      'g5',
      'g6',
      'g7',
      'g8',
      'g9',
      'g10',
      'g11',
      'g12',
    ]);
    expect(view.distinguish).toEqual({
      compare: expect.objectContaining({ id: g.repos.x }),
      withBase: 6,
      withoutBase: 3,
      rows: [
        { key: 'founder', with: 2, without: 1 },
        { key: 'cto', with: 2, without: 1 },
        { key: 'backend', with: 2, without: 1 },
      ],
    });
    expect(view.cohorts).toEqual({
      quarters: [
        { start: '2026-01-01T00:00:00.000Z', enriched: 0 },
        { start: '2026-04-01T00:00:00.000Z', enriched: 0 },
        { start: '2026-07-01T00:00:00.000Z', enriched: 3 },
        { start: '2026-10-01T00:00:00.000Z', enriched: 4 },
      ],
      byRole: {
        roles: [
          { key: 'founder', counts: [0, 0, 1, 2] },
          { key: 'cto', counts: [0, 0, 0, 2] },
          { key: 'backend', counts: [0, 0, 1, 1] },
        ],
        others: [0, 0, 1, 0],
      },
    });
    expect(view.languages).toEqual({
      base: 14,
      top: [
        { language: 'Go', count: 4 },
        { language: 'Rust', count: 2 },
        { language: 'TypeScript', count: 1 },
      ],
    });
  });

  it('T18.1 the audience of a comparison repository: the lists read, the order of the stars against the project repository', async () => {
    const view = await ok(repoAudienceViewSchema, `${projectBase()}/reports/repo?repo=${g.repos.x}`);
    expect(view).toMatchObject({
      publicStars: 1000,
      audience: 7,
      enriched: 6,
      stargazers: 8,
      suspects: 1,
      starredBefore: { before: 2, both: 7, own: expect.objectContaining({ id: g.repos.a }) },
      distinguish: null,
    });
    expect(view.months.map((point) => point.value)).toEqual([1, 1, 0, 1, 0, 0, 0, 0, 1, 0, 1, 2]);
    expect(view.people).toHaveLength(7);
  });

  it('T18.1 the overlap: UpSet, intersections and their order, matrix (compare x compare null), coverage, the selected intersection against the rest', async () => {
    const { a, x, y } = g.repos;
    const view = await ok(overlapViewSchema, `${projectBase()}/reports/overlap?repos=${x},${y}&selected=${x}`);
    expect(view).toMatchObject({ base: 11, pivotBase: 11, scale: 1 });
    expect(view.coverage).toEqual({ complete: 10, capped: 1, hidden: 1, pending: 2 });
    expect(view.repos.map((repo) => [repo.id, repo.audience, repo.publicStars])).toEqual([
      [a, 11, 40],
      [x, 7, 1000],
      [y, 5, 400],
    ]);
    expect(view.upset).toEqual([
      { repos: [a, x, y], count: 4 },
      { repos: [a], count: 3 },
      { repos: [a, x], count: 3 },
      { repos: [a, y], count: 1 },
    ]);
    expect(view.intersections).toEqual([
      {
        with: x,
        count: 7,
        order: [
          { kind: 'other_first', other: x, count: 2 },
          { kind: 'pivot_first', other: x, count: 0 },
          { kind: 'same_week', other: x, count: 5 },
        ],
      },
      {
        with: y,
        count: 5,
        order: [
          { kind: 'other_first', other: y, count: 2 },
          { kind: 'pivot_first', other: y, count: 0 },
          { kind: 'same_week', other: y, count: 3 },
        ],
      },
      {
        with: 'all',
        count: 4,
        order: [
          { kind: 'pivot_last', other: null, count: 1 },
          { kind: 'pivot_middle', other: null, count: 0 },
          { kind: 'pivot_first', other: null, count: 0 },
          { kind: 'pivot_same_week', other: null, count: 1 },
          { kind: 'all_same_week', other: null, count: 2 },
        ],
      },
    ]);
    expect(view.matrix).toEqual([
      {
        row: a,
        cells: [
          { col: x, count: 7 },
          { col: y, count: 5 },
        ],
      },
      {
        row: x,
        cells: [
          { col: a, count: 7 },
          { col: y, count: null },
        ],
      },
      {
        row: y,
        cells: [
          { col: a, count: 5 },
          { col: x, count: null },
        ],
      },
    ]);
    const selection = view.selection;
    expect(selection).toMatchObject({ with: x, total: 7, enriched: 6, rest: { total: 4, enriched: 2 } });
    expect(selection?.roles).toEqual({
      base: 6,
      bars: [
        { kind: 'value', key: 'founder', count: 2 },
        { kind: 'value', key: 'cto', count: 2 },
        { kind: 'value', key: 'backend', count: 2 },
        { kind: 'unknown', count: 1 },
      ],
    });
    expect(selection?.rest.roles).toEqual({
      base: 2,
      bars: [
        { kind: 'value', key: 'cto', count: 1 },
        { kind: 'value', key: 'backend', count: 1 },
        { kind: 'unknown', count: 0 },
      ],
    });
    expect(selection?.people.map((person) => person.login)).toEqual(['g1', 'g2', 'g3', 'g13', 'g5', 'g9', 'g11']);
    expect(selection?.people[0]?.stars).toEqual([
      { repo: a, at: '2026-11-10T12:00:00.000Z' },
      { repo: x, at: '2026-11-12T12:00:00.000Z' },
    ]);
    // Without `repos` nor `selected`: pivot only, base is the full audience (g1 to g14), lists not read included.
    const plain = await ok(overlapViewSchema, `${projectBase()}/reports/overlap`);
    expect(plain.selection).toBeNull();
    expect(plain.base).toBe(14);
  });

  it('T18.1 the overlap refuses a repository twice, more than 11 comparison repos, pivot parameter, selection not chosen; an unknown repository is not_found', async () => {
    const { a, x, y } = g.repos;
    const refused = [
      `repos=${x},${x}`,
      `repos=${x},${y},${y}`,
      `repos=${Array.from({ length: 12 }, (_, k) => k + 1).join(',')}`,
      `repos=${x}&pivot=${a}`,
      `repos=${x}&selected=${y}`,
      `selected=all`,
      `repos=${x}&other=1`,
    ];
    for (const query of refused) {
      const answer = await get(`${projectBase()}/reports/overlap?${query}`);
      expect([query, answer.status, codeOf(answer)]).toEqual([query, 400, 'validation']);
    }
    const unknown = await get(`${projectBase()}/reports/overlap?repos=999`);
    expect([unknown.status, codeOf(unknown)]).toEqual([404, 'not_found']);
  });

  it('T18.1 the geography: countries and their first cities; filtered via geo?filter=; legacy role and repo parameters rejected (#128, #129)', async () => {
    const all = await ok(geoViewSchema, `${projectBase()}/reports/geo`);
    expect([all.base, all.located]).toEqual([14, 12]);
    expect(all.countries).toEqual([
      {
        code: 'FR',
        count: 5,
        cities: [
          { city: 'Paris', count: 3 },
          { city: 'Lyon', count: 1 },
          { city: 'Nice', count: 1 },
        ],
      },
      {
        code: 'US',
        count: 3,
        cities: [
          { city: 'New York', count: 2 },
          { city: 'San Francisco', count: 1 },
        ],
      },
      { code: 'DE', count: 2, cities: [{ city: 'Berlin', count: 2 }] },
      { code: 'GB', count: 1, cities: [{ city: 'London', count: 1 }] },
      { code: 'JP', count: 1, cities: [{ city: 'Tokyo', count: 1 }] },
    ]);
    const foundersFilter = encodeURIComponent(JSON.stringify({ facts: { roles: { values: ['founder'] } } }));
    const founders = await ok(geoViewSchema, `${projectBase()}/reports/geo?filter=${foundersFilter}`);
    expect([founders.base, founders.located, founders.countries]).toEqual([
      3,
      3,
      [
        {
          code: 'FR',
          count: 2,
          cities: [
            { city: 'Nice', count: 1 },
            { city: 'Paris', count: 1 },
          ],
        },
        { code: 'US', count: 1, cities: [{ city: 'New York', count: 1 }] },
      ],
    ]);
    for (const query of [
      'role=founder',
      'role=nope',
      'role=Founder',
      `repo=${g.repos.x}`,
      'repo=0',
      'repo=999',
      'other=1',
    ]) {
      const answer = await get(`${projectBase()}/reports/geo?${query}`);
      expect([query, answer.status, codeOf(answer)]).toEqual([query, 400, 'validation']);
    }
  });

  it('T18.1 the top of the repositories (audience_repo_counts, with its date) and the companies of the dashboard', async () => {
    const before = await ok(topReposViewSchema, `${projectBase()}/reports/top-repos`);
    expect([before.computedAt, before.repos]).toEqual([null, []]);
    await refreshViews();
    const view = await ok(topReposViewSchema, `${projectBase()}/reports/top-repos`);
    expect(view.computedAt).toBe(now().toISOString());
    expect(view.listsRead).toBe(11);
    // The view counts every star read of the audience, a list now hidden included (g6 on X).
    expect(view.repos.map((repo) => [repo.fullName, repo.count, repo.followed])).toEqual([
      ['other/x', 8, g.repos.x],
      ['other/y', 5, g.repos.y],
    ]);
    expect((await get(`${projectBase()}/reports/top-repos?x=1`)).status).toBe(400);
  });

  it('T18.2 suspects out of the base and counted in « dont suspects »; a correction wins over the current enrichment; « à revoir » ignored', async () => {
    const dashboard = await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`);
    expect([dashboard.kpis.stargazers, dashboard.kpis.suspects, dashboard.kpis.audience]).toEqual([15, 1, 14]);
    // g15 (suspect, founder) and g8 (to_review, cto) are in no bar.
    expect(bars(await fact('roles'))).toEqual([
      ['founder', 3],
      ['cto', 3],
      ['backend', 3],
      ['unknown', 1],
    ]);
    await setOverride(
      t.writer,
      { personId: id('g2'), field: 'facts.decision_maker', entry: { value: true }, actor: owner },
      { now: now() },
    );
    expect(bars(await fact('decision_maker'))).toEqual([
      ['true', 6],
      ['false', 2],
      ['unknown', 1],
    ]);
  });

  it('T18.3 a group of fewer than 30 people: the people instead of the charts; 30 people: no list', async () => {
    const small = await makeProject(t.writer, {
      slug: 'small',
      repoFullName: 'acme/small',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const people: PersonRow[] = [];
    for (let n = 0; n < 30; n += 1) {
      const person = await makePerson(t.writer, { projectId: small.id, login: `s${n}` }, { now: now() });
      people.push(person);
      if (n < 29) await makeStar(t.writer, { projectId: small.id, personId: person.id });
    }
    const listed = await ok(repoAudienceViewSchema, '/api/projects/small/reports/repo');
    expect([listed.audience, listed.people?.length]).toEqual([29, 29]);
    // A listed person: name, employer, country, state; no email, no role, no fit.
    expect(Object.keys(listed.people?.[0] ?? {}).sort()).toEqual(
      ['countryCode', 'employerName', 'enrichState', 'githubId', 'login', 'name', 'personId'].sort(),
    );
    await makeStar(t.writer, { projectId: small.id, personId: people[29]?.id ?? 0 });
    const charted = await ok(repoAudienceViewSchema, '/api/projects/small/reports/repo');
    expect([charted.audience, charted.people]).toEqual([30, null]);
  });

  it('T18.4 the overlap reads the lists complete or capped, the coverage exact; the denominator of a comparison repository is its public count; repo and companies?repo= count the same people', async () => {
    const { x } = g.repos;
    const overlap = async () =>
      (await ok(overlapViewSchema, `${projectBase()}/reports/overlap?repos=${x}`)).repos.find(
        (repo) => repo.mode === 'compare' && repo.id === x,
      );
    const audience = async () => (await ok(repoAudienceViewSchema, `${projectBase()}/reports/repo?repo=${x}`)).audience;
    const companies = async () =>
      (await ok(companyListViewSchema, `${projectBase()}/companies?repo=${x}`)).items.map((item) => [
        item.key,
        item.stargazers,
      ]);
    expect(await overlap()).toMatchObject({ audience: 7, publicStars: 1000 });
    expect(await audience()).toBe(7);
    // Acme: g1, g2, g11; Globex: g3; Initech: g13 (g6, Initech, has X in a hidden list).
    expect(await companies()).toEqual([
      ['acme.example', 3],
      ['globex.example', 1],
      ['initech.example', 1],
    ]);
    for (const state of ['hidden', 'pending']) {
      await superuser().query('UPDATE starred_reads SET state = $2 WHERE person_id = $1', [id('g2'), state]);
      expect((await overlap())?.audience, state).toBe(6);
      expect(await audience(), state).toBe(6);
      expect((await companies())[0], state).toEqual(['acme.example', 2]);
    }
    const coverage = (await ok(overlapViewSchema, `${projectBase()}/reports/overlap?repos=${x}`)).coverage;
    expect(coverage).toEqual({ complete: 9, capped: 1, hidden: 1, pending: 3 });
  });

  it('T18.5 a correction, a validation or a deletion is seen by the reports as soon as its transaction is committed', async () => {
    const roles = async () => bars(await fact('roles'));
    await setOverride(
      t.writer,
      { personId: id('g5'), field: 'facts.roles', entry: { value: ['founder'] }, actor: owner },
      { now: now() },
    );
    expect(await roles()).toEqual([
      ['founder', 4],
      ['cto', 3],
      ['backend', 3],
      ['unknown', 0],
    ]);
    const validated = await t.api.request('POST', `${projectBase()}/enrichments/${g.toReview}/validate`, {
      cookie: t.owner,
    });
    expect(validated.status).toBe(200);
    expect(await roles()).toEqual([
      ['founder', 4],
      ['cto', 4],
      ['backend', 3],
      ['unknown', 0],
    ]);
    await excludePerson(t.writer, id('g1'), { now: now() });
    expect(await roles()).toEqual([
      ['founder', 3],
      ['cto', 3],
      ['backend', 3],
      ['unknown', 0],
    ]);
    expect((await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`)).kpis.audience).toBe(13);
  });

  it('T18.6 an unresolved alert is a banner for every member; resolved, no more banner', async () => {
    const scope = { projectId: t.projectId };
    expect(await ok(alertBannerViewSchema, `${projectBase()}/alerts`, member)).toEqual({ alerts: [] });
    await t.writer.transaction((tx) =>
      raiseAlert(
        tx,
        new RecordingJobSink(),
        { scope, kind: 'repo_lookup_failed', key: 'acme/missing', detail: { repo: 'acme/missing' } },
        now(),
      ),
    );
    const raised = await ok(alertBannerViewSchema, `${projectBase()}/alerts`, member);
    expect(raised.alerts).toEqual([
      {
        kind: 'repo_lookup_failed',
        key: 'acme/missing',
        detail: { repo: 'acme/missing' },
        firstAt: now().toISOString(),
        lastAt: now().toISOString(),
      },
    ]);
    await t.writer.transaction((tx) => resolveAlert(tx, scope, 'repo_lookup_failed', 'acme/missing', now()));
    expect(await ok(alertBannerViewSchema, `${projectBase()}/alerts`)).toEqual({ alerts: [] });
  });
});

// ---------------------------------------------------------------------------
// T18.10 to T18.13: the distributions by fact (#106)
// ---------------------------------------------------------------------------

const template = testConfig().facts;
function starting(key: string): Fact {
  const found = template.find((item) => item.key === key);
  if (found === undefined) throw new Error(`no fact ${key}`);
  return found;
}
/** A fact that none of the tests reads: the configuration « v0 » of the fiche. */
const other: Fact = { key: 'blog', label: 'Blog', description: 'Writes a blog.', type: 'bool', scope: 'person' };

describe('T18.10 unknown values and facts not searched (#82, #106)', () => {
  it('T18.10 company_size and industry: the bar unknown last with 5, base 10, not_searched 2, the bars add up to 10', async () => {
    const v1 = await publish([other]);
    const v2 = await publish([other, starting('company_size'), starting('industry')]);
    const values: Array<[string, string]> = [
      ['11-50', 'saas'],
      ['11-50', 'saas'],
      ['11-50', 'saas'],
      ['51-200', 'fintech'],
      ['51-200', 'fintech'],
    ];
    for (const [size, industry] of values) {
      await enriched({ configVersion: v2, facts: { company_size: choice(size), industry: choice(industry) } });
    }
    for (let n = 0; n < 4; n += 1) {
      await enriched({ configVersion: v2, facts: { company_size: choice('unknown'), industry: choice('unknown') } });
    }
    // A freelance without employer: its values are unknown.
    await enriched({
      configVersion: v2,
      employer: 'unknown',
      facts: { company_size: choice('unknown'), industry: choice('unknown') },
    });
    for (let n = 0; n < 2; n += 1) await enriched({ configVersion: v1, facts: { blog: yesNo(true) } });
    for (const key of ['company_size', 'industry']) {
      const view = await fact(key);
      expect([key, view.base, view.not_searched, view.bars.at(-1)]).toEqual([
        key,
        10,
        2,
        { kind: 'unknown', count: 5 },
      ]);
      expect(view.bars.reduce((sum, bar) => sum + bar.count, 0)).toBe(10);
    }
    expect(bars(await fact('company_size'))).toEqual([
      ['11-50', 3],
      ['51-200', 2],
      ['unknown', 5],
    ]);
  });
});

describe('T18.11 configuration changed (#86, #106)', () => {
  it('T18.11 the bars of a choice follow the order of the options; a removed option forms « Retiré » before « Non déterminé »; a renamed option keeps its key', async () => {
    const v1 = await publish([starting('company_size'), starting('industry')]);
    const people: Array<[string, string]> = [
      ['5000+', 'fintech'],
      ['5000+', 'saas'],
      ['11-50', 'saas'],
      ['51-200', 'saas'],
      ['51-200', 'ai'],
      ['51-200', 'ai'],
      ['2-10', 'media'],
      ['unknown', 'unknown'],
      ['11-50', 'fintech'],
      ['201-1000', 'fintech'],
    ];
    for (const [size, industry] of people) {
      await enriched({ configVersion: v1, facts: { company_size: choice(size), industry: choice(industry) } });
    }
    expect(bars(await fact('company_size'))).toEqual([
      ['2-10', 1],
      ['11-50', 2],
      ['51-200', 3],
      ['201-1000', 1],
      ['5000+', 2],
      ['unknown', 1],
    ]);
    expect(bars(await fact('industry'))).toEqual([
      ['saas', 3],
      ['media', 1],
      ['fintech', 3],
      ['ai', 2],
      ['unknown', 1],
    ]);
    const size = starting('company_size');
    const industry = starting('industry');
    await publish([
      {
        ...size,
        options: (size.options ?? [])
          .filter((option) => option.key !== '5000+')
          .map((option) => (option.key === '11-50' ? { ...option, label: '11 to 50 people' } : option)),
      },
      { ...industry, options: (industry.options ?? []).filter((option) => option.key !== 'media') },
    ]);
    expect(bars(await fact('company_size'))).toEqual([
      ['2-10', 1],
      ['11-50', 2],
      ['51-200', 3],
      ['201-1000', 1],
      ['removed', 2],
      ['unknown', 1],
    ]);
    expect(bars(await fact('industry'))).toEqual([
      ['saas', 3],
      ['fintech', 3],
      ['ai', 2],
      ['removed', 1],
      ['unknown', 1],
    ]);
    // The label is the one of the published configuration, which the console writes from the key.
    const state = await t.api.request('GET', `${projectBase()}/config`, { cookie: t.owner });
    expect(JSON.stringify(await state.json())).toContain('11 to 50 people');
  });
});

describe('T18.12 a distribution of company facts (#106), golden set written by hand', () => {
  const stage = (options: string[]): Fact => ({
    key: 'stage',
    label: 'Stage',
    description: 'The stage of the company.',
    type: 'choice',
    scope: 'company',
    options: options.map((key) => ({ key, label: key })),
  });
  const selfHosted: Fact = {
    key: 'self_hosted',
    label: 'Self-hosted',
    description: 'Runs its own tools.',
    type: 'bool',
    scope: 'company',
  };
  const tools: Fact = {
    key: 'tools',
    label: 'Tools',
    description: 'The tools it uses.',
    type: 'list',
    scope: 'company',
  };
  let r: number;

  beforeEach(async () => {
    const v0 = await publish([other]);
    const v1 = await publish([stage(['startup', 'scaleup', 'established']), selfHosted, tools]);
    const github = await makeGithubRepo(t.writer, { fullName: 'other/r' });
    const compare = await makeCompareRepo(t.writer, {
      projectId: t.projectId,
      fullName: 'other/r',
      githubRepoId: github.id,
    });
    r = compare.id;
    const table: Array<[string, StoredFactValue, StoredFactValue, StoredFactValue]> = [
      ['p1', choice('startup'), yesNo(true), texts('Alpha', 'Beta')],
      ['p2', choice('startup'), yesNo(true), texts('alpha')],
      ['p3', choice('scaleup'), yesNo(false), texts('Gamma')],
      ['p4', choice('scaleup'), yesNo(false), texts()],
      ['p5', choice('scaleup'), yesNo('unknown'), texts('Beta')],
      ['p6', choice('established'), yesNo(true), texts('Beta', 'Gamma')],
      ['p7', choice('established'), yesNo(false), texts()],
      ['p8', choice('scaleup'), yesNo(true), texts('Delta')],
      ['p9', choice('unknown'), yesNo('unknown'), texts()],
      ['p10', choice('unknown'), yesNo(false), texts('Delta')],
      ['p11', choice('startup'), yesNo(true), texts('Alpha')],
    ];
    const made = new Map<string, PersonRow>();
    for (const [name, stageValue, selfHostedValue, toolsValue] of table) {
      const person =
        name === 'p9'
          ? await enriched({ configVersion: v0, facts: { blog: yesNo(true) }, overrides: { login: name } })
          : await enriched({
              configVersion: v1,
              facts: { stage: stageValue, self_hosted: selfHostedValue, tools: toolsValue },
              overrides: { login: name },
            });
      made.set(name, person);
      await makeStar(t.writer, { projectId: t.projectId, personId: person.id });
      const n = Number(name.slice(1));
      await makeStarredRead(t.writer, {
        projectId: t.projectId,
        personId: person.id,
        state: n <= 5 ? 'complete' : 'pending',
      });
      if (n <= 5) await makeAudienceStar(t.writer, { projectId: t.projectId, personId: person.id, repoId: github.id });
    }
    // p8: employer changed by a correction, without decision (company_facts_pending).
    const globex = { name: 'Globex', domain: 'globex.example' };
    await setOverride(
      t.writer,
      { personId: made.get('p8')?.id ?? 0, field: 'employer', entry: { value: globex }, actor: owner },
      { now: now() },
    );
    // p11: employer changed by a correction, then the decision clear (model §4.6).
    const p11 = made.get('p11')?.id ?? 0;
    await setOverride(
      t.writer,
      { personId: p11, field: 'employer', entry: { value: globex }, actor: owner },
      { now: now() },
    );
    await setOverride(
      t.writer,
      {
        personId: p11,
        field: 'company_facts',
        entry: [
          {
            decision: 'clear',
            from_employer_key: 'acme.example',
            from_employers: [{ name: 'Acme', domain: 'acme.example' }],
            to_employer_key: 'globex.example',
            to_employer: globex,
            by: owner,
            at: now().toISOString(),
          },
        ],
        actor: owner,
      },
      { now: now() },
    );
    // A person pending and a suspect, both startup: never counted.
    const waiting = await enriched({
      configVersion: v1,
      facts: { stage: choice('startup'), self_hosted: yesNo(true), tools: texts('Alpha') },
    });
    await relaunch(waiting.id);
    const suspect = await enriched({
      configVersion: v1,
      facts: { stage: choice('startup'), self_hosted: yesNo(true), tools: texts('Alpha') },
      overrides: { suspectAuto: true },
    });
    for (const person of [waiting, suspect]) {
      await makeStar(t.writer, { projectId: t.projectId, personId: person.id });
      await makeStarredRead(t.writer, { projectId: t.projectId, personId: person.id, state: 'complete' });
      await makeAudienceStar(t.writer, { projectId: t.projectId, personId: person.id, repoId: github.id });
    }
    // The published version 2: `established` removed.
    await publish([stage(['startup', 'scaleup']), selfHosted, tools]);
  });

  it('T18.12 on project repo: base 10 (p11 included), not_searched 1; stage, self_hosted and tools in the order of display', async () => {
    const stageView = await fact('stage');
    expect([stageView.scope, stageView.base, stageView.not_searched]).toEqual(['company', 10, 1]);
    expect(bars(stageView)).toEqual([
      ['startup', 2],
      ['scaleup', 3],
      ['removed', 2],
      ['unknown', 3],
    ]);
    const selfHostedView = await fact('self_hosted');
    expect([selfHostedView.base, selfHostedView.not_searched, bars(selfHostedView)]).toEqual([
      10,
      1,
      [
        ['true', 3],
        ['false', 4],
        ['unknown', 3],
      ],
    ]);
    const toolsView = await fact('tools');
    expect(toolsView.bars).toEqual([
      { kind: 'value', key: 'beta', label: 'Beta', count: 3 },
      { kind: 'value', key: 'alpha', label: 'Alpha', count: 2 },
      { kind: 'value', key: 'gamma', label: 'Gamma', count: 2 },
      { kind: 'value', key: 'delta', label: 'Delta', count: 1 },
      { kind: 'unknown', count: 4 },
    ]);
    expect([toolsView.base, toolsView.not_searched, toolsView.distinct_values]).toEqual([10, 1, 4]);
  });

  it('T18.12 tools with a limit of 2 (the parameter of packages/db): Beta 3, Alpha 2, distinct_values 4', async () => {
    const { readFactListValues } = await import('@gitaudience/db/reports/read');
    const values = await readFactListValues(
      t.writer,
      t.projectId,
      { kind: 'own' },
      { key: 'tools', scope: 'company' },
      2,
    );
    expect(values).toEqual({
      values: [
        { key: 'beta', label: 'Beta', count: 3 },
        { key: 'alpha', label: 'Alpha', count: 2 },
      ],
      distinctValues: 4,
    });
  });

  it('T18.12 on R (the lists read): base 5, not_searched 0; the bar unknown rendered at 0', async () => {
    const stageView = await fact('stage', r);
    expect([stageView.base, stageView.not_searched, bars(stageView)]).toEqual([
      5,
      0,
      [
        ['startup', 2],
        ['scaleup', 3],
        ['unknown', 0],
      ],
    ]);
    expect(bars(await fact('self_hosted', r))).toEqual([
      ['true', 2],
      ['false', 2],
      ['unknown', 1],
    ]);
    expect(bars(await fact('tools', r))).toEqual([
      ['alpha', 2],
      ['beta', 2],
      ['gamma', 1],
      ['unknown', 1],
    ]);
  });

  it('T18.12 a key absent or a text fact → validation (fact_not_distributable); an unknown repository → not_found; the base of 10 is under 30', async () => {
    await publish([
      stage(['startup', 'scaleup']),
      selfHosted,
      tools,
      { key: 'notes', label: 'Notes', description: 'Free notes.', type: 'text', scope: 'company' },
    ]);
    for (const key of ['nope', 'notes']) {
      const answer = await get(`${projectBase()}/reports/fact?fact=${key}`);
      expect([key, answer.status, answer.body]).toEqual([
        key,
        400,
        expect.objectContaining({ code: 'validation', details: { key: 'fact', check: 'fact_not_distributable' } }),
      ]);
    }
    for (const query of ['', '?fact=', '?fact=stage&repo=x', '?fact=stage&other=1']) {
      expect((await get(`${projectBase()}/reports/fact${query}`)).status, query).toBe(400);
    }
    const unknown = await get(`${projectBase()}/reports/fact?fact=stage&repo=999`);
    expect([unknown.status, codeOf(unknown)]).toEqual([404, 'not_found']);
    // T18.3: a base under 30, the console lists the people (p1 to p11 and the person pending, suspect left out).
    expect((await fact('stage')).base).toBeLessThan(30);
    expect((await ok(repoAudienceViewSchema, `${projectBase()}/reports/repo`)).people).toHaveLength(12);
  });
});

describe('T18.13 a distribution of person facts (#106), golden set written by hand', () => {
  const roles = (options: string[]): Fact => ({
    key: 'roles',
    label: 'Roles',
    description: 'The jobs of the person.',
    type: 'multi',
    scope: 'person',
    options: options.map((key) => ({ key, label: key })),
  });
  const decisionMaker: Fact = {
    key: 'decision_maker',
    label: 'Decision maker',
    description: 'Chooses.',
    type: 'bool',
    scope: 'person',
  };
  const employment: Fact = {
    key: 'employment',
    label: 'Employment',
    description: 'Employee, founder or freelance.',
    type: 'choice',
    scope: 'person',
    options: ['employee', 'founder', 'freelance'].map((key) => ({ key, label: key })),
  };

  it('T18.13 roles (multi), decision_maker (bool), employment (choice) without repository', async () => {
    const v0 = await publish([other]);
    const v1 = await publish([roles(['founder', 'cto', 'backend', 'agency', 'intern']), decisionMaker, employment]);
    const table: Array<[string[], boolean | 'unknown', string]> = [
      [['founder', 'cto'], true, 'founder'],
      [['backend'], false, 'employee'],
      [['cto'], 'unknown', 'employee'],
      [[], true, 'unknown'],
      [['founder'], false, 'freelance'],
    ];
    for (const [roleKeys, dm, job] of table) {
      await enriched({
        configVersion: v1,
        facts: { roles: multi(...roleKeys), decision_maker: yesNo(dm), employment: choice(job) },
      });
    }
    // p6: enriched without these facts, then decision_maker corrected to true by an owner.
    const p6 = await enriched({ configVersion: v0, facts: { blog: yesNo(false) } });
    await setOverride(
      t.writer,
      { personId: p6.id, field: 'facts.decision_maker', entry: { value: true }, actor: owner },
      { now: now() },
    );
    await enriched({
      configVersion: v1,
      facts: { roles: multi('agency', 'backend'), decision_maker: yesNo(false), employment: choice('employee') },
    });
    await enriched({
      configVersion: v1,
      facts: { roles: multi('agency', 'intern'), decision_maker: yesNo(true), employment: choice('freelance') },
    });
    // A person to_review with a current enrichment, and a person pending without one: in no base.
    const reviewed = await enriched({
      configVersion: v1,
      facts: { roles: multi('founder'), decision_maker: yesNo(true), employment: choice('founder') },
    });
    await relaunch(reviewed.id);
    await makeEnrichment(
      t.writer,
      {
        projectId: t.projectId,
        personId: reviewed.id,
        configVersion: v1,
        reviewState: 'to_review',
        payload: makePayload({
          facts: { roles: multi('cto'), decision_maker: yesNo(true), employment: choice('founder') },
        }),
      },
      { now: now() },
    );
    await makePerson(t.writer, { projectId: t.projectId }, { now: now() });
    await publish([roles(['founder', 'cto', 'backend']), decisionMaker, employment]);

    const rolesView = await fact('roles');
    expect([rolesView.base, rolesView.not_searched, bars(rolesView)]).toEqual([
      7,
      1,
      [
        ['founder', 2],
        ['cto', 2],
        ['backend', 2],
        ['removed', 2],
        ['unknown', 1],
      ],
    ]);
    expect(rolesView.bars.reduce((sum, bar) => sum + bar.count, 0)).toBe(9);
    const dmView = await fact('decision_maker');
    expect([dmView.base, dmView.not_searched, bars(dmView)]).toEqual([
      8,
      0,
      [
        ['true', 4],
        ['false', 3],
        ['unknown', 1],
      ],
    ]);
    const jobView = await fact('employment');
    expect([jobView.base, jobView.not_searched, bars(jobView)]).toEqual([
      7,
      1,
      [
        ['employee', 3],
        ['founder', 1],
        ['freelance', 2],
        ['unknown', 1],
      ],
    ]);
  });

  const withoutRoles: Array<[string, Fact[], number]> = [
    ['no fact roles', [decisionMaker], 400],
    [
      'roles of type text',
      [{ key: 'roles', label: 'Roles', description: 'Jobs.', type: 'text', scope: 'person' }],
      400,
    ],
    ['roles multi of scope company', [{ ...roles(['founder']), scope: 'company' }], 200],
  ];
  for (const [label, facts, geoFilterStatus] of withoutRoles) {
    it(`T18.13 ${label}: geo?role= → validation; geo?filter= → ${geoFilterStatus}; no split by role in dashboard/repo cohorts, « ce qui distingue » and overlap`, async () => {
      const version = await publish(facts);
      const github = await makeGithubRepo(t.writer, { fullName: 'other/c' });
      const compare = await makeCompareRepo(t.writer, {
        projectId: t.projectId,
        fullName: 'other/c',
        githubRepoId: github.id,
      });
      const person = await enriched({ configVersion: version, facts: {} });
      await makeStar(t.writer, { projectId: t.projectId, personId: person.id });
      await makeStarredRead(t.writer, { projectId: t.projectId, personId: person.id, state: 'complete' });
      await makeAudienceStar(t.writer, { projectId: t.projectId, personId: person.id, repoId: github.id });
      const geoLegacy = await get(`${projectBase()}/reports/geo?role=founder`);
      expect([geoLegacy.status, codeOf(geoLegacy)]).toEqual([400, 'validation']);
      const geoFiltered = await get(
        `${projectBase()}/reports/geo?filter=${encodeURIComponent(JSON.stringify({ facts: { roles: { values: ['founder'] } } }))}`,
      );
      expect(geoFiltered.status).toBe(geoFilterStatus);
      if (geoFilterStatus === 400) expect(codeOf(geoFiltered)).toBe('validation');
      else expect(geoViewSchema.parse(geoFiltered.body).base).toBe(0);
      const dashboard = await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`);
      expect(dashboard.cohorts.byRole).toBeNull();
      const repo = await ok(repoAudienceViewSchema, `${projectBase()}/reports/repo`);
      expect([repo.cohorts.byRole, repo.distinguish]).toEqual([null, null]);
      const overlap = await ok(
        overlapViewSchema,
        `${projectBase()}/reports/overlap?repos=${compare.id}&selected=${compare.id}`,
      );
      expect([overlap.selection?.total, overlap.selection?.roles, overlap.selection?.rest.roles]).toEqual([
        1,
        null,
        null,
      ]);
    });
  }
});

// ---------------------------------------------------------------------------
// T18.14 to T18.16
// ---------------------------------------------------------------------------

describe('T18.14 the counters of the target profiles (#107)', () => {
  it('T18.14 up-to-date scores by level, to recompute, not scored; archived profiles left out; each row adds up to the audience', async () => {
    const v1 = await publish(goldenFacts);
    const a = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'A', displayOrder: 1 })).profile;
    await makeTargetProfileVersion(t.writer, a.id);
    const b = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'B', displayOrder: 2 })).profile;
    const c = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'C', displayOrder: 3 })).profile;
    const scored = async (
      scores: Record<number, 'high' | 'medium' | 'low' | 'unknown'>,
      versions: Record<number, number>,
      overrides: Parameters<typeof makePerson>[1] = {},
    ) => {
      const person = await makePerson(t.writer, { projectId: t.projectId, ...overrides }, { now: now() });
      await makeEnrichment(
        t.writer,
        {
          projectId: t.projectId,
          personId: person.id,
          configVersion: v1,
          profileVersions: Object.fromEntries(Object.entries(versions).map(([key, value]) => [String(key), value])),
          payload: makePayload({
            facts: {},
            profile_scores: Object.fromEntries(Object.entries(scores).map(([key, level]) => [String(key), { level }])),
          }),
        },
        { now: now() },
      );
      return person;
    };
    await scored({ [a.id]: 'high', [b.id]: 'high' }, { [a.id]: 2, [b.id]: 1 });
    await scored({ [a.id]: 'medium' }, { [a.id]: 2 });
    await scored({ [a.id]: 'low' }, { [a.id]: 1 });
    await scored({ [a.id]: 'unknown' }, { [a.id]: 2 });
    await makePerson(t.writer, { projectId: t.projectId }, { now: now() });
    const p6 = await scored({ [c.id]: 'high' }, { [c.id]: 1 });
    await setOverride(
      t.writer,
      {
        personId: p6.id,
        field: `profiles.${a.id}`,
        entry: { level: 'high', reason: null, profile_version: 2 },
        actor: owner,
      },
      { now: now() },
    );
    await scored({ [a.id]: 'high' }, { [a.id]: 2 }, { suspectAuto: true });
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [c.id, now()]);

    const view = await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`);
    expect(view.profiles).toEqual({
      base: 6,
      profiles: [
        { profileId: a.id, name: 'A', high: 2, medium: 1, low: 0, unknown: 1, stale: 1, unscored: 1 },
        { profileId: b.id, name: 'B', high: 1, medium: 0, low: 0, unknown: 0, stale: 0, unscored: 5 },
      ],
    });
    for (const row of view.profiles.profiles) {
      expect(row.high + row.medium + row.low + row.unknown + row.stale + row.unscored).toBe(6);
    }
    await superuser().query('UPDATE target_profiles SET archived_at = $1 WHERE project_id = $2', [now(), t.projectId]);
    expect((await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`)).profiles).toEqual({
      base: 6,
      profiles: [],
    });
  });

  it('T18.14 the same figures as get_audience_stats.profiles (T19.18): both read readProfileCounts', async () => {
    const a = await profilesWorld();
    const view = await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`);
    const stats = await audienceStats();
    for (const row of view.profiles.profiles) {
      const { profileId, ...counts } = row;
      expect(stats.profiles[String(profileId)]).toEqual(counts);
    }
    expect(Object.keys(stats.profiles)).toEqual(view.profiles.profiles.map((row) => String(row.profileId)));
    expect(stats.audience).toBe(view.profiles.base);
    expect(a).toBeGreaterThan(0);
  });
});

describe('T19.18 get_audience_stats.profiles (#107)', () => {
  it('T19.18 the set of T18.14: the figures of the card; each active profile adds up to the audience; an archived profile is absent; without an active profile, profiles = {}', async () => {
    const a = await profilesWorld();
    const stats = await audienceStats();
    expect(stats).toMatchObject({ stargazers: 7, suspects: 1, audience: 6, enriched: 6, pending: 0 });
    expect(stats.profiles[String(a)]).toEqual({
      name: 'A',
      high: 2,
      medium: 1,
      low: 0,
      unknown: 1,
      stale: 1,
      unscored: 1,
    });
    expect(Object.values(stats.profiles).map((row) => row.name)).toEqual(['A', 'B']);
    for (const row of Object.values(stats.profiles)) {
      expect(row.high + row.medium + row.low + row.unknown + row.stale + row.unscored).toBe(stats.audience);
    }
    await superuser().query('UPDATE target_profiles SET archived_at = $1 WHERE project_id = $2', [now(), t.projectId]);
    expect((await audienceStats()).profiles).toEqual({});
    const reader = await t.agent(await t.token('read'));
    const refused = await reader.call('get_audience_stats', { extra: 1 });
    expect(refused.value.code).toBe('validation');
  });
});

/** `get_audience_stats` through /mcp with a token `read`. */
async function audienceStats() {
  const reader = await t.agent(await t.token('read'));
  const answer = await reader.call('get_audience_stats', {});
  expect(answer.isError, answer.text).toBe(false);
  return getAudienceStatsOutputSchema.parse(answer.value);
}

/**
 * The set of T18.14: profiles A (version 2) and B (version 1) active, C
 * archived; an audience of 6 people and a suspect scored `high` on A.
 * Returns the id of A.
 */
async function profilesWorld(): Promise<number> {
  const v1 = await publish(goldenFacts);
  const a = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'A', displayOrder: 1 })).profile;
  await makeTargetProfileVersion(t.writer, a.id);
  const b = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'B', displayOrder: 2 })).profile;
  const c = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'C', displayOrder: 3 })).profile;
  const scored = async (
    scores: Record<number, 'high' | 'medium' | 'low' | 'unknown'>,
    versions: Record<number, number>,
    overrides: Parameters<typeof makePerson>[1] = {},
  ) => {
    const person = await makePerson(t.writer, { projectId: t.projectId, ...overrides }, { now: now() });
    await makeEnrichment(
      t.writer,
      {
        projectId: t.projectId,
        personId: person.id,
        configVersion: v1,
        profileVersions: Object.fromEntries(Object.entries(versions).map(([key, value]) => [String(key), value])),
        payload: makePayload({
          facts: {},
          profile_scores: Object.fromEntries(Object.entries(scores).map(([key, level]) => [String(key), { level }])),
        }),
      },
      { now: now() },
    );
    return person;
  };
  await scored({ [a.id]: 'high', [b.id]: 'high' }, { [a.id]: 2, [b.id]: 1 });
  await scored({ [a.id]: 'medium' }, { [a.id]: 2 });
  await scored({ [a.id]: 'low' }, { [a.id]: 1 });
  await scored({ [a.id]: 'unknown' }, { [a.id]: 2 });
  await scored({}, {});
  const p6 = await scored({ [c.id]: 'high' }, { [c.id]: 1 });
  await setOverride(
    t.writer,
    {
      personId: p6.id,
      field: `profiles.${a.id}`,
      entry: { level: 'high', reason: null, profile_version: 2 },
      actor: owner,
    },
    { now: now() },
  );
  await scored({ [a.id]: 'high' }, { [a.id]: 2 }, { suspectAuto: true });
  await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [c.id, now()]);
  return a.id;
}

describe('T18.15 the highlighted reports (#111)', () => {
  const roles = goldenFacts.find((fact) => fact.key === 'roles');
  if (roles === undefined) throw new Error('the golden facts have roles');
  const notes: Fact = { key: 'notes', label: 'Notes', description: 'Free notes.', type: 'text', scope: 'person' };
  const dashboard = () => ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`);
  const stored = async () =>
    (
      await superuser().query<{ h: unknown }>('SELECT highlighted_reports AS h FROM projects WHERE id = $1', [
        t.projectId,
      ])
    ).rows[0]?.h;
  const counts = async () =>
    (
      await superuser().query<{ versions: number; passes: number }>(
        `SELECT (SELECT count(*)::int FROM config_versions WHERE project_id = $1) AS versions,
                (SELECT count(*)::int FROM sync_runs WHERE project_id = $1 AND kind = 'bulk') AS passes`,
        [t.projectId],
      )
    ).rows[0];

  it('T18.15 the chosen reports first, in their order, then the others; a publication that removes a fact removes its key in its transaction; a key of an absent or text fact is ignored', async () => {
    await publish(goldenFacts);
    const before = await counts();
    const put = await t.api.request('PUT', `${projectBase()}/highlighted-reports`, {
      cookie: t.owner,
      body: { highlighted_reports: ['fact:roles', 'overlap'] },
    });
    expect(put.status).toBe(200);
    // A display setting: no version of the configuration, no pass of requalification.
    expect(await counts()).toEqual(before);
    let view = await dashboard();
    expect(view.highlighted).toEqual(['fact:roles', 'overlap']);
    expect(view.cards).toEqual(['fact:roles', 'overlap', 'companies', 'fact:decision_maker', 'fact:company_size']);
    // A refused publication (a stale revision of the draft) changes nothing.
    const draftRevision = await putDraft(
      t.api,
      t.owner,
      {
        ...testConfig(),
        facts: goldenFacts.slice(1),
        draft_profiles: [],
      },
      t.slug,
    );
    const refused = await t.api.request('POST', `${projectBase()}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: draftRevision - 1 },
    });
    expect(refused.status).toBe(409);
    expect(await stored()).toEqual(['fact:roles', 'overlap']);
    await publish(goldenFacts.slice(1));
    expect(await stored()).toEqual(['overlap']);
    view = await dashboard();
    expect(view.highlighted).toEqual(['overlap']);
    expect(view.cards).toEqual(['overlap', 'companies', 'fact:decision_maker', 'fact:company_size']);
    // The fact comes back: its card is not highlighted again.
    await publish([roles, ...goldenFacts.slice(1), notes]);
    expect(await stored()).toEqual(['overlap']);
    // Keys written directly in the base: absent/text facts and retired evolution/geo keys are ignored, without error.
    await superuser().query('UPDATE projects SET highlighted_reports = $1 WHERE id = $2', [
      JSON.stringify(['fact:nope', 'evolution', 'geo', 'companies', 'fact:notes', 'fact:roles']),
      t.projectId,
    ]);
    view = await dashboard();
    expect(view.highlighted).toEqual(['companies', 'fact:roles']);
    expect(view.cards).toEqual(['companies', 'fact:roles', 'overlap', 'fact:decision_maker', 'fact:company_size']);
  });

  it('T18.15 an explicit empty selection is kept; a null column reads as []', async () => {
    await publish(goldenFacts);
    await superuser().query(`UPDATE projects SET highlighted_reports = '[]' WHERE id = $1`, [t.projectId]);
    expect((await dashboard()).highlighted).toEqual([]);
    await superuser().query('UPDATE projects SET highlighted_reports = NULL WHERE id = $1', [t.projectId]);
    const view = await dashboard();
    expect(view.highlighted).toEqual([]);
    expect(view.cards.slice(0, 2)).toEqual(['overlap', 'companies']);
  });
});

describe('T18.16 the end of the fit and of the tags (#106, #107)', () => {
  it('T18.16 the v15/v16 routes size, industry, company-field and unscoped /api/reports/* answer not_found; no answer of the reports has fit, tags, role, employer_size, industry, signals nor company_fields', async () => {
    for (const path of [
      '/api/reports/dashboard',
      '/api/reports/size',
      `${projectBase()}/reports/size`,
      `${projectBase()}/reports/industry`,
      `${projectBase()}/reports/company-field?field=x`,
    ]) {
      const answer = await get(path);
      expect([path, answer.status, codeOf(answer)]).toEqual([path, 404, 'not_found']);
    }
    await publish(goldenFacts);
    const g = await writeReportsGolden(t.writer, now(), t.projectId);
    await recompute();
    await refreshViews();
    const forbidden = new Set(['fit', 'tags', 'role', 'employer_size', 'industry', 'signals', 'company_fields']);
    const keys = (value: unknown, found: Set<string>): Set<string> => {
      if (Array.isArray(value)) for (const item of value) keys(item, found);
      else if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value)) {
          found.add(key);
          keys(inner, found);
        }
      }
      return found;
    };
    const { x, y } = g.repos;
    for (const path of [
      `${projectBase()}/reports/dashboard`,
      `${projectBase()}/reports/repo`,
      `${projectBase()}/reports/repo?repo=${x}`,
      `${projectBase()}/reports/fact?fact=roles`,
      `${projectBase()}/reports/fact?fact=company_size&repo=${x}`,
      `${projectBase()}/reports/overlap?repos=${x},${y}&selected=all`,
      `${projectBase()}/reports/top-repos`,
      `${projectBase()}/reports/geo?filter=${encodeURIComponent(JSON.stringify({ facts: { roles: { values: ['cto'] } } }))}`,
      `${projectBase()}/alerts`,
    ]) {
      const answer = await get(path);
      expect(answer.status, path).toBe(200);
      expect(
        [...keys(answer.body, new Set())].filter((key) => forbidden.has(key)),
        path,
      ).toEqual([]);
      expect(answer.text, path).not.toMatch(/@\w+\.example/);
    }
  });

  it('demo mode (fiche 23, v17 step 7): the routes of the reports answer without a session on the demo project', async () => {
    const demoDb = await createTestDatabase();
    try {
      await runSeed(createDb(demoDb.pool('worker')), {
        scenario: 'demo',
        seed: 1,
        now: new Date('2026-11-18T00:00:00.000Z'),
        people: 200,
        stage: 'full',
        reset: false,
      });
      const { rows } = await demoDb
        .pool('superuser')
        .query<{ id: number }>('SELECT id FROM compare_repos ORDER BY id LIMIT 1');
      const compareId = rows[0]?.id ?? 1;
      const demoApi = await bootstrapApi({ source: demoApiSource(demoDb), port: 0 });
      try {
        const origin = (await demoApi.getUrl()).replace('[::1]', 'localhost');
        const base = `${origin}/api/projects/${DEMO_PROJECT_SLUG}`;
        const checks = [
          [`${base}/reports/dashboard`, dashboardViewSchema],
          [`${base}/reports/repo`, repoAudienceViewSchema],
          [`${base}/reports/repo?repo=${compareId}`, repoAudienceViewSchema],
          [`${base}/reports/fact?fact=roles`, factDistributionSchema],
          [`${base}/reports/overlap?repos=${compareId}`, overlapViewSchema],
          [`${base}/reports/top-repos`, topReposViewSchema],
          [`${base}/reports/geo`, geoViewSchema],
          [`${base}/alerts`, alertBannerViewSchema],
        ] as const;
        for (const [url, schema] of checks) {
          const res = await fetch(url);
          expect(res.status, url).toBe(200);
          const text = await res.text();
          expect(() => schema.parse(JSON.parse(text)), url).not.toThrow();
        }
      } finally {
        await demoApi.close();
      }
    } finally {
      await demoDb.drop();
    }
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Review of step 7: a comparison repository not looked up, one snapshot per report, the removed addresses, the pool
// ---------------------------------------------------------------------------

describe('T18.17 kpis.declaredCompanies (v16, ratification of the maquettes v2)', () => {
  it('T18.17 distinct people.company_key of the audience without suspects: two of the same key count once; no key, a suspect, a gone account and a person outside the audience do not; independent of the enrichment', async () => {
    const version = await publish(testConfig().facts);
    const person = (overrides: Parameters<typeof makePerson>[1]) =>
      makePerson(t.writer, { projectId: t.projectId, ...overrides }, { now: now() });
    await person({ company: 'Acme', companyKey: 'acme' });
    await person({ company: 'ACME', companyKey: 'acme' });
    const globex = await person({ company: 'Globex', companyKey: 'globex' });
    const plain = await person({});
    await person({ company: 'Initech', companyKey: 'initech', suspectAuto: true });
    await person({ company: 'Umbrella', companyKey: 'umbrella', goneAt: now() });
    await person({ company: 'Hooli', companyKey: 'hooli', inAudience: false });
    const kpis = async () => (await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard`)).kpis;

    // An audience without enrichment nor correction of the employer.
    expect(await kpis()).toMatchObject({ declaredCompanies: 2, enriched: 0, withEmployer: 0 });
    // A correction of the employer on a person not enriched: in withEmployer (the effective employer) only.
    await setOverride(
      t.writer,
      {
        personId: plain.id,
        field: 'employer',
        entry: { value: { name: 'Globex', domain: 'globex.example' } },
        actor: owner,
      },
      { now: now() },
    );
    expect(await kpis()).toMatchObject({ declaredCompanies: 2, enriched: 0, withEmployer: 1 });
    // An enrichment whose employer differs, on the only person of its company_key: she still counts by it.
    await makeEnrichment(
      t.writer,
      {
        projectId: t.projectId,
        personId: globex.id,
        configVersion: version,
        payload: makePayload({ employer: { name: 'Other Corp', domain: 'other.example', source: 's1' } }),
      },
      { now: now() },
    );
    expect(await kpis()).toMatchObject({ declaredCompanies: 2, enriched: 1, withEmployer: 2 });
  });
});

describe('the review of step 7 (fiche 18)', () => {
  it('T18.1 a comparison repository not looked up yet (no github_repo_id): its audience is empty, over 12 months and since the start', async () => {
    await publish(goldenFacts);
    const pending = await makeCompareRepo(t.writer, {
      projectId: t.projectId,
      fullName: 'other/unknown',
      githubRepoId: null,
    });
    const person = await enriched({ configVersion: 1, facts: {} });
    await makeStarredRead(t.writer, { projectId: t.projectId, personId: person.id, state: 'complete' });
    for (const period of ['12m', 'all']) {
      const view = await ok(
        repoAudienceViewSchema,
        `${projectBase()}/reports/repo?repo=${pending.id}&period=${period}`,
      );
      expect([period, view.audience, view.enriched, view.months.every((point) => point.value === 0)]).toEqual([
        period,
        0,
        0,
        true,
      ]);
      expect(
        view.cohorts.quarters.every((quarter) => quarter.enriched === 0),
        period,
      ).toBe(true);
    }
    expect((await fact('roles', pending.id)).base).toBe(0);
  });

  /**
   * The service on the api role, whose executor commits `write` (another connection) right before the first statement
   * matching `match`, 100 ms after it is sent: the statements of the report sent before it have run by then.
   */
  function hooked(match: RegExp, write: () => Promise<void>): ReportsService {
    const dialect = new PgDialect();
    let done = false;
    const wrap = (db: Executor): Executor =>
      new Proxy(db, {
        get(target, property, receiver) {
          if (property === 'execute') {
            return async (query: SQL) => {
              if (!done && match.test(dialect.sqlToQuery(query).sql)) {
                done = true;
                await new Promise((resolve) => setTimeout(resolve, 100));
                await write();
              }
              return target.execute(query);
            };
          }
          if (property === 'transaction') {
            return (work: (tx: Executor) => Promise<unknown>, config?: unknown) =>
              // The configuration of the transaction passed on as it came.
              (target.transaction as (w: unknown, c?: unknown) => Promise<unknown>)(
                (tx: Executor) => work(wrap(tx)),
                config,
              );
          }
          const value: unknown = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    return new ReportsService(wrap(createDb(t.db.pool('api'))), t.api.clock);
  }

  it('T18.7 one snapshot per report: a person enriched while a distribution is read changes neither its bars nor its base (the bars add up to the base)', async () => {
    const version = await publish(goldenFacts);
    for (const value of [true, false, true]) {
      await enriched({ configVersion: version, facts: { decision_maker: yesNo(value) } });
    }
    const service = hooked(/AS removed/, async () => {
      await enriched({ configVersion: version, facts: { decision_maker: yesNo(true) } });
    });
    const view = await service.fact({ fact: 'decision_maker' }, t.projectId);
    expect(view.bars.reduce((sum, bar) => sum + bar.count, 0)).toBe(view.base);
    expect([view.base, view.not_searched]).toEqual([3, 0]);
  });

  it('T18.7 one snapshot per report: a person scored while the dashboard is read never makes the counters of a profile exceed the audience', async () => {
    const version = await publish(goldenFacts);
    const profile = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'P' })).profile;
    const scored = async () => {
      const person = await makePerson(t.writer, { projectId: t.projectId }, { now: now() });
      await makeEnrichment(
        t.writer,
        {
          projectId: t.projectId,
          personId: person.id,
          configVersion: version,
          profileVersions: { [String(profile.id)]: 1 },
          payload: makePayload({ facts: {}, profile_scores: { [String(profile.id)]: { level: 'high' } } }),
        },
        { now: now() },
      );
    };
    await scored();
    await scored();
    const service = hooked(/target_profiles/, scored);
    const view = await service.dashboard({ period: '12m' }, t.projectId);
    const row = view.profiles.profiles[0];
    expect(row && row.high + row.medium + row.low + row.unknown + row.stale + row.unscored).toBe(view.profiles.base);
    expect([view.profiles.base, row?.high]).toEqual([2, 2]);
  });

  it('T18.1 an address removed from a person who changed employer before companies.recompute never shows in the name of a company of the top', async () => {
    const version = await publish(goldenFacts);
    const person = await enriched({
      configVersion: version,
      facts: {},
      employer: { name: 'Lena.K@Acme.example Consulting', domain: 'lenak.example' },
      overrides: { login: 'lena' },
    });
    await recompute();
    // Since the recomputation: a correction of the employer (no recomputation yet), then the address removed (E21).
    await setOverride(
      t.writer,
      {
        personId: person.id,
        field: 'employer',
        entry: { value: { name: 'Globex', domain: 'globex.example' } },
        actor: owner,
      },
      { now: now() },
    );
    await makePersonEmail(t.writer, { personId: person.id, emailNorm: 'lena.k@acme.example', fromGithub: true });
    await removePersonEmail(t.writer, { personId: person.id, emailNorm: 'lena.k@acme.example', actor: owner });
    const { rows } = await superuser().query<{ name: string }>(
      `SELECT name FROM companies WHERE project_id = $1 AND key = 'lenak.example'`,
      [t.projectId],
    );
    expect(rows[0]?.name).toBe('Lena.K@Acme.example Consulting');
    const answer = await get(`${projectBase()}/reports/dashboard`);
    expect(answer.status).toBe(200);
    const view = dashboardViewSchema.parse(answer.body);
    expect(view.companies.top.find((company) => company.key === 'lenak.example')?.name).toBe(
      '[email removed] Consulting',
    );
    expect(answer.text.toLowerCase()).not.toContain('lena.k@acme.example');
  });

  it('T18.1 an address removed from a person (E21) appears in no report, in its name nor in an employer name; an address not removed stays visible', async () => {
    const version = await publish(goldenFacts);
    const github = await makeGithubRepo(t.writer, { fullName: 'other/c' });
    const compare = await makeCompareRepo(t.writer, {
      projectId: t.projectId,
      fullName: 'other/c',
      githubRepoId: github.id,
    });
    const person = await enriched({
      configVersion: version,
      facts: {},
      employer: { name: 'Lena.K@Acme.example Consulting', domain: 'lenak.example' },
      overrides: { name: 'Lena (lena.k@acme.example, kept@acme.example)', login: 'lena' },
    });
    await makeStar(t.writer, { projectId: t.projectId, personId: person.id });
    await makeStarredRead(t.writer, { projectId: t.projectId, personId: person.id, state: 'complete' });
    await makeAudienceStar(t.writer, { projectId: t.projectId, personId: person.id, repoId: github.id });
    await makePersonEmail(t.writer, { personId: person.id, emailNorm: 'lena.k@acme.example', fromGithub: true });
    await removePersonEmail(t.writer, { personId: person.id, emailNorm: 'lena.k@acme.example', actor: owner });
    await recompute();
    for (const path of [
      `${projectBase()}/reports/dashboard`,
      `${projectBase()}/reports/repo`,
      `${projectBase()}/reports/overlap?repos=${compare.id}&selected=${compare.id}`,
    ]) {
      const answer = await get(path);
      expect(answer.status, path).toBe(200);
      expect(answer.text.toLowerCase(), path).not.toContain('lena.k@acme.example');
      expect(answer.text, path).toContain('[email removed]');
      expect(answer.text, path).toContain('kept@acme.example');
    }
  });

  it('T18.1 a bar of a list distribution masks an address removed (E21) in its key as in its label, the keys staying distinct', async () => {
    const tools: Fact = { key: 'tools', label: 'Tools', description: 'Tools named.', type: 'list', scope: 'person' };
    const version = await publish([...goldenFacts, tools]);
    const list = (...values: string[]): StoredFactValue => ({
      values: values.map((value) => ({ value, source: 's1' })),
    });
    const one = await enriched({ configVersion: version, facts: { tools: list('Ask A@X.example', 'Plain') } });
    const two = await enriched({ configVersion: version, facts: { tools: list('ask b@x.example') } });
    for (const [person, email] of [
      [one, 'a@x.example'],
      [two, 'b@x.example'],
    ] as const) {
      await makePersonEmail(t.writer, { personId: person.id, emailNorm: email });
      await removePersonEmail(t.writer, { personId: person.id, emailNorm: email, actor: owner });
    }
    const answer = await get(`${projectBase()}/reports/fact?fact=tools`);
    expect(answer.status, answer.text).toBe(200);
    expect(answer.text.toLowerCase()).not.toMatch(/[ab]@x\.example/);
    const bars = factDistributionSchema.parse(answer.body).bars.flatMap((bar) => (bar.kind === 'value' ? [bar] : []));
    const keys = bars.map((bar) => bar.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(expect.arrayContaining(['plain', 'ask [email removed]', 'ask [email removed] (2)']));
    expect(bars.filter((bar) => (bar.label ?? '').includes('[email removed]'))).toHaveLength(2);
  });

  it('T18.1 a masked key never renames a bar left intact: the intact keys are kept, only a masked key takes a suffix', async () => {
    const tools: Fact = { key: 'tools', label: 'Tools', description: 'Tools named.', type: 'list', scope: 'person' };
    const version = await publish([...goldenFacts, tools]);
    const list = (...values: string[]): StoredFactValue => ({
      values: values.map((value) => ({ value, source: 's1' })),
    });
    // The masked value comes first (two people cite it), the intact one with the same text second.
    const one = await enriched({ configVersion: version, facts: { tools: list('Ask a@x.example') } });
    await enriched({ configVersion: version, facts: { tools: list('Ask a@x.example') } });
    await enriched({ configVersion: version, facts: { tools: list('Ask [email removed]') } });
    await makePersonEmail(t.writer, { personId: one.id, emailNorm: 'a@x.example' });
    await removePersonEmail(t.writer, { personId: one.id, emailNorm: 'a@x.example', actor: owner });
    const answer = await get(`${projectBase()}/reports/fact?fact=tools`);
    expect(answer.status, answer.text).toBe(200);
    const bars = factDistributionSchema.parse(answer.body).bars.flatMap((bar) => (bar.kind === 'value' ? [bar] : []));
    expect(bars.map((bar) => [bar.key, bar.count])).toEqual([
      ['ask [email removed] (2)', 2],
      ['ask [email removed]', 1],
    ]);
  });

  it('T18.1 the banner of the alerts refuses any parameter (validation)', async () => {
    const answer = await get(`${projectBase()}/alerts?all=1`);
    expect([answer.status, codeOf(answer)]).toEqual([400, 'validation']);
  });

  it('T18.7 the pool of the api: a report reads on one connection, four reports at most at once; another route is served while dashboards wait', async () => {
    await publish(goldenFacts);
    const lock = await superuser().connect();
    try {
      await lock.query('BEGIN');
      await lock.query('LOCK TABLE person_facts IN ACCESS EXCLUSIVE MODE');
      const dashboards = Array.from({ length: 12 }, () => get(`${projectBase()}/reports/dashboard`));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const started = performance.now();
      const config = await Promise.race([
        get(`${projectBase()}/config`).then((answer) => answer.status),
        new Promise<string>((resolve) => setTimeout(() => resolve('not served in 2 s'), 2000)),
      ]);
      expect([config, performance.now() - started < 2000]).toEqual([200, true]);
      const { rows } = await superuser().query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE usename = 'gitaudience' AND datname = current_database() AND wait_event_type = 'Lock'`,
      );
      expect(rows[0]?.n).toBe(4);
      await lock.query('COMMIT');
      expect((await Promise.all(dashboards)).map((answer) => answer.status)).toEqual(Array(12).fill(200));
    } finally {
      await lock.query('ROLLBACK').catch(() => undefined);
      lock.release();
    }
  });
});
