import { sampleCustomersConfig } from '@test/support/sample-config.js';
import { describe, expect, it } from 'vitest';
import {
  buildPersonPublic,
  decodeSearchCursor,
  encodeSearchCursor,
  factPublicSchema,
  getAudienceStatsOutputSchema,
  personPublicSchema,
  personPublicSchemaFor,
  queryNamesEmail,
  searchFilterIssues,
  searchPeopleInputSchema,
  searchPeopleOutputSchemaFor,
} from './mcp-read.js';

const facts = sampleCustomersConfig().facts;
const context = { facts, activeProfileIds: [1, 2] };

describe('search_people (fiche 19, v16)', () => {
  it('takes facts, profiles, country and recent_alternative_star; the v15 criteria, suspects and labels are refused', () => {
    const input = {
      query: 'lena',
      filter: {
        facts: { roles: { values: ['cto'] }, decision_maker: { unknown: true }, seniority: { not_searched: true } },
        profiles: { '1': 'medium' },
        country: 'FR',
        recent_alternative_star: true,
      },
      limit: 50,
    };
    expect(searchPeopleInputSchema.safeParse(input).success).toBe(true);
    expect(searchPeopleInputSchema.parse({}).limit).toBe(20);
    for (const old of [
      { roles: ['cto'] },
      { tags: ['x'] },
      { suspects: 'only' },
      { labels: ['a'] },
      { repos: { mode: 'any', names: ['a/b'] } },
    ]) {
      expect(searchPeopleInputSchema.safeParse({ filter: old }).success, JSON.stringify(old)).toBe(false);
    }
    expect(searchPeopleInputSchema.safeParse({ filter: { facts: { roles: {} } } }).success).toBe(false);
    expect(searchPeopleInputSchema.safeParse({ filter: { country: 'fr' } }).success).toBe(false);
    expect(searchPeopleInputSchema.safeParse({ filter: { country: 'unknown' } }).success).toBe(true);
    expect(searchPeopleInputSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(
      searchPeopleInputSchema.safeParse({ filter: { facts: JSON.parse('{"__proto__": {"unknown": true}}') } }).success,
    ).toBe(false);
  });

  it('T19.17 refuses a company fact, an unknown fact, a value that does not go with its type, an unknown or archived profile, without naming the key or the id sent (model §4.9)', () => {
    const refused = (filter: unknown) => searchFilterIssues(searchPeopleInputSchema.parse({ filter }).filter, context);
    const issues = (filter: unknown) => refused(filter).map((issue) => issue.path);
    expect(issues({ facts: { roles: { values: ['cto'] }, decision_maker: { values: ['true'] } } })).toEqual([]);
    expect(issues({ facts: { company_size: { values: ['11-50'] } } })).toEqual(['filter.facts.*']);
    expect(issues({ facts: { competitor_tool: { unknown: true } } })).toEqual(['filter.facts.*']);
    expect(issues({ facts: { astronaut: { unknown: true } } })).toEqual(['filter.facts.*']);
    expect(issues({ facts: { roles: { values: ['wizard'] } } })).toEqual(['filter.facts.*.values']);
    expect(issues({ facts: { decision_maker: { values: ['yes'] } } })).toEqual(['filter.facts.*.values']);
    expect(issues({ profiles: { '3': 'high' } })).toEqual(['filter.profiles.*']);
    // The messages tell the refusals apart; neither the paths nor the messages repeat what was sent.
    const sent = refused({ facts: { secret_probe_xyz: { unknown: true } }, profiles: { '987654321': 'high' } });
    expect(sent.map((issue) => issue.message)).toEqual([
      'not a fact of the published configuration',
      'not an active profile',
    ]);
    expect(JSON.stringify(sent)).not.toMatch(/secret_probe_xyz|987654321/);
  });

  it('a query that names an email searches nothing (#93)', () => {
    for (const query of ['lena@acme.example', 'lena＠acme', 'lena﹫acme', 'lena%40acme', 'lena%40ACME']) {
      expect(queryNamesEmail(query), query).toBe(true);
    }
    expect(queryNamesEmail('lena martin')).toBe(false);
  });

  it('the cursor encodes the key of the last person; anything else is not a cursor', () => {
    const cursor = { t: '2026-11-20T08:00:00.000Z', id: 42 };
    const text = encodeSearchCursor(cursor);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeSearchCursor(text)).toEqual(cursor);
    expect(decodeSearchCursor('abc')).toBeNull();
    expect(decodeSearchCursor('a+b')).toBeNull();
    // A cursor whose content is not a date: built by hand, past the type of encodeSearchCursor.
    expect(decodeSearchCursor(encodeSearchCursor({ t: 'yesterday', id: 1 } as never))).toBeNull();
  });

  it('PersonPublic has no email, no company fact, no label, no orgs: unknown keys are stripped', () => {
    const parsed = personPublicSchema.parse({
      login: 'lena',
      name: null,
      bio: null,
      company: null,
      location: null,
      country_code: 'FR',
      first_starred_at: '2026-11-20T08:00:00.000Z',
      employer: { name: 'Lumora', domain: 'lumora.example', key: 'lumora.example' },
      facts: { roles: { state: 'known', value: ['cto'], removed: false }, seniority: { state: 'not_searched' } },
      profiles: { '1': { level: 'high', stale: false, reason: 'x' } },
      emails: ['lena@acme.example'],
      labels: ['vip'],
      orgs: ['acme'],
    });
    expect(Object.keys(parsed)).not.toContain('emails');
    expect(Object.keys(parsed)).not.toContain('labels');
    expect(Object.keys(parsed)).not.toContain('orgs');
    expect(parsed.employer).toEqual({ name: 'Lumora', domain: 'lumora.example' });
    expect(parsed.facts.roles).toEqual({ state: 'known', value: ['cto'] });
    expect(parsed.profiles['1']).toEqual({ level: 'high', stale: false });
  });

  it('get_audience_stats gives the counts of each active profile', () => {
    const counts = { name: 'Founders', high: 1, medium: 2, low: 3, unknown: 4, stale: 5, unscored: 6 };
    const base = {
      computed_at: '2026-11-23T10:00:00.000Z',
      stargazers: 30,
      suspects: 2,
      audience: 21,
      new_30_days: 4,
      enriched: 10,
      pending: 8,
      to_review: 1,
      skipped: 1,
      error: 1,
      with_employer: 7,
      companies: 5,
    };
    expect(getAudienceStatsOutputSchema.parse({ ...base, profiles: { '1': counts } }).profiles['1']).toEqual(counts);
    expect(getAudienceStatsOutputSchema.parse({ ...base, profiles: {} }).profiles).toEqual({});
  });
});

describe('PersonPublic from the effective values (model §4.1, fiche 19, fiche 04 threat 19)', () => {
  const row = (valueNorm: string, scope: 'person' | 'company', employerKey: string | null = null, position = 0) => ({
    valueNorm,
    valueDisplay: valueNorm,
    position,
    scope,
    employerKey,
  });
  const person = {
    login: 'lena',
    name: null,
    bio: null,
    company: null,
    location: null,
    country_code: 'FR',
    first_starred_at: '2026-11-20T08:00:00.000Z',
    employer: { name: 'Lumora', domain: 'lumora.example' },
    employerKey: 'lumora.example',
    factValues: {
      roles: [row('cto', 'person'), row('founder', 'person', null, 1)],
      employment: [row('unknown', 'person')],
      company_size: [row('11-50', 'company', 'lumora.example')],
      retired_fact: [row('x', 'person')],
    },
    profileScores: { '1': { level: 'high' as const, stale: false }, '9': { level: 'low' as const, stale: true } },
  };

  it('T04.21 keeps only the person facts of the published configuration and the active profiles; a company fact never', () => {
    const output = buildPersonPublic(person, { facts, activeProfileIds: [1, 2] });
    expect(Object.keys(output.facts)).toEqual(facts.filter((fact) => fact.scope === 'person').map((fact) => fact.key));
    expect(output.facts.roles).toEqual({ state: 'known', value: ['cto', 'founder'] });
    expect(output.facts.employment).toEqual({ state: 'unknown' });
    expect(output.facts.seniority).toEqual({ state: 'not_searched' });
    expect(output.facts.decision_maker).toEqual({ state: 'not_searched' });
    expect(JSON.stringify(output)).not.toContain('company_size');
    expect(JSON.stringify(output)).not.toContain('retired_fact');
    expect(output.profiles).toEqual({ '1': { level: 'high', stale: false } });
    expect(personPublicSchema.parse(output)).toEqual(output);
  });

  it('T04.21 FactPublic has a value for the state known only', () => {
    expect(factPublicSchema.parse({ state: 'unknown', value: 'x' })).toEqual({ state: 'unknown' });
    expect(factPublicSchema.parse({ state: 'not_searched', value: ['x'] })).toEqual({ state: 'not_searched' });
    expect(factPublicSchema.safeParse({ state: 'known' }).success).toBe(false);
    expect(factPublicSchema.parse({ state: 'known', value: false })).toEqual({ state: 'known', value: false });
  });
});

describe('the output schemas of search_people against the published configuration (decision 22)', () => {
  const context = { facts, activeProfileIds: [1, 2] };
  const personFacts = Object.fromEntries(
    facts.filter((fact) => fact.scope === 'person').map((fact) => [fact.key, { state: 'not_searched' }]),
  );
  const base = {
    login: 'lena',
    name: null,
    bio: null,
    company: null,
    location: null,
    country_code: null,
    first_starred_at: '2026-11-20T08:00:00.000Z',
    employer: null,
    facts: personFacts,
    profiles: { '1': { level: 'high', stale: false } },
  };

  it('T04.21 the schema of PersonPublic refuses itself a company fact, a key outside the published configuration, an inactive profile', () => {
    const schema = personPublicSchemaFor(context);
    expect(schema.safeParse(base).success).toBe(true);
    expect(schema.safeParse({ ...base, facts: { ...personFacts, company_size: { state: 'unknown' } } }).success).toBe(
      false,
    );
    expect(schema.safeParse({ ...base, facts: { ...personFacts, retired: { state: 'unknown' } } }).success).toBe(false);
    const { roles: _roles, ...missing } = personFacts;
    expect(schema.safeParse({ ...base, facts: missing }).success).toBe(false);
    expect(schema.safeParse({ ...base, profiles: { '9': { level: 'low', stale: false } } }).success).toBe(false);
    expect(schema.safeParse({ ...base, profiles: {} }).success).toBe(true);
  });

  it('T04.21 the output of search_people applies it to each person', () => {
    const schema = searchPeopleOutputSchemaFor(context);
    expect(schema.safeParse({ people: [base], total: 1, next_cursor: null }).success).toBe(true);
    const leaky = { ...base, facts: { ...personFacts, industry: { state: 'known', value: 'saas' } } };
    expect(schema.safeParse({ people: [base, leaky], total: 2, next_cursor: null }).success).toBe(false);
  });
});

describe('search_people refuses what PostgreSQL refuses (review of step 8)', () => {
  it('U+0000 and a lone UTF-16 surrogate in the query or a value → refused (validation)', () => {
    for (const bad of ['a\u0000b', 'a\uD800b']) {
      expect(searchPeopleInputSchema.safeParse({ query: bad }).success).toBe(false);
      expect(searchPeopleInputSchema.safeParse({ filter: { facts: { roles: { values: [bad] } } } }).success).toBe(
        false,
      );
    }
    expect(searchPeopleInputSchema.safeParse({ query: 'ada' }).success).toBe(true);
  });
});
