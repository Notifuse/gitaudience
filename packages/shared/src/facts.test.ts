import { sampleCustomersConfig } from '@test/support/sample-config.js';
import { describe, expect, it } from 'vitest';
import { storedPayloadSchema } from './enrichment.js';
import { type CurrentEnrichment, type FactValueRow, projectPerson, publicFactValue, readFact } from './facts.js';
import { overridesSchema } from './overrides.js';

const facts = sampleCustomersConfig().facts;
const by = 3;
const at = '2026-11-23T10:00:00.000Z';
const created = new Date('2026-11-20T08:00:00.000Z');
const lumoraRef = { name: 'Lumora SAS', domain: 'lumora.example' };
/** A decision on the values of Lumora after a correction of the employer to Acme, each key with its employer. */
const lumoraToAcme = {
  from_employer_key: 'lumora.example',
  from_employers: [lumoraRef],
  to_employer_key: 'acme.example',
  to_employer: { name: 'Acme', domain: 'acme.example' },
};

function current(
  overrides: Record<string, unknown> = {},
  factOverrides: Record<string, unknown> = {},
): CurrentEnrichment {
  return {
    id: 41,
    createdAt: created,
    profileVersions: { '1': 2, '2': 1 },
    facts,
    payload: storedPayloadSchema.parse({
      employer: { name: 'Lumora SAS', domain: 'lumora.example', source: 's2' },
      facts: {
        roles: {
          values: [
            { key: 'cto', source: 's1' },
            { key: 'founder', source: 's1' },
          ],
        },
        seniority: { value: 'lead', source: 's1' },
        employment: { value: 'unknown' },
        decision_maker: { value: true, source: 's1' },
        expressed_need: { value: false, source: 's1' },
        company_size: { value: '11-50', source: 's2' },
        industry: { value: 'unknown' },
        competitor_tool: {
          values: [
            { value: '  Brindle   Cloud ', source: 's2' },
            { value: 'Quillon', source: 's2' },
          ],
        },
        ...factOverrides,
      },
      profile_scores: { '1': { level: 'high', reason: 'CTO.' }, '2': { level: 'low' } },
      summary: 'CTO of a small SaaS company.',
      flags: [],
      confidence: 'high',
      ...overrides,
    }),
  };
}

const rowsOf = (rows: FactValueRow[], key: string) => rows.filter((row) => row.factKey === key);

describe('projectPerson: the projections of the effective values (model §2.3, §4.6)', () => {
  it('writes one row per effective value of the facts of the current enrichment, sorted by key, with value_norm and position', () => {
    const projection = projectPerson({ current: current(), publishedFacts: facts, overrides: {} });
    expect(projection.employer).toEqual({
      name: 'Lumora SAS',
      domain: 'lumora.example',
      key: 'lumora.example',
      origin: 'agent',
      sourceId: 's2',
    });
    const rows = projection.factValues;
    expect(rowsOf(rows, 'roles').map((row) => [row.valueNorm, row.valueDisplay, row.position])).toEqual([
      ['cto', 'CTO / tech lead', 0],
      ['founder', 'Founder / indie', 1],
    ]);
    expect(rowsOf(rows, 'decision_maker')).toEqual([
      {
        factKey: 'decision_maker',
        factType: 'bool',
        scope: 'person',
        valueNorm: 'true',
        valueDisplay: 'true',
        position: 0,
        employerKey: null,
      },
    ]);
    expect(rowsOf(rows, 'expressed_need').map((row) => row.valueNorm)).toEqual(['false']);
    expect(rowsOf(rows, 'employment').map((row) => row.valueNorm)).toEqual(['unknown']);
    expect(
      rowsOf(rows, 'competitor_tool').map((row) => [row.valueNorm, row.valueDisplay, row.position, row.employerKey]),
    ).toEqual([
      ['brindle cloud', 'Brindle Cloud', 0, 'lumora.example'],
      ['quillon', 'Quillon', 1, 'lumora.example'],
    ]);
    expect(rowsOf(rows, 'company_size')[0]?.employerKey).toBe('lumora.example');
    expect(rows.map((row) => `${row.factKey}/${row.valueNorm}`)).toEqual(
      [...rows.map((row) => `${row.factKey}/${row.valueNorm}`)].sort(),
    );
    expect(projection.facts).toEqual({
      roles: ['cto', 'founder'],
      seniority: 'lead',
      employment: 'unknown',
      decision_maker: true,
      expressed_need: false,
      company_size: '11-50',
      industry: 'unknown',
      competitor_tool: ['Brindle Cloud', 'Quillon'],
    });
    expect(projection.companyFactsPending).toBe(false);
  });

  it('has no row for a fact absent of the configuration of the current enrichment, nor without a current enrichment (not_searched)', () => {
    const fewer = { ...current(), facts: facts.filter((fact) => fact.key !== 'seniority') };
    expect(
      rowsOf(projectPerson({ current: fewer, publishedFacts: facts, overrides: {} }).factValues, 'seniority'),
    ).toEqual([]);
    const none = projectPerson({ current: null, publishedFacts: facts, overrides: {} });
    expect(none).toEqual({
      employer: null,
      factValues: [],
      facts: {},
      companyFactsPending: false,
      profileScores: [],
      companyEmployers: {},
    });
  });

  it('T20.12 gives the identity of the employer of the values of each company fact: the payload, a correction, a decision', () => {
    const agent = projectPerson({ current: current(), publishedFacts: facts, overrides: {} });
    const employerOfAgent = current().payload.employer;
    if (employerOfAgent === 'unknown') throw new Error('an employer is expected');
    for (const fact of facts.filter((item) => item.scope === 'company')) {
      if (agent.factValues.some((row) => row.factKey === fact.key)) {
        expect(agent.companyEmployers[fact.key], fact.key).toEqual({
          name: employerOfAgent.name,
          domain: employerOfAgent.domain,
        });
      }
    }
    expect(
      Object.keys(agent.companyEmployers).every((key) => facts.find((f) => f.key === key)?.scope === 'company'),
    ).toBe(true);
  });

  it('a correction wins over the enrichment, present or future, and gives a row to a fact never searched', () => {
    const overrides = overridesSchema.parse({
      'facts.seniority': { value: 'senior', by, at },
      'facts.expressed_need': { value: 'unknown', by, at },
    });
    const projection = projectPerson({ current: current(), publishedFacts: facts, overrides });
    expect(projection.facts.seniority).toBe('senior');
    expect(projection.facts.expressed_need).toBe('unknown');
    const never = projectPerson({ current: null, publishedFacts: facts, overrides });
    expect(never.factValues.map((row) => [row.factKey, row.valueNorm])).toEqual([
      ['expressed_need', 'unknown'],
      ['seniority', 'senior'],
    ]);
  });

  it('a change of employer by a correction makes the company values of the earlier employer pending, until a decision', () => {
    const moved = overridesSchema.parse({ employer: { value: { name: 'Acme', domain: 'acme.example' }, by, at } });
    const pending = projectPerson({ current: current(), publishedFacts: facts, overrides: moved });
    expect(pending.employer?.key).toBe('acme.example');
    expect(pending.companyFactsPending).toBe(true);
    expect(rowsOf(pending.factValues, 'company_size')[0]?.employerKey).toBe('lumora.example');

    const confirmed = overridesSchema.parse({
      ...moved,
      company_facts: [{ decision: 'confirm', ...lumoraToAcme, by, at }],
    });
    const afterConfirm = projectPerson({ current: current(), publishedFacts: facts, overrides: confirmed });
    expect(afterConfirm.companyFactsPending).toBe(false);
    expect(rowsOf(afterConfirm.factValues, 'company_size').map((row) => [row.valueNorm, row.employerKey])).toEqual([
      ['11-50', 'acme.example'],
    ]);

    const cleared = overridesSchema.parse({
      ...moved,
      company_facts: [{ decision: 'clear', ...lumoraToAcme, by, at }],
    });
    const afterClear = projectPerson({ current: current(), publishedFacts: facts, overrides: cleared });
    expect(afterClear.companyFactsPending).toBe(false);
    expect(rowsOf(afterClear.factValues, 'competitor_tool').map((row) => row.valueNorm)).toEqual(['unknown']);
    expect(rowsOf(afterClear.factValues, 'company_size').map((row) => row.valueNorm)).toEqual(['unknown']);
    // The person facts are not touched.
    expect(rowsOf(afterClear.factValues, 'roles')).toHaveLength(2);
  });

  it('T20.12 a clear removes only the values seen before it for that employer: back at a former employer, a newer observation stays', () => {
    const decision = {
      decision: 'clear',
      ...lumoraToAcme,
      by,
      at,
    };
    const overrides = overridesSchema.parse({ company_facts: [decision] });
    // The person went to Acme, the owner cleared the Lumora values, then a later enrichment finds her at Lumora again.
    const back = { ...current(), id: 52, createdAt: new Date('2026-11-25T08:00:00.000Z') };
    const projection = projectPerson({ current: back, publishedFacts: facts, overrides });
    expect(projection.employer?.key).toBe('lumora.example');
    expect(rowsOf(projection.factValues, 'company_size').map((row) => [row.valueNorm, row.employerKey])).toEqual([
      ['11-50', 'lumora.example'],
    ]);
    expect(projection.companyFactsPending).toBe(false);
    // A correction of a company fact set after the decision stays too.
    const corrected = overridesSchema.parse({
      company_facts: [decision],
      'facts.industry': {
        value: 'saas',
        by,
        at: '2026-11-24T08:00:00.000Z',
        employer_key: 'lumora.example',
        employer: lumoraRef,
      },
    });
    const withCorrection = projectPerson({ current: back, publishedFacts: facts, overrides: corrected });
    expect(rowsOf(withCorrection.factValues, 'industry').map((row) => row.valueNorm)).toEqual(['saas']);
    // The values seen before the decision are cleared.
    const before = projectPerson({ current: current(), publishedFacts: facts, overrides: corrected });
    expect(rowsOf(before.factValues, 'company_size').map((row) => row.valueNorm)).toEqual(['unknown']);
    expect(rowsOf(before.factValues, 'industry').map((row) => row.valueNorm)).toEqual(['saas']);
  });

  it('T20.12 a decision is replayed on the values of its identities (from_employers): a value with a key by the key of an identity computed now, a value without a key by its identity (T17.9, revue de l’étape 9)', () => {
    const moved = { employer: { value: { name: 'Acme', domain: 'acme.example' }, by, at } };
    // The decision was taken when the key of Lumora had another form (`lumora-old`), same identity: the key of the
    // identity computed now (`lumora.example`) makes the values concerned, not the key stored.
    const decision = { decision: 'clear', ...lumoraToAcme, from_employer_key: 'lumora-old', by, at };
    const overrides = overridesSchema.parse({ ...moved, company_facts: [decision] });
    const keyed = projectPerson({ current: current(), publishedFacts: facts, overrides });
    expect(rowsOf(keyed.factValues, 'company_size').map((row) => [row.valueNorm, row.employerKey])).toEqual([
      ['unknown', 'acme.example'],
    ]);

    // The same values without a key (the key function gives none to Lumora): replayed by identity.
    const keyOf = (ref: { name: string; domain: string | null } | null) =>
      ref === null || ref.domain === 'lumora.example' ? null : ref.domain;
    const keyless = projectPerson({ current: current(), publishedFacts: facts, overrides, keyOf });
    expect(rowsOf(keyless.factValues, 'company_size').map((row) => row.valueNorm)).toEqual(['unknown']);
    // Without a key, another identity is not concerned, even with a decision key absent from every value.
    const otherIdentity = overridesSchema.parse({
      ...moved,
      company_facts: [{ ...decision, from_employers: [{ name: 'Lumora', domain: 'other.example' }] }],
    });
    const notConcerned = projectPerson({ current: current(), publishedFacts: facts, overrides: otherIdentity, keyOf });
    expect(rowsOf(notConcerned.factValues, 'company_size').map((row) => row.valueNorm)).toEqual(['11-50']);

    // The key stored alone concerns nothing: an identity whose key is another one leaves the values.
    const byStoredKey = overridesSchema.parse({
      ...moved,
      company_facts: [
        { ...decision, from_employer_key: 'lumora.example', from_employers: [{ name: 'Lumora', domain: null }] },
      ],
    });
    const kept = projectPerson({ current: current(), publishedFacts: facts, overrides: byStoredKey });
    expect(rowsOf(kept.factValues, 'company_size').map((row) => row.valueNorm)).toEqual(['11-50']);

    // Two identities that shared a key: a key function that splits it keeps both concerned.
    const split = (ref: { name: string; domain: string | null } | null) => (ref === null ? null : `name:${ref.name}`);
    const both = overridesSchema.parse({
      ...moved,
      company_facts: [{ ...decision, from_employers: [lumoraRef, { name: 'Lumora Group', domain: 'lumora.example' }] }],
    });
    const splitProjection = projectPerson({ current: current(), publishedFacts: facts, overrides: both, keyOf: split });
    expect(rowsOf(splitProjection.factValues, 'company_size').map((row) => row.valueNorm)).toEqual(['unknown']);
  });

  it('a company value given without a known employer has no employer_key: never eligible, never pending', () => {
    const projection = projectPerson({
      current: current({ employer: 'unknown' }),
      publishedFacts: facts,
      overrides: {},
    });
    expect(projection.employer).toBeNull();
    expect(rowsOf(projection.factValues, 'company_size')[0]?.employerKey).toBeNull();
    expect(projection.companyFactsPending).toBe(false);
    expect(readFact(rowsOf(projection.factValues, 'company_size'), null).state).toBe('unknown');
  });

  it('the scores of the agent and the corrections of the owner (person_profile_scores)', () => {
    const projection = projectPerson({ current: current(), publishedFacts: facts, overrides: {} });
    expect(projection.profileScores).toEqual([
      {
        profileId: 1,
        profileVersion: 2,
        enrichmentId: 41,
        level: 'high',
        effectiveLevel: 'high',
        effectiveSource: 'agent',
        reason: 'CTO.',
        scoredAt: created,
      },
      {
        profileId: 2,
        profileVersion: 1,
        enrichmentId: 41,
        level: 'low',
        effectiveLevel: 'low',
        effectiveSource: 'agent',
        reason: null,
        scoredAt: created,
      },
    ]);
    const overrides = overridesSchema.parse({
      'profiles.2': { level: 'medium', reason: null, profile_version: 3, by, at },
      'profiles.5': { level: 'high', reason: 'Met them.', profile_version: 1, by, at },
    });
    const corrected = projectPerson({ current: current(), publishedFacts: facts, overrides }).profileScores;
    expect(corrected[1]).toEqual({
      profileId: 2,
      profileVersion: 3,
      enrichmentId: 41,
      level: 'low',
      effectiveLevel: 'medium',
      effectiveSource: 'override',
      reason: null,
      scoredAt: created,
    });
    // Set before any score of the agent: the raw score, the enrichment and scored_at are null.
    expect(corrected[2]).toEqual({
      profileId: 5,
      profileVersion: 1,
      enrichmentId: null,
      level: null,
      effectiveLevel: 'high',
      effectiveSource: 'override',
      reason: 'Met them.',
      scoredAt: null,
    });
  });
});

describe('readFact: the state of a fact for the list, the export and the MCP (model §4.1, §4.6)', () => {
  const projection = projectPerson({ current: current(), publishedFacts: facts, overrides: {} });
  it('known, unknown or not_searched; a company value counts only for the current employer', () => {
    expect(readFact(rowsOf(projection.factValues, 'roles'), 'lumora.example').state).toBe('known');
    expect(readFact(rowsOf(projection.factValues, 'employment'), 'lumora.example').state).toBe('unknown');
    expect(readFact([], 'lumora.example').state).toBe('not_searched');
    expect(readFact(rowsOf(projection.factValues, 'company_size'), 'lumora.example').state).toBe('known');
    expect(readFact(rowsOf(projection.factValues, 'company_size'), 'acme.example').state).toBe('unknown');
  });

  it('the value of FactPublic by type', () => {
    const value = (key: string, type: 'bool' | 'text' | 'choice' | 'multi' | 'list') =>
      publicFactValue(type, readFact(rowsOf(projection.factValues, key), 'lumora.example').values);
    expect(value('decision_maker', 'bool')).toBe(true);
    expect(value('expressed_need', 'bool')).toBe(false);
    expect(value('seniority', 'choice')).toBe('lead');
    expect(value('roles', 'multi')).toEqual(['cto', 'founder']);
    expect(value('competitor_tool', 'list')).toEqual(['Brindle Cloud', 'Quillon']);
  });
});
