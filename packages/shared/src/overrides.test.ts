import { sampleCustomersConfig } from '@test/support/sample-config.js';
import { describe, expect, it } from 'vitest';
import { EMPLOYER_KEY_MAX } from './employer.js';
import {
  companyFactsInputSchema,
  factCorrectionValueSchema,
  overrideKeySchema,
  overrideKind,
  overridesSchema,
  profileOverrideInputSchema,
} from './overrides.js';
import { personEventDetailSchemas } from './person-events.js';

const by = 3;
const at = '2026-11-23T10:00:00.000Z';
const accepts = (value: unknown) => overridesSchema.safeParse(value).success;
const lumora = { name: 'Lumora', domain: 'lumora.example' };

describe('overridesSchema, v16 (model §4.8, fiche 20)', () => {
  it('T20.2 accepts employer {name, domain}, facts.<key> at the value of its type (with employer_key and the employer it comes from for a company fact), profiles.<id> {level, reason, profile_version}, company_facts (ordered decisions confirm or clear, each key with its employer)', () => {
    const overrides = {
      employer: { value: { name: 'Lumora', domain: 'lumora.example' }, by, at },
      'facts.decision_maker': { value: true, by, at },
      'facts.seniority': { value: 'lead', by, at },
      'facts.roles': { value: ['cto', 'founder'], by, at },
      'facts.company_size': { value: '11-50', by, at, employer_key: 'lumora.example', employer: lumora },
      'profiles.1': { level: 'high', reason: 'Seen at a meetup.', profile_version: 2, by, at },
      company_facts: [
        {
          decision: 'confirm',
          from_employer_key: 'name:acme',
          from_employers: [{ name: 'Acme', domain: null }],
          to_employer_key: 'lumora.example',
          to_employer: lumora,
          by,
          at,
        },
        {
          decision: 'clear',
          from_employer_key: 'lumora.example',
          from_employers: [lumora],
          to_employer_key: null,
          to_employer: null,
          by,
          at,
        },
      ],
    };
    expect(overridesSchema.safeParse(overrides).error?.issues).toBeUndefined();
    expect(accepts({ employer: { value: { name: 'Lumora', domain: null }, by, at } })).toBe(true);
  });

  it("T20.2 accepts a fact corrected to 'unknown', and a null reason for a profile, whatever the level", () => {
    expect(accepts({ 'facts.seniority': { value: 'unknown', by, at } })).toBe(true);
    for (const level of ['high', 'medium', 'low', 'unknown']) {
      expect(accepts({ 'profiles.4': { level, reason: null, profile_version: 1, by, at } }), level).toBe(true);
    }
  });

  it('T20.2 refuses any other key (legacy, tags, role, signals.<key>, company_fields.<key>, fit) and a field that cannot be corrected', () => {
    for (const key of [
      'legacy',
      'tags',
      'role',
      'seniority',
      'employer_size',
      'industry',
      'signals.decision_maker',
      'company_fields.stage',
      'fit',
      'facts.Data',
      'facts.country',
      'facts.a.b',
      'profiles.0',
      'profiles.x',
      'profiles.99999999999',
      'emails',
      'summary',
    ]) {
      expect(accepts({ [key]: { value: 'x', by, at } }), key).toBe(false);
    }
    expect(overridesSchema.safeParse(JSON.parse('{"__proto__": {"value": 1}}')).success).toBe(false);
  });

  it('refuses an entry that does not follow its kind', () => {
    expect(accepts({ employer: { value: 'unknown', by, at } })).toBe(false);
    expect(accepts({ employer: { value: { name: 'L', domain: 'https://l.example/' }, by, at } })).toBe(false);
    expect(accepts({ 'facts.seniority': { value: 3, by, at } })).toBe(false);
    expect(accepts({ 'facts.seniority': { value: 'lead', by } })).toBe(false);
    expect(accepts({ 'profiles.1': { level: 'great', reason: null, profile_version: 1, by, at } })).toBe(false);
    expect(accepts({ 'profiles.1': { level: 'low', reason: 'x'.repeat(201), profile_version: 1, by, at } })).toBe(
      false,
    );
    expect(accepts({ 'profiles.1': { level: 'low', profile_version: 1, by, at } })).toBe(false);
    expect(
      accepts({
        company_facts: [
          {
            decision: 'keep',
            from_employer_key: 'a',
            from_employers: [lumora],
            to_employer_key: null,
            to_employer: null,
            by,
            at,
          },
        ],
      }),
    ).toBe(false);
  });

  it('T20.2 a decision keeps every identity of the values it concerned (from_employers): at least one, the old single from_employer refused', () => {
    const base = {
      decision: 'clear',
      from_employer_key: 'lumora.example',
      to_employer_key: null,
      to_employer: null,
      by,
      at,
    };
    expect(
      accepts({
        company_facts: [{ ...base, from_employers: [lumora, { name: 'Lumora Group', domain: 'lumora.example' }] }],
      }),
    ).toBe(true);
    expect(accepts({ company_facts: [{ ...base, from_employers: [] }] })).toBe(false);
    expect(accepts({ company_facts: [{ ...base, from_employer: lumora }] })).toBe(false);
  });

  it('T20.2 (v16, model §4.6) every stored employer_key keeps the identity {name, domain} of its employer: refused without it', () => {
    expect(accepts({ 'facts.company_size': { value: '11-50', by, at, employer_key: 'lumora.example' } })).toBe(false);
    // An employer without key: one the key function gives no key to.
    expect(accepts({ 'facts.company_size': { value: '11-50', by, at, employer: lumora } })).toBe(true);
    expect(
      accepts({
        company_facts: [{ decision: 'clear', from_employer_key: 'lumora.example', to_employer_key: null, by, at }],
      }),
    ).toBe(false);
    // A key without its employer on the side of the new employer.
    expect(
      accepts({
        company_facts: [
          {
            decision: 'confirm',
            from_employer_key: 'lumora.example',
            from_employers: [lumora],
            to_employer_key: 'acme.example',
            to_employer: null,
            by,
            at,
          },
        ],
      }),
    ).toBe(false);
  });
});

describe('the bodies of the corrections (fiche 20)', () => {
  const facts = sampleCustomersConfig().facts;
  const factOf = (key: string) => {
    const fact = facts.find((candidate) => candidate.key === key);
    if (fact === undefined) throw new Error(key);
    return fact;
  };
  const valid = (key: string, value: unknown) => factCorrectionValueSchema(factOf(key)).safeParse(value).success;

  it('a value at the type and the bounds of the published fact, without source; unknown for any type', () => {
    expect(valid('decision_maker', false)).toBe(true);
    expect(valid('decision_maker', 'yes')).toBe(false);
    expect(valid('seniority', 'lead')).toBe(true);
    expect(valid('seniority', 'wizard')).toBe(false);
    expect(valid('roles', ['cto', 'founder'])).toBe(true);
    expect(valid('roles', ['cto', 'cto'])).toBe(false);
    expect(valid('roles', [])).toBe(false);
    expect(valid('competitor_tool', ['Brindle', 'Quillon'])).toBe(true);
    expect(valid('competitor_tool', ['Brindle', ' brindle '])).toBe(false);
    expect(valid('competitor_tool', [' Unknown '])).toBe(false);
    expect(valid('competitor_tool', ['A', 'B', 'C', 'D', 'E', 'F'])).toBe(false);
    for (const key of ['decision_maker', 'seniority', 'roles', 'competitor_tool'])
      expect(valid(key, 'unknown')).toBe(true);
    const text = { key: 'main', label: 'Main', description: '', type: 'text' as const, scope: 'company' as const };
    expect(factCorrectionValueSchema(text).safeParse('Lumora Flow').success).toBe(true);
    expect(factCorrectionValueSchema(text).safeParse(' Unknown ').success).toBe(false);
    expect(factCorrectionValueSchema(text).safeParse('two\nlines').success).toBe(false);
    expect(factCorrectionValueSchema(text).safeParse('x'.repeat(121)).success).toBe(false);
  });

  it('a profile score {level, reason?}, reason null or 1 to 200 characters; a decision on the company facts', () => {
    expect(profileOverrideInputSchema.safeParse({ level: 'high' }).success).toBe(true);
    expect(profileOverrideInputSchema.safeParse({ level: 'high', reason: null }).success).toBe(true);
    expect(profileOverrideInputSchema.safeParse({ level: 'high', reason: '' }).success).toBe(false);
    expect(profileOverrideInputSchema.safeParse({ level: 'high', reason: 'x', profile_version: 1 }).success).toBe(
      false,
    );
    expect(companyFactsInputSchema.safeParse({ decision: 'clear', from_employer_key: 'name:acme' }).success).toBe(true);
    expect(companyFactsInputSchema.safeParse({ decision: 'clear' }).success).toBe(false);
  });

  it('T20.12 a decision names any key the key function can give (EMPLOYER_KEY_MAX), not longer', () => {
    const key = `name:${'ﷺ'.repeat(120)}`.normalize('NFKC').toLowerCase();
    expect(key.length).toBeGreaterThan(300);
    const longest = `name:${'x'.repeat(EMPLOYER_KEY_MAX - 5)}`;
    expect(companyFactsInputSchema.safeParse({ decision: 'confirm', from_employer_key: longest }).success).toBe(true);
    expect(companyFactsInputSchema.safeParse({ decision: 'confirm', from_employer_key: `${longest}x` }).success).toBe(
      false,
    );
  });
});

describe('the corrected key in person_events (model §2.3, v16)', () => {
  it('overridden and override_removed carry the key of v16 (employer, facts.<key>, profiles.<id>, company_facts), 1 to 100 characters, never the value', () => {
    for (const field of ['employer', 'facts.seniority', 'profiles.12', 'company_facts']) {
      expect(personEventDetailSchemas.overridden.safeParse({ field }).success, field).toBe(true);
      expect(personEventDetailSchemas.override_removed.safeParse({ field }).success, field).toBe(true);
    }
    for (const field of ['role', 'signals.x', 'legacy', '', `facts.${'a'.repeat(100)}`]) {
      expect(personEventDetailSchemas.overridden.safeParse({ field }).success, field).toBe(false);
    }
    expect(personEventDetailSchemas.overridden.safeParse({ field: 'employer', value: 'Lumora' }).success).toBe(false);
    expect(overrideKind('profiles.12')).toBe('profile');
    expect(overrideKeySchema.safeParse('facts.roles').success).toBe(true);
  });

  it('email_removed has an empty detail: never the address (E21)', () => {
    expect(personEventDetailSchemas.email_removed.safeParse({}).success).toBe(true);
    expect(personEventDetailSchemas.email_removed.safeParse({ email: 'lena@lena.example' }).success).toBe(false);
  });
});
