import type { Config, StoredFactValue, StoredPayload } from '@gitaudience/shared';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeConfigVersion,
  makeEnrichment,
  makeGithubRepo,
  makeMember,
  makePayload,
  makePerson,
  makeProject,
  makeStarredRead,
  makeTargetProfile,
  setOverride,
} from '@test/factories/index.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sampleCustomersConfig } from '@test/support/sample-config.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Executor } from '../client.js';
import { recomputeCompanies } from '../companies/write.js';
import { countPeople, readStarPage } from '../people/read.js';
import {
  type DashboardFilterSql,
  readAudienceCounts,
  readCohorts,
  readCompareCounts,
  readCountryCounts,
  readEnrichedCount,
  readFactBaseCounts,
  readFactListValues,
  readFactValueGroups,
  readGeoGroups,
  readListsRead,
  readOwnRepoStars,
  readProfileCounts,
  readProjectHasEnriched,
  readRecentPeople,
  readStarBuckets,
  readTopCompanies,
} from './read.js';

const NOW = new Date('2026-11-29T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

function testConfig(): Config {
  const base = sampleCustomersConfig();
  return {
    ...base,
    facts: [
      ...base.facts,
      { key: 'headline', label: 'Headline', description: 'Short tagline.', type: 'text', scope: 'person' },
      { key: 'main_product', label: 'Main product', description: 'Main product.', type: 'text', scope: 'company' },
    ],
  };
}

const textVal = (value: string): StoredFactValue => ({ value, source: 's1' });
const multiVal = (...keys: string[]): StoredFactValue => ({ values: keys.map((key) => ({ key, source: 's1' })) });
const listVal = (...values: string[]): StoredFactValue => ({
  values: values.map((value) => ({ value, source: 's1' })),
});
const boolVal = (value: boolean): StoredFactValue => ({ value, source: 's1' });
const choiceVal = (value: string): StoredFactValue => ({ value, source: 's1' });
const unknownVal: StoredFactValue = { value: 'unknown' };

let db: TestDatabase;
let superuser: Pool;
let workerExec: Executor;
let apiExec: Executor;
let projectId: number;
let otherProjectId: number;
let ownerId: number;
let profileId: number;
let compareGithubRepoId: number;

// Person ids in project 1
let p1Done: number; // FR, Paris, Acme, headline "100% Open Workflow", main_product "Cloud_Sync\\Core", roles [cto], p1=high, label vip, compare star recent
let p2Done: number; // FR, Lyon, Globex (no companies row after recompute), headline "1000 pipelines & alice@example.com", main_product "Data_Hub", roles [backend], p1=medium
let p3Done: number; // US, Austin, employer overridden Acme -> Initech (pending company facts!), headline unknown, main_product old Acme value
let p4Pending: number; // DE, Berlin, pending, declared company "BerlinCo", no enrichment
let p5Suspect: number; // FR, Paris, suspect, done (must never appear in filtered reports)

async function addStar(projId: number, personId: number, at: Date): Promise<void> {
  await superuser.query(`INSERT INTO stars (project_id, person_id, starred_at) VALUES ($1, $2, $3)`, [
    projId,
    personId,
    at.toISOString(),
  ]);
}

async function enrichDone(
  projId: number,
  personId: number,
  at: Date,
  employer: StoredPayload['employer'],
  facts: Record<string, StoredFactValue>,
  profileLevel?: 'high' | 'medium' | 'low' | 'unknown',
): Promise<void> {
  const hasProfile = projId === projectId && profileLevel !== undefined;
  const payload = makePayload({
    employer,
    facts,
    profile_scores: hasProfile
      ? {
          [String(profileId)]:
            profileLevel === 'high' || profileLevel === 'medium'
              ? { level: profileLevel, reason: 'match' }
              : { level: profileLevel },
        }
      : {},
  });
  await makeEnrichment(
    workerExec,
    {
      projectId: projId,
      personId,
      configVersion: 1,
      profileVersions: hasProfile ? { [String(profileId)]: 1 } : {},
      payload,
      reviewState: 'ok',
    },
    { now: at },
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  workerExec = createDb(db.pool('worker'));
  apiExec = createDb(db.pool('api'));

  ownerId = (await makeMember(workerExec)).id;
  projectId = (await makeProject(workerExec, { slug: 'alpha' })).id;
  otherProjectId = (await makeProject(workerExec, { slug: 'beta' })).id;

  const cfg = testConfig();
  await makeConfigVersion(workerExec, { projectId, version: 1, config: cfg, publishedBy: ownerId });
  await superuser.query('UPDATE projects SET config_version = 1 WHERE id = $1', [projectId]);
  await makeConfigVersion(workerExec, { projectId: otherProjectId, version: 1, config: cfg, publishedBy: ownerId });
  await superuser.query('UPDATE projects SET config_version = 1 WHERE id = $1', [otherProjectId]);

  profileId = (await makeTargetProfile(workerExec, { projectId, name: 'Core Buyers', displayOrder: 1 })).profile.id;
  const compareGh = await makeGithubRepo(workerExec, { fullName: 'rival/tool' });
  compareGithubRepoId = compareGh.id;
  await makeCompareRepo(workerExec, { projectId, githubRepoId: compareGithubRepoId, fullName: 'rival/tool' });

  // Empty project check: readProjectHasEnriched must be false initially
  expect(await readProjectHasEnriched(apiExec, projectId)).toBe(false);

  const acme: StoredPayload['employer'] = { name: 'Acme', domain: 'acme.example', source: 's1' };
  const globex: StoredPayload['employer'] = { name: 'Globex', domain: 'globex.example', source: 's1' };

  // P1: FR, Paris, done, Acme, special chars in text facts, compare star recent (5d ago), label vip
  p1Done = (
    await makePerson(workerExec, {
      projectId,
      githubId: 1001,
      login: 'alice',
      name: 'Alice',
      countryCode: 'FR',
      city: 'Paris',
      company: 'Acme Inc',
      companyKey: 'acme',
      firstStarredAt: daysAgo(10),
    })
  ).id;
  await addStar(projectId, p1Done, daysAgo(10));
  await enrichDone(
    projectId,
    p1Done,
    daysAgo(9),
    acme,
    {
      roles: multiVal('cto'),
      seniority: choiceVal('lead'),
      employment: choiceVal('employee'),
      decision_maker: boolVal(true),
      expressed_need: boolVal(false),
      blog_or_talks: unknownVal,
      company_size: choiceVal('11-50'),
      industry: choiceVal('saas'),
      competitor_tool: listVal('RivalX'),
      headline: textVal('100%   Open  Workflow'),
      main_product: textVal('Cloud_Sync\\Core'),
    },
    'high',
  );
  await makeStarredRead(workerExec, { projectId, personId: p1Done, state: 'complete' });
  await makeAudienceStar(workerExec, {
    projectId,
    personId: p1Done,
    repoId: compareGithubRepoId,
    starredAt: daysAgo(5),
  });
  await superuser.query('UPDATE person_facts SET last_compare_starred_at = $1 WHERE person_id = $2', [
    daysAgo(5).toISOString(),
    p1Done,
  ]);
  await superuser.query(
    `INSERT INTO labels (id, project_id, label) VALUES ('11111111-1111-4111-8111-111111111111', $1, 'vip')`,
    [projectId],
  );
  await superuser.query(`INSERT INTO person_labels (person_id, project_id, label) VALUES ($1, $2, 'vip')`, [
    p1Done,
    projectId,
  ]);

  // Recompute companies NOW so only Acme has a `companies` row (Globex will NOT have a `companies` page!)
  await recomputeCompanies(workerExec, projectId, daysAgo(8));

  // P2: FR, Lyon, done, Globex (no row in companies -> hasPage = false!), email in headline + removed email in person_emails
  p2Done = (
    await makePerson(workerExec, {
      projectId,
      githubId: 1002,
      login: 'bob',
      name: 'Bob',
      countryCode: 'FR',
      city: 'Lyon',
      company: 'Globex Corp',
      companyKey: 'globex',
      firstStarredAt: daysAgo(20),
    })
  ).id;
  await addStar(projectId, p2Done, daysAgo(20));
  await enrichDone(
    projectId,
    p2Done,
    daysAgo(19),
    globex,
    {
      roles: multiVal('backend'),
      seniority: choiceVal('senior'),
      employment: choiceVal('employee'),
      decision_maker: boolVal(false),
      expressed_need: unknownVal,
      blog_or_talks: unknownVal,
      company_size: choiceVal('51-200'),
      industry: choiceVal('fintech'),
      competitor_tool: listVal('RivalY'),
      headline: textVal('1000 pipelines contact alice@example.com'),
      main_product: textVal('DataXHub'),
    },
    'medium',
  );
  // Insert a removed email matching the headline text: `contains` MUST still match (no NOT EXISTS on person_emails!)
  await superuser.query(
    `INSERT INTO person_emails (person_id, project_id, email_norm, from_github, removed_by, removed_at, first_seen_at)
     VALUES ($1, $2, 'alice@example.com', true, $3, $4, $4)`,
    [p2Done, projectId, ownerId, daysAgo(15).toISOString()],
  );
  await makeStarredRead(workerExec, { projectId, personId: p2Done, state: 'complete' });

  // P3: US, Austin, done, originally Acme with main_product "Cloud_Sync\\Core", then employer overridden to Initech (company facts pending!)
  p3Done = (
    await makePerson(workerExec, {
      projectId,
      githubId: 1003,
      login: 'carol',
      name: 'Carol',
      countryCode: 'US',
      city: 'Austin',
      company: 'Initech',
      companyKey: 'initech',
      firstStarredAt: daysAgo(40),
    })
  ).id;
  await addStar(projectId, p3Done, daysAgo(40));
  await enrichDone(
    projectId,
    p3Done,
    daysAgo(39),
    acme,
    {
      roles: multiVal('cto'),
      seniority: choiceVal('mid'),
      employment: choiceVal('employee'),
      decision_maker: unknownVal,
      expressed_need: unknownVal,
      blog_or_talks: unknownVal,
      company_size: choiceVal('11-50'),
      industry: choiceVal('saas'),
      competitor_tool: unknownVal,
      headline: unknownVal,
      main_product: textVal('Cloud_Sync\\Core'),
    },
    'low',
  );
  await setOverride(
    workerExec,
    {
      personId: p3Done,
      field: 'employer',
      entry: { value: { name: 'Initech', domain: 'initech.example' } },
      actor: ownerId,
    },
    { now: daysAgo(12) },
  );

  // P4: DE, Berlin, pending (not enriched), declared company "berlinco"
  p4Pending = (
    await makePerson(workerExec, {
      projectId,
      githubId: 1004,
      login: 'dieter',
      name: 'Dieter',
      countryCode: 'DE',
      city: 'Berlin',
      company: 'BerlinCo',
      companyKey: 'berlinco',
      firstStarredAt: daysAgo(2),
    })
  ).id;
  await addStar(projectId, p4Pending, daysAgo(2));

  // P5: FR, Paris, suspect, done (must be excluded from filtered reports)
  p5Suspect = (
    await makePerson(workerExec, {
      projectId,
      githubId: 1005,
      login: 'eve',
      name: 'Eve',
      countryCode: 'FR',
      city: 'Paris',
      company: 'SuspectCo',
      companyKey: 'suspectco',
      suspectAuto: true,
      firstStarredAt: daysAgo(3),
    })
  ).id;
  await addStar(projectId, p5Suspect, daysAgo(3));
  await enrichDone(
    projectId,
    p5Suspect,
    daysAgo(2),
    acme,
    {
      roles: multiVal('cto'),
      headline: textVal('100% Open Workflow'),
      main_product: textVal('Cloud_Sync\\Core'),
    },
    'high',
  );

  // Other project: FR, done, matching the same headline & company (must NEVER leak into project 1)
  const otherPerson = (
    await makePerson(workerExec, {
      projectId: otherProjectId,
      githubId: 1001,
      login: 'alice-other',
      name: 'Alice Other',
      countryCode: 'FR',
      city: 'Paris',
      company: 'OtherCo',
      companyKey: 'otherco',
      firstStarredAt: daysAgo(4),
    })
  ).id;
  await addStar(otherProjectId, otherPerson, daysAgo(4));
  await enrichDone(otherProjectId, otherPerson, daysAgo(3), acme, {
    roles: multiVal('cto'),
    headline: textVal('100% Open Workflow'),
    main_product: textVal('Cloud_Sync\\Core'),
  });
});

afterAll(async () => {
  await db.drop();
});

describe('shared SQL filters: text contains, escaping, known and company eligibility (#129)', () => {
  const baseWhere = { population: 'audience' as const, search: { kind: 'none' as const } };

  it('T19.1 text contains (person) is case/space-insensitive, escapes %, _ and \\, allows emails and combines with unknown/known', async () => {
    // "100% open" matches P1 ("100%   Open  Workflow") and NOT P2 ("1000 pipelines...")
    expect(
      await readStarPage(
        apiExec,
        projectId,
        {
          ...baseWhere,
          facts: [
            {
              fact: 'headline',
              scope: 'person',
              values: [],
              known: false,
              contains: '  100%  open ',
              unknown: false,
              notSearched: false,
            },
          ],
        },
        { limit: 10, offset: 0 },
      ),
    ).toEqual([p1Done]);

    // Direct email search in text fact matches P2 even though alice@example.com was removed in person_emails
    expect(
      await readStarPage(
        apiExec,
        projectId,
        {
          ...baseWhere,
          facts: [
            {
              fact: 'headline',
              scope: 'person',
              values: [],
              known: false,
              contains: 'ALICE@EXAMPLE.COM',
              unknown: false,
              notSearched: false,
            },
          ],
        },
        { limit: 10, offset: 0 },
      ),
    ).toEqual([p2Done]);

    // OR with unknown and notSearched
    expect(
      await readStarPage(
        apiExec,
        projectId,
        {
          ...baseWhere,
          facts: [
            {
              fact: 'headline',
              scope: 'person',
              values: [],
              known: false,
              contains: '100% open',
              unknown: true,
              notSearched: true,
            },
          ],
        },
        { limit: 10, offset: 0 },
      ),
    ).toEqual([p4Pending, p1Done, p3Done]);

    // known: true short-circuits contains and returns all known (P1 and P2, excluding unknown P3 and notSearched P4)
    expect(
      await readStarPage(
        apiExec,
        projectId,
        {
          ...baseWhere,
          facts: [
            {
              fact: 'headline',
              scope: 'person',
              values: [],
              known: true,
              contains: '100% open',
              unknown: false,
              notSearched: false,
            },
          ],
        },
        { limit: 10, offset: 0 },
      ),
    ).toEqual([p1Done, p2Done]);

    // known: true + unknown: true returns everyone with a row (P1, P2, P3, excluding notSearched P4)
    expect(
      await countPeople(apiExec, projectId, {
        ...baseWhere,
        facts: [
          {
            fact: 'headline',
            scope: 'person',
            values: [],
            known: true,
            contains: null,
            unknown: true,
            notSearched: false,
          },
        ],
      }),
    ).toBe(3);
  });

  it('T19.1 text contains & known (company) enforce v.employer_key = f.employer_key and escape _ and \\', async () => {
    // "cloud_sync\\core" matches P1 (Acme) ONLY — NOT P3 whose employer changed to Initech (company_facts_pending)
    expect(
      await readStarPage(
        apiExec,
        projectId,
        {
          ...baseWhere,
          facts: [
            {
              fact: 'main_product',
              scope: 'company',
              values: [],
              known: false,
              contains: 'cloud_sync\\core',
              unknown: false,
              notSearched: false,
            },
          ],
        },
        { limit: 10, offset: 0 },
      ),
    ).toEqual([p1Done]);

    // Underscore escaping: "data_hub" must NOT match "DataXHub" (P2)
    expect(
      await countPeople(apiExec, projectId, {
        ...baseWhere,
        facts: [
          {
            fact: 'main_product',
            scope: 'company',
            values: [],
            known: false,
            contains: 'data_hub',
            unknown: false,
            notSearched: false,
          },
        ],
      }),
    ).toBe(0);

    // known: true on company fact returns P1 and P2 only (P3 has no eligible row for Initech)
    expect(
      await readStarPage(
        apiExec,
        projectId,
        {
          ...baseWhere,
          facts: [
            {
              fact: 'main_product',
              scope: 'company',
              values: [],
              known: true,
              contains: null,
              unknown: false,
              notSearched: false,
            },
          ],
        },
        { limit: 10, offset: 0 },
      ),
    ).toEqual([p1Done, p2Done]);
  });
});

describe('filtered report reads (fiche 18, #129)', () => {
  it('T18.23 T18.24 readProjectHasEnriched & readAudienceCounts enforce audience vs done population and isolate declaredCompanies', async () => {
    expect(await readProjectHasEnriched(apiExec, projectId)).toBe(true);

    // Non-fact filter: DE has only pending P4 -> projectHasEnriched is true, audience = 1, enriched = 0, declaredCompanies = 1
    const deCounts = await readAudienceCounts(apiExec, projectId, daysAgo(30), { countries: ['DE'] });
    expect(deCounts).toEqual({
      stargazers: 1,
      suspects: 0,
      audience: 1,
      enriched: 0,
      pending: 1,
      toReview: 0,
      skipped: 0,
      error: 0,
      withEmployer: 0,
      employers: 0,
      declaredCompanies: 1,
      newSince: 1,
    });

    // Non-fact filter on FR: includes P1 and P2, excludes suspect P5 and otherProject's Alice Other
    const frCounts = await readAudienceCounts(apiExec, projectId, daysAgo(30), { countries: ['FR'] });
    expect(frCounts.audience).toBe(2);
    expect(frCounts.suspects).toBe(0);
    expect(frCounts.declaredCompanies).toBe(2);

    // Fact filter (notSearched on headline): enforces enrich_state = 'done', so pending P4 is excluded -> 0
    const factCounts = await readAudienceCounts(apiExec, projectId, daysAgo(30), {
      facts: [
        {
          fact: 'headline',
          scope: 'person',
          values: [],
          known: false,
          contains: null,
          unknown: false,
          notSearched: true,
        },
      ],
    });
    expect(factCounts.audience).toBe(0);
    expect(factCounts.enriched).toBe(0);
    expect(factCounts.pending).toBe(0);

    // Fact filter matching P1 & P2 via headline known: audience === enriched === 2
    const knownCounts = await readAudienceCounts(apiExec, projectId, daysAgo(30), {
      facts: [
        {
          fact: 'headline',
          scope: 'person',
          values: [],
          known: true,
          contains: null,
          unknown: false,
          notSearched: false,
        },
      ],
    });
    expect(knownCounts.audience).toBe(2);
    expect(knownCounts.enriched).toBe(2);
    expect(knownCounts.withEmployer).toBe(2);
    expect(knownCounts.employers).toBe(2);
  });

  it('T18.23 readTopCompanies computes dynamic filtered counts, hasPage true/false and COLLATE C tie-break', async () => {
    // Unfiltered: only Acme exists in `companies`, hasPage = true
    const unfiltered = await readTopCompanies(apiExec, projectId, 6);
    expect(unfiltered.top).toEqual([{ key: 'acme.example', name: 'Acme', count: 1, hasPage: true }]);

    // Filtered on FR: both Acme (hasPage: true) and Globex (hasPage: false, fallback_name = 'Globex') with count 1, sorted alphabetically
    const filtered = await readTopCompanies(apiExec, projectId, 6, { countries: ['FR'] });
    expect(filtered).toEqual({
      total: 2,
      people: 2,
      top: [
        { key: 'acme.example', name: 'Acme', count: 1, hasPage: true },
        { key: 'globex.example', name: 'Globex', count: 1, hasPage: false },
      ],
    });
  });

  it('T18.23 T18.24 readCountryCounts, readGeoGroups, readProfileCounts, readOwnRepoStars, readStarBuckets, readRecentPeople, readListsRead, readCompareCounts, readCohorts and readFact*', async () => {
    const frFilter: DashboardFilterSql = { countries: ['FR'] };
    const recentFilter: DashboardFilterSql = {
      recentAlternativeStar: { value: true, since: daysAgo(30).toISOString() },
    };

    expect(await readCountryCounts(apiExec, projectId, { kind: 'all' }, frFilter)).toEqual([{ code: 'FR', count: 2 }]);
    expect(await readGeoGroups(apiExec, projectId, recentFilter)).toEqual([{ code: 'FR', city: 'Paris', count: 1 }]);

    // readProfileCounts with CTE filtered + audienceSize reuse
    const profiles = await readProfileCounts(apiExec, projectId, frFilter, 2);
    expect(profiles).toEqual({
      audience: 2,
      rows: [{ profileId, name: 'Core Buyers', high: 1, medium: 1, low: 0, unknown: 0, stale: 0, scored: 2 }],
    });

    // Curve queries filtered: excludes suspect P5
    const ownStars = await readOwnRepoStars(apiExec, projectId, frFilter);
    expect(ownStars.stars).toBe(2);
    const bounds = [daysAgo(15), new Date(NOW.getTime() + 1)];
    expect(await readStarBuckets(apiExec, projectId, bounds, frFilter)).toEqual([1, 1, 0]);

    // Recent people filtered by label ID (E21 UUID resolution)
    const recentByLabel = await readRecentPeople(apiExec, projectId, 6, {
      labels: [],
      labelIds: ['11111111-1111-4111-8111-111111111111'],
    });
    expect(recentByLabel.map((p) => p.personId)).toEqual([p1Done]);

    // Overlap filtered
    expect(await readListsRead(apiExec, projectId, frFilter)).toBe(2);
    expect(await readCompareCounts(apiExec, projectId, [compareGithubRepoId], false, frFilter)).toEqual(
      new Map([[compareGithubRepoId, 1]]),
    );

    // Cohorts integrated on scope = 'own' with filter
    const cohorts = await readCohorts(apiExec, projectId, { kind: 'own' }, daysAgo(60), 'roles', recentFilter);
    expect(cohorts.quarters.reduce((s, q) => s + q.count, 0)).toBe(1);
    expect(cohorts.values.map((v) => ({ key: v.key, count: v.count }))).toEqual([{ key: 'cto', count: 1 }]);

    // Fact distribution queries with filter (cross-faceting)
    expect(await readEnrichedCount(apiExec, projectId, { kind: 'all' }, frFilter)).toBe(2);
    expect(
      await readFactValueGroups(apiExec, projectId, { kind: 'all' }, { key: 'roles', scope: 'person' }, frFilter),
    ).toEqual(
      expect.arrayContaining([
        { key: 'cto', count: 1 },
        { key: 'backend', count: 1 },
      ]),
    );
    expect(
      await readFactListValues(
        apiExec,
        projectId,
        { kind: 'all' },
        { key: 'competitor_tool', scope: 'company' },
        1,
        frFilter,
      ),
    ).toEqual({
      values: [{ key: 'rivalx', label: 'RivalX', count: 1 }],
      distinctValues: 2,
    });
    expect(
      await readFactBaseCounts(
        apiExec,
        projectId,
        { kind: 'all' },
        { key: 'roles', scope: 'person' },
        ['cto', 'backend'],
        frFilter,
      ),
    ).toEqual({ base: 2, known: 2, removed: 0 });
  });
});
