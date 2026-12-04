import { createDb } from '@gitaudience/db';
import { recomputeCompanies } from '@gitaudience/db/companies/write';
import { writeLastCompareStarredAt } from '@gitaudience/db/lifecycle/write';
import { runSeed } from '@gitaudience/fixtures';
import {
  type Config,
  type DashboardFilter,
  type DashboardView,
  DEMO_PROJECT_SLUG,
  dashboardViewSchema,
  type Fact,
  type FactDistribution,
  factDistributionSchema,
  type GeoView,
  geoViewSchema,
  labelListViewSchema,
  PROJECT_ONBOARDING_DONE,
  personListViewSchema,
  type StoredFactValue,
  savedFilterListViewSchema,
  savedFilterViewSchema,
} from '@gitaudience/shared';
import {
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
import { startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, TestClock } from '@test/support/api.js';
import { publishV1, putDraft, testConfig } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { demoApiSource } from '@test/support/env.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bootstrapApi } from '../entrypoints/api.js';

/**
 * Global dashboard cross-filters (fiche 18, #129):
 * - T18.23: hand-written golden set covering all 5 fact types × 2 scopes
 *   (`bool`, `choice` ordered, `multi`, `list`, `text` in `person` and `company`),
 *   `contains` (case, whitespace, LIKE escaping, email), `known: true` short-circuit,
 *   company eligibility (`company_facts_pending`, `clear`), cross-faceting on `fact`,
 *   reconciliation (`kpis.enriched === kpis.audience === bar count`), boundaries
 *   (`repo`+`filter`, `limit`, `filter={}`, `geo?repo`/`role`, `details.paths`),
 *   filtered `Top companies` (`hasPage` + E21 fallback name).
 * - T18.24: non-fact filters (`countries`, `profiles`, `repos`, `labels` including
 *   E21 masked UUID, `recent_alternative_star`), Day 1 vs filtered 0-enriched,
 *   `contains` with email across reports/list/export + `saved_filters` alignment,
 *   demo mode (`scale` on filtered curve only), multi-project isolation, 500-limit
 *   (`403 project_limit_exceeded`), and MCP `search_people` unchanged.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

let t: EnrichmentTest;
let owner: number;

const superuser = () => t.db.pool('superuser');
const now = () => t.api.clock.now();
const projectBase = (slug = t.slug) => `/api/projects/${slug}`;

beforeAll(async () => {
  t = await startEnrichmentTest();
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  owner = rows[0]?.id ?? 0;
});
afterAll(async () => t.close());
beforeEach(async () => {
  await t.reset({ publish: false });
  await superuser().query('TRUNCATE companies, alerts, saved_filters, labels RESTART IDENTITY');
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

function filterParam(filter: unknown): string {
  return `filter=${encodeURIComponent(JSON.stringify(filter))}`;
}

async function publish(facts: Fact[], slug = t.slug): Promise<number> {
  const config: Config = { ...testConfig(), facts };
  const { rows: proj } = await superuser().query<{ id: number }>('SELECT id FROM projects WHERE slug = $1', [slug]);
  const pid = proj[0]?.id ?? t.projectId;
  const { rows } = await superuser().query<{ n: number }>(
    'SELECT count(*)::int AS n FROM config_versions WHERE project_id = $1',
    [pid],
  );
  if ((rows[0]?.n ?? 0) === 0) {
    await publishV1(t.api, t.owner, superuser(), { ...config, draft_profiles: [] }, true, slug);
  } else {
    const draftRevision = await putDraft(t.api, t.owner, { ...config, draft_profiles: [] }, slug);
    const response = await t.api.request('POST', `${projectBase(slug)}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: draftRevision },
    });
    expect(response.status, await response.clone().text()).toBe(201);
  }
  const { rows: version } = await superuser().query<{ v: number }>(
    'SELECT config_version AS v FROM projects WHERE id = $1',
    [pid],
  );
  return version[0]?.v ?? 0;
}

const choice = (value: string): StoredFactValue => (value === 'unknown' ? { value } : { value, source: 's1' });
const yesNo = (value: boolean | 'unknown'): StoredFactValue =>
  value === 'unknown' ? { value } : { value, source: 's1' };
const multi = (...keys: string[]): StoredFactValue =>
  keys.length === 0 ? { value: 'unknown' } : { values: keys.map((key) => ({ key, source: 's1' })) };
const list = (...values: string[]): StoredFactValue =>
  values.length === 0 ? { value: 'unknown' } : { values: values.map((value) => ({ value, source: 's1' })) };

const tenFacts = (includeRemoved: boolean): Fact[] => [
  // 5 person facts (all 5 types)
  {
    key: 'roles',
    label: 'Roles',
    description: 'Roles of the person.',
    type: 'multi',
    scope: 'person',
    options: (includeRemoved ? ['founder', 'cto', 'backend', 'intern'] : ['founder', 'cto', 'backend']).map((key) => ({
      key,
      label: key,
    })),
  },
  {
    key: 'seniority',
    label: 'Seniority',
    description: 'Experience level.',
    type: 'choice',
    scope: 'person',
    ordered: true,
    options: ['junior', 'mid', 'senior', 'lead'].map((key) => ({ key, label: key })),
  },
  {
    key: 'decision_maker',
    label: 'Decision maker',
    description: 'Chooses tools.',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'languages',
    label: 'Languages',
    description: 'Programming languages.',
    type: 'list',
    scope: 'person',
  },
  {
    key: 'headline',
    label: 'Headline',
    description: 'Short public bio.',
    type: 'text',
    scope: 'person',
  },
  // 5 company facts (all 5 types)
  {
    key: 'company_size',
    label: 'Company size',
    description: 'Size of the employer.',
    type: 'choice',
    scope: 'company',
    ordered: true,
    options: (includeRemoved ? ['small', 'mid', 'large', 'legacy'] : ['small', 'mid', 'large']).map((key) => ({
      key,
      label: key,
    })),
  },
  {
    key: 'self_hosted',
    label: 'Self-hosted',
    description: 'Self-hosts its tools.',
    type: 'bool',
    scope: 'company',
  },
  {
    key: 'stack',
    label: 'Stack',
    description: 'Infra stack.',
    type: 'multi',
    scope: 'company',
    options: ['k8s', 'docker', 'nomad'].map((key) => ({ key, label: key })),
  },
  {
    key: 'tools',
    label: 'Tools',
    description: 'Competing tools.',
    type: 'list',
    scope: 'company',
  },
  {
    key: 'main_product',
    label: 'Main product',
    description: 'Flagship product of the employer.',
    type: 'text',
    scope: 'company',
  },
];

// ---------------------------------------------------------------------------
// T18.23 Golden hand-written set: 5 types × 2 scopes
// ---------------------------------------------------------------------------

describe('T18.23 global dashboard cross-filters across all 5 fact types × 2 scopes (#129)', () => {
  let compareX: number;
  let compareY: number;
  let profileId: number;
  let archivedProfileId: number;

  const dashboard = (filter?: DashboardFilter, period = '12m'): Promise<DashboardView> => {
    const query = filter === undefined ? `period=${period}` : `period=${period}&${filterParam(filter)}`;
    return ok(dashboardViewSchema, `${projectBase()}/reports/dashboard?${query}`);
  };

  const fact = (key: string, filter?: DashboardFilter, limit?: number): Promise<FactDistribution> => {
    const params = [`fact=${key}`];
    if (filter !== undefined) params.push(filterParam(filter));
    if (limit !== undefined) params.push(`limit=${limit}`);
    return ok(factDistributionSchema, `${projectBase()}/reports/fact?${params.join('&')}`);
  };

  const geo = (filter?: DashboardFilter): Promise<GeoView> => {
    const query = filter === undefined ? '' : `?${filterParam(filter)}`;
    return ok(geoViewSchema, `${projectBase()}/reports/geo${query}`);
  };

  const bars = (view: FactDistribution): Array<[string, number]> =>
    view.bars.map((bar) => [bar.kind === 'value' ? bar.key : bar.kind, bar.count]);

  beforeEach(async () => {
    await superuser().query(
      `UPDATE projects
       SET repo_full_name = 'acme/alpha', stargazer_count_api = 50, created_at = '2026-01-15T00:00:00.000Z'
       WHERE id = $1`,
      [t.projectId],
    );
    // v0: only `roles` so p6 is `not_searched` on all 9 other facts
    const v0 = await publish([tenFacts(true)[0] as Fact]);
    const v1 = await publish(tenFacts(true));

    const gx = await makeGithubRepo(t.writer, { fullName: 'rival/x', stargazerCount: 1000 });
    const gy = await makeGithubRepo(t.writer, { fullName: 'rival/y', stargazerCount: 500 });
    compareX = (await makeCompareRepo(t.writer, { projectId: t.projectId, fullName: 'rival/x', githubRepoId: gx.id }))
      .id;
    compareY = (await makeCompareRepo(t.writer, { projectId: t.projectId, fullName: 'rival/y', githubRepoId: gy.id }))
      .id;

    profileId = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'ICP', displayOrder: 1 })).profile
      .id;
    archivedProfileId = (
      await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'Archived', displayOrder: 2 })
    ).profile.id;
    await superuser().query('UPDATE target_profiles SET archived_at = $2 WHERE id = $1', [archivedProfileId, now()]);

    const at = (iso: string) => new Date(`${iso}T12:00:00.000Z`);

    async function addPerson(spec: {
      login: string;
      starredAt: string;
      country?: string;
      city?: string;
      company?: string;
      companyKey?: string;
      suspect?: boolean;
      configVersion?: number;
      employer?: { name: string; domain: string } | 'unknown';
      facts?: Record<string, StoredFactValue>;
      score?: 'high' | 'medium' | 'low';
      compare?: ('x' | 'y')[];
    }): Promise<PersonRow> {
      const person = await makePerson(
        t.writer,
        {
          projectId: t.projectId,
          login: spec.login,
          name: `Name ${spec.login}`,
          firstStarredAt: at(spec.starredAt),
          countryCode: spec.country ?? null,
          city: spec.city ?? null,
          company: spec.company ?? null,
          companyKey: spec.companyKey ?? null,
          suspectAuto: spec.suspect === true,
        },
        { now: now() },
      );
      await makeStar(t.writer, { projectId: t.projectId, personId: person.id, starredAt: at(spec.starredAt) });
      await makeStarredRead(t.writer, { projectId: t.projectId, personId: person.id, state: 'complete' });
      for (const which of spec.compare ?? []) {
        await makeAudienceStar(t.writer, {
          projectId: t.projectId,
          personId: person.id,
          repoId: which === 'x' ? gx.id : gy.id,
          starredAt: at(spec.starredAt),
        });
      }
      if (spec.facts !== undefined) {
        const employer = spec.employer ?? 'unknown';
        await makeEnrichment(
          t.writer,
          {
            projectId: t.projectId,
            personId: person.id,
            configVersion: spec.configVersion ?? v1,
            profileVersions: spec.score === undefined ? {} : { [String(profileId)]: 1 },
            payload: makePayload({
              employer: employer === 'unknown' ? 'unknown' : { ...employer, source: 's1' },
              facts: spec.facts,
              profile_scores: spec.score === undefined ? {} : { [String(profileId)]: { level: spec.score } },
            }),
          },
          { now: now() },
        );
      }
      return person;
    }

    // p1: done, Acme (will exist in `companies`), Q4
    await addPerson({
      login: 'p1',
      starredAt: '2026-11-10',
      country: 'FR',
      city: 'Paris',
      company: 'AcmeGH',
      companyKey: 'acmegh',
      employer: { name: 'Acme', domain: 'acme.example' },
      score: 'high',
      compare: ['x'],
      facts: {
        roles: multi('founder', 'cto'),
        seniority: choice('lead'),
        decision_maker: yesNo(true),
        languages: list('Rust', 'Go'),
        headline: choice('Building 100% Open_Source\\Tools — contact p1@acme.example'),
        company_size: choice('small'),
        self_hosted: yesNo(true),
        stack: multi('k8s', 'docker'),
        tools: list('Alpha', 'Beta'),
        main_product: choice('Acme Workflow Engine 100%'),
      },
    });

    // p2: done, Acme, Q4
    await addPerson({
      login: 'p2',
      starredAt: '2026-10-15',
      country: 'FR',
      city: 'Lyon',
      company: 'AcmeGH',
      companyKey: 'acmegh',
      employer: { name: 'Acme', domain: 'acme.example' },
      score: 'medium',
      compare: ['x'],
      facts: {
        roles: multi('backend'),
        seniority: choice('senior'),
        decision_maker: yesNo(false),
        languages: list('rust'),
        headline: choice('Building 1000 OpenXSource Tools'),
        company_size: choice('mid'),
        self_hosted: yesNo(false),
        stack: multi('docker'),
        tools: list('alpha'),
        main_product: choice('Acme 1000 Analytics'),
      },
    });

    // Recompute companies NOW so only `acme.example` exists in `companies` (`hasPage: true`);
    // `globex.example` added below will NOT be in `companies` (`hasPage: false`) and carries an E21 removed email!
    await t.writer.transaction((tx) => recomputeCompanies(tx, t.projectId, now()));

    // p3: done, Globex (no `companies` row -> hasPage: false; fallback name carries a removed email!), removed options `intern` & `legacy`, Q3
    const p3 = await addPerson({
      login: 'p3',
      starredAt: '2026-08-20',
      country: 'DE',
      city: 'Berlin',
      company: 'GlobexGH',
      companyKey: 'globexgh',
      employer: { name: 'Globex (secret@globex.example)', domain: 'globex.example' },
      compare: ['y'],
      facts: {
        roles: multi('founder', 'intern'),
        seniority: choice('mid'),
        decision_maker: yesNo(true),
        languages: list('Python'),
        headline: choice('unknown'),
        company_size: choice('legacy'),
        self_hosted: yesNo('unknown'),
        stack: multi('nomad'),
        tools: list('Gamma'),
        main_product: choice('Globex Cloud Platform'),
      },
    });
    await makePersonEmail(t.writer, { projectId: t.projectId, personId: p3.id, emailNorm: 'secret@globex.example' });
    await removePersonEmail(t.writer, {
      personId: p3.id,
      emailNorm: 'secret@globex.example',
      actor: owner,
    });

    // p4: done, employer changed to Initech without decision (`company_facts_pending`), Q3
    const p4 = await addPerson({
      login: 'p4',
      starredAt: '2026-07-10',
      country: 'US',
      city: 'New York',
      company: 'InitechGH',
      companyKey: 'initechgh',
      employer: { name: 'Acme', domain: 'acme.example' },
      facts: {
        roles: multi(),
        seniority: choice('unknown'),
        decision_maker: yesNo('unknown'),
        languages: list(),
        headline: choice('Independent consultant'),
        company_size: choice('small'),
        self_hosted: yesNo(true),
        stack: multi('k8s'),
        tools: list('Alpha'),
        main_product: choice('Acme Workflow Engine 100%'),
      },
    });
    await setOverride(
      t.writer,
      {
        personId: p4.id,
        field: 'employer',
        entry: { value: { name: 'Initech', domain: 'initech.example' } },
        actor: owner,
      },
      { now: now() },
    );

    // p5: done, employer changed to Initech + `clear` decision (company facts become `unknown`, NOT `not_searched`), Q2
    const p5 = await addPerson({
      login: 'p5',
      starredAt: '2026-06-05',
      country: 'GB',
      city: 'London',
      employer: { name: 'Acme', domain: 'acme.example' },
      facts: {
        roles: multi('cto'),
        seniority: choice('junior'),
        decision_maker: yesNo(false),
        languages: list('Go'),
        headline: choice('Platform dev'),
        company_size: choice('large'),
        self_hosted: yesNo(true),
        stack: multi('k8s'),
        tools: list('Beta'),
        main_product: choice('Acme Workflow Engine 100%'),
      },
    });
    await setOverride(
      t.writer,
      {
        personId: p5.id,
        field: 'employer',
        entry: { value: { name: 'Initech', domain: 'initech.example' } },
        actor: owner,
      },
      { now: now() },
    );
    await setOverride(
      t.writer,
      {
        personId: p5.id,
        field: 'company_facts',
        entry: [
          {
            decision: 'clear',
            from_employer_key: 'acme.example',
            from_employers: [{ name: 'Acme', domain: 'acme.example' }],
            to_employer_key: 'initech.example',
            to_employer: { name: 'Initech', domain: 'initech.example' },
            by: owner,
            at: now().toISOString(),
          },
        ],
        actor: owner,
      },
      { now: now() },
    );

    // p6: done, enriched with v0 (only `roles: [backend]`, all other 9 facts `not_searched`), Q4
    await addPerson({
      login: 'p6',
      starredAt: '2026-11-12',
      country: 'JP',
      city: 'Tokyo',
      configVersion: v0,
      facts: { roles: multi('backend') },
    });

    // p7: pending (never enriched), FR Paris, Q4 — excluded when any fact filter is active
    await addPerson({
      login: 'p7',
      starredAt: '2026-11-14',
      country: 'FR',
      city: 'Paris',
      company: 'PendingGH',
      companyKey: 'pendinggh',
    });

    // p8: suspect, done with founder — excluded from filtered views
    await addPerson({
      login: 'p8',
      starredAt: '2026-11-15',
      country: 'FR',
      city: 'Paris',
      suspect: true,
      employer: { name: 'Acme', domain: 'acme.example' },
      facts: { roles: multi('founder'), decision_maker: yesNo(true) },
    });

    // Publish v2 removing `intern` (roles) and `legacy` (company_size)
    await publish(tenFacts(false));
  });

  it('T18.23 filters dashboard, geo and fact across all 5 types × 2 scopes with exact reconciliation, cohorts, hasPage & E21 fallback', async () => {
    // 1. Clicking a FactCard bar (`roles: founder` -> p1, p3) reconciles exact KPIs, curve, recent, profiles, countries, companies (hasPage + E21), overlap, cohorts, geo!
    const unfilteredRoles = await fact('roles');
    const founderBar = unfilteredRoles.bars.find((b) => b.kind === 'value' && b.key === 'founder');
    expect(founderBar?.count).toBe(2);

    const founderFilter: DashboardFilter = { facts: { roles: { values: ['founder'] } } };
    const dashFounder = await dashboard(founderFilter);
    expect(dashFounder.projectHasEnriched).toBe(true);
    expect(dashFounder.kpis).toEqual({
      stargazers: 2,
      suspects: 0,
      audience: 2,
      new30Days: 1, // p1 (2026-11-10)
      enriched: 2,
      pending: 0,
      toReview: 0,
      skipped: 0,
      error: 0,
      withEmployer: 2,
      companies: 2, // acme.example, globex.example
      declaredCompanies: 2, // acmegh, globexgh
    });
    expect(dashFounder.kpis.enriched).toBe(founderBar?.count);
    expect(dashFounder.kpis.audience).toBe(founderBar?.count);
    expect(dashFounder.curve?.points.at(-1)?.value).toBe(2);
    expect(dashFounder.recent.map((p) => p.login)).toEqual(['p1', 'p3']);
    expect(dashFounder.profiles).toEqual({
      base: 2,
      profiles: [{ profileId, name: 'ICP', high: 1, medium: 0, low: 0, unknown: 0, stale: 0, unscored: 1 }],
    });
    expect(dashFounder.countries).toEqual({
      located: 2,
      top: [
        { code: 'DE', count: 1 },
        { code: 'FR', count: 1 },
      ],
    });
    // Top companies: Acme (`hasPage: true`) and Globex (`hasPage: false`, E21 email scrubbed from fallback_name!)
    expect(dashFounder.companies).toEqual({
      people: 2,
      total: 2,
      top: [
        { key: 'acme.example', name: 'Acme', count: 1, hasPage: true },
        { key: 'globex.example', name: 'Globex ([email removed])', count: 1, hasPage: false },
      ],
    });
    expect(dashFounder.overlap).toEqual({
      listsRead: 2,
      repos: [
        { repo: expect.objectContaining({ id: compareX }), count: 1 },
        { repo: expect.objectContaining({ id: compareY }), count: 1 },
      ],
    });
    expect(dashFounder.cohorts).toEqual({
      quarters: [
        { start: '2026-01-01T00:00:00.000Z', enriched: 0 },
        { start: '2026-04-01T00:00:00.000Z', enriched: 0 },
        { start: '2026-07-01T00:00:00.000Z', enriched: 1 }, // p3
        { start: '2026-10-01T00:00:00.000Z', enriched: 1 }, // p1
      ],
      byRole: {
        roles: [
          { key: 'founder', counts: [0, 0, 1, 1] },
          { key: 'cto', counts: [0, 0, 0, 1] },
        ],
        others: [0, 0, 1, 0], // p3's removed option `intern`
      },
    });

    const geoFounder = await geo(founderFilter);
    expect(geoFounder.base).toBe(2);
    expect(geoFounder.located).toBe(2);
    expect(geoFounder.countries).toEqual([
      { code: 'DE', count: 1, cities: [{ city: 'Berlin', count: 1 }] },
      { code: 'FR', count: 1, cities: [{ city: 'Paris', count: 1 }] },
    ]);

    // 2. Remaining person types: bool, choice ordered range, list (case/spaces), removed option, unknown, not_searched
    expect((await dashboard({ facts: { decision_maker: { values: ['true'] } } })).recent.map((p) => p.login)).toEqual([
      'p1',
      'p3',
    ]);
    expect(
      (await dashboard({ facts: { seniority: { range: { from: 'mid', to: 'senior' } } } })).recent.map((p) => p.login),
    ).toEqual(['p2', 'p3']);
    expect((await dashboard({ facts: { languages: { values: ['  RUST '] } } })).recent.map((p) => p.login)).toEqual([
      'p1',
      'p2',
    ]);
    expect((await dashboard({ facts: { roles: { values: ['intern'] } } })).recent.map((p) => p.login)).toEqual(['p3']);
    expect((await dashboard({ facts: { seniority: { unknown: true } } })).recent.map((p) => p.login)).toEqual(['p4']);
    expect((await dashboard({ facts: { seniority: { not_searched: true } } })).recent.map((p) => p.login)).toEqual([
      'p6',
    ]);

    // 3. Company types: choice (removed option + range + pending/clear eligibility), bool, multi, list
    expect((await dashboard({ facts: { company_size: { values: ['small'] } } })).recent.map((p) => p.login)).toEqual([
      'p1', // p4's `small` is stale (`company_facts_pending`) -> excluded!
    ]);
    expect((await dashboard({ facts: { company_size: { values: ['legacy'] } } })).recent.map((p) => p.login)).toEqual([
      'p3',
    ]);
    expect((await dashboard({ facts: { company_size: { unknown: true } } })).recent.map((p) => p.login).sort()).toEqual(
      ['p4', 'p5'],
    ); // both pending and clear count as `unknown`
    expect((await dashboard({ facts: { company_size: { not_searched: true } } })).recent.map((p) => p.login)).toEqual([
      'p6',
    ]);
    expect((await dashboard({ facts: { self_hosted: { values: ['true'] } } })).recent.map((p) => p.login)).toEqual([
      'p1',
    ]);
    expect((await dashboard({ facts: { stack: { values: ['docker'] } } })).recent.map((p) => p.login)).toEqual([
      'p1',
      'p2',
    ]);
    expect((await dashboard({ facts: { tools: { values: ['  alpha '] } } })).recent.map((p) => p.login)).toEqual([
      'p1',
      'p2',
    ]);
  });

  it('T18.23 text contains (case, spaces, %/_/\\ escaping, email, OR unknown/not_searched, known short-circuit, company eligibility)', async () => {
    // Person text `headline`:
    expect(
      (await dashboard({ facts: { headline: { contains: '  open_source\\tools ' } } })).recent.map((p) => p.login),
    ).toEqual(['p1']);
    expect((await dashboard({ facts: { headline: { contains: '100%' } } })).recent.map((p) => p.login)).toEqual(['p1']);
    expect((await dashboard({ facts: { headline: { contains: '1000' } } })).recent.map((p) => p.login)).toEqual(['p2']);
    expect(
      (await dashboard({ facts: { headline: { contains: 'p1@acme.example' } } })).recent.map((p) => p.login),
    ).toEqual(['p1']);
    // OR with unknown / not_searched:
    expect(
      (await dashboard({ facts: { headline: { contains: '100%', unknown: true } } })).recent.map((p) => p.login),
    ).toEqual(['p1', 'p3']);
    expect(
      (await dashboard({ facts: { headline: { contains: '100%', not_searched: true } } })).recent.map((p) => p.login),
    ).toEqual(['p6', 'p1']);
    // known: true on person text + short-circuit when contains also given:
    expect((await dashboard({ facts: { headline: { known: true } } })).recent.map((p) => p.login).sort()).toEqual([
      'p1',
      'p2',
      'p4',
      'p5',
    ]);
    expect(
      (await dashboard({ facts: { headline: { known: true, contains: 'nevermatches' } } })).recent
        .map((p) => p.login)
        .sort(),
    ).toEqual(['p1', 'p2', 'p4', 'p5']);

    // Company text `main_product`: strict v.employer_key = f.employer_key (p4 & p5 excluded!)
    expect((await dashboard({ facts: { main_product: { contains: 'workflow' } } })).recent.map((p) => p.login)).toEqual(
      ['p1'],
    );
    expect((await dashboard({ facts: { main_product: { contains: '100%' } } })).recent.map((p) => p.login)).toEqual([
      'p1',
    ]);
    expect((await dashboard({ facts: { main_product: { contains: '1000' } } })).recent.map((p) => p.login)).toEqual([
      'p2',
    ]);
    expect((await dashboard({ facts: { main_product: { known: true } } })).recent.map((p) => p.login).sort()).toEqual([
      'p1',
      'p2',
      'p3',
    ]);
    expect(
      (await dashboard({ facts: { main_product: { known: true, contains: 'nevermatches' } } })).recent
        .map((p) => p.login)
        .sort(),
    ).toEqual(['p1', 'p2', 'p3']);
  });

  it('T18.23 cross-faceting on GET /reports/fact and route boundaries (repo+filter, limit, filter={}, details.paths, 0-result state)', async () => {
    // Cross-faceting: source card `roles` excludes `roles` criterion, keeps `decision_maker: true` (p1, p3).
    const cross = await fact('roles', {
      facts: { roles: { values: ['founder'] }, decision_maker: { values: ['true'] } },
    });
    expect([cross.base, cross.not_searched, bars(cross)]).toEqual([
      2,
      0,
      [
        ['founder', 2],
        ['cto', 1],
        ['removed', 1],
        ['unknown', 0],
      ],
    ]);
    // Another card `decision_maker` keeps ALL criteria (roles=founder AND decision_maker=true -> p1, p3).
    const otherCard = await fact('decision_maker', { facts: { roles: { values: ['founder'] } } });
    expect([otherCard.base, otherCard.not_searched, bars(otherCard)]).toEqual([
      2,
      0,
      [
        ['true', 2],
        ['false', 0],
        ['unknown', 0],
      ],
    ]);
    // Source card when its own key is the ONLY filter -> equals unfiltered distribution.
    expect(await fact('roles', { facts: { roles: { values: ['founder'] } } })).toEqual(await fact('roles'));

    // Invalid criterion on the requested fact itself MUST NOT be swallowed before validation!
    const badOwnFact = await get(
      `${projectBase()}/reports/fact?fact=roles&${filterParam({ facts: { roles: { values: ['nope'] } } })}`,
    );
    expect(badOwnFact.status).toBe(400);
    expect(badOwnFact.body).toMatchObject({
      code: 'validation',
      details: { path: 'facts.roles.values', paths: ['facts.roles.values'] },
    });

    // `limit` works on `list` facts and is rejected on `bool`, `choice`, `multi`.
    const limited = await fact('languages', undefined, 1);
    expect(limited.bars.filter((b) => b.kind === 'value')).toHaveLength(1);
    expect(limited.distinct_values).toBe(3);
    for (const nonList of ['decision_maker', 'seniority', 'roles']) {
      const res = await get(`${projectBase()}/reports/fact?fact=${nonList}&limit=5`);
      expect([nonList, res.status, codeOf(res)]).toEqual([nonList, 400, 'validation']);
    }

    // `repo` + non-empty `filter` -> 400 validation; `repo` + empty `filter={}` -> 200.
    const repoPlusFilter = await get(
      `${projectBase()}/reports/fact?fact=roles&repo=${compareX}&${filterParam({ countries: ['FR'] })}`,
    );
    expect([repoPlusFilter.status, codeOf(repoPlusFilter)]).toEqual([400, 'validation']);
    const repoPlusEmpty = await get(`${projectBase()}/reports/fact?fact=roles&repo=${compareX}&${filterParam({})}`);
    expect(repoPlusEmpty.status).toBe(200);

    // `filter={}` equals unfiltered on dashboard (keeps suspects = 1 in KPIs and curve) and geo!
    const emptyDash = await dashboard({});
    const plainDash = await dashboard();
    expect(emptyDash.kpis).toEqual(plainDash.kpis);
    expect(emptyDash.kpis.suspects).toBe(1);
    expect(emptyDash.curve).toEqual(plainDash.curve);
    expect(await geo({})).toEqual(await geo());

    // `GET /reports/geo` rejects legacy `repo` and `role`.
    for (const bad of [`repo=${compareX}`, 'role=founder']) {
      const res = await get(`${projectBase()}/reports/geo?${bad}`);
      expect([bad, res.status, codeOf(res)]).toEqual([bad, 400, 'validation']);
    }

    // Multi-criteria 400 validation collects ALL invalid paths in `details.paths` + `details.path = paths[0]`.
    const multiInvalid = await get(
      `${projectBase()}/reports/dashboard?${filterParam({
        facts: { gone_fact: { unknown: true }, roles: { contains: 'founder' } },
        profiles: { [archivedProfileId]: { min: 'high' } },
        repos: { mode: 'any', ids: [999_999] },
      })}`,
    );
    expect(multiInvalid.status).toBe(400);
    expect(multiInvalid.body).toMatchObject({
      code: 'validation',
      details: {
        path: 'facts.gone_fact',
        paths: ['facts.gone_fact', 'facts.roles.contains', `profiles.${archivedProfileId}`, 'repos.ids'],
      },
    });

    // 0-result filtered state: curve null, kpis 0, projectHasEnriched true, cohorts all 0.
    const zero = await dashboard({ countries: ['AU'] });
    expect(zero.projectHasEnriched).toBe(true);
    expect(zero.curve).toBeNull();
    expect(zero.kpis.audience).toBe(0);
    expect(zero.kpis.enriched).toBe(0);
    expect(zero.recent).toEqual([]);
    expect(zero.companies).toEqual({ people: 0, total: 0, top: [] });
    expect(zero.cohorts.quarters.every((q) => q.enriched === 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// T18.24 Non-fact filters, Day 1 vs filtered 0-enriched, contains email +
// saved_filters, demo mode, multi-project isolation, 500-limit, MCP unchanged
// ---------------------------------------------------------------------------

describe('T18.24 non-fact filters, Day 1 vs 0-enriched, email contains, saved_filters, demo, isolation & 500-limit (#129)', () => {
  it('T18.24 non-fact filters preserve full audience base (including pending & profile override) while fact/cohorts stay on done; Day 1 vs filtered 0-enriched', async () => {
    const v1 = await publish(tenFacts(false));
    const prof = (await makeTargetProfile(t.writer, { projectId: t.projectId, name: 'VIP', displayOrder: 1 })).profile;
    await makeTargetProfileVersion(t.writer, prof.id); // current_version = 2

    const gx = await makeGithubRepo(t.writer, { fullName: 'rival/x', stargazerCount: 100 });
    const compX = (
      await makeCompareRepo(t.writer, { projectId: t.projectId, fullName: 'rival/x', githubRepoId: gx.id })
    ).id;
    const recentAt = new Date(now().getTime() - 5 * DAY_MS);
    const oldAt = new Date(now().getTime() - 60 * DAY_MS);

    // Day 1 check (0 enriched people in project):
    const pPending = await makePerson(
      t.writer,
      {
        projectId: t.projectId,
        login: 'pending_fr',
        countryCode: 'FR',
        city: 'Paris',
        company: 'PendingCorp',
        companyKey: 'pendingcorp',
        firstStarredAt: recentAt,
      },
      { now: now() },
    );
    await makeStar(t.writer, { projectId: t.projectId, personId: pPending.id, starredAt: recentAt });
    await makeStarredRead(t.writer, { projectId: t.projectId, personId: pPending.id, state: 'complete' });
    await makeAudienceStar(t.writer, {
      projectId: t.projectId,
      personId: pPending.id,
      repoId: gx.id,
      starredAt: recentAt,
    });
    // Manual profile override on a pending person (fresh version 2):
    await setOverride(
      t.writer,
      {
        personId: pPending.id,
        field: `profiles.${prof.id}`,
        entry: { level: 'high', reason: null, profile_version: 2 },
        actor: owner,
      },
      { now: now() },
    );

    const day1Dash = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ countries: ['FR'] })}`,
    );
    expect(day1Dash.projectHasEnriched).toBe(false);
    expect(day1Dash.kpis.audience).toBe(1);
    expect(day1Dash.kpis.enriched).toBe(0);
    expect(day1Dash.kpis.declaredCompanies).toBe(1);

    // Now enrich one person in DE (stale profile score v1, old compare star > 30d)
    const pDone = await makePerson(
      t.writer,
      {
        projectId: t.projectId,
        login: 'done_de',
        countryCode: 'DE',
        city: 'Berlin',
        firstStarredAt: oldAt,
      },
      { now: now() },
    );
    await makeStar(t.writer, { projectId: t.projectId, personId: pDone.id, starredAt: oldAt });
    await makeStarredRead(t.writer, { projectId: t.projectId, personId: pDone.id, state: 'complete' });
    await makeAudienceStar(t.writer, {
      projectId: t.projectId,
      personId: pDone.id,
      repoId: gx.id,
      starredAt: oldAt,
    });
    await makeEnrichment(
      t.writer,
      {
        projectId: t.projectId,
        personId: pDone.id,
        configVersion: v1,
        profileVersions: { [String(prof.id)]: 1 },
        payload: makePayload({
          facts: { roles: multi('cto') },
          profile_scores: { [String(prof.id)]: { level: 'high' } },
        }),
      },
      { now: now() },
    );
    await t.writer.transaction((tx) => writeLastCompareStarredAt(tx, t.projectId, [pPending.id, pDone.id]));

    // Filtered on FR (only pPending): projectHasEnriched === true, kpis.enriched === 0, kpis.audience === 1!
    const frOnly = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ countries: ['FR'] })}`,
    );
    expect(frOnly.projectHasEnriched).toBe(true);
    expect(frOnly.kpis.audience).toBe(1);
    expect(frOnly.kpis.pending).toBe(1);
    expect(frOnly.kpis.enriched).toBe(0);
    expect(frOnly.cohorts.quarters.every((q) => q.enriched === 0)).toBe(true);
    const frFact = await ok(
      factDistributionSchema,
      `${projectBase()}/reports/fact?fact=roles&${filterParam({ countries: ['FR'] })}`,
    );
    expect([frFact.base, frFact.not_searched]).toEqual([0, 0]);

    // `profiles` with fresh_only=false includes both (pending override v2 + done stale v1); fresh_only=true keeps only pending v2!
    const profAll = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ profiles: { [prof.id]: { min: 'high' } } })}`,
    );
    expect(profAll.kpis.audience).toBe(2);
    const profFresh = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ profiles: { [prof.id]: { min: 'high', fresh_only: true } } })}`,
    );
    expect(profFresh.recent.map((p) => p.login)).toEqual(['pending_fr']);

    // `repos` + `recent_alternative_star`
    const recentTrue = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ repos: { mode: 'any', ids: [compX] }, recent_alternative_star: true })}`,
    );
    expect(recentTrue.recent.map((p) => p.login)).toEqual(['pending_fr']);
    const recentFalse = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ repos: { mode: 'any', ids: [compX] }, recent_alternative_star: false })}`,
    );
    expect(recentFalse.recent.map((p) => p.login)).toEqual(['done_de']);

    // `labels` including E21 masked label via UUID (`labels.id`)
    await makePersonEmail(t.writer, {
      projectId: t.projectId,
      personId: pPending.id,
      emailNorm: 'mail@pending.example',
    });
    const labelRes = await t.api.request('POST', `${projectBase()}/people/bulk/label`, {
      cookie: t.owner,
      body: { target: { person_ids: [pPending.id] }, label: 'Ping mail@pending.example' },
    });
    expect(labelRes.status).toBe(200);
    await removePersonEmail(t.writer, {
      personId: pPending.id,
      emailNorm: 'mail@pending.example',
      actor: owner,
    });
    const labelCatalog = await ok(labelListViewSchema, `${projectBase()}/people/labels`);
    const maskedUuid = labelCatalog.items[0]?.value ?? '';
    expect(labelCatalog.items[0]?.label).toBe('Ping [email removed]');
    const byMaskedLabel = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ labels: [maskedUuid] })}`,
    );
    expect(byMaskedLabel.recent.map((p) => p.login)).toEqual(['pending_fr']);
    // Raw text containing removed email matches 0 people (never leaks).
    const byRawLabel = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ labels: ['Ping mail@pending.example'] })}`,
    );
    expect(byRawLabel.kpis.audience).toBe(0);
  });

  it('T18.24 contains with email runs direct LIKE across reports/list/export; saved_filters masks criterion.contains and flags invalid contains; MCP search_people unchanged', async () => {
    const v1 = await publish(tenFacts(false));
    const alice = await makePerson(
      t.writer,
      { projectId: t.projectId, login: 'alice', countryCode: 'FR', city: 'Paris', firstStarredAt: now() },
      { now: now() },
    );
    await makeStar(t.writer, { projectId: t.projectId, personId: alice.id, starredAt: now() });
    await makeEnrichment(
      t.writer,
      {
        projectId: t.projectId,
        personId: alice.id,
        configVersion: v1,
        payload: makePayload({
          facts: { headline: choice('Reach alice@acme.example for talks') },
        }),
      },
      { now: now() },
    );
    await makePersonEmail(t.writer, { projectId: t.projectId, personId: alice.id, emailNorm: 'alice@acme.example' });
    await removePersonEmail(t.writer, {
      personId: alice.id,
      emailNorm: 'alice@acme.example',
      actor: owner,
    });

    // Direct LIKE on `contains` finds alice even when the email was removed in `person_emails` (public enriched data):
    const emailFilter: DashboardFilter = { facts: { headline: { contains: 'alice@acme.example' } } };
    expect(
      (await ok(dashboardViewSchema, `${projectBase()}/reports/dashboard?${filterParam(emailFilter)}`)).kpis.audience,
    ).toBe(1);
    expect((await ok(geoViewSchema, `${projectBase()}/reports/geo?${filterParam(emailFilter)}`)).base).toBe(1);
    expect((await ok(personListViewSchema, `${projectBase()}/people?${filterParam(emailFilter)}`)).total).toBe(1);
    const csvRes = await t.api.request('GET', `${projectBase()}/export.csv?${filterParam(emailFilter)}`, {
      cookie: t.owner,
    });
    expect(csvRes.status).toBe(200);
    expect(await csvRes.text()).toContain('alice');

    // `saved_filters`: valid `contains` + `known`, masked `contains` (E21), and invalid `contains` in `savedFilterProblems`:
    const validSaved = await t.api.request('POST', `${projectBase()}/saved-filters`, {
      cookie: t.owner,
      body: { name: 'Talks', filter: { facts: { headline: { contains: 'talks', known: true } } } },
    });
    expect(validSaved.status).toBe(201);
    expect(savedFilterViewSchema.parse(await validSaved.json())).toMatchObject({
      count: 1,
      problems: [],
      filter: { facts: { headline: { contains: 'talks', known: true } } },
    });

    const emailSaved = await t.api.request('POST', `${projectBase()}/saved-filters`, {
      cookie: t.owner,
      body: { name: 'Alice contact', filter: emailFilter },
    });
    expect(emailSaved.status).toBe(201);
    const emailSavedView = savedFilterViewSchema.parse(await emailSaved.json());
    expect(emailSavedView).toMatchObject({
      filter: { facts: { headline: { contains: '[email removed]' } } },
      count: null,
      problems: [{ kind: 'removed_email', key: '' }],
    });

    // Directly inserted saved filter with `contains` on a non-text fact (`roles`) -> flagged in `savedFilterProblems` without crashing GET /saved-filters:
    await superuser().query(
      `INSERT INTO saved_filters (project_id, name, filter, created_by)
       VALUES ($1, 'Bad contains', '{"facts":{"roles":{"contains":"founder"}}}', $2)`,
      [t.projectId, owner],
    );
    const allSaved = await ok(savedFilterListViewSchema, `${projectBase()}/saved-filters`);
    expect(allSaved.items.find((item) => item.name === 'Bad contains')).toMatchObject({
      count: null,
      problems: [{ kind: 'fact', key: 'roles' }],
    });

    // MCP `search_people` remains unchanged: refuses `contains` and `known` with `validation`.
    const reader = await t.agent(await t.token('read'));
    for (const facts of [{ headline: { contains: 'talks' } }, { headline: { known: true } }]) {
      const res = await reader.call('search_people', { filter: { facts } });
      expect(res.value).toMatchObject({ code: 'validation' });
    }
  });

  it('T18.24 multi-project isolation: filters never leak across projects and reject foreign compare_repo / profile / fact', async () => {
    const projB = await makeProject(t.writer, {
      slug: 'other-proj',
      repoFullName: 'acme/other',
      repoGithubId: 777_002,
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const vA = await publish(tenFacts(false), t.slug);
    const vB = await publish(
      [{ key: 'only_in_b', label: 'Only B', description: 'Fact B.', type: 'text', scope: 'person' }],
      'other-proj',
    );
    const profileB = (await makeTargetProfile(t.writer, { projectId: projB.id, name: 'Profile B' })).profile;
    const ghRepo = await makeGithubRepo(t.writer, { fullName: 'rival/shared', stargazerCount: 500 });
    const compB = await makeCompareRepo(t.writer, {
      projectId: projB.id,
      fullName: 'rival/shared',
      githubRepoId: ghRepo.id,
    });

    const pA = await makePerson(
      t.writer,
      { projectId: t.projectId, login: 'in_a', countryCode: 'FR', firstStarredAt: now() },
      { now: now() },
    );
    await makeStar(t.writer, { projectId: t.projectId, personId: pA.id, starredAt: now() });
    await makeEnrichment(
      t.writer,
      {
        projectId: t.projectId,
        personId: pA.id,
        configVersion: vA,
        payload: makePayload({ facts: { headline: choice('shared keyword alpha') } }),
      },
      { now: now() },
    );
    const pB = await makePerson(
      t.writer,
      { projectId: projB.id, login: 'in_b', countryCode: 'FR', firstStarredAt: now() },
      { now: now() },
    );
    await makeStar(t.writer, { projectId: projB.id, personId: pB.id, starredAt: now() });
    await makeEnrichment(
      t.writer,
      {
        projectId: projB.id,
        personId: pB.id,
        configVersion: vB,
        payload: makePayload({ facts: { only_in_b: choice('shared keyword alpha') } }),
      },
      { now: now() },
    );

    // Project A rejects Project B's fact, profile and compare_repo with 400 validation & details.paths:
    const foreignRes = await get(
      `${projectBase()}/reports/dashboard?${filterParam({
        facts: { only_in_b: { contains: 'alpha' } },
        profiles: { [profileB.id]: { min: 'high' } },
        repos: { mode: 'any', ids: [compB.id] },
      })}`,
    );
    expect(foreignRes.status).toBe(400);
    expect(foreignRes.body).toMatchObject({
      code: 'validation',
      details: { paths: ['facts.only_in_b', `profiles.${profileB.id}`, 'repos.ids'] },
    });

    // Filtering FR on Project A counts only pA, never pB:
    const dashA = await ok(
      dashboardViewSchema,
      `${projectBase()}/reports/dashboard?${filterParam({ countries: ['FR'] })}`,
    );
    expect(dashA.kpis.audience).toBe(1);
    expect(dashA.recent.map((p) => p.login)).toEqual(['in_a']);
  });

  it('T18.24 demo mode applies sample scale to the filtered curve only and leaves KPIs unscaled', async () => {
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
      const demoApi = await bootstrapApi({ source: demoApiSource(demoDb), port: 0 });
      try {
        const origin = (await demoApi.getUrl()).replace('[::1]', 'localhost');
        const base = `${origin}/api/projects/${DEMO_PROJECT_SLUG}`;
        const f = filterParam({ facts: { roles: { values: ['founder'] } } });
        const dashRes = await fetch(`${base}/reports/dashboard?${f}`);
        expect(dashRes.status).toBe(200);
        const dash = dashboardViewSchema.parse(await dashRes.json());
        expect(dash.projectHasEnriched).toBe(true);
        expect(dash.kpis.audience).toBeGreaterThan(0);
        expect(dash.kpis.audience).toBe(dash.kpis.enriched);
        expect(dash.curve).not.toBeNull();
        expect(dash.curve?.scale).toBeGreaterThan(1);
        expect(dash.curve?.points.at(-1)?.value).toBe(Math.round(dash.kpis.audience * (dash.curve?.scale ?? 1)));
      } finally {
        await demoApi.close();
      }
    } finally {
      await demoDb.drop();
    }
  }, 120_000);

  it('T18.24 free 500-limit blocks filtered dashboard, fact and geo with 403 project_limit_exceeded', async () => {
    const db = await createTestDatabase();
    const clock = new TestClock(TEST_NOW);
    const fakeCheck = await startFakeCheck({ now: () => clock.now() });
    const api = await startTestApi(db, { clock, checkEndpoint: fakeCheck.endpoint, env: { LOG_LEVEL: 'error' } });
    try {
      const ownerCookie = await logIn(api, TEST_ROOT_EMAIL);
      const sql = db.pool('superuser');
      await sql.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
      const writer = createDb(db.pool('worker'));
      fakeCheck.setRepo('acme/blocked-rpt', { repoId: 88_401, ownerId: 88_004, stargazerCount: 510, status: 'free' });
      const project = await makeProject(writer, {
        slug: 'blocked-rpt',
        repoFullName: 'acme/blocked-rpt',
        repoGithubId: 88_401,
        repoOwnerGithubId: 88_004,
        onboardingStep: PROJECT_ONBOARDING_DONE,
        mcpServerName: 'gitaudience-blocked-rpt',
      });
      await publishV1(api, ownerCookie, sql, undefined, true, 'blocked-rpt');
      await sql.query(
        `WITH nums AS (SELECT generate_series(1, 505) AS i),
         ins AS (
           INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
           SELECT $1, 50000 + i, 'b_' || i, true, $2::timestamptz, $2::timestamptz, 'done', NULL, true
           FROM nums RETURNING id, first_starred_at
         )
         INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
         SELECT id, $1, true, false, false, first_starred_at, 'done', $2::timestamptz FROM ins`,
        [project.id, clock.now().toISOString()],
      );
      const f = filterParam({ countries: ['FR'] });
      for (const path of [
        `/api/projects/blocked-rpt/reports/dashboard?${f}`,
        `/api/projects/blocked-rpt/reports/fact?fact=roles&${f}`,
        `/api/projects/blocked-rpt/reports/geo?${f}`,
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
