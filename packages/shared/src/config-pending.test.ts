import { describe, expect, it } from 'vitest';
import type { MemberLocale } from './auth.js';
import {
  CONFIG_DRAFT_BODY_MAX_BYTES,
  type Config,
  configBounds,
  configDraftStoreSchema,
  configExportFilename,
  configExportSchema,
  DEFAULT_SUBAGENTS,
  type Fact,
  importSchema,
  initialImportSchema,
  reduceFocus,
} from './config.js';
import { checkImport, parseImport } from './config-import.js';
import {
  type CurrentProfile,
  importIntoDraft,
  type ProjectParts,
  pendingChanges,
  planProfiles,
  sameDraftContent,
} from './config-pending.js';

const locales: readonly MemberLocale[] = ['en', 'fr'];

function fact(overrides: Partial<Fact> = {}): Fact {
  return { key: 'stage', label: 'Stage', description: '', type: 'text', scope: 'person', ...overrides };
}

const facts: Fact[] = [
  fact({ key: 'uses_webhooks', label: 'Uses webhooks', type: 'bool' }),
  fact({
    key: 'team_size',
    label: 'Team size',
    type: 'choice',
    scope: 'company',
    options: [
      { key: 'small', label: 'Small' },
      { key: 'large', label: 'Large' },
    ],
  }),
];

const published: Config = {
  project: { summary: 'A developer workflow engine.' },
  alternatives: ['Acme Flow'],
  facts,
  instructions: 'Published.',
  subagents: DEFAULT_SUBAGENTS,
};

function profile(id: number, name: string, overrides: Partial<CurrentProfile> = {}): CurrentProfile {
  return {
    id,
    name,
    description: `${name} people.`,
    focus: [{ fact_key: 'uses_webhooks' }],
    archived: false,
    ...overrides,
  };
}

const issuesOf = (value: unknown) => {
  const result = checkImport(value, 'en');
  return result.success ? [] : result.issues;
};

describe('T16.30 importSchema: every part optional, at least one (#146)', () => {
  it('T16.30 each part alone is accepted; {} and agent_client alone are refused by import_empty, without a path', () => {
    for (const part of [
      { project: { summary: 'Only the product.' } },
      { alternatives: [] },
      { facts: [] },
      { instructions: 'Only the instructions.' },
      { subagents: DEFAULT_SUBAGENTS },
      { profiles: [] },
      { compare_repos: [] },
      { highlighted_reports: [] },
    ]) {
      expect(importSchema.safeParse(part).success, JSON.stringify(part)).toBe(true);
    }
    for (const locale of locales) {
      for (const empty of [{}, { agent_client: 'claude' }]) {
        const result = checkImport(empty, locale);
        expect(result.success).toBe(false);
        if (!result.success) expect(result.issues).toEqual([{ path: '', message: expect.any(String) }]);
      }
    }
    expect(issuesOf({})[0]?.message).toBe('The JSON gives no part of the configuration.');
    const fr = checkImport({}, 'fr');
    if (!fr.success) expect(fr.issues[0]?.message).toBe('Le JSON ne donne aucune partie de la configuration.');
  });

  it('T16.30 profiles and compare_repos have no default [] after the first publication', () => {
    expect(importSchema.parse({ facts })).toEqual({ facts });
  });

  it('T16.30 refuses instructions of 8,001 characters, multi-line or web_search sub-agents, wrong highlighted_reports and an unknown agent_client', () => {
    expect(importSchema.safeParse({ instructions: 'x'.repeat(8000) }).success).toBe(true);
    expect(issuesOf({ instructions: 'x'.repeat(8001) }).map((issue) => issue.path)).toEqual(['instructions']);
    const crawl = { model: 'sonnet\ntools: Bash' };
    expect(issuesOf({ subagents: { ...DEFAULT_SUBAGENTS, crawl } }).map((issue) => issue.path)).toEqual([
      'subagents.crawl.model',
    ]);
    expect(issuesOf({ subagents: { ...DEFAULT_SUBAGENTS, web_search: true } }).length).toBeGreaterThan(0);
    expect(importSchema.safeParse({ highlighted_reports: ['overlap', 'companies', 'fact:roles'] }).success).toBe(true);
    expect(importSchema.safeParse({ highlighted_reports: ['evolution'] }).success).toBe(false);
    expect(importSchema.safeParse({ highlighted_reports: ['overlap', 'overlap'] }).success).toBe(false);
    const many = ['overlap', 'companies', ...Array.from({ length: 31 }, (_, k) => `fact:f${k}`)];
    expect(many).toHaveLength(33);
    expect(importSchema.safeParse({ highlighted_reports: many }).success).toBe(false);
    expect(importSchema.safeParse({ facts, agent_client: 'codex' }).success).toBe(true);
    expect(importSchema.safeParse({ facts, agent_client: 'cursor' }).success).toBe(false);
  });

  it('T16.30 profiles[].id: two equal ids refused at profiles[i].id; 0, negative, decimal or above 2,147,483,647 refused; an empty focus refused (focus_required)', () => {
    const one = { name: 'One', description: '', focus: [{ fact_key: 'uses_webhooks' }] };
    const two = { name: 'Two', description: '', focus: [{ fact_key: 'uses_webhooks' }] };
    expect(importSchema.safeParse({ facts, profiles: [{ ...one, id: 3 }, two] }).success).toBe(true);
    expect(
      issuesOf({
        facts,
        profiles: [
          { ...one, id: 3 },
          { ...two, id: 3 },
        ],
      }),
    ).toEqual([{ path: 'profiles[1].id', message: 'each key at most once' }]);
    for (const id of [0, -1, 1.5, 2_147_483_648]) {
      expect(
        issuesOf({ facts, profiles: [{ ...one, id }] }).map((issue) => issue.path),
        String(id),
      ).toEqual(['profiles[0].id']);
    }
    expect(issuesOf({ facts, profiles: [{ ...one, focus: [] }] })).toEqual([
      { path: 'profiles[0].focus', message: '1 to 20 facts or options' },
    ]);
    const fr = checkImport({ facts, profiles: [{ ...one, focus: [] }] }, 'fr');
    if (!fr.success) expect(fr.issues[0]?.message).toBe('1 à 20 faits ou options');
  });

  it('T16.30 without facts, the schema checks no reference of a focus; with facts, against the facts of the file', () => {
    const profiles = [{ name: 'One', description: '', focus: [{ fact_key: 'absent' }] }];
    expect(importSchema.safeParse({ profiles }).success).toBe(true);
    expect(issuesOf({ facts, profiles }).map((issue) => issue.path)).toEqual(['profiles[0].focus']);
  });

  it('T16.30 initialImportSchema requires project, alternatives and facts, keeps a focus of 0 to 20 and [] by default for profiles and compare_repos', () => {
    const step2 = { project: { summary: 'S.' }, alternatives: [], facts };
    expect(initialImportSchema.parse(step2)).toEqual({ ...step2, compare_repos: [], profiles: [] });
    for (const key of ['project', 'alternatives', 'facts'] as const) {
      const { [key]: _removed, ...rest } = step2;
      expect(initialImportSchema.safeParse(rest).success, key).toBe(false);
    }
    const empty = { name: 'One', description: '', focus: [] };
    expect(initialImportSchema.safeParse({ ...step2, profiles: [empty] }).success).toBe(true);
    const full = { ...step2, instructions: 'Mine.', subagents: DEFAULT_SUBAGENTS, highlighted_reports: ['overlap'] };
    expect(initialImportSchema.safeParse(full).success).toBe(true);
    expect(checkImport(step2, 'en', { initial: true })).toEqual({
      success: true,
      data: { ...step2, compare_repos: [], profiles: [] },
    });
  });

  it('T16.30 the size is measured on the compact JSON: an indented JSON above 2 MiB whose compact form fits passes; 2 MiB + 1 byte compact is refused; a text above 4 MiB is refused without JSON.parse', () => {
    expect(configBounds.importBytesMax).toBe(2 * 1024 * 1024);
    const heavyFacts = Array.from({ length: 30 }, (_, k) => ({
      ...fact({ key: `f${k}`, label: `Fact ${k}`, type: 'multi' }),
      options: Array.from({ length: 50 }, (_, o) => ({ key: `o${o}`, label: `${o} ${'x'.repeat(100)}` })),
    }));
    const value = { facts: heavyFacts, instructions: 'y'.repeat(8000) };
    const compact = JSON.stringify(value);
    const indented = compact.replaceAll(',"', `,\n${' '.repeat(1500)}"`);
    expect(new TextEncoder().encode(compact).length).toBeLessThan(configBounds.importBytesMax);
    expect(new TextEncoder().encode(indented).length).toBeGreaterThan(configBounds.importBytesMax);
    expect(parseImport(indented, 'en').success).toBe(true);

    const base = { project: { summary: '' } };
    const room = configBounds.importBytesMax + 1 - new TextEncoder().encode(JSON.stringify(base)).length;
    const over = { project: { summary: ' '.repeat(room) } };
    expect(new TextEncoder().encode(JSON.stringify(over)).length).toBe(configBounds.importBytesMax + 1);
    expect(issuesOf(over)).toEqual([{ path: '', message: 'The JSON is larger than 2 MB.' }]);

    const text = ` ${'x'.repeat(CONFIG_DRAFT_BODY_MAX_BYTES)}`;
    const parse = JSON.parse;
    let parsed = false;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parsed = true;
      return parse(...args);
      // `as`: the spy keeps the signature of JSON.parse, whose overloads a rest parameter cannot spell.
    }) as typeof JSON.parse;
    try {
      expect(parseImport(text, 'fr')).toEqual({
        success: false,
        issues: [{ path: '', message: 'Le JSON dépasse 2 Mo.' }],
      });
    } finally {
      JSON.parse = parse;
    }
    expect(parsed).toBe(false);
  });
});

describe('T16.31 planProfiles and pendingChanges (#146)', () => {
  const alpha = profile(1, 'Alpha');
  const beta = profile(2, 'Beta');
  const gamma = profile(3, 'Gamma', { archived: true });
  const file = (name: string, overrides: Record<string, unknown> = {}) => ({
    name,
    description: `${name} people.`,
    focus: [{ fact_key: 'uses_webhooks' }],
    ...overrides,
  });

  it('T16.31 by id of the project (a new name is a new version), else by name (case and spaces ignored), else created; identical unchanged', () => {
    const plan = planProfiles([file('Alpha 2', { id: 1 }), file('  beta '), file('Delta')], [alpha, beta]);
    expect(plan.entries.map((entry) => [entry.status, entry.profile?.id ?? null])).toEqual([
      ['changed', 1],
      ['changed', 2],
      ['created', null],
    ]);
    expect(plan.archive).toEqual([]);
    const same = planProfiles([file('Alpha', { id: 1 }), file('Beta')], [alpha, beta]);
    expect(same.entries.map((entry) => entry.status)).toEqual(['unchanged', 'unchanged']);
    expect(same.changed).toBe(false);
  });

  it('T16.31 ids first (pass 1), then names (pass 2): [{ name: Alpha }, { id: 1, name: Alpha 2 }] creates Alpha and renames 1', () => {
    const plan = planProfiles([file('Alpha'), file('Alpha 2', { id: 1 })], [alpha]);
    expect(plan.entries.map((entry) => [entry.status, entry.profile?.id ?? null])).toEqual([
      ['created', null],
      ['changed', 1],
    ]);
  });

  it('T16.31 an id unknown to the project is read by name; active before archived; archived ties by id descending; archived cited is reactivated', () => {
    const old = profile(4, 'Alpha', { archived: true });
    const plan = planProfiles([file('Alpha', { id: 999 })], [old, alpha]);
    expect(plan.entries[0]?.profile?.id).toBe(1);
    const twins = [profile(5, 'Gamma', { archived: true }), profile(7, 'Gamma', { archived: true })];
    const reactivated = planProfiles([file('Gamma')], twins);
    expect(reactivated.entries.map((entry) => [entry.status, entry.profile?.id])).toEqual([['reactivated', 7]]);
    expect(planProfiles([file('Gamma')], [gamma]).reactivate.map((item) => item.profile.id)).toEqual([3]);
  });

  it('T16.31 an active profile absent from the file is archived; profiles: [] archives every active one; archived ones absent stay', () => {
    expect(planProfiles([file('Alpha')], [alpha, beta, gamma]).archive.map((item) => item.id)).toEqual([2]);
    const none = planProfiles([], [alpha, beta, gamma]);
    expect(none.archive.map((item) => item.id)).toEqual([1, 2]);
    expect(none.changed).toBe(true);
  });

  it('T16.31 reduceFocus also removes an option cited on a fact that has no options any more (a fact not yet published whose type changed)', () => {
    const focus = [{ fact_key: 'team_size', option_key: 'small' }, { fact_key: 'uses_webhooks' }];
    const [webhooks] = facts;
    if (webhooks === undefined) throw new Error('a fact expected');
    const asText = [webhooks, fact({ key: 'team_size', label: 'Team size', type: 'text' })];
    expect(reduceFocus(focus, asText)).toEqual([{ fact_key: 'uses_webhooks' }]);
  });

  it('T16.31 pendingChanges names each profile, compare repository and highlighted report; null highlighted reports read as []', () => {
    const parts: ProjectParts = {
      profiles: [alpha, beta, gamma],
      compareRepos: ['rival/one', 'rival/two'],
      highlightedReports: null,
    };
    expect(
      pendingChanges(parts, {
        pending_profiles: [file('Alpha', { description: 'Changed.' }), file('Gamma'), file('Delta')],
        pending_compare_repos: ['Rival/One', 'rival/three'],
        pending_highlighted_reports: ['overlap'],
      }),
    ).toEqual([
      { kind: 'profile_added', name: 'Delta' },
      { kind: 'profile_changed', name: 'Alpha' },
      { kind: 'profile_reactivated', name: 'Gamma' },
      { kind: 'profile_archived', name: 'Beta' },
      { kind: 'compare_repo_added', name: 'rival/three' },
      { kind: 'compare_repo_removed', name: 'rival/two' },
      { kind: 'highlighted_report_added', key: 'overlap' },
    ]);
    const reports = { ...parts, highlightedReports: ['overlap', 'companies'] };
    expect(pendingChanges(reports, { pending_highlighted_reports: ['companies', 'overlap'] })).toEqual([
      { kind: 'highlighted_reports_reordered' },
    ]);
    expect(pendingChanges(reports, { pending_highlighted_reports: ['overlap'] })).toEqual([
      { kind: 'highlighted_report_removed', key: 'companies' },
    ]);
    expect(pendingChanges(parts, {})).toEqual([]);
  });

  it('T16.31 importIntoDraft: present parts replace, absent parts kept, pending parts only when they change something (own repository removed)', () => {
    const parts = {
      profiles: [alpha],
      compareRepos: ['rival/one'],
      highlightedReports: ['overlap'],
      repoFullName: 'me/mine',
      agentClient: 'claude' as const,
    };
    const base = { published, draft: null, ...parts };
    const same = importIntoDraft(
      {
        profiles: [file('Alpha', { id: 1 })],
        compare_repos: ['Rival/One', 'me/MINE'],
        highlighted_reports: ['overlap'],
      },
      base,
    );
    expect(sameDraftContent(same, published)).toBe(true);
    const changed = importIntoDraft({ instructions: 'New.', profiles: [], compare_repos: ['other/x'] }, base);
    expect(changed).toEqual({
      ...published,
      instructions: 'New.',
      pending_profiles: [],
      pending_compare_repos: ['other/x'],
    });
    expect(configDraftStoreSchema.safeParse(changed).success).toBe(true);
    const back = importIntoDraft({ compare_repos: ['rival/one'] }, { ...base, draft: changed });
    expect(back).toEqual({ ...published, instructions: 'New.', pending_profiles: [] });
  });

  it('T16.31 sub-agents: applied with a retired model brought to the default of the client of the project, not applied when agent_client differs', () => {
    const base = {
      published,
      draft: null,
      profiles: [],
      compareRepos: [],
      highlightedReports: null,
      repoFullName: 'me/mine',
      agentClient: 'codex' as const,
    };
    const subagents = { ...DEFAULT_SUBAGENTS, crawl: { model: 'haiku' }, parallel: 2 };
    expect(importIntoDraft({ subagents }, base).subagents).toEqual({
      ...subagents,
      crawl: { model: 'gpt-6.2-astra', effort: 'medium' },
      decision: { model: 'opus', effort: 'medium' },
    });
    expect(importIntoDraft({ subagents, agent_client: 'claude' }, base).subagents).toEqual(published.subagents);
  });
});

describe('T16.34 configExportSchema (#146)', () => {
  it('T16.34 a closed schema on the stored forms: more than 20 compare repositories pass, an unknown key is refused; the file name is gitaudience-<slug>.json', () => {
    const value = {
      ...published,
      agent_client: 'claude',
      profiles: [{ id: 1, name: 'Alpha', description: '', focus: [{ fact_key: 'uses_webhooks' }] }],
      compare_repos: Array.from({ length: 25 }, (_, k) => `org/repo-${k}`),
      highlighted_reports: ['overlap'],
    };
    expect(configExportSchema.safeParse(value).success).toBe(true);
    expect(configExportSchema.safeParse({ ...value, mcp_server_name: 'x' }).success).toBe(false);
    expect(configExportFilename('hookbox')).toBe('gitaudience-hookbox.json');
  });
});
