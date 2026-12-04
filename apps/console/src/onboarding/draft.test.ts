import {
  configDraftSchema,
  DEFAULT_SUBAGENTS,
  defaultSubagentsFor,
  exampleImportData,
  type Fact,
  startingInstructions,
} from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { clientAgentFiles } from '../config/agentFiles.js';
import {
  addAlternative,
  alternativeFacts,
  applyFactEdit,
  type Draft,
  draftOf,
  duplicateProfileName,
  orphanProfiles,
  publishable,
  publishBlock,
  removeFact,
  step6SubagentsConfig,
  toggleFocus,
} from './draft.js';

function sampleDraft(): Draft {
  const example = exampleImportData('en');
  return {
    project: { ...example.project },
    alternatives: [],
    facts: [
      ...example.facts,
      {
        key: 'expressed_need',
        label: 'Expressed need',
        description: 'Public posts expressing a need for an alternative.',
        type: 'bool',
        scope: 'person',
      },
    ],
    instructions: startingInstructions(['customers'], 'en'),
    subagents: DEFAULT_SUBAGENTS,
    draft_profiles: example.profiles.map((profile) => ({
      ...profile,
      focus: profile.focus.map((ref) => ({ ...ref })),
    })),
  };
}

function fact(draft: Draft, key: string): Fact {
  const found = draft.facts.find((item) => item.key === key);
  if (found === undefined) throw new Error(`no fact ${key}`);
  return found;
}

describe('the draft of the onboarding (v17, fiches 16 & 21)', () => {
  it('reads a stored draft, normalizing missing draft_profiles to an empty list', () => {
    const { draft_profiles: _profiles, ...stored } = sampleDraft();
    expect(draftOf(stored)?.draft_profiles).toEqual([]);
    expect(draftOf(null)).toBeNull();
  });

  it('T16.17 removing a fact removes all its references from draft profiles without dropping the profile', () => {
    const draft = sampleDraft();
    const removed = removeFact(draft, 'roles');
    expect(removed.facts.some((item) => item.key === 'roles')).toBe(false);
    expect(removed.draft_profiles).toHaveLength(draft.draft_profiles.length);
    for (const profile of removed.draft_profiles) {
      expect(profile.focus.some((ref) => ref.fact_key === 'roles')).toBe(false);
    }
  });

  it('T16.17 ticking whole fact removes options; ticking option replaces whole fact; capped at 20', () => {
    const focus = [{ fact_key: 'roles', option_key: 'founder' }, { fact_key: 'decision_maker' }];
    expect(toggleFocus(focus, { fact_key: 'roles' })).toEqual([{ fact_key: 'decision_maker' }, { fact_key: 'roles' }]);
    expect(toggleFocus([{ fact_key: 'roles' }], { fact_key: 'roles', option_key: 'founder' })).toEqual([
      { fact_key: 'roles', option_key: 'founder' },
    ]);
    expect(toggleFocus([{ fact_key: 'roles' }], { fact_key: 'roles' })).toEqual([]);
    const full = Array.from({ length: 20 }, (_, index) => ({ fact_key: `f${index}` }));
    expect(toggleFocus(full, { fact_key: 'other' })).toBe(full);
  });

  it('T16.17 new fact avoids keys already used in published or removed facts', () => {
    const empty: Draft = { ...sampleDraft(), facts: [], draft_profiles: [] };
    const added = applyFactEdit(empty, null, { label: 'Hiring now', description: '', type: 'bool', scope: 'company' }, [
      'hiring_now',
    ]);
    expect(added.facts.map((item) => item.key)).toEqual(['hiring_now_2']);
  });

  it('T16.27 changing a choice to bool/text/list drops options, ordered, and option references cleanly', () => {
    const base = sampleDraft();
    const size = fact(base, 'company_size');
    const [first, second] = size.options ?? [];
    if (first === undefined || second === undefined) throw new Error('company_size has options');
    const draft: Draft = {
      ...base,
      draft_profiles: [
        { name: 'P1', description: '', focus: [{ fact_key: 'company_size' }] },
        {
          name: 'P2',
          description: '',
          focus: [
            { fact_key: 'company_size', option_key: first.key },
            { fact_key: 'company_size', option_key: second.key },
          ],
        },
        {
          name: 'P3',
          description: '',
          focus: [{ fact_key: 'company_size', option_key: first.key }, { fact_key: 'decision_maker' }],
        },
      ],
    };
    for (const type of ['bool', 'text', 'list'] as const) {
      const edited = applyFactEdit(draft, 'company_size', { ...size, type }, []);
      const changed = fact(edited, 'company_size');
      expect(changed.options).toBeUndefined();
      expect(changed.ordered).toBeUndefined();
      expect(edited.draft_profiles.map((profile) => profile.focus)).toEqual([
        [{ fact_key: 'company_size' }],
        [],
        [{ fact_key: 'decision_maker' }],
      ]);
      const checked = configDraftSchema.safeParse(edited);
      expect(checked.success, JSON.stringify(checked.error?.issues)).toBe(true);
    }
  });

  it('T21.21 / T21.24 orphan profiles and empty summary block publication', () => {
    const base = sampleDraft();
    const withOrphan: Draft = {
      ...base,
      draft_profiles: [{ name: 'Empty', description: '', focus: [] }],
    };
    expect(orphanProfiles(withOrphan)).toEqual([0]);
    expect(publishBlock(withOrphan)).toEqual({ kind: 'profiles', profiles: [{ index: 0, name: 'Empty' }] });
    expect(publishBlock({ ...base, project: { summary: '   ' } })).toEqual({ kind: 'summary' });
    expect(publishable(base)).toBe(true);
    expect(publishable({ ...base, project: { summary: '' } })).toBe(false);
  });

  it('E-ON4-2 detects duplicate profile names ignoring case and spaces', () => {
    const profiles = [
      { name: 'Founders', description: '', focus: [{ fact_key: 'roles' }] },
      { name: 'Decision makers', description: '', focus: [{ fact_key: 'decision_maker' }] },
    ];
    expect(duplicateProfileName(profiles, '  DECISION MAKERS ', 0)).toBe(true);
    expect(duplicateProfileName(profiles, 'Decision makers', 1)).toBe(false);
    expect(duplicateProfileName(profiles, 'Contributors', null)).toBe(false);
  });

  it('T21.7 warns when facts rely on alternatives and none are configured', () => {
    const draft = sampleDraft();
    expect(alternativeFacts(draft)).toEqual(['Competing tool used', 'Expressed need']);
    expect(alternativeFacts({ ...draft, alternatives: ['Brevo'] })).toEqual([]);
  });

  it('adds alternatives to the flat list and returns explicit refusal reasons (#151)', () => {
    expect(addAlternative([], '   ')).toEqual({ kind: 'empty' });
    expect(addAlternative([], 'two\nlines')).toEqual({ kind: 'refused', reason: 'invalid' });
    expect(addAlternative([], 'x'.repeat(81))).toEqual({ kind: 'refused', reason: 'invalid' });
    expect(addAlternative(['Mailchimp'], '  mailchimp ')).toEqual({
      kind: 'refused',
      reason: 'duplicate',
    });
    expect(addAlternative([], ' Listmonk ')).toEqual({
      kind: 'added',
      alternatives: ['Listmonk'],
    });
    const full = Array.from({ length: 40 }, (_, i) => `Alt ${i}`);
    expect(addAlternative(full, 'Extra')).toEqual({
      kind: 'refused',
      reason: 'limit',
    });
  });

  it('T21.2 step6SubagentsConfig uses server draft/published after publication so a Claude -> Codex -> Claude round-trip drops Codex models once config.draft is null', () => {
    const base = sampleDraft();
    const { draft_profiles: _profiles, ...publishedConfig } = {
      ...base,
      subagents: defaultSubagentsFor('claude'),
    };
    const codexDraft: Draft = {
      ...base,
      subagents: defaultSubagentsFor('codex'),
    };
    const published = {
      version: 1,
      publishedAt: '2026-11-28T10:00:00.000Z',
      publishedBy: { id: 1, email: 'owner@example.com' },
      config: publishedConfig,
    };

    // Before publication: local editable draft drives step 6 files.
    expect(step6SubagentsConfig(false, codexDraft, { draft: null, published: null })).toBe(codexDraft);

    // After publication, step 1: Claude -> Codex creates server draft with Codex defaults.
    const afterCodex = step6SubagentsConfig(true, null, { draft: codexDraft, published });
    expect(afterCodex?.subagents.crawl.model).toBe('gpt-6.2-astra');
    const codexFiles = clientAgentFiles('codex', afterCodex ?? { subagents: DEFAULT_SUBAGENTS }, {
      mcpServerName: 'gitaudience-app',
      projectSlug: 'app',
    });
    expect(codexFiles[0]?.content).toContain('gpt-6.2-astra');

    // After publication, step 2: Codex -> Claude removes server draft (`draft: null`); even if a stale local draft held Codex models, published Claude config wins.
    const afterClaude = step6SubagentsConfig(true, codexDraft, { draft: null, published });
    expect(afterClaude?.subagents.crawl.model).toBe('opus');
    expect(afterClaude?.subagents.decision.model).toBe('opus');
    const claudeFiles = clientAgentFiles('claude', afterClaude ?? { subagents: DEFAULT_SUBAGENTS }, {
      mcpServerName: 'gitaudience-app',
      projectSlug: 'app',
    });
    expect(claudeFiles[0]?.content).toContain('model: "opus"');
    expect(claudeFiles[0]?.content).not.toContain('gpt-6.2-astra');
    expect(claudeFiles[1]?.content).toContain('model: "opus"');
  });
});
