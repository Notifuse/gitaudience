import {
  type Alternatives,
  alternativesSchema,
  type ConfigDraft,
  type ConfigStateView,
  changeFactInDraft,
  configBounds,
  configDraftSchema,
  type DraftProfile,
  type Fact,
  type FactScope,
  type FactType,
  type FocusRef,
  factShapedByType,
  labelForm,
  newConfigKey,
  publicationConfigSchema,
  removeFactFromProfiles,
  SINGLE_LINE,
  type StoredConfig,
  type StoredConfigDraft,
} from '@gitaudience/shared';

/**
 * Pure draft manipulation helpers for onboarding steps 4..6 and Instructions
 * (fiches 16 & 21). In v17, templates (`configTemplates`) are removed: step 2
 * mandatory AI configuration creates the initial draft on the server.
 */
export type Draft = Omit<ConfigDraft, 'draft_profiles'> & { draft_profiles: DraftProfile[] };

/** Reads a stored draft from `GET /api/projects/:slug/config`, normalizing `draft_profiles` to an array. */
export function draftOf(stored: StoredConfigDraft | null): Draft | null {
  if (stored === null) return null;
  return {
    project: { summary: stored.project.summary },
    alternatives: [...stored.alternatives],
    facts: stored.facts.map((fact) => ({ ...fact })),
    instructions: stored.instructions,
    subagents: {
      crawl: { ...stored.subagents.crawl },
      decision: { ...stored.subagents.decision },
      parallel: stored.subagents.parallel,
      web_search: false,
    },
    draft_profiles: (stored.draft_profiles ?? []).map((profile) => ({
      name: profile.name,
      description: profile.description,
      focus: profile.focus.map((ref) => ({ ...ref })),
    })),
  };
}

/** Removes a fact and clears its references from all draft profiles in the same write. */
export function removeFact(draft: Draft, key: string): Draft {
  return {
    ...draft,
    facts: draft.facts.filter((fact) => fact.key !== key),
    draft_profiles: removeFactFromProfiles(draft.draft_profiles, key),
  };
}

export interface FactEdit {
  label: string;
  description: string;
  type: FactType;
  scope: FactScope;
  options?: Fact['options'];
  ordered?: boolean;
}

/** Applies a fact modal save: new fact gets a fresh key not in `usedKeys`; edited fact updates references cleanly. */
export function applyFactEdit(draft: Draft, key: string | null, edit: FactEdit, usedKeys: readonly string[]): Draft {
  if (key === null) {
    const newKey = newConfigKey(edit.label, [...usedKeys, ...draft.facts.map((fact) => fact.key)]);
    return { ...draft, facts: [...draft.facts, factShapedByType({ key: newKey, ...edit, label: edit.label.trim() })] };
  }
  return changeFactInDraft(draft, key, { ...edit, key, label: edit.label.trim() });
}

const sameRef = (a: FocusRef, b: FocusRef) => a.fact_key === b.fact_key && a.option_key === b.option_key;

/** Toggles a fact or option reference in a target profile focus (20 max; whole fact replaces options and vice versa). */
export function toggleFocus(focus: readonly FocusRef[], ref: FocusRef): FocusRef[] {
  if (focus.some((item) => sameRef(item, ref))) return focus.filter((item) => !sameRef(item, ref));
  if (focus.length >= configBounds.focusMax) return focus as FocusRef[];
  if (ref.option_key === undefined) return [...focus.filter((item) => item.fact_key !== ref.fact_key), ref];
  return [...focus.filter((item) => !(item.fact_key === ref.fact_key && item.option_key === undefined)), ref];
}

/** Indices of draft target profiles that cite zero facts. */
export function orphanProfiles(draft: Draft): number[] {
  return draft.draft_profiles.flatMap((profile, index) => (profile.focus.length === 0 ? [index] : []));
}

/** Checks duplicate target profile name within the draft, case and whitespace ignored. */
export function duplicateProfileName(profiles: readonly DraftProfile[], name: string, except: number | null): boolean {
  const form = labelForm(name);
  if (form === '') return false;
  return profiles.some((profile, index) => index !== except && labelForm(profile.name) === form);
}

const ALTERNATIVE_FACTS = ['expressed_need', 'competitor_tool'];

/** Labels of facts relying on alternatives when no alternative is configured yet (T21.7). */
export function alternativeFacts(draft: Draft): string[] {
  if (draft.alternatives.length > 0) return [];
  return draft.facts.filter((fact) => ALTERNATIVE_FACTS.includes(fact.key)).map((fact) => fact.label);
}

export type AlternativeRefusalReason = 'duplicate' | 'limit' | 'invalid';
export type AlternativeAdd =
  | { kind: 'empty' }
  | { kind: 'refused'; reason: AlternativeRefusalReason }
  | { kind: 'added'; alternatives: Alternatives };

/** Validates and adds a direct competitor to the flat alternatives list (#151), returning an explicit refusal reason. */
export function addAlternative(alternatives: Alternatives, input: string): AlternativeAdd {
  const text = input.trim();
  if (text === '') return { kind: 'empty' };
  if (!SINGLE_LINE.test(input) || !input.isWellFormed() || text.length > configBounds.alternativeMax) {
    return { kind: 'refused', reason: 'invalid' };
  }
  if (alternatives.some((item) => labelForm(item) === labelForm(text))) {
    return { kind: 'refused', reason: 'duplicate' };
  }
  if (alternatives.length >= configBounds.alternativesMax) {
    return { kind: 'refused', reason: 'limit' };
  }
  const parsed = alternativesSchema.safeParse([...alternatives, text]);
  return parsed.success ? { kind: 'added', alternatives: parsed.data } : { kind: 'refused', reason: 'invalid' };
}

export type PublishBlock = { kind: 'summary' } | { kind: 'profiles'; profiles: { index: number; name: string }[] };

export function publishBlock(draft: Draft): PublishBlock | null {
  if (draft.project.summary.trim() === '') return { kind: 'summary' };
  const orphans = orphanProfiles(draft);
  if (orphans.length > 0) {
    return {
      kind: 'profiles',
      profiles: orphans.map((index) => ({ index, name: draft.draft_profiles[index]?.name ?? '' })),
    };
  }
  return null;
}

export function publishable(draft: Draft): boolean {
  if (publishBlock(draft) !== null) return false;
  if (!configDraftSchema.safeParse(draft).success) return false;
  const { draft_profiles: _profiles, ...config } = draft;
  return publicationConfigSchema.safeParse(config).success;
}

/**
 * Sub-agent configuration source for step 6 (« Agent MCP »):
 * - Before publication, the local editable draft drives generated agent files.
 * - After publication, onboarding does not edit the draft locally, so the latest
 *   server state (`config.draft` if a client switch created one, otherwise
 *   `config.published.config`) is the single source of truth — ensuring a
 *   Claude → Codex → Claude round-trip (where the server drops the identical
 *   draft) never retains stale Codex models.
 */
export function step6SubagentsConfig(
  isPublished: boolean,
  localDraft: Draft | null,
  config: Pick<ConfigStateView, 'draft' | 'published'>,
): Pick<StoredConfig, 'subagents'> | null {
  if (!isPublished) return localDraft;
  return config.draft ?? config.published?.config ?? null;
}
