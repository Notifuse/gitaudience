import {
  type ConfigStateView,
  DEFAULT_SUBAGENTS,
  exampleImportData,
  type StoredConfig,
  startingInstructions,
  type TargetProfileView,
} from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.js';
import { addAlternative } from '../onboarding/draft.js';
import {
  citingProfiles,
  contentOf,
  draftChanges,
  editableOf,
  filesOutdated,
  focusLabels,
  hasPendingDraft,
  importPreview,
  instructionsScreen,
  missingOf,
  moveFact,
  pendingProfilesView,
  profileRefusalOf,
  publishRefusalOf,
  revisedNames,
  sameAs,
  summaryMissing,
  typeLocked,
  unpublishedChanges,
  unpublishedKeys,
  usedKeys,
} from './instructions.js';

const published = (): StoredConfig => {
  const example = exampleImportData('en');
  return {
    project: { summary: 'An emailing platform.' },
    alternatives: example.alternatives,
    facts: example.facts,
    instructions: startingInstructions(['customers'], 'en'),
    subagents: DEFAULT_SUBAGENTS,
  };
};

function profile(id: number, name: string, focus: TargetProfileView['focus'], archived = false): TargetProfileView {
  return {
    id,
    version: 1,
    name,
    description: '',
    focus,
    displayOrder: id,
    archivedAt: archived ? '2026-11-20T10:00:00.000Z' : null,
    publishedAt: '2026-11-20T10:00:00.000Z',
    publishedBy: { id: 1, email: 'owner@example.test' },
  };
}

function state(overrides: Partial<ConfigStateView> = {}): ConfigStateView {
  return {
    published: {
      version: 3,
      publishedAt: '2026-11-20T10:00:00.000Z',
      publishedBy: { id: 1, email: 'owner@example.test' },
      config: published(),
    },
    draft: null,
    draftRevision: 4,
    versions: [],
    publishedFacts: [{ key: 'roles', type: 'multi', scope: 'person' }],
    removedFacts: [{ key: 'hiring', label: 'Hiring now' }],
    removedOptions: [{ factKey: 'roles', key: 'consultant', label: 'Consultant' }],
    profiles: [],
    profilesRevision: 1,
    compareRepos: [],
    highlightedReports: null,
    ...overrides,
  };
}

describe('Consignes, the configuration edited (fiche 16)', () => {
  it('opens on the draft, or the published version without one, with no draft profiles; null before any publication', () => {
    const view = state();
    const edited = editableOf(view);
    expect(edited?.facts.map((fact) => fact.key)).toEqual(published().facts.map((fact) => fact.key));
    expect(edited?.draft_profiles).toEqual([]);
    const draft = { ...published(), project: { summary: 'Changed' } };
    expect(editableOf(state({ draft }))?.project.summary).toBe('Changed');
    expect(editableOf(state({ published: null }))).toBeNull();
  });

  it('T16.15 a space added at the end of a label is no change: nothing is counted and the content sent has the label trimmed', () => {
    const edited = editableOf(state());
    if (edited === null) throw new Error('an edited configuration');
    const spaced = {
      ...edited,
      facts: edited.facts.map((fact, i) => (i === 0 ? { ...fact, label: `${fact.label} ` } : fact)),
    };
    expect(draftChanges(published(), spaced)).toEqual([]);
    expect(sameAs(spaced, published())).toBe(true);
    expect(contentOf(spaced).facts[0]?.label).toBe(published().facts[0]?.label);
    expect('draft_profiles' in contentOf(spaced)).toBe(false);
  });

  it('E-INS-2 a fact moved down gives facts_reordered; the summary missing blocks the publication', () => {
    const edited = editableOf(state());
    if (edited === null) throw new Error('an edited configuration');
    const moved = moveFact(edited, 0, 1);
    expect(moved.facts[1]?.key).toBe(edited.facts[0]?.key);
    expect(draftChanges(published(), moved)).toEqual([{ kind: 'facts_reordered' }]);
    expect(moveFact(edited, 0, -1)).toBe(edited);
    expect(summaryMissing({ ...edited, project: { summary: '  ' } })).toBe(true);
    expect(summaryMissing(edited)).toBe(false);
  });

  it('the files follow the published version: a model or an effort changed says so, the parallelism does not', () => {
    const edited = editableOf(state());
    if (edited === null) throw new Error('an edited configuration');
    expect(filesOutdated(published(), edited)).toBe(false);
    expect(filesOutdated(published(), { ...edited, subagents: { ...edited.subagents, parallel: 9 } })).toBe(false);
    expect(
      filesOutdated(published(), {
        ...edited,
        subagents: { ...edited.subagents, decision: { model: 'opus', effort: 'high' } },
      }),
    ).toBe(true);
  });

  it('T16.29 a retired light model typed on the screen is no change: the files do not say they are behind, and a stored draft equal to the published version once read is no pending draft (#142, R6)', () => {
    const edited = editableOf(state());
    if (edited === null) throw new Error('an edited configuration');
    const typed = { ...edited, subagents: { ...edited.subagents, crawl: { model: 'haiku', effort: 'low' } } };
    expect(filesOutdated(published(), typed)).toBe(false);
    expect(filesOutdated(published(), typed, 'claude')).toBe(false);
    // For a Codex project, the light model becomes the Codex default: the files are behind the published Claude models.
    expect(filesOutdated(published(), typed, 'codex')).toBe(true);
    const base = state();
    expect(hasPendingDraft({ ...base, draft: null })).toBe(false);
    expect(hasPendingDraft({ ...base, draft: { ...published(), draft_profiles: [] } })).toBe(false);
    expect(hasPendingDraft({ ...base, draft: { ...published(), instructions: 'Other.' } })).toBe(true);
    expect(hasPendingDraft({ ...base, published: null, draft: published() })).toBe(true);
  });

  it('a new fact is « non publié »; the published keys, removed ones included, are used; a published fact keeps its type', () => {
    const edited = editableOf(state());
    if (edited === null) throw new Error('an edited configuration');
    const added = {
      ...edited,
      facts: [
        ...edited.facts,
        { key: 'talks', label: 'Talks', description: '', type: 'bool' as const, scope: 'person' as const },
      ],
    };
    expect(unpublishedKeys(published(), added)).toEqual(['talks']);
    expect(usedKeys(state())).toEqual(['roles', 'hiring']);
    expect(typeLocked(state(), 'roles')).toBe(true);
    expect(typeLocked(state(), 'talks')).toBe(false);
    expect(typeLocked(state(), null)).toBe(false);
  });

  it('names the references of a profile, removed ones by their last published label; lists the active profiles citing a fact', () => {
    const labels = focusLabels(
      [
        { fact_key: 'roles', option_key: 'founder' },
        { fact_key: 'roles', option_key: 'consultant' },
        { fact_key: 'hiring' },
        { fact_key: 'decision_maker' },
      ],
      state(),
    );
    expect(labels.map((label) => [label.fact, label.option, label.removed])).toEqual([
      ['Roles', 'Founder', false],
      ['Roles', 'Consultant', true],
      ['Hiring now', null, true],
      ['Decision maker', null, false],
    ]);
    const profiles = [
      profile(1, 'Founders', [{ fact_key: 'roles', option_key: 'founder' }]),
      profile(2, 'Agencies', [{ fact_key: 'competitor_tool' }]),
      profile(3, 'Old', [{ fact_key: 'roles' }], true),
    ];
    expect(citingProfiles(profiles, 'roles')).toEqual(['Founders']);
  });

  it('reads the refusals: a name taken, a focus outdated, the references missing, the profiles of profile_without_facts', () => {
    expect(profileRefusalOf(new ApiError(400, 'validation', 'profile_name_taken'))).toEqual({ kind: 'name_taken' });
    expect(profileRefusalOf(new ApiError(400, 'validation', 'focus'))).toEqual({ kind: 'focus' });
    expect(profileRefusalOf(new ApiError(500, 'unexpected')).kind).toBe('other');
    expect(
      missingOf(
        new ApiError(409, 'profile_focus_outdated', null, {
          missing: [{ fact_key: 'roles', option_key: 'consultant' }, { fact_key: 'hiring' }, 'x'],
        }),
      ),
    ).toEqual([{ fact_key: 'roles', option_key: 'consultant' }, { fact_key: 'hiring' }]);
    expect(missingOf(new ApiError(400, 'validation'))).toEqual([]);
    expect(
      publishRefusalOf(new ApiError(409, 'profile_without_facts', null, { profiles: [{ id: 2, name: 'Agencies' }] })),
    ).toEqual({ kind: 'profiles', names: ['Agencies'] });
    expect(publishRefusalOf(new ApiError(409, 'draft_outdated'))).toEqual({ kind: 'outdated' });
    expect(publishRefusalOf(new ApiError(409, 'no_draft')).kind).toBe('banner');
    expect(revisedNames([{ id: 2 }, { id: 9 }], [profile(2, 'Agencies', [])])).toEqual(['Agencies']);
  });

  it('T16.12 (#87, #151) an alternative: spaces trim the value; a duplicate (case and spaces ignored) or multi-line text is refused', () => {
    const alternatives = ['Mailchimp', 'Listmonk'];
    expect(addAlternative(alternatives, '   ')).toEqual({ kind: 'empty' });
    expect(addAlternative(alternatives, 'two\nlines')).toEqual({ kind: 'refused', reason: 'invalid' });
    expect(addAlternative(alternatives, 'mailchimp')).toEqual({ kind: 'refused', reason: 'duplicate' });
    expect(addAlternative(alternatives, '  LISTMONK ')).toEqual({ kind: 'refused', reason: 'duplicate' });
    expect(addAlternative(alternatives, ' Brevo ')).toEqual({
      kind: 'added',
      alternatives: ['Mailchimp', 'Listmonk', 'Brevo'],
    });
  });
});

describe('a read that fails in the background keeps the editor (revue du lot 4, point 4)', () => {
  it('the editor stays once its reads arrived after the opening, even if a later read fails; the failure alone before', () => {
    expect(instructionsScreen({ fresh: true, failure: true })).toBe('editor');
    expect(instructionsScreen({ fresh: true, failure: false })).toBe('editor');
    expect(instructionsScreen({ fresh: false, failure: true })).toBe('failure');
    expect(instructionsScreen({ fresh: false, failure: false })).toBe('loading');
  });
});

describe('T16.15 T16.31 the draft bar and the preview of an import with pending parts (#146)', () => {
  const founders = profile(1, 'Founders', [{ fact_key: 'roles', option_key: 'founder' }]);
  const agencies = profile(2, 'Agencies', [{ fact_key: 'decision_maker' }]);
  const base = () =>
    state({ profiles: [founders, agencies], compareRepos: ['rival/one'], highlightedReports: ['overlap'] });
  const file = (item: TargetProfileView, overrides: Record<string, unknown> = {}) => ({
    id: item.id,
    name: item.name,
    description: item.description,
    focus: item.focus,
    ...overrides,
  });

  it('T16.15 a draft that only carries a changed profile shows 1 unpublished change, no new version, and keeps the draft pending', () => {
    const view = state({
      ...base(),
      draft: { ...published(), pending_profiles: [file(founders, { description: 'Changed.' }), file(agencies)] },
    });
    const edited = editableOf(view);
    if (edited === null) throw new Error('an edited configuration');
    expect(unpublishedChanges(view, published(), edited)).toEqual([{ kind: 'profile_changed', name: 'Founders' }]);
    expect(draftChanges(published(), edited)).toEqual([]);
    expect(hasPendingDraft(view)).toBe(true);
    expect(pendingProfilesView(view)?.entries.map((entry) => entry.status)).toEqual(['changed', 'unchanged']);
    expect(citingProfiles(view.profiles, 'decision_maker', view.draft?.pending_profiles)).toEqual(['Agencies']);
  });

  it('T16.31 the preview names what is added and removed, part by part, and says when a file changes nothing', () => {
    const view = base();
    const edited = editableOf(view);
    if (edited === null) throw new Error('an edited configuration');
    const input = {
      state: view,
      published: published(),
      edited,
      repoFullName: 'me/mine',
      agentClient: 'claude' as const,
    };
    const preview = importPreview(
      { profiles: [file(founders)], compare_repos: ['rival/two', 'me/mine'], highlighted_reports: [] },
      input,
    );
    expect([...preview.given].sort()).toEqual(['compare_repos', 'highlighted_reports', 'profiles']);
    expect(preview.changes).toEqual([
      { kind: 'profile_archived', name: 'Agencies' },
      { kind: 'compare_repo_added', name: 'rival/two' },
      { kind: 'compare_repo_removed', name: 'rival/one' },
      { kind: 'highlighted_report_removed', key: 'overlap' },
    ]);
    expect(preview.nothing).toBe(false);
    const same = importPreview(
      { profiles: [file(founders), file(agencies)], compare_repos: ['rival/one'], highlighted_reports: ['overlap'] },
      input,
    );
    expect([same.changes, same.nothing]).toEqual([[], true]);
    const other = importPreview({ subagents: { ...DEFAULT_SUBAGENTS, parallel: 2 }, agent_client: 'codex' }, input);
    expect([other.otherClient, other.nothing]).toEqual(['codex', true]);
  });
});
