import { describe, expect, it } from 'vitest';
import { commonInstructions, goalBullets } from '../../../test/support/ai-text-fixtures.js';
import type { MemberLocale } from './auth.js';
import {
  type Config,
  changeFactInDraft,
  configBounds,
  configChanges,
  configDraftSchema,
  configSchema,
  DEFAULT_SUBAGENTS,
  type DraftProfile,
  defaultHighlightedReports,
  exampleImportData,
  type Fact,
  factShapedByType,
  factTypeChanges,
  factTypes,
  focusIssues,
  hasOptions,
  importSchema,
  newConfigKey,
  newValueKey,
  publicationConfigSchema,
  reduceFocus,
  removeFactFromProfiles,
  sameConfigContent,
  startingInstructions,
  storedConfigDraftSchema,
  storedConfigSchema,
  targetProfileSchemaFor,
} from './config.js';
import { importPrompt } from './config-import.js';
import { highlightedReportsSchema, leadsToOnboarding, ONBOARDING_DONE } from './instance.js';
import { configKeySchema, valueKeySchema } from './keys.js';
import { AI_GOAL_COMBINATIONS, type AiGoal, aiGoals, aiGoalsSchema } from './projects.js';

const locales: readonly MemberLocale[] = ['en', 'fr'];

function fact(overrides: Partial<Fact> = {}): Fact {
  return { key: 'stage', label: 'Stage', description: '', type: 'text', scope: 'person', ...overrides };
}

function choice(keys: readonly string[], overrides: Partial<Fact> = {}): Fact {
  return fact({ type: 'choice', options: keys.map((key) => ({ key, label: `Label ${key}` })), ...overrides });
}

const sampleFacts: Fact[] = [
  {
    key: 'roles',
    label: 'Roles',
    description: 'Professional roles from the profile and public pages.',
    type: 'multi',
    scope: 'person',
    options: [
      { key: 'founder', label: 'Founder' },
      { key: 'cto', label: 'CTO' },
      { key: 'backend', label: 'Backend developer' },
      { key: 'agency', label: 'Agency' },
      { key: 'freelance', label: 'Freelance' },
    ],
  },
  {
    key: 'seniority',
    label: 'Seniority',
    description: 'Experience level from career history.',
    type: 'choice',
    scope: 'person',
    ordered: true,
    options: [
      { key: 'junior', label: 'Junior' },
      { key: 'senior', label: 'Senior' },
      { key: 'lead', label: 'Lead' },
    ],
  },
  {
    key: 'decision_maker',
    label: 'Decision maker',
    description: 'Founder, CTO, VP engineering or head of growth.',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'expressed_need',
    label: 'Expressed need',
    description: 'Publicly looking for or comparing the listed alternatives.',
    type: 'bool',
    scope: 'person',
  },
  {
    key: 'company_size',
    label: 'Company size',
    description: 'Headcount range read on the company website.',
    type: 'choice',
    scope: 'company',
    ordered: true,
    options: [
      { key: '1', label: '1' },
      { key: '2-10', label: '2–10' },
      { key: '11-50', label: '11–50' },
      { key: '51-200', label: '51–200' },
      { key: '5000+', label: '5,000+' },
    ],
  },
  {
    key: 'industry',
    label: 'Industry',
    description: 'Industry of the company.',
    type: 'choice',
    scope: 'company',
    options: [
      { key: 'saas', label: 'SaaS' },
      { key: 'devtools', label: 'Developer tools' },
    ],
  },
  {
    key: 'competitor_tool',
    label: 'Competing tool used',
    description: 'Listed alternatives that the company uses.',
    type: 'list',
    scope: 'company',
  },
];

const sampleProfiles: DraftProfile[] = [
  {
    name: 'Founders and CTOs of small companies',
    description: 'Founders, CTOs or decision makers at companies of 11 to 200 people.',
    focus: [
      { fact_key: 'roles', option_key: 'founder' },
      { fact_key: 'roles', option_key: 'cto' },
      { fact_key: 'decision_maker' },
      { fact_key: 'expressed_need' },
      { fact_key: 'company_size', option_key: '11-50' },
      { fact_key: 'company_size', option_key: '51-200' },
    ],
  },
  {
    name: 'Agencies and freelancers',
    description: 'Agencies and freelancers building for their clients.',
    focus: [
      { fact_key: 'roles', option_key: 'agency' },
      { fact_key: 'roles', option_key: 'freelance' },
      { fact_key: 'competitor_tool' },
    ],
  },
];

const sampleConfig: Config = {
  project: { summary: '' },
  alternatives: [],
  facts: sampleFacts,
  instructions: startingInstructions(['customers'], 'en'),
  subagents: DEFAULT_SUBAGENTS,
};

const accepts = (value: unknown) => configSchema.safeParse(value).success;

function withFacts(facts: readonly unknown[]): Record<string, unknown> {
  return { ...sampleConfig, facts };
}

describe('T16.8 configuration schema (model §4.8)', () => {
  it('T16.8 refuses a fact key outside the pattern, the reserved keys and a key given twice', () => {
    expect(accepts(withFacts([fact({ key: 'a'.repeat(80) })]))).toBe(true);
    for (const key of ['', 'a'.repeat(81), 'Data', '3d', 'a.b', 'a b', '_x', '__proto__']) {
      expect(accepts(withFacts([fact({ key })])), key).toBe(false);
    }
    const reserved = ['country', 'alternative_star', 'employer', 'emails', 'summary', 'unknown', 'constructor'];
    for (const key of [...reserved, 'prototype']) expect(accepts(withFacts([fact({ key })])), key).toBe(false);
    expect(accepts(withFacts([fact(), fact({ label: 'Other' })]))).toBe(false);
  });

  it('T16.8 refuses 31 facts, and accepts 30', () => {
    const facts = (n: number) => Array.from({ length: n }, (_, k) => fact({ key: `f${k}`, label: `Fact ${k}` }));
    expect(configBounds.factsMax).toBe(30);
    expect(accepts(withFacts(facts(30)))).toBe(true);
    expect(accepts(withFacts(facts(31)))).toBe(false);
  });

  it('T16.8 refuses a label of 121 characters, empty or on two lines, and two fact labels equal case and spaces ignored', () => {
    expect(accepts(withFacts([fact({ label: 'l'.repeat(120) })]))).toBe(true);
    for (const label of ['l'.repeat(121), '', '   ', 'two\nlines', 'tab\there', 'sep\u2028here']) {
      expect(accepts(withFacts([fact({ label })])), JSON.stringify(label)).toBe(false);
    }
    const twin = [fact({ label: 'Data  Team' }), fact({ key: 'other', label: ' data team' })];
    expect(accepts(withFacts(twin))).toBe(false);
  });

  it('T16.8 a label, an option label or an alternative with a line break at its edge is refused (the rule of one line is checked raw); edge spaces are removed', () => {
    for (const label of ['Stage\n', '\nStage', 'Stage\r', 'Stage\t', 'Stage\u2029']) {
      expect(accepts(withFacts([fact({ label })])), JSON.stringify(label)).toBe(false);
      expect(accepts(withFacts([choice(['a'], { options: [{ key: 'a', label }] })])), JSON.stringify(label)).toBe(
        false,
      );
      expect(accepts({ ...sampleConfig, alternatives: [label] }), JSON.stringify(label)).toBe(false);
    }
    expect(configSchema.parse(withFacts([fact({ label: '  Stage  ' })])).facts[0]?.label).toBe('Stage');
    expect(configSchema.parse({ ...sampleConfig, alternatives: ['  Acme  '] }).alternatives).toEqual(['Acme']);
  });

  it('T16.8 refuses a description of 301 characters; a description may hold line breaks', () => {
    expect(accepts(withFacts([fact({ description: 'd'.repeat(300) })]))).toBe(true);
    expect(accepts(withFacts([fact({ description: 'first line\nsecond line' })]))).toBe(true);
    expect(accepts(withFacts([fact({ description: 'd'.repeat(301) })]))).toBe(false);
  });

  it('T16.8 refuses a type or a scope outside their list, number included', () => {
    for (const type of ['number', 'boolean', 'date', '']) {
      expect(accepts(withFacts([{ ...fact(), type }])), type).toBe(false);
    }
    for (const scope of ['team', 'repo', '']) expect(accepts(withFacts([{ ...fact(), scope }])), scope).toBe(false);
    for (const type of ['bool', 'text', 'list'] as const) expect(accepts(withFacts([fact({ type })]))).toBe(true);
    for (const scope of ['person', 'company'] as const) expect(accepts(withFacts([fact({ scope })]))).toBe(true);
  });

  it('T16.8 options for a choice or a multi only, from 1 to 50; ordered: true for a choice only', () => {
    const options = [{ key: 'a', label: 'A' }];
    for (const type of ['bool', 'text', 'list'] as const) {
      expect(accepts(withFacts([fact({ type, options })])), type).toBe(false);
    }
    for (const type of ['choice', 'multi'] as const) {
      expect(accepts(withFacts([fact({ type, options })])), type).toBe(true);
      expect(accepts(withFacts([fact({ type })])), type).toBe(false);
      expect(accepts(withFacts([fact({ type, options: [] })])), type).toBe(false);
      const many = (n: number) => Array.from({ length: n }, (_, k) => `o${k}`);
      expect(accepts(withFacts([choice(many(50), { type })])), type).toBe(true);
      expect(accepts(withFacts([choice(many(51), { type })])), type).toBe(false);
    }
    expect(accepts(withFacts([choice(['a'], { ordered: true })]))).toBe(true);
    expect(accepts(withFacts([choice(['a'], { ordered: false })]))).toBe(true);
    for (const type of ['bool', 'text', 'list', 'multi'] as const) {
      const value = type === 'multi' ? { type, options, ordered: true } : { type, ordered: true };
      expect(accepts(withFacts([fact(value)])), type).toBe(false);
    }
  });

  it('T16.8 ordered: false is accepted on any fact and read as its absence', () => {
    const options = [{ key: 'a', label: 'A' }];
    for (const type of factTypes) {
      const value = hasOptions(type) ? fact({ type, options, ordered: false }) : fact({ type, ordered: false });
      const read = configSchema.parse(withFacts([value]));
      expect(read.facts[0], type).toBeDefined();
      expect('ordered' in (read.facts[0] ?? {}), type).toBe(false);
    }
    expect(configSchema.parse(withFacts([choice(['a'], { ordered: true })])).facts[0]?.ordered).toBe(true);
  });

  it('T16.8 refuses an option key outside the pattern or reserved, a key or two labels equal case ignored in one list', () => {
    for (const key of ['A', 'a.b', '_x', ' ', '', 'unknown', 'constructor', 'prototype', 'o'.repeat(81)]) {
      expect(accepts(withFacts([choice([key])])), JSON.stringify(key)).toBe(false);
    }
    expect(accepts(withFacts([choice(['a', 'a'])]))).toBe(false);
    const sameLabels = fact({
      type: 'multi',
      options: [
        { key: 'a', label: 'Agency' },
        { key: 'b', label: 'AGENCY' },
      ],
    });
    expect(accepts(withFacts([sameLabels]))).toBe(false);
    expect(accepts(withFacts([choice(['a']), choice(['a'], { key: 'other', label: 'Other' })]))).toBe(true);
  });

  it('T16.8 option keys 1, 2-10 and 5000+ are accepted', () => {
    expect(accepts(withFacts([choice(['1', '2-10', '5000+'], { ordered: true })]))).toBe(true);
  });

  it('T16.8 alternatives: 0 to 40 direct competitors of 1 to 80 characters, one line, unique via labelForm; old object refused (#151)', () => {
    const alternatives = (value: unknown) => accepts({ ...sampleConfig, alternatives: value });
    const items = (n: number) => Array.from({ length: n }, (_, k) => `Alternative ${k}`);
    expect(configBounds.alternativesMax).toBe(40);
    expect(configBounds.alternativeMax).toBe(80);
    expect(alternatives([])).toBe(true);
    expect(alternatives(items(40))).toBe(true);
    expect(alternatives(['a'.repeat(80)])).toBe(true);
    expect(alternatives(items(41))).toBe(false);
    for (const item of [
      '',
      '   ',
      'p'.repeat(81),
      'two\nlines',
      'tab\there',
      'sep\u2028here',
      'a\u0000b',
      'a\uD800b',
    ]) {
      expect(alternatives([item]), JSON.stringify(item)).toBe(false);
    }
    expect(alternatives(['Acme', 'acme'])).toBe(false);
    expect(alternatives(['Acme  Flow', ' acme flow '])).toBe(false);
    expect(alternatives({ products: ['Acme'], repos: [] })).toBe(false);
    expect(alternatives({ products: [], repos: [] })).toBe(false);
  });

  it('T16.8 refuses instructions of 8,001 characters', () => {
    expect(accepts({ ...sampleConfig, instructions: 'x'.repeat(8000) })).toBe(true);
    expect(accepts({ ...sampleConfig, instructions: 'x'.repeat(8001) })).toBe(false);
  });

  it('T16.8 a model or an effort with a line break, a control character or U+2028 is refused; web_search true is refused', () => {
    const base = sampleConfig.subagents;
    const subagents = (value: unknown) => accepts({ ...sampleConfig, subagents: value });
    for (const model of ['sonnet\ntools: Bash', 'sonnet\rx', 'bell\u0007', 'sonnet\u2028tools', 'tab\there']) {
      expect(subagents({ ...base, crawl: { model } }), JSON.stringify(model)).toBe(false);
      expect(subagents({ ...base, decision: { model: 'sonnet', effort: model } }), JSON.stringify(model)).toBe(false);
    }
    expect(subagents({ ...base, web_search: true })).toBe(false);
    expect(subagents({ ...base, web_search: false })).toBe(true);
    expect(subagents({ ...base, crawl: { model: 'claude-sonnet-5-5 (fast)' } })).toBe(true);
    expect(subagents({ ...base, parallel: 0 })).toBe(false);
    expect(subagents({ ...base, parallel: 11 })).toBe(false);
    expect(subagents({ ...base, decision: { model: 'm'.repeat(81) } })).toBe(false);
  });

  it('T04.1 a model or an effort on several lines is refused: it could add a line to an agent file', () => {
    const base = sampleConfig.subagents;
    expect(accepts({ ...sampleConfig, subagents: { ...base, crawl: { model: 'sonnet\ntools: Bash' } } })).toBe(false);
  });

  it('T16.8 at publication, an empty summary or one of 2,001 characters is refused; the draft accepts an empty summary', () => {
    const project = (summary: string) => ({ ...sampleConfig, project: { summary } });
    expect(configSchema.safeParse(project('')).success).toBe(true);
    expect(publicationConfigSchema.safeParse(project('')).success).toBe(false);
    expect(publicationConfigSchema.safeParse(project('   ')).success).toBe(false);
    expect(publicationConfigSchema.safeParse(project('s'.repeat(2000))).success).toBe(true);
    expect(publicationConfigSchema.safeParse(project('s'.repeat(2001))).success).toBe(false);
    expect(configSchema.safeParse(project('s'.repeat(2001))).success).toBe(false);
    expect(configSchema.safeParse({ ...sampleConfig, project: { summary: '', offer: 'x' } }).success).toBe(false);
  });

  it('T16.8 « + Ajouter un fait » and « + Ajouter une valeur » only give accepted keys', () => {
    const labels = ['3D', 'Unknown', 'Country', 'Données', '5 000+', '数据', '_x', 'Summary', 'Employer', 'Emails'];
    for (const label of labels) {
      const key = newConfigKey(label, []);
      expect(configKeySchema.safeParse(key).success, `${label} → ${key}`).toBe(true);
      expect(accepts(withFacts([fact({ key, label })])), label).toBe(true);
      const value = newValueKey(label, []);
      expect(valueKeySchema.safeParse(value).success, `${label} → ${value}`).toBe(true);
      expect(accepts(withFacts([choice([value])])), label).toBe(true);
    }
    expect(newConfigKey('3D', [])).toBe('fact_3d');
    expect(newConfigKey('Unknown', [])).toBe('unknown_2');
    expect(newConfigKey('Country', [])).toBe('country_2');
    expect(newConfigKey('Données', [])).toBe('donnees');
    expect(newConfigKey('数据', [])).toBe('fact');
    expect(newConfigKey('_x', [])).toBe('x');
    expect(newConfigKey('Company size', ['company_size', 'company_size_2'])).toBe('company_size_3');
    expect(newValueKey('5 000+', [])).toBe('5_000+');
    expect(newValueKey('2–10', [])).toBe('2_10');
    expect(newValueKey('Unknown', [])).toBe('unknown_2');
    expect(newValueKey('数据', [])).toBe('value');
    expect(newValueKey('Agency', ['agency'])).toBe('agency_2');
  });

  it('T16.8 zero facts and zero alternatives are accepted; an unknown key is refused, at the top and inside', () => {
    expect(accepts({ ...sampleConfig, facts: [], alternatives: [] })).toBe(true);
    expect(accepts({ ...sampleConfig, extra: true })).toBe(false);
    expect(accepts({ ...sampleConfig, tags: [] })).toBe(false);
    expect(accepts({ ...sampleConfig, highlighted_reports: [] })).toBe(false);
    expect(accepts(withFacts([{ ...fact(), weight: 1 }]))).toBe(false);
    expect(accepts({ ...sampleConfig, subagents: { ...sampleConfig.subagents, extra: 1 } })).toBe(false);
  });
});

describe('T16.11 cumulative AI goals, combined instructions and highlighted reports (v17, model §4.8, #123)', () => {
  it('T16.11 3 cumulative goals in canonical order; empty array or duplicate refused', () => {
    expect(aiGoals).toEqual(['customers', 'traction', 'community']);
    expect(aiGoalsSchema.safeParse([]).success).toBe(false);
    expect(aiGoalsSchema.safeParse(['customers', 'customers']).success).toBe(false);
    expect(aiGoalsSchema.parse(['community', 'customers'])).toEqual(['customers', 'community']);
    expect(DEFAULT_SUBAGENTS).toEqual({
      crawl: { model: 'sonnet', effort: 'medium' },
      decision: { model: 'opus', effort: 'medium' },
      parallel: 5,
      web_search: false,
    });
  });

  it('T16.11 combined startingInstructions deduplicates shared lines and common sections across all 7 combinations in EN and FR', () => {
    for (const locale of locales) {
      const heading = locale === 'fr' ? '## Ce qui compte pour nous' : '## What matters to us';
      const scoresHeading = locale === 'fr' ? '## Notes des profils visés' : '## Target profile scores';
      const reminderHeading = locale === 'fr' ? '## Rappel' : '## Reminder';
      const decisionLine =
        locale === 'fr'
          ? '- Un décideur est un fondateur, un CTO, un VP engineering ou un head of growth.'
          : '- A decision maker is a founder, a CTO, a VP engineering or a head of growth.';

      const outputs = new Set<string>();
      for (const goals of AI_GOAL_COMBINATIONS) {
        const text = startingInstructions(goals, locale);
        outputs.add(text);
        expect(text.length).toBeLessThanOrEqual(configBounds.instructionsMax);
        expect(text.split(heading).length - 1, `${locale}:${goals.join('+')}`).toBe(1);
        expect(text.split(scoresHeading).length - 1, `${locale}:${goals.join('+')}`).toBe(1);
        expect(text.split(reminderHeading).length - 1, `${locale}:${goals.join('+')}`).toBe(1);
        // Shared line between customers and traction appears at most once even when both are selected.
        expect(text.split(decisionLine).length - 1, `${locale}:${goals.join('+')}`).toBe(
          goals.includes('customers') || goals.includes('traction') ? 1 : 0,
        );
        expect(text.endsWith('\n')).toBe(false);
        expect(text).not.toMatch(/\n\n\n/);
      }
      expect(outputs.size).toBe(7);

      // Order-independent input yields the exact same canonical output.
      expect(startingInstructions(['community', 'customers'], locale)).toBe(
        startingInstructions(['customers', 'community'], locale),
      );
      expect(() => startingInstructions([], locale)).toThrow();
    }
  });

  it('T16.11 defaultHighlightedReports combines all 7 goal sets deterministically, with and without roles', () => {
    const expectedWithoutRoles: ReadonlyArray<readonly [readonly AiGoal[], readonly string[]]> = [
      [['customers'], ['overlap', 'companies']],
      [['traction'], ['overlap', 'companies']],
      [['community'], []],
      [
        ['customers', 'traction'],
        ['overlap', 'companies'],
      ],
      [
        ['customers', 'community'],
        ['overlap', 'companies'],
      ],
      [
        ['traction', 'community'],
        ['overlap', 'companies'],
      ],
      [
        ['customers', 'traction', 'community'],
        ['overlap', 'companies'],
      ],
    ];
    for (const [goals, expected] of expectedWithoutRoles) {
      const without = defaultHighlightedReports(goals, ['seniority', 'industry']);
      expect(without, `${goals.join('+')}:no-roles`).toEqual(expected);
      expect(highlightedReportsSchema.parse(without)).toEqual(without);

      const withRoles = defaultHighlightedReports(goals, ['seniority', 'roles', 'industry']);
      expect(withRoles, `${goals.join('+')}:with-roles`).toEqual(['fact:roles', ...expected]);
      expect(highlightedReportsSchema.parse(withRoles)).toEqual(withRoles);
    }
  });

  it('T16.11 prompt generated for all 7 combinations in EN and FR contains repo_full_name, gitaudience-<slug>.txt, clickable link rule and compare_repos', () => {
    for (const locale of locales) {
      for (const goals of AI_GOAL_COMBINATIONS) {
        const prompt = importPrompt(locale, { repoFullName: 'acme/hookbox', slug: 'hookbox', goals });
        expect(prompt).toContain('acme/hookbox');
        expect(prompt).toContain('gitaudience-hookbox.txt');
        expect(prompt).toContain('"compare_repos"');
        expect(prompt).toContain(locale === 'fr' ? 'lien cliquable' : 'clickable link');
        expect(prompt).toContain(locale === 'fr' ? 'sans recopier le JSON' : 'without pasting the JSON');
      }
    }
  });

  it('T16.11 leadsToOnboarding follows ONBOARDING_DONE = 9; member never; storedConfigSchema unchanged', async () => {
    expect(ONBOARDING_DONE).toBe(9);
    for (let step = 1; step < ONBOARDING_DONE; step += 1) {
      expect(leadsToOnboarding({ role: 'owner', onboardingStep: step }), String(step)).toBe(true);
    }
    expect(leadsToOnboarding({ role: 'owner', onboardingStep: ONBOARDING_DONE })).toBe(false);
    expect(leadsToOnboarding({ role: 'member', onboardingStep: 2 })).toBe(false);
    const exported = Object.keys(await import('./index.js'));
    expect(exported).not.toContain('startingConfig');
    expect(exported).not.toContain('configTemplates');
    expect(exported).not.toContain('configTemplate');

    const stored = {
      ...sampleConfig,
      facts: [{ ...fact({ key: 'Old-Key', label: 'l'.repeat(200), description: 'd'.repeat(500) }) }],
      instructions: 'x'.repeat(9000),
      later_field: true,
    };
    expect(configSchema.safeParse(stored).success).toBe(false);
    const read = storedConfigSchema.parse(stored);
    expect(read.facts[0]?.key).toBe('Old-Key');
    expect('later_field' in read).toBe(false);
    const multiLine = {
      ...sampleConfig,
      subagents: { ...sampleConfig.subagents, crawl: { model: 'sonnet\ntools: Bash' } },
    };
    expect(storedConfigSchema.safeParse(multiLine).success).toBe(false);
    const effort = {
      ...sampleConfig,
      subagents: { ...sampleConfig.subagents, decision: { model: 'x', effort: 'a\u2028b' } },
    };
    expect(storedConfigSchema.safeParse(effort).success).toBe(false);
    expect(storedConfigDraftSchema.parse({ ...stored, draft_profiles: sampleProfiles }).draft_profiles).toEqual(
      sampleProfiles,
    );
  });
});

describe('T16.15 comparison of two configurations (fiche 16)', () => {
  const published = sampleConfig;

  it('T16.15 sameConfigContent ignores the order of the alternatives, not that of the facts nor of the options', () => {
    const a = { ...published, alternatives: ['Acme', 'Bolt'] };
    const b = { ...published, alternatives: ['Bolt', 'Acme'] };
    expect(sameConfigContent(a, b)).toBe(true);
    const [first, second, ...rest] = published.facts;
    if (first === undefined || second === undefined) throw new Error('the sample has facts');
    expect(sameConfigContent(published, { ...published, facts: [second, first, ...rest] })).toBe(false);
    const options = [...(first.options ?? [])].reverse();
    expect(sameConfigContent(published, { ...published, facts: [{ ...first, options }, second, ...rest] })).toBe(false);
    expect(sameConfigContent(published, structuredClone(published))).toBe(true);
  });

  it('T16.15 configChanges gives fact_added, fact_removed, fact_changed by key, project, alternatives, instructions, subagents', () => {
    const facts = published.facts
      .filter((item) => item.key !== 'industry')
      .map((item) => (item.key === 'seniority' ? { ...item, description: 'Changed' } : item));
    const draft: Config = {
      ...published,
      project: { summary: 'A product' },
      alternatives: ['Acme'],
      facts: [...facts, fact({ key: 'stage', label: 'Stage' })],
      instructions: `${published.instructions}\n- More.`,
      subagents: { ...published.subagents, parallel: 3 },
    };
    expect(configChanges(published, draft)).toEqual([
      { kind: 'fact_added', key: 'stage', label: 'Stage' },
      { kind: 'fact_removed', key: 'industry', label: 'Industry' },
      { kind: 'fact_changed', key: 'seniority', label: 'Seniority' },
      { kind: 'project' },
      { kind: 'alternatives' },
      { kind: 'instructions' },
      { kind: 'subagents' },
    ]);
    expect(configChanges(published, published)).toEqual([]);
    const reordered = { ...published, alternatives: ['B', 'A'] };
    expect(configChanges({ ...published, alternatives: ['A', 'B'] }, reordered)).toEqual([]);
  });

  it('T16.15 a new order of the facts is facts_reordered; a new order of the options of a fact is fact_changed', () => {
    const [first, second, ...rest] = published.facts;
    if (first === undefined || second === undefined) throw new Error('the sample has facts');
    expect(configChanges(published, { ...published, facts: [second, first, ...rest] })).toEqual([
      { kind: 'facts_reordered' },
    ]);
    expect(configChanges(published, { ...published, facts: [first, ...rest] })).toEqual([
      { kind: 'fact_removed', key: second.key, label: second.label },
    ]);
    const added = fact({ key: 'stage', label: 'Stage' });
    expect(configChanges(published, { ...published, facts: [added, second, first, ...rest] })).toEqual([
      { kind: 'fact_added', key: 'stage', label: 'Stage' },
      { kind: 'facts_reordered' },
    ]);
    const options = [...(first.options ?? [])].reverse();
    expect(configChanges(published, { ...published, facts: [{ ...first, options }, second, ...rest] })).toEqual([
      { kind: 'fact_changed', key: first.key, label: first.label },
    ]);
  });

  it('T16.15 a space added at the end of a label is not a change: the configuration read has the cleaned label', () => {
    const [first, ...rest] = published.facts;
    if (first === undefined) throw new Error('the sample has facts');
    const screen = { ...published, facts: [{ ...first, label: `${first.label} ` }, ...rest] };
    const read = configSchema.parse(screen);
    expect(read.facts[0]?.label).toBe(first.label);
    expect(configChanges(published, read)).toEqual([]);
    expect(sameConfigContent(published, read)).toBe(true);
  });

  it('T16.15 an option label equal to another case ignored, or a choice without value, makes the configuration invalid', () => {
    const roles = published.facts.find((item) => item.key === 'roles');
    if (roles?.options === undefined) throw new Error('roles has options');
    const [first, ...others] = roles.options;
    if (first === undefined) throw new Error('roles has options');
    const twin = { ...roles, options: [first, ...others, { key: 'other', label: first.label.toUpperCase() }] };
    const replace = (item: Fact) => published.facts.map((each) => (each.key === item.key ? item : each));
    expect(accepts({ ...published, facts: replace(twin) })).toBe(false);
    expect(accepts({ ...published, facts: replace({ ...roles, options: [] }) })).toBe(false);
  });

  it('fact_type_changed: a key published with another type or scope is refused, in the order of the configuration', () => {
    const config: Config = {
      ...published,
      facts: [
        fact({ key: 'b', type: 'bool' }),
        fact({ key: 'a', label: 'A', scope: 'company' }),
        fact({ key: 'c', label: 'C' }),
      ],
    };
    const before = [
      { key: 'a', type: 'text', scope: 'person' },
      { key: 'b', type: 'text', scope: 'person' },
      { key: 'c', type: 'text', scope: 'person' },
      { key: 'gone', type: 'list', scope: 'company' },
    ] as const;
    expect(factTypeChanges(config, before)).toEqual(['b', 'a']);
    expect(factTypeChanges(config, [])).toEqual([]);
  });
});

describe('T16.23 texts of the 3 cumulative AI goals and reference JSON examples (fiche 16, v17)', () => {
  it('T16.23 startingInstructions matches the exact bullets and reference sections for every goal combination in fr and en', () => {
    expect(commonInstructions.fr).toContain('## Notes des profils visés');
    expect(commonInstructions.en).toContain('## Target profile scores');
    for (const locale of locales) {
      const heading = locale === 'fr' ? '## Ce qui compte pour nous' : '## What matters to us';
      const fixtureLocale = locale === 'fr' ? 'fr' : 'en';
      const common = commonInstructions[fixtureLocale];
      for (const goals of AI_GOAL_COMBINATIONS) {
        const seen = new Set<string>();
        const bullets: string[] = [];
        for (const goal of goals) {
          for (const bullet of goalBullets[fixtureLocale][goal]) {
            if (!seen.has(bullet)) {
              seen.add(bullet);
              bullets.push(bullet);
            }
          }
        }
        const expected = `${heading}\n${bullets.join('\n')}\n\n${common}`;
        expect(startingInstructions(goals, locale), `${locale}:${goals.join('+')}`).toBe(expected);
      }
    }
  });

  it('T16.23 French prompts and starting instructions use typographic apostrophes (no straight apostrophe); no Notifuse anywhere; no product self-reference or email in instructions or reference JSON examples', () => {
    for (const goals of AI_GOAL_COMBINATIONS) {
      const frInstructions = startingInstructions(goals, 'fr');
      const frPrompt = importPrompt('fr', { repoFullName: 'acme/hookbox', slug: 'hookbox', goals });
      expect(frInstructions).not.toContain("'");
      expect(frPrompt).not.toContain("'");

      for (const locale of locales) {
        const instructions = startingInstructions(goals, locale);
        const prompt = importPrompt(locale, { repoFullName: 'acme/hookbox', slug: 'hookbox', goals });
        expect(instructions.length).toBeLessThanOrEqual(configBounds.instructionsMax);
        for (const forbidden of ['Notifuse', 'notifuse']) {
          expect(instructions).not.toContain(forbidden);
          expect(prompt).not.toContain(forbidden);
        }
        for (const forbidden of ['notre produit', 'our product', 'votre produit', 'your product', 'email']) {
          expect(instructions.toLowerCase()).not.toContain(forbidden);
        }
      }
    }
  });

  it('T16.23 reference JSON examples (EN and FR) are validated by importSchema and free of Notifuse, our/notre produit and email', () => {
    for (const locale of locales) {
      const example = exampleImportData(locale);
      const parsed = importSchema.safeParse(example);
      expect(parsed.success, locale).toBe(true);
      expect(example.facts.length).toBeGreaterThanOrEqual(3);
      expect(example.profiles.length).toBeGreaterThanOrEqual(1);
      expect(example.compare_repos.length).toBeGreaterThanOrEqual(1);

      const serialized = JSON.stringify(example);
      for (const forbidden of [
        'Notifuse',
        'notifuse',
        'notre produit',
        'our product',
        'votre produit',
        'your product',
        'email',
        '@',
      ]) {
        expect(serialized.toLowerCase(), `${locale}:${forbidden}`).not.toContain(forbidden.toLowerCase());
      }
      if (locale === 'fr') {
        expect(serialized).not.toContain("'");
      }
    }
  });
});

describe('T16.24 draft_profiles of the draft (fiche 16, model §2.7)', () => {
  const config = sampleConfig;
  const profile = (overrides: Partial<DraftProfile> = {}): DraftProfile => ({
    name: 'Profile',
    description: '',
    focus: [{ fact_key: 'decision_maker' }],
    ...overrides,
  });
  const named = (n: number) => Array.from({ length: n }, (_, k) => profile({ name: `Profile ${k}` }));
  const draft = (profiles: unknown) => configDraftSchema.safeParse({ ...config, draft_profiles: profiles }).success;

  it('T16.24 accepts 0 to 5 profiles, a focus left empty and no draft_profiles at all', () => {
    expect(draft([])).toBe(true);
    expect(draft(named(5))).toBe(true);
    expect(draft([profile({ focus: [] })])).toBe(true);
    expect(configDraftSchema.safeParse(config).success).toBe(true);
    expect(draft([profile({ description: 'd'.repeat(1000) })])).toBe(true);
    const focus = [
      { fact_key: 'roles', option_key: 'cto' },
      { fact_key: 'company_size', option_key: '5000+' },
    ];
    expect(draft([profile({ focus })])).toBe(true);
  });

  it('T16.24 refuses 6 profiles, a name empty, of 81 characters or on two lines, and two names equal case and spaces ignored', () => {
    expect(draft(named(6))).toBe(false);
    expect(draft([profile({ name: 'n'.repeat(80) })])).toBe(true);
    for (const name of ['', '  ', 'n'.repeat(81), 'two\nlines']) {
      expect(draft([profile({ name })]), JSON.stringify(name)).toBe(false);
    }
    expect(draft([profile({ name: 'Big  Fish' }), profile({ name: ' big fish' })])).toBe(false);
    expect(draft([profile({ description: 'd'.repeat(1001) })])).toBe(false);
  });

  it('T16.24 a name with a line break at its edge is refused (checked raw, before the spaces are removed); its edge spaces are removed', () => {
    for (const name of ['Name\n', '\nName', 'Name\r\n', 'Name\t', '\u2028Name']) {
      expect(draft([profile({ name })]), JSON.stringify(name)).toBe(false);
    }
    const parsed = configDraftSchema.parse({ ...config, draft_profiles: [profile({ name: '  Name  ' })] });
    expect(parsed.draft_profiles?.[0]?.name).toBe('Name');
  });

  it('T16.24 refuses a reference to a fact or an option absent from the facts of the draft, and a reference given twice', () => {
    const refused = [
      [{ fact_key: 'has_budget' }],
      [{ fact_key: 'roles', option_key: 'astronaut' }],
      [{ fact_key: 'decision_maker', option_key: 'yes' }],
      [{ fact_key: 'decision_maker' }, { fact_key: 'decision_maker' }],
      [
        { fact_key: 'roles', option_key: 'cto' },
        { fact_key: 'roles', option_key: 'cto' },
      ],
      [{ fact_key: 'roles' }, { fact_key: 'roles', option_key: 'cto' }],
    ];
    for (const focus of refused) expect(draft([profile({ focus })]), JSON.stringify(focus)).toBe(false);
    expect(draft([profile({ focus: Array.from({ length: 21 }, () => ({ fact_key: 'roles' })) })])).toBe(false);
    const withoutRoles = { ...config, facts: config.facts.filter((item) => item.key !== 'roles') };
    const focus = [{ fact_key: 'roles', option_key: 'cto' }];
    expect(configDraftSchema.safeParse({ ...withoutRoles, draft_profiles: [profile({ focus })] }).success).toBe(false);
  });
});

describe('target profiles checked against a configuration (model §2.7)', () => {
  const config = sampleConfig;
  const schema = targetProfileSchemaFor(config);
  const input = { name: 'Founders', description: '', focus: [{ fact_key: 'roles', option_key: 'founder' }] };

  it('accepts a focus of 1 to 20 references of the configuration, and refuses an empty one', () => {
    expect(schema.safeParse(input).success).toBe(true);
    expect(schema.safeParse({ ...input, focus: [] }).success).toBe(false);
    expect(schema.safeParse({ ...input, focus: [{ fact_key: 'stage' }] }).success).toBe(false);
    expect(schema.safeParse({ ...input, name: 'n'.repeat(81) }).success).toBe(false);
    expect(schema.safeParse({ ...input, description: 'd'.repeat(1001) }).success).toBe(false);
    expect(schema.safeParse({ ...input, extra: 1 }).success).toBe(false);
  });

  it('focusIssues names each refused reference', () => {
    const issues = focusIssues(
      [
        { fact_key: 'stage' },
        { fact_key: 'roles', option_key: 'astronaut' },
        { fact_key: 'decision_maker', option_key: 'yes' },
        { fact_key: 'roles' },
        { fact_key: 'roles' },
        { fact_key: 'roles', option_key: 'cto' },
      ],
      config.facts,
    );
    expect(issues.map((issue) => [issue.index, issue.rule])).toEqual([
      [0, 'focus_unknown_fact'],
      [1, 'focus_unknown_option'],
      [2, 'focus_option_not_allowed'],
      [4, 'focus_duplicate'],
      [5, 'focus_whole_fact'],
    ]);
  });

  it('reduceFocus removes the references of a fact or an option absent from the facts, and keeps the others in their order', () => {
    const facts = config.facts
      .filter((item) => item.key !== 'expressed_need')
      .map((item) =>
        item.key === 'roles' ? { ...item, options: (item.options ?? []).filter((o) => o.key !== 'founder') } : item,
      );
    const focus = [
      { fact_key: 'roles', option_key: 'founder' },
      { fact_key: 'roles', option_key: 'cto' },
      { fact_key: 'expressed_need' },
      { fact_key: 'company_size' },
    ];
    expect(reduceFocus(focus, facts)).toEqual([{ fact_key: 'roles', option_key: 'cto' }, { fact_key: 'company_size' }]);
    expect(reduceFocus(focus, config.facts)).toEqual(focus);
    expect(reduceFocus([{ fact_key: 'expressed_need' }], facts)).toEqual([]);
  });
});

describe('U+0000 and the size of a draft (review of step 3)', () => {
  const config = sampleConfig;

  it('T16.8 refuses U+0000 in every text stored as JSON: summary, instructions, a description of a fact or a profile, a key of a focus', () => {
    const first = config.facts[0];
    if (first === undefined) throw new Error('a fact expected');
    const drafts: unknown[] = [
      { ...config, project: { summary: 'a\u0000b' } },
      { ...config, instructions: 'a\u0000b' },
      { ...config, facts: [{ ...first, description: 'a\u0000b' }, ...config.facts.slice(1)] },
      { ...config, draft_profiles: [{ name: 'P', description: 'a\u0000b', focus: [] }] },
      { ...config, draft_profiles: [{ name: 'P', description: '', focus: [{ fact_key: 'roles\u0000' }] }] },
    ];
    for (const draft of drafts) expect(configDraftSchema.safeParse(draft).success).toBe(false);
    expect(configDraftSchema.safeParse({ ...config, instructions: 'a\u0001b\nc' }).success).toBe(true);
  });
});

describe('the worst case in bytes of a draft, and the lone surrogates (second review of step 3)', () => {
  const config = sampleConfig;

  it('a label is checked once its edge spaces are removed: a label of 120 characters with edge spaces is accepted', () => {
    const first = config.facts[0];
    if (first === undefined) throw new Error('a fact expected');
    const label = `  ${'L'.repeat(120)}  `;
    const padded = { ...config, facts: [{ ...first, label }, ...config.facts.slice(1)] };
    expect(configDraftSchema.parse(padded).facts[0]?.label).toBe('L'.repeat(120));
  });

  it('T16.8 refuses a lone UTF-16 surrogate in a text kept as JSON, of one line or not; a pair is accepted', () => {
    const first = config.facts[0];
    if (first === undefined) throw new Error('a fact expected');
    for (const lone of ['a\uD800b', 'a\uDFFF', '\uDC00']) {
      expect(configDraftSchema.safeParse({ ...config, instructions: lone }).success).toBe(false);
      expect(configDraftSchema.safeParse({ ...config, project: { summary: lone } }).success).toBe(false);
      const label = { ...config, facts: [{ ...first, label: lone }, ...config.facts.slice(1)] };
      expect(configDraftSchema.safeParse(label).success).toBe(false);
      const name = { ...config, draft_profiles: [{ name: lone, description: '', focus: [] }] };
      expect(configDraftSchema.safeParse(name).success).toBe(false);
    }
    expect(configDraftSchema.safeParse({ ...config, instructions: 'a😀b' }).success).toBe(true);
  });
});

describe('T16.17 the references of the draft profiles follow the facts (fiche 16, fiche 21)', () => {
  const draft = () => ({ facts: sampleFacts, draft_profiles: sampleProfiles });
  const getFact = (key: string) => {
    const found = sampleFacts.find((item) => item.key === key);
    if (found === undefined) throw new Error(key);
    return found;
  };

  it('T16.17 removing a fact removes all its references (whole fact and options) and leaves an empty focus rather than removing the profile', () => {
    const profiles = [
      { name: 'A', description: '', focus: [{ fact_key: 'roles', option_key: 'agency' }, { fact_key: 'roles' }] },
      { name: 'B', description: '', focus: [{ fact_key: 'decision_maker' }, { fact_key: 'roles', option_key: 'cto' }] },
    ];
    expect(removeFactFromProfiles(profiles, 'roles')).toEqual([
      { name: 'A', description: '', focus: [] },
      { name: 'B', description: '', focus: [{ fact_key: 'decision_maker' }] },
    ]);
  });

  it('T16.17 removing an option removes this reference only', () => {
    const profiles = [
      {
        name: 'A',
        description: '',
        focus: [
          { fact_key: 'roles', option_key: 'agency' },
          { fact_key: 'roles', option_key: 'freelance' },
          { fact_key: 'roles' },
        ],
      },
    ];
    expect(removeFactFromProfiles(profiles, 'roles', 'agency')[0]?.focus).toEqual([
      { fact_key: 'roles', option_key: 'freelance' },
      { fact_key: 'roles' },
    ]);
  });

  it('T16.27 a type without options drops the options, `ordered` and the option references; a reference of the whole fact stays', () => {
    const size = getFact('company_size');
    const before = {
      ...draft(),
      draft_profiles: [
        {
          name: 'P',
          description: '',
          focus: [{ fact_key: 'company_size', option_key: '11-50' }, { fact_key: 'company_size' }],
        },
      ],
    };
    const after = changeFactInDraft(before, 'company_size', { ...size, type: 'bool' });
    const changed = after.facts.find((item) => item.key === 'company_size');
    expect(changed?.options).toBeUndefined();
    expect(changed?.ordered).toBeUndefined();
    expect(after.draft_profiles[0]?.focus).toEqual([{ fact_key: 'company_size' }]);
  });

  it('T16.27 between choice and multi the options and their references stay; `ordered` goes with multi', () => {
    const size = getFact('company_size');
    const before = {
      ...draft(),
      draft_profiles: [{ name: 'P', description: '', focus: [{ fact_key: 'company_size', option_key: '11-50' }] }],
    };
    const after = changeFactInDraft(before, 'company_size', { ...size, type: 'multi' });
    const changed = after.facts.find((item) => item.key === 'company_size');
    expect(changed?.options).toEqual(size.options);
    expect(changed?.ordered).toBeUndefined();
    expect(after.draft_profiles[0]?.focus).toEqual([{ fact_key: 'company_size', option_key: '11-50' }]);
  });

  it('T16.17 an option removed from a choice takes its references', () => {
    const roles = getFact('roles');
    const [first, ...rest] = roles.options ?? [];
    const before = {
      ...draft(),
      draft_profiles: [{ name: 'P', description: '', focus: [{ fact_key: 'roles', option_key: first?.key ?? '' }] }],
    };
    expect(changeFactInDraft(before, 'roles', { ...roles, options: rest }).draft_profiles[0]?.focus).toEqual([]);
  });

  it('the shape of a fact follows its type: options for a choice only, `ordered` for a `choice` only', () => {
    const size = getFact('company_size');
    expect(factShapedByType({ ...size, type: 'text' })).toEqual({
      key: size.key,
      label: size.label,
      description: size.description,
      type: 'text',
      scope: size.scope,
    });
    expect(factShapedByType({ ...size, type: 'choice', ordered: true }).ordered).toBe(true);
    expect(factShapedByType({ key: 'x', label: 'X', description: '', type: 'multi', scope: 'person' }).options).toEqual(
      [],
    );
  });
});
