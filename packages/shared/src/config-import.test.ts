import { describe, expect, it } from 'vitest';
import { importPrompts } from '../../../test/support/ai-text-fixtures.js';
import { enrichmentPrompt, readPrompt } from './agent-instructions.js';
import { type MemberLocale, memberLocales } from './auth.js';
import {
  type ConfigDraft,
  configBounds,
  configDraftSchema,
  DEFAULT_SUBAGENTS,
  exampleImportData,
  type Fact,
  factTypeChanges,
  type InitialImportData,
  importSchema,
  initialImportSchema,
  startingInstructions,
} from './config.js';
import { applyImport, checkImport, importPrompt, parseImport } from './config-import.js';
import { RESERVED_CONFIG_KEYS, RESERVED_VALUE_KEYS } from './keys.js';
import { AI_GOAL_COMBINATIONS, type AiGoal } from './projects.js';

const locales: readonly MemberLocale[] = memberLocales;
const ficheLocales = ['en', 'fr'] as const;
type FicheLocale = (typeof ficheLocales)[number];

function fact(overrides: Partial<Fact> = {}): Fact {
  return { key: 'stage', label: 'Stage', description: '', type: 'text', scope: 'person', ...overrides };
}

const data: InitialImportData = {
  project: { summary: 'A developer workflow engine.' },
  compare_repos: ['rival/one', 'rival/two'],
  alternatives: ['Acme Flow'],
  facts: [
    fact({ key: 'uses_webhooks', label: 'Uses webhooks', type: 'bool' }),
    fact({
      key: 'team_size',
      label: 'Team size',
      type: 'choice',
      scope: 'company',
      ordered: true,
      options: [
        { key: '1-10', label: '1–10' },
        { key: '11+', label: '11+' },
      ],
    }),
  ],
  profiles: [{ name: 'Small teams', description: '', focus: [{ fact_key: 'team_size', option_key: '1-10' }] }],
};

const accepts = (value: unknown) => importSchema.safeParse(value).success;

describe('T16.21 import by AI (fiche 16, v17 #110, #123)', () => {
  it('T16.21 accepts 0 facts, 0 profiles, 0 compare_repos and an empty summary', () => {
    expect(accepts(data)).toBe(true);
    expect(accepts({ ...data, facts: [], profiles: [], compare_repos: [] })).toBe(true);
    expect(accepts({ ...data, project: { summary: '' } })).toBe(true);
  });

  it('T16.21 at step 2 (initialImportSchema, #146), profiles and compare_repos are optional, [] by default', () => {
    const { profiles: _profiles, compare_repos: _compare, ...minimal } = data;
    expect(initialImportSchema.parse(minimal)).toEqual({ ...minimal, compare_repos: [], profiles: [] });
    expect(checkImport(minimal, 'fr', { initial: true })).toEqual({
      success: true,
      data: { ...minimal, compare_repos: [], profiles: [] },
    });
  });

  it('T16.21 compare_repos accepts 0 to 20 owner/name or GitHub URLs, normalizes with parseRepoFullName, deduplicates case-insensitively, and refuses 21 or invalid items at compare_repos[i]', () => {
    expect(configBounds.compareReposMax).toBe(20);
    const parsed = importSchema.parse({
      ...data,
      compare_repos: [
        'Rival/One',
        'https://github.com/rival/one/',
        'https://www.github.com/Acme/Tool.git',
        'acme/tool',
      ],
    });
    expect(parsed.compare_repos).toEqual(['Rival/One', 'Acme/Tool']);

    const twenty = Array.from({ length: 20 }, (_, k) => `org/repo-${k}`);
    expect(accepts({ ...data, compare_repos: twenty })).toBe(true);
    expect(accepts({ ...data, compare_repos: [...twenty, 'org/repo-20'] })).toBe(false);

    const invalid = { ...data, compare_repos: ['rival/one', 'https://gitlab.com/a/b', 'bad repo'] };
    const en = checkImport(invalid, 'en');
    const fr = checkImport(invalid, 'fr');
    expect(en.success).toBe(false);
    expect(fr.success).toBe(false);
    if (!en.success) expect(en.issues.map((i) => i.path)).toEqual(['compare_repos[1]', 'compare_repos[2]']);
    if (!fr.success) expect(fr.issues.map((i) => i.path)).toEqual(['compare_repos[1]', 'compare_repos[2]']);
  });

  it('T16.21 refuses 31 facts and 6 profiles', () => {
    const facts = (n: number) => Array.from({ length: n }, (_, k) => fact({ key: `f${k}`, label: `Fact ${k}` }));
    expect(accepts({ ...data, facts: facts(30), profiles: [] })).toBe(true);
    expect(accepts({ ...data, facts: facts(31), profiles: [] })).toBe(false);
    const profiles = (n: number) =>
      Array.from({ length: n }, (_, k) => ({ name: `P${k}`, description: '', focus: [{ fact_key: 'uses_webhooks' }] }));
    expect(accepts({ ...data, profiles: profiles(5) })).toBe(true);
    expect(accepts({ ...data, profiles: profiles(6) })).toBe(false);
  });

  it('T16.21 refuses a text of more than 4 MiB with one error and no path, as a text that is not a JSON; identical parsing for pasted text, .txt or .json content (#146)', () => {
    expect(configBounds.importBytesMax).toBe(2 * 1024 * 1024);
    const text = JSON.stringify(data);
    const bytes = new TextEncoder().encode(text).length;
    const limit = 4 * 1024 * 1024;
    const padded = text.replace('"A developer workflow', `${' '.repeat(limit - bytes + 1)}"A developer workflow`);
    expect(new TextEncoder().encode(padded).length).toBe(limit + 1);
    for (const locale of locales) {
      const big = parseImport(padded, locale);
      expect(big.success).toBe(false);
      if (!big.success) expect(big.issues).toEqual([{ path: '', message: expect.any(String) }]);
      const notJson = parseImport('{"project": ', locale);
      expect(notJson.success).toBe(false);
      if (!notJson.success) expect(notJson.issues).toEqual([{ path: '', message: expect.any(String) }]);
    }
    const prettyTxt = `${JSON.stringify(data, null, 2)}\n`;
    expect(parseImport(text, 'en')).toEqual({ success: true, data });
    expect(parseImport(prettyTxt, 'en')).toEqual(parseImport(text, 'en'));
    const heavy = Array.from({ length: 30 }, (_, k) => ({
      ...fact({ key: `f${k}`, label: `Fact ${k}`, type: 'multi' }),
      options: Array.from({ length: 50 }, (_, o) => ({ key: `o${o}`, label: `${o} ${'x'.repeat(100)}` })),
    }));
    // A configuration of 30 facts of 50 options fits under 2 MiB (#146): its export is imported again.
    expect(accepts({ ...data, facts: heavy, profiles: [] })).toBe(true);
  });

  it('T16.21 a type number, a choice without options and a focus on a key absent from facts: one error per path, with the messages of the fiche', () => {
    const value = {
      ...data,
      facts: [
        fact({ key: 'a', label: 'A' }),
        { ...fact({ key: 'b', label: 'B' }), type: 'number' },
        fact({ key: 'c', label: 'C', type: 'choice' }),
      ],
      profiles: [
        { name: 'One', description: '', focus: [{ fact_key: 'a' }] },
        { name: 'Two', description: '', focus: [{ fact_key: 'has_budget' }, { fact_key: 'also_missing' }] },
      ],
    };
    expect(checkImport(value, 'en')).toEqual({
      success: false,
      issues: [
        { path: 'facts[1].type', message: '"number" is not an allowed type (bool, text, choice, multi, list)' },
        { path: 'facts[2].options', message: 'required for a "choice" fact' },
        { path: 'profiles[1].focus', message: '"has_budget" is not the key of a fact of "facts"' },
      ],
    });
    expect(checkImport(value, 'fr')).toEqual({
      success: false,
      issues: [
        { path: 'facts[1].type', message: "« number » n'est pas un type permis (bool, text, choice, multi, list)" },
        { path: 'facts[2].options', message: 'obligatoire pour un fait « choice »' },
        { path: 'profiles[1].focus', message: "« has_budget » n'est pas la clé d'un fait de « facts »" },
      ],
    });
  });

  it('T16.21 every error has a path and a message in both languages; at most one error per path', () => {
    const value = {
      project: { summary: 's'.repeat(2001) },
      compare_repos: ['nope'],
      alternatives: Array.from({ length: 41 }, (_, k) => `P${k}`),
      facts: [{ key: 'Bad Key', label: '', description: 'd'.repeat(301), type: 'bool', scope: 'team', extra: 1 }],
      profiles: [{ name: '', description: '', focus: [] }],
      instructions: 'not imported',
    };
    for (const locale of locales) {
      const result = checkImport(value, locale);
      expect(result.success).toBe(false);
      if (result.success) continue;
      const paths = result.issues.map((issue) => issue.path);
      expect(new Set(paths).size).toBe(paths.length);
      for (const issue of result.issues) expect(issue.message.trim(), issue.path).not.toBe('');
      expect(paths).toEqual(
        expect.arrayContaining(['project.summary', 'compare_repos[0]', 'alternatives', 'facts[0].key']),
      );
    }
  });

  it('T16.21 applied to a draft, it replaces project, alternatives, facts and draft_profiles (without compare_repos) and keeps instructions and sub-agents', () => {
    const draft: ConfigDraft = {
      project: { summary: '' },
      alternatives: [],
      facts: [],
      instructions: 'Mine.',
      subagents: {
        crawl: { model: 'opus' },
        decision: { model: 'opus', effort: 'high' },
        parallel: 2,
        web_search: false,
      },
      draft_profiles: [],
    };
    const result = applyImport(data, draft, { published: null, locale: 'fr' });
    expect(result).toEqual({
      project: data.project,
      alternatives: data.alternatives,
      facts: data.facts,
      instructions: 'Mine.',
      subagents: draft.subagents,
      draft_profiles: data.profiles,
    });
    expect('compare_repos' in result).toBe(false);
    expect(configDraftSchema.safeParse(result).success).toBe(true);
  });

  it('T16.21 at step 2 with goals and without a draft, instructions combine the selected goals and subagents take DEFAULT_SUBAGENTS', () => {
    for (const locale of locales) {
      const result = applyImport(data, null, {
        published: null,
        locale,
        goals: ['customers', 'community'],
      });
      expect(result.instructions).toBe(startingInstructions(['customers', 'community'], locale));
      expect(result.subagents).toEqual(DEFAULT_SUBAGENTS);
      expect(result.draft_profiles).toEqual(data.profiles);
    }
  });

  it('after the first publication, applyImport writes the parts of the configuration only, from the published version (profiles and compare_repos go to the pending parts, T16.31)', () => {
    const published = {
      project: { summary: 'Old' },
      alternatives: [],
      facts: [],
      instructions: 'Published.',
      subagents: DEFAULT_SUBAGENTS,
    };
    const result = applyImport(data, null, { published, locale: 'en' });
    expect(result).toEqual({ ...published, project: data.project, alternatives: data.alternatives, facts: data.facts });
    expect('draft_profiles' in result).toBe(false);
    expect('compare_repos' in result).toBe(false);
    const draft = { ...published, instructions: 'Draft.', draft_profiles: [] };
    expect(applyImport(data, draft, { published, locale: 'en' })).toEqual({
      ...published,
      instructions: 'Draft.',
      project: data.project,
      alternatives: data.alternatives,
      facts: data.facts,
    });
  });
});

function expectedPromptFromFiche(
  locale: FicheLocale,
  repoFullName: string,
  slug: string,
  goals: readonly AiGoal[],
): string {
  const raw = importPrompts[locale];
  const marker =
    locale === 'fr'
      ? "{pour chaque objectif coché, dans l'ordre canonique :}"
      : '{for each checked goal, in canonical order:}';
  const prefixes: Record<AiGoal, Record<FicheLocale, string>> = {
    customers: { fr: '- Trouver des clients :', en: '- Find customers:' },
    traction: { fr: '- Mesurer la traction :', en: '- Measure traction:' },
    community: { fr: '- Animer une communauté :', en: '- Build a community:' },
  };
  const wanted = new Set<AiGoal>(goals);
  const lines = raw.split('\n').filter((line) => {
    if (line === marker) return false;
    for (const [goal, byLocale] of Object.entries(prefixes) as Array<[AiGoal, Record<FicheLocale, string>]>) {
      if (line.startsWith(byLocale[locale])) return wanted.has(goal);
    }
    return true;
  });
  return lines.join('\n').replaceAll('{repo_full_name}', repoFullName).replaceAll('{slug}', slug);
}

describe('T16.26 « Vérifier » checks fact_type_changed without the server (fiche 16)', () => {
  it('T16.26 factTypeChanges applied to the facts of a checked JSON and to publishedFacts names the key whose type or scope changes; the same JSON without that fact has none', () => {
    const published = [
      { key: 'uses_webhooks', type: 'text' as const, scope: 'person' as const },
      { key: 'team_size', type: 'choice' as const, scope: 'company' as const },
    ];
    const checked = parseImport(JSON.stringify(data), 'en');
    if (!checked.success) throw new Error('a valid import');
    expect(factTypeChanges(checked.data, published)).toEqual(['uses_webhooks']);
    const without = parseImport(
      JSON.stringify({ ...data, facts: data.facts.filter((item) => item.key !== 'uses_webhooks') }),
      'en',
    );
    if (!without.success) throw new Error('a valid import');
    expect(factTypeChanges(without.data, published)).toEqual([]);
  });
});

describe('T16.21 prompt of the import (fiche 16, v17)', () => {
  it('T16.21 the prompt, in fr and en, is word-for-word the reference text for every non-empty combination of goals, in canonical order', () => {
    for (const locale of ficheLocales) {
      for (const goals of AI_GOAL_COMBINATIONS) {
        const expected = expectedPromptFromFiche(locale, 'acme/hookbox', 'hookbox', goals);
        expect(
          importPrompt(locale, { repoFullName: 'acme/hookbox', slug: 'hookbox', goals }),
          `${locale}:${goals}`,
        ).toBe(expected);
      }
      // Unsorted goals are normalized to canonical order.
      expect(
        importPrompt(locale, {
          repoFullName: 'acme/hookbox',
          slug: 'hookbox',
          goals: ['community', 'customers'],
        }),
      ).toBe(
        importPrompt(locale, {
          repoFullName: 'acme/hookbox',
          slug: 'hookbox',
          goals: ['customers', 'community'],
        }),
      );
      expect(() => importPrompt(locale, { repoFullName: 'acme/hookbox', slug: 'hookbox', goals: [] })).toThrow();
      expect(() =>
        importPrompt(locale, { repoFullName: 'acme/hookbox', slug: 'hookbox', goals: ['customers', 'customers'] }),
      ).toThrow();
    }
  });

  it('T16.21 the bounds cited (30 facts, 50 options, 5 profiles, 20 focus references, 20 compare_repos, 40 alternatives, 2 000, 300, 1 000, 120, 80, 2 048 KB) are those of the schema', () => {
    expect([
      configBounds.factsMax,
      configBounds.optionsMax,
      configBounds.profilesMax,
      configBounds.focusMax,
      configBounds.compareReposMax,
      configBounds.summaryMax,
      configBounds.descriptionMax,
      configBounds.profileDescriptionMax,
      configBounds.labelMax,
      configBounds.profileNameMax,
      configBounds.alternativeMax,
      configBounds.alternativesMax,
      configBounds.importBytesMax,
    ]).toEqual([30, 50, 5, 20, 20, 2000, 300, 1000, 120, 80, 80, 40, 2 * 1024 * 1024]);
    const prompt = importPrompt('fr', { repoFullName: 'acme/hookbox', slug: 'hookbox', goals: ['customers'] });
    for (const cited of [
      'gitaudience-hookbox.txt',
      '0 à 20 repos GitHub publics',
      '0 à 30 faits',
      '(1 à 50)',
      '0 à 5 profils',
      'de 1 à 20 faits ou options',
      '2 000 caractères',
      'recherche, 300 caractères au plus',
      'profil, 1 000 caractères au plus',
      '"libellé court, 120 caractères au plus"',
      '"label": "120 caractères au plus"',
      '"80 caractères au plus"',
      '40 au plus, 80 caractères au plus chacun',
      '2 048 Ko au plus',
    ]) {
      expect(prompt).toContain(cited);
    }
    const promptEn = importPrompt('en', { repoFullName: 'acme/hookbox', slug: 'hookbox', goals: ['customers'] });
    for (const cited of [
      'gitaudience-hookbox.txt',
      '0 to 20 public GitHub repositories',
      '1 to 20 facts or options',
      'research agent, 300 characters at most',
      'profile, 1,000 characters at most',
      '"label": "120 characters at most"',
      '40 at most, 80 characters at most each',
      '2,048 KB at most',
    ]) {
      expect(promptEn).toContain(cited);
    }
  });

  it('T16.21 the reserved keys named are those of the schema, without the JavaScript ones', () => {
    const named = ['country', 'alternative_star', 'employer', 'emails', 'summary', 'unknown'];
    expect(RESERVED_CONFIG_KEYS.filter((key) => !['constructor', 'prototype', '__proto__'].includes(key))).toEqual(
      named,
    );
    expect(RESERVED_VALUE_KEYS).toContain('unknown');
    for (const locale of memberLocales) {
      expect(importPrompt(locale, { repoFullName: 'acme/hookbox', slug: 'hookbox', goals: ['customers'] })).toContain(
        named.join(', '),
      );
    }
  });

  it('T16.21 every locale (en, fr, de, es, pt-BR, zh-CN) preserves all technical/MCP/JSON identifiers literally in English and validates exampleImportData (#152)', () => {
    const requiredIdentifiers = [
      'gitaudience-hookbox.txt',
      'acme/hookbox',
      '"project"',
      '"summary"',
      '"compare_repos"',
      '"alternatives"',
      '"facts"',
      '"key"',
      '"label"',
      '"description"',
      '"type": "bool | text | choice | multi | list"',
      '"scope": "person | company"',
      '"options"',
      '"ordered": false',
      '"profiles"',
      '"name"',
      '"focus"',
      '"fact_key"',
      '"option_key"',
      'snake_case',
      'decision_maker',
      'company_size',
      '"unknown"',
    ];
    for (const locale of memberLocales) {
      const prompt = importPrompt(locale, {
        repoFullName: 'acme/hookbox',
        slug: 'hookbox',
        goals: ['customers', 'traction', 'community'],
      });
      for (const token of requiredIdentifiers) {
        expect(prompt, `${locale} missing ${token}`).toContain(token);
      }
      expect(initialImportSchema.safeParse(exampleImportData(locale)).success, `${locale} example`).toBe(true);
      expect(startingInstructions(['customers'], locale).trim().length).toBeGreaterThan(50);
      expect(enrichmentPrompt('hookbox', locale, { client: 'codex', mcpServerName: 'ga-prod' })).toContain('$ga-prod ');
      expect(enrichmentPrompt('hookbox', locale, { client: 'agy', mcpServerName: 'ga-prod' })).toContain('/ga-prod ');
      expect(readPrompt('ga-prod', 'hookbox', locale)).toContain('ga-prod-read');
    }
  });
});

describe('the bounds of the import measured on the JSON received (review of step 3)', () => {
  it('T16.21 a data of 2,098,000 bytes as received (compact JSON) is refused, even when its labels trimmed would fit under 2 MiB', () => {
    const facts = Array.from({ length: 30 }, (_, k) =>
      fact({ key: `fact_${k}`, label: `${' '.repeat(69_800)}Fact ${k}`, type: 'bool' }),
    );
    const value = { ...data, facts, profiles: [] };
    const missing = 2_098_000 - new TextEncoder().encode(JSON.stringify(value)).length;
    value.project = { summary: `${data.project.summary}${' '.repeat(missing)}` };
    expect(new TextEncoder().encode(JSON.stringify(value)).length).toBe(2_098_000);
    const trimmed = { ...value, facts: facts.map((item) => ({ ...item, label: item.label.trim() })) };
    expect(new TextEncoder().encode(JSON.stringify(trimmed)).length).toBeLessThan(configBounds.importBytesMax);
    const result = checkImport(value, 'en');
    expect(result).toEqual({ success: false, issues: [{ path: '', message: 'The JSON is larger than 2 MB.' }] });
  });

  it('T16.21 applied after the first publication, it keeps the instructions and sub-agents of the draft read as stored, else of the published version', () => {
    const published = {
      project: { summary: 'Old' },
      alternatives: [],
      facts: [],
      instructions: 'Published.',
      subagents: DEFAULT_SUBAGENTS,
    };
    const stored = { instructions: 'Old draft.', subagents: { ...published.subagents, parallel: 99 } };
    const result = applyImport(data, stored, { published, locale: 'en' });
    expect([result.instructions, result.subagents.parallel]).toEqual(['Old draft.', 99]);
    expect(applyImport(data, null, { published, locale: 'en' }).instructions).toBe('Published.');
  });
});
