import { sampleCustomersConfig } from '@test/support/sample-config.js';
import { describe, expect, it } from 'vitest';
import { jobDataSchemas } from './jobs.js';
import { searchPeopleInputSchema } from './mcp-read.js';
import {
  bulkActionInputSchema,
  bulkLabelInputSchema,
  bulkRelaunchInputSchema,
  bulkTargetSchema,
  canonicalProfileFilter,
  countAlphanumerics,
  factFilterSchema,
  type PeopleFilter,
  peopleFilterIssues,
  peopleFilterSchema,
  peopleFilterViewSchema,
  peopleListQuerySchema,
  peopleWhereSchema,
  personListItemSchema,
  personListItemSchemaFor,
  personListViewSchemaFor,
  profileFilterSchema,
  profileSliceListFilter,
  profileSliceReportFilter,
  rangeKeys,
  savedFilterInputSchema,
  savedFilterProblems,
} from './people.js';

const facts = sampleCustomersConfig().facts;
const context = { facts, activeProfileIds: [1, 2] };
const parse = (filter: unknown) => peopleFilterSchema.parse(filter);
const issues = (filter: unknown) => peopleFilterIssues(parse(filter), context).map((issue) => issue.path);

describe('the filter of the list, v16 (fiche 19)', () => {
  it('takes repos, labels, countries, states, recent_alternative_star, facts and profiles; the v15 criteria are refused', () => {
    const filter = {
      repos: { mode: 'any', ids: [1, 2] },
      labels: ['vip'],
      countries: ['FR', 'unknown'],
      states: ['done'],
      recent_alternative_star: false,
      facts: {
        roles: { values: ['cto', 'founder'] },
        seniority: { range: { from: 'senior' } },
        company_size: { unknown: true, not_searched: true },
        competitor_tool: { values: ['brindle'] },
      },
      profiles: { '1': { min: 'medium', fresh_only: true } },
      suspects: 'only',
    };
    expect(peopleFilterSchema.safeParse(filter).success).toBe(true);
    expect(issues(filter)).toEqual([]);
    for (const old of [
      'roles',
      'tags',
      'fits',
      'seniorities',
      'employments',
      'employer_sizes',
      'industries',
      'signals',
      'company_fields',
    ]) {
      expect(peopleFilterSchema.safeParse({ [old]: ['x'] }).success, old).toBe(false);
    }
  });

  it('T19.1 a FactFilter carries at least one criterion; contains requires ≥ 3 alphanumeric chars and known accepts true only', () => {
    expect(peopleFilterSchema.safeParse({ facts: { roles: {} } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ facts: { roles: { unknown: false } } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ facts: { roles: { known: false } } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ facts: { roles: { contains: 'x' } } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ facts: { roles: { contains: 'ab' } } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ facts: { roles: { contains: '---' } } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ facts: { roles: { contains: '  a-b  ' } } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ facts: { seniority: { range: {} } } }).success).toBe(false);
    expect(peopleFilterSchema.safeParse({ profiles: { '1': { min: 'unknown' } } }).success).toBe(false);

    // Valid contains (trims edges, accepts >= 3 Unicode alphanumerics including emails with @)
    expect(factFilterSchema.parse({ contains: '  workflow  ' })).toEqual({ contains: 'workflow' });
    expect(factFilterSchema.parse({ contains: 'alice@example.com' })).toEqual({ contains: 'alice@example.com' });
    expect(factFilterSchema.parse({ contains: 'éà1' })).toEqual({ contains: 'éà1' });
    expect(factFilterSchema.parse({ contains: 'abc', unknown: true, not_searched: true, known: true })).toEqual({
      contains: 'abc',
      unknown: true,
      not_searched: true,
      known: true,
    });
    expect(factFilterSchema.safeParse({ contains: 'a'.repeat(121) }).success).toBe(false);
    expect(countAlphanumerics('  É1-2  ')).toBe(3);
    expect(countAlphanumerics('---')).toBe(0);
  });

  it('T18.22 T19.1 contains is accepted on text only, known on all 5 types, values refused on text; MCP search_people unchanged', () => {
    const withText = {
      facts: [
        ...facts,
        { key: 'headline', label: 'Headline', description: '', type: 'text', scope: 'person' },
        { key: 'main_product', label: 'Main product', description: '', type: 'text', scope: 'company' },
      ],
      activeProfileIds: [1, 2],
    };
    const check = (filter: unknown) => peopleFilterIssues(parse(filter), withText).map((issue) => issue.path);

    // contains on text (person & company), including email addresses and combinations with unknown/not_searched/known
    expect(check({ facts: { headline: { contains: 'workflow' } } })).toEqual([]);
    expect(
      check({ facts: { headline: { contains: 'alice@example.com', unknown: true, not_searched: true } } }),
    ).toEqual([]);
    expect(check({ facts: { main_product: { contains: 'acme', known: true } } })).toEqual([]);
    // contains refused outside text
    expect(check({ facts: { roles: { contains: 'founder' } } })).toEqual(['facts.roles.contains']);
    expect(check({ facts: { seniority: { contains: 'senior' } } })).toEqual(['facts.seniority.contains']);
    expect(check({ facts: { decision_maker: { contains: 'true' } } })).toEqual(['facts.decision_maker.contains']);
    expect(check({ facts: { competitor_tool: { contains: 'brindle' } } })).toEqual(['facts.competitor_tool.contains']);
    // contains < 3 alphanumerics also flagged by peopleFilterIssues if bypassed
    expect(
      peopleFilterIssues({ facts: { headline: { contains: 'ab' } } }, withText).map((issue) => issue.path),
    ).toEqual(['facts.headline.contains']);
    // values still refused on text
    expect(check({ facts: { headline: { values: ['workflow'] } } })).toEqual(['facts.headline.values']);
    // known: true accepted on all 5 types
    expect(
      check({
        facts: {
          decision_maker: { known: true },
          seniority: { known: true },
          roles: { known: true },
          competitor_tool: { known: true },
          headline: { known: true },
        },
      }),
    ).toEqual([]);
    // MCP search_people stays strictly unchanged: refuses contains and known
    expect(
      searchPeopleInputSchema.safeParse({ filter: { facts: { headline: { contains: 'workflow' } } } }).success,
    ).toBe(false);
    expect(searchPeopleInputSchema.safeParse({ filter: { facts: { headline: { known: true } } } }).success).toBe(false);
  });

  it('T18.22 peopleFilterViewSchema, savedFilterProblems and peopleWhereSchema support contains and known', () => {
    const view = peopleFilterViewSchema.parse({
      facts: {
        headline: { contains: '[email removed]', known: true },
      },
    });
    expect(view.facts?.headline).toEqual({ contains: '[email removed]', known: true });

    // savedFilterProblems flags contains when fact is no longer text or < 3 alphanumerics
    const withText = {
      facts: [...facts, { key: 'headline', label: 'Headline', description: '', type: 'text', scope: 'person' }],
      activeProfileIds: [1, 2],
    };
    expect(savedFilterProblems({ facts: { headline: { contains: 'workflow', known: true } } }, withText)).toEqual([]);
    expect(savedFilterProblems({ facts: { headline: { contains: 'ab' } } }, withText)).toEqual([
      { kind: 'fact', key: 'headline' },
    ]);
    expect(savedFilterProblems({ facts: { roles: { contains: 'founder' } } }, withText)).toEqual([
      { kind: 'fact', key: 'roles' },
    ]);

    // peopleWhereSchema defaults known=false and contains=null for backward compatibility with serialized bulk jobs
    const parsedWhere = peopleWhereSchema.parse({
      population: 'audience',
      facts: [{ fact: 'roles', scope: 'person', values: ['cto'], unknown: false, notSearched: false }],
      search: { kind: 'none' },
    });
    expect(parsedWhere.facts?.[0]).toEqual({
      fact: 'roles',
      scope: 'person',
      values: ['cto'],
      known: false,
      contains: null,
      unknown: false,
      notSearched: false,
    });
  });

  it('refuses an unknown fact, a criterion that does not go with the type, an unknown option, an archived profile', () => {
    expect(issues({ facts: { astronaut: { unknown: true } } })).toEqual(['facts.astronaut']);
    expect(issues({ facts: { roles: { range: { from: 'cto' } } } })).toEqual(['facts.roles.range']);
    expect(issues({ facts: { employment: { range: { from: 'employee' } } } })).toEqual(['facts.employment.range']);
    expect(issues({ facts: { seniority: { range: { from: 'wizard' } } } })).toEqual(['facts.seniority.range']);
    expect(issues({ facts: { roles: { values: ['wizard'] } } })).toEqual(['facts.roles.values']);
    expect(issues({ facts: { decision_maker: { values: ['yes'] } } })).toEqual(['facts.decision_maker.values']);
    expect(issues({ profiles: { '9': { min: 'high' } } })).toEqual(['profiles.9']);
  });

  it('turns a range of an ordered choice into its keys, both bounds included', () => {
    const seniority = facts.find((fact) => fact.key === 'seniority')?.options ?? [];
    expect(rangeKeys(seniority, { from: 'mid', to: 'lead' })).toEqual(['mid', 'senior', 'lead']);
    expect(rangeKeys(seniority, { from: 'lead' })).toEqual(['lead', 'executive']);
    expect(rangeKeys(seniority, { to: 'junior' })).toEqual(['junior']);
    expect(rangeKeys(seniority, { from: 'x' })).toEqual([]);
  });

  it('a saved filter that cites a fact, an option or a profile removed since is flagged with its reason', () => {
    const saved: PeopleFilter = parse({
      repos: { mode: 'all', ids: [1, 7] },
      facts: {
        roles: { values: ['cto', 'astronaut'] },
        old_fact: { unknown: true },
        seniority: { range: { from: 'wizard', to: 'lead' } },
      },
      profiles: { '2': { min: 'low' }, '4': { min: 'high' } },
    });
    expect(savedFilterProblems(saved, context, new Set([1]))).toEqual([
      { kind: 'repo', key: '7' },
      { kind: 'option', key: 'roles.astronaut' },
      { kind: 'fact', key: 'old_fact' },
      { kind: 'option', key: 'seniority.wizard' },
      { kind: 'profile', key: '4' },
    ]);
  });
});

describe('GET /api/people (model §6 bis)', () => {
  it('sort is first_star (by default) or profile:<id>; page an integer ≥ 1; an unknown parameter is refused', () => {
    expect(peopleListQuerySchema.parse({})).toEqual({ sort: { kind: 'first_star' }, page: 1 });
    expect(peopleListQuerySchema.parse({ sort: 'profile:3', page: '2' })).toEqual({
      sort: { kind: 'profile', profileId: 3 },
      page: 2,
    });
    for (const sort of ['fit', 'profile:0', 'profile:x', 'profile:']) {
      expect(peopleListQuerySchema.safeParse({ sort }).success, sort).toBe(false);
    }
    expect(peopleListQuerySchema.safeParse({ page: '0' }).success).toBe(false);
    expect(peopleListQuerySchema.safeParse({ lang: 'fr' }).success).toBe(false);
    expect(peopleListQuerySchema.parse({ filter: '{"facts":{"roles":{"values":["cto"]}}}' }).filter).toEqual({
      facts: { roles: { values: ['cto'] } },
    });
  });

  it('PersonListItem carries the emails, the person facts and the scores; never orgs', () => {
    const item = personListItemSchema.parse({
      personId: 1,
      githubId: 2,
      login: 'lena',
      name: null,
      emails: ['lena@acme.example', 'lena@lena.example'],
      employerName: 'Lumora',
      countryCode: 'FR',
      repos: [1],
      followers: 3,
      enrichState: 'done',
      suspect: false,
      firstStarredAt: '2026-11-20T08:00:00.000Z',
      labels: [],
      facts: { seniority: { state: 'known', value: 'lead', removed: true }, roles: { state: 'not_searched' } },
      profiles: { '1': { level: 'medium', stale: true, reason: 'Matches team lead', source: 'agent' } },
      orgs: ['acme'],
      emailSecondary: 'x',
    });
    expect(Object.keys(item)).not.toContain('orgs');
    expect(Object.keys(item)).not.toContain('emailSecondary');
    expect(item.emails).toHaveLength(2);
  });
});

describe('the output schema of the list against the published configuration (decision 22)', () => {
  const item = {
    personId: 1,
    githubId: 2,
    login: 'lena',
    name: null,
    emails: [],
    employerName: null,
    countryCode: null,
    repos: [],
    followers: 0,
    enrichState: 'pending',
    suspect: false,
    firstStarredAt: '2026-11-20T08:00:00.000Z',
    labels: [],
    facts: { roles: { state: 'known', value: ['cto'] }, seniority: { state: 'not_searched' } },
    profiles: { '2': { level: 'low', stale: false, reason: null, source: 'override' } },
  };
  const view = (items: unknown[]) => ({ items, total: items.length, page: 1, pageSize: 50, pages: 1 });

  it('T04.21 PersonListItem refuses itself a company fact, a key outside the published configuration, an inactive profile', () => {
    const schema = personListViewSchemaFor(context);
    expect(schema.safeParse(view([item])).success).toBe(true);
    for (const facts of [
      { ...item.facts, company_size: { state: 'known', value: '11-50' } },
      { ...item.facts, retired: { state: 'unknown' } },
    ]) {
      expect(schema.safeParse(view([{ ...item, facts }])).success, JSON.stringify(facts)).toBe(false);
    }
    expect(
      schema.safeParse(
        view([{ ...item, profiles: { '7': { level: 'low', stale: false, reason: null, source: 'agent' } } }]),
      ).success,
    ).toBe(false);
  });
});

describe('the review of step 8 (fiche 19)', () => {
  it('a range reversed, or bounded by an option removed since, is refused; a removed option stays a value', () => {
    expect(issues({ facts: { seniority: { range: { from: 'lead', to: 'junior' } } } })).toEqual([
      'facts.seniority.range',
    ]);
    expect(issues({ facts: { seniority: { range: { from: 'junior', to: 'junior' } } } })).toEqual([]);
    const withRemoved = {
      facts: facts.map((fact) =>
        fact.key === 'seniority'
          ? { ...fact, options: (fact.options ?? []).filter((o) => o.key !== 'mid'), removedOptions: [{ key: 'mid' }] }
          : fact,
      ),
      activeProfileIds: [1, 2],
    };
    const check = (filter: unknown) => peopleFilterIssues(parse(filter), withRemoved).map((issue) => issue.path);
    expect(check({ facts: { seniority: { values: ['mid'] } } })).toEqual([]);
    expect(check({ facts: { seniority: { range: { from: 'mid' } } } })).toEqual(['facts.seniority.range']);
    expect(check({ facts: { seniority: { range: { to: 'mid' } } } })).toEqual(['facts.seniority.range']);
  });

  it('U+0000 and a lone UTF-16 surrogate are refused in the search, a value, a bound, a label and the name of a segment', () => {
    for (const bad of ['a\u0000b', 'a\uD800b', '\uDC00']) {
      expect(peopleListQuerySchema.safeParse({ q: bad }).success).toBe(false);
      expect(peopleFilterSchema.safeParse({ facts: { languages: { values: [bad] } } }).success).toBe(false);
      expect(peopleFilterSchema.safeParse({ facts: { headline: { contains: `abc${bad}` } } }).success).toBe(false);
      expect(peopleFilterSchema.safeParse({ facts: { seniority: { range: { from: bad } } } }).success).toBe(false);
      expect(peopleFilterSchema.safeParse({ labels: [bad] }).success).toBe(false);
      expect(savedFilterInputSchema.safeParse({ name: bad, filter: {} }).success).toBe(false);
      expect(bulkTargetSchema.safeParse({ all: true, q: bad }).success).toBe(false);
    }
    expect(peopleListQuerySchema.safeParse({ q: 'ada lovelace' }).success).toBe(true);
  });
});

describe('T15.23 the relaunch of the queue « À revoir » (fiche 15)', () => {
  it('T15.23 only the relaunch aims at the queue « À revoir » of a filter; a page and every result of the list stay accepted', () => {
    for (const review of ['all', 'agent', 'server', 'sampled'])
      expect(bulkRelaunchInputSchema.parse({ target: { review } })).toEqual({ target: { review } });
    expect(bulkRelaunchInputSchema.safeParse({ target: { review: 'suspects' } }).success).toBe(false);
    expect(bulkRelaunchInputSchema.safeParse({ target: { review: 'all', all: true } }).success).toBe(false);
    expect(bulkRelaunchInputSchema.parse({ target: { person_ids: [3, 4] } })).toEqual({
      target: { person_ids: [3, 4] },
    });
    expect(bulkRelaunchInputSchema.parse({ target: { all: true } })).toEqual({ target: { all: true, filter: {} } });
    // Label and suspect keep the targets of the list.
    expect(bulkActionInputSchema.safeParse({ target: { review: 'all' } }).success).toBe(false);
    expect(bulkLabelInputSchema.safeParse({ target: { review: 'all' }, label: 'vip' }).success).toBe(false);
  });

  it('T15.23 the condition resolved of the queue: anyone (suspects, gone, out of the audience), with its filter of reasons', () => {
    const where = { population: 'anyone', review: 'sampled', search: { kind: 'none' } };
    expect(peopleWhereSchema.parse(where)).toEqual(where);
    expect(peopleWhereSchema.safeParse({ ...where, review: 'other' }).success).toBe(false);
    // Only a relaunch carries it in people.bulk.
    const job = { project_id: 1, run_id: 2, where, actor: 3 };
    expect(jobDataSchemas['people.bulk'].safeParse({ ...job, action: 'relaunch' }).success).toBe(true);
    expect(jobDataSchemas['people.bulk'].safeParse({ ...job, action: 'suspect' }).success).toBe(false);
    expect(jobDataSchemas['people.bulk'].safeParse({ ...job, action: 'label', label: 'x' }).success).toBe(false);
  });
});

describe('T19.22 profileFilterSchema, peopleWhereSchema, PersonListItem.profiles and page_size (#150)', () => {
  it('T19.22 accepts min, levels, fresh_only and stale_only with mutual exclusions and canonicalisation', () => {
    expect(profileFilterSchema.parse({ min: 'medium', fresh_only: true })).toEqual({
      min: 'medium',
      fresh_only: true,
    });
    expect(profileFilterSchema.parse({ levels: ['medium', 'unknown'], fresh_only: true })).toEqual({
      levels: ['medium', 'unknown'],
      fresh_only: true,
    });
    expect(profileFilterSchema.parse({ stale_only: true })).toEqual({ stale_only: true });
    expect(profileFilterSchema.parse({ levels: ['high', 'medium', 'low', 'unknown'], fresh_only: true })).toEqual({
      levels: ['high', 'medium', 'low', 'unknown'],
      fresh_only: true,
    });
    expect(profileFilterSchema.safeParse({}).success).toBe(false);
    expect(profileFilterSchema.safeParse({ fresh_only: true }).success).toBe(false);
    expect(profileFilterSchema.safeParse({ stale_only: false }).success).toBe(false);
    expect(profileFilterSchema.safeParse({ levels: [] }).success).toBe(false);
    expect(profileFilterSchema.safeParse({ levels: ['medium', 'medium'] }).success).toBe(false);
    expect(profileFilterSchema.safeParse({ min: 'medium', levels: ['medium'] }).success).toBe(false);
    expect(profileFilterSchema.safeParse({ min: 'medium', fresh_only: true, stale_only: true }).success).toBe(false);

    expect(canonicalProfileFilter({ levels: ['unknown', 'high', 'medium'], fresh_only: false })).toEqual({
      levels: ['high', 'medium', 'unknown'],
    });
    expect(canonicalProfileFilter({ stale_only: true, fresh_only: false })).toEqual({ stale_only: true });
  });

  it('T19.22 slice mapping keeps high_medium/high/medium fresh_only and aligns peopleFilterViewSchema + people.bulk', () => {
    expect(profileSliceReportFilter('high_medium')).toEqual({ min: 'medium', fresh_only: true });
    expect(profileSliceReportFilter('high')).toEqual({ min: 'high', fresh_only: true });
    expect(profileSliceReportFilter('medium')).toEqual({ levels: ['medium'], fresh_only: true });
    expect(profileSliceReportFilter('stale')).toEqual({ stale_only: true });
    expect(profileSliceReportFilter('all')).toEqual({ levels: ['high', 'medium', 'low', 'unknown'] });
    expect(profileSliceListFilter('all')).toBeUndefined();
    expect(profileSliceListFilter('high_medium')).toEqual({ min: 'medium', fresh_only: true });

    expect(
      peopleFilterViewSchema.parse({
        profiles: { '1': { levels: ['medium'], fresh_only: true }, '2': { stale_only: true } },
      }),
    ).toEqual({
      profiles: { '1': { levels: ['medium'], fresh_only: true }, '2': { stale_only: true } },
    });

    const legacy = peopleWhereSchema.parse({
      population: 'audience',
      profiles: [{ profileId: 1, minRank: 2, freshVersion: null }],
      search: { kind: 'none' },
    });
    expect(legacy.profiles).toEqual([
      { profileId: 1, minRank: 2, ranks: null, freshVersion: null, staleVersion: null },
    ]);
    const extended = peopleWhereSchema.parse({
      population: 'audience',
      profiles: [{ profileId: 2, minRank: null, ranks: [2], freshVersion: 3, staleVersion: null }],
      search: { kind: 'none' },
    });
    expect(extended.profiles).toEqual([
      { profileId: 2, minRank: null, ranks: [2], freshVersion: 3, staleVersion: null },
    ]);
    expect(
      jobDataSchemas['people.bulk'].safeParse({
        project_id: 1,
        run_id: 2,
        action: 'label',
        label: 'vip',
        where: legacy,
      }).success,
    ).toBe(true);
  });

  it('T19.22 personListItemSchemaFor keeps reason and source, page_size accepts 10|25|50, MCP refuses levels/stale_only', () => {
    const schema = personListItemSchemaFor(context);
    const parsed = schema.parse({
      personId: 1,
      githubId: 2,
      login: 'lena',
      name: 'Lena',
      emails: [],
      employerName: null,
      countryCode: null,
      repos: [],
      followers: 0,
      enrichState: 'done',
      suspect: false,
      firstStarredAt: '2026-11-20T08:00:00.000Z',
      labels: [],
      facts: { roles: { state: 'not_searched' } },
      profiles: {
        '1': { level: 'high', stale: false, reason: 'CTO of a 50-person SaaS', source: 'agent' },
        '2': { level: 'medium', stale: true, reason: null, source: 'override' },
      },
    });
    expect(parsed.profiles['1']).toEqual({
      level: 'high',
      stale: false,
      reason: 'CTO of a 50-person SaaS',
      source: 'agent',
    });
    expect(parsed.profiles['2']).toEqual({ level: 'medium', stale: true, reason: null, source: 'override' });

    expect(peopleListQuerySchema.parse({ page_size: '10' }).page_size).toBe(10);
    expect(peopleListQuerySchema.parse({ page_size: '25' }).page_size).toBe(25);
    expect(peopleListQuerySchema.parse({ page_size: '50' }).page_size).toBe(50);
    expect(peopleListQuerySchema.parse({ page_size: 10 }).page_size).toBe(10);
    for (const bad of ['0', '5', '15', '100', '10.5', '010', 'abc']) {
      expect(peopleListQuerySchema.safeParse({ page_size: bad }).success, bad).toBe(false);
    }

    expect(searchPeopleInputSchema.safeParse({ filter: { profiles: { '1': 'high' } } }).success).toBe(true);
    expect(searchPeopleInputSchema.safeParse({ filter: { profiles: { '1': { levels: ['medium'] } } } }).success).toBe(
      false,
    );
    expect(searchPeopleInputSchema.safeParse({ filter: { profiles: { '1': { stale_only: true } } } }).success).toBe(
      false,
    );
  });
});
