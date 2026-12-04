import {
  type AgentClient,
  type ConfigChange,
  type ConfigStateView,
  type CurrentProfile,
  configChanges,
  configSchema,
  type FocusRef,
  hasPendingParts,
  IMPORT_PARTS,
  type ImportData,
  type ImportedStore,
  type ImportPart,
  importIntoDraft,
  type PendingParts,
  type PlanEntry,
  type ProjectParts,
  pendingChanges,
  planProfiles,
  type StoredConfig,
  sameConfigContent,
  sameDraftContent,
  type TargetProfileView,
} from '@gitaudience/shared';
import { ApiError } from '../api/client.js';
import type { Draft } from '../onboarding/draft.js';
import { subagentFilesChanged } from './reinstall.js';

/**
 * Consignes (fiche 16, maquettes `V2-Instructions*`): pure functions of the
 * screen. The configuration edited is a `Draft` of the onboarding with no
 * `draft_profiles` (the published profiles are written apart, #107).
 */

/** A configuration as the screen edits it. */
export function editableConfig(config: StoredConfig): Draft {
  return {
    project: { summary: config.project.summary },
    alternatives: [...config.alternatives],
    facts: config.facts.map((fact) => ({
      ...fact,
      ...(fact.options === undefined ? {} : { options: fact.options.map((option) => ({ ...option })) }),
    })),
    instructions: config.instructions,
    subagents: {
      crawl: { ...config.subagents.crawl },
      decision: { ...config.subagents.decision },
      parallel: config.subagents.parallel,
      web_search: false,
    },
    draft_profiles: [],
  };
}

/** What the screen opens on: the draft, or the published version without one; null before the first publication. */
export function editableOf(state: ConfigStateView): Draft | null {
  const source = state.draft ?? state.published?.config;
  return source === undefined ? null : editableConfig(source);
}

/**
 * The configuration as `configSchema` reads it when it is valid (edge spaces
 * of the labels trimmed, fiche 16 #87), without `draft_profiles`: what is
 * compared, summed up and sent. Invalid, it is kept as typed.
 */
export function contentOf(edited: Draft): Omit<Draft, 'draft_profiles'> {
  const { draft_profiles: _profiles, ...config } = edited;
  const parsed = configSchema.safeParse(config);
  return parsed.success ? parsed.data : config;
}

/** The state of the project the pending parts of an import are compared with (#146). */
export function projectPartsOf(
  state: Pick<ConfigStateView, 'profiles' | 'compareRepos' | 'highlightedReports'>,
): ProjectParts {
  return {
    profiles: state.profiles.map(
      (profile): CurrentProfile => ({
        id: profile.id,
        name: profile.name,
        description: profile.description,
        focus: profile.focus,
        archived: profile.archivedAt !== null,
      }),
    ),
    compareRepos: state.compareRepos,
    highlightedReports: state.highlightedReports,
  };
}

/** The pending parts of the stored draft (#146), never edited on the screen. */
export function pendingOf(state: Pick<ConfigStateView, 'draft'>): PendingParts {
  const draft = state.draft;
  if (draft === null) return {};
  const pending: PendingParts = {};
  if (draft.pending_profiles !== undefined) pending.pending_profiles = draft.pending_profiles;
  if (draft.pending_compare_repos !== undefined) pending.pending_compare_repos = draft.pending_compare_repos;
  if (draft.pending_highlighted_reports !== undefined) {
    pending.pending_highlighted_reports = draft.pending_highlighted_reports;
  }
  return pending;
}

/**
 * The changes of the draft (« N unpublished changes », fiche 16, #146): those
 * of the configuration on the screen against the published version, then
 * those of the pending parts of an import (profiles, compare repositories,
 * highlighted reports), each named.
 */
export function unpublishedChanges(
  state: Pick<ConfigStateView, 'draft' | 'profiles' | 'compareRepos' | 'highlightedReports'>,
  published: StoredConfig,
  edited: Draft,
): ConfigChange[] {
  return [...draftChanges(published, edited), ...pendingChanges(projectPartsOf(state), pendingOf(state))];
}

/** The changes of the configuration on the screen against the published version (« Brouillon en cours »). */
export function draftChanges(published: StoredConfig, edited: Draft): ConfigChange[] {
  return configChanges(published, contentOf(edited));
}

/** What becomes of each pending profile, and the active profiles the publication removes (#146). */
export interface PendingProfilesView {
  entries: { profile: NonNullable<PendingParts['pending_profiles']>[number]; status: PlanEntry['status'] }[];
  removed: TargetProfileView[];
}

export function pendingProfilesView(state: ConfigStateView): PendingProfilesView | null {
  const pending = pendingOf(state).pending_profiles;
  if (pending === undefined) return null;
  const plan = planProfiles(pending, projectPartsOf(state).profiles);
  const removed = new Set(plan.archive.map((profile) => profile.id));
  return {
    entries: plan.entries.flatMap((entry) => {
      const profile = pending[entry.index];
      return profile === undefined ? [] : [{ profile, status: entry.status }];
    }),
    removed: state.profiles.filter((profile) => removed.has(profile.id)),
  };
}

/** The draft as stored after the screen's edits (the base an import starts from). */
function currentStore(
  state: ConfigStateView,
  published: StoredConfig,
  edited: Draft,
): (StoredConfig & PendingParts) | null {
  const pending = pendingOf(state);
  const content = contentOf(edited);
  if (sameConfigContent(published, content) && !hasPendingParts(pending)) return null;
  return { ...content, ...pending };
}

/** The preview of an import in Consignes (fiche 16, #146): what the draft bar will show after it, part by part. */
export interface ImportPreview {
  /** The parts the JSON gives. */
  given: ReadonlySet<ImportPart>;
  /** The changes of the draft that results from the import, as the bar will show them. */
  changes: ConfigChange[];
  /** The draft that results from the import. */
  result: ImportedStore;
  /** The JSON changes nothing: « Import » is not offered. */
  nothing: boolean;
  /** The sub-agents of the JSON were written for another client: not imported. */
  otherClient: AgentClient | null;
}

export function importPreview(
  data: ImportData,
  input: {
    state: ConfigStateView;
    published: StoredConfig;
    edited: Draft;
    repoFullName: string;
    agentClient: AgentClient;
  },
): ImportPreview {
  const { state, published, edited } = input;
  const draft = currentStore(state, published, edited);
  const parts = projectPartsOf(state);
  const result = importIntoDraft(data, {
    ...parts,
    published,
    draft,
    repoFullName: input.repoFullName,
    agentClient: input.agentClient,
  });
  const changes = [
    ...configChanges(published, result),
    ...pendingChanges(parts, {
      pending_profiles: result.pending_profiles,
      pending_compare_repos: result.pending_compare_repos,
      pending_highlighted_reports: result.pending_highlighted_reports,
    }),
  ];
  const otherClient =
    data.subagents !== undefined && data.agent_client !== undefined && data.agent_client !== input.agentClient
      ? data.agent_client
      : null;
  return {
    given: new Set(IMPORT_PARTS.filter((part) => data[part] !== undefined)),
    changes,
    result,
    nothing: sameDraftContent(result, draft ?? published),
    otherClient,
  };
}

/** The screen says the same as `other` (a change the schema erases is no change). */
export function sameAs(edited: Draft, other: StoredConfig): boolean {
  return sameConfigContent(contentOf(edited), other);
}

/** « Décrivez votre produit » empty (E-INS-1): « Publier » disabled. */
export function summaryMissing(edited: Draft): boolean {
  return edited.project.summary.trim() === '';
}

/**
 * The model or the effort of a sub-agent on the screen differs from the
 * published version (fiche 16): « Brouillon modifié : ces réglages ne sont pas encore dans les fichiers… »;
 * `parallel` is not written in the files.
 */
export function filesOutdated(published: StoredConfig, edited: Draft, agentClient?: AgentClient): boolean {
  // A retired light model typed is saved as the default of its role (#142): compared as it will be saved.
  return subagentFilesChanged(published.subagents, edited.subagents, agentClient);
}

/**
 * A draft is pending when it says something else than the published version
 * once both are read (#142, R6: a draft stored with a retired light model can
 * read back equal to the published version); before the first publication,
 * any draft is pending.
 */
export function hasPendingDraft(state: Pick<ConfigStateView, 'draft' | 'published'>): boolean {
  if (state.draft === null) return false;
  if (state.published === null) return true;
  // The pending parts of an import keep a draft open (#146).
  if (hasPendingParts(state.draft)) return true;
  const { draft_profiles: _profiles, ...draft } = state.draft;
  return !sameConfigContent(state.published.config, draft);
}

/** A fact moved in the list (drag and drop, or the arrows): its new place. */
export function moveFact(edited: Draft, from: number, to: number): Draft {
  if (from === to || to < 0 || to >= edited.facts.length || from < 0 || from >= edited.facts.length) return edited;
  const facts = [...edited.facts];
  const [moved] = facts.splice(from, 1);
  if (moved !== undefined) facts.splice(to, 0, moved);
  return { ...edited, facts };
}

/** The facts of the screen absent from the published version (« non publié »). */
export function unpublishedKeys(published: StoredConfig, edited: Draft): string[] {
  const keys = new Set(published.facts.map((fact) => fact.key));
  return edited.facts.filter((fact) => !keys.has(fact.key)).map((fact) => fact.key);
}

/** The keys a new fact never takes: every published version, removed facts included (T16.17). */
export function usedKeys(state: ConfigStateView): string[] {
  return [...state.publishedFacts.map((fact) => fact.key), ...state.removedFacts.map((fact) => fact.key)];
}

/** A published fact keeps its type and its scope (#106): « Type de réponse » and « Porte sur » locked. */
export function typeLocked(state: ConfigStateView, key: string | null): boolean {
  return key !== null && state.publishedFacts.some((fact) => fact.key === key);
}

/** The active profiles, then the archived ones (`GET /api/config` gives them in this order already). */
export function splitProfiles(profiles: readonly TargetProfileView[]): {
  active: TargetProfileView[];
  archived: TargetProfileView[];
} {
  return {
    active: profiles.filter((profile) => profile.archivedAt === null),
    archived: profiles.filter((profile) => profile.archivedAt !== null),
  };
}

/**
 * The names of the profiles that cite a fact (« Retirer ce fait », fiche 16):
 * the active ones, or, while an import waits for the publication, its pending
 * profiles (#146).
 */
export function citingProfiles(
  profiles: readonly TargetProfileView[],
  factKey: string,
  pending?: PendingParts['pending_profiles'],
): string[] {
  const source = pending ?? splitProfiles(profiles).active;
  return source
    .filter((profile) => profile.focus.some((ref) => ref.fact_key === factKey))
    .map((profile) => profile.name);
}

/** A reference of a focus as a card or the window names it. */
export interface FocusLabel {
  ref: FocusRef;
  fact: string;
  option: string | null;
  /** Absent from the published version (« (retiré) », E-INS-5). */
  removed: boolean;
}

/**
 * The labels of a focus: those of the published version, or, for a fact or
 * an option removed since, their last published label (`removedFacts`,
 * `removedOptions`, fiche 16), marked removed; the key when nothing names it.
 */
export function focusLabels(
  focus: readonly FocusRef[],
  state: Pick<ConfigStateView, 'published' | 'removedFacts' | 'removedOptions'>,
): FocusLabel[] {
  const facts = state.published?.config.facts ?? [];
  return focus.map((ref) => {
    const fact = facts.find((item) => item.key === ref.fact_key);
    const factLabel =
      fact?.label ?? state.removedFacts.find((item) => item.key === ref.fact_key)?.label ?? ref.fact_key;
    if (ref.option_key === undefined) return { ref, fact: factLabel, option: null, removed: fact === undefined };
    const option = fact?.options?.find((item) => item.key === ref.option_key);
    const optionLabel =
      option?.label ??
      state.removedOptions.find((item) => item.factKey === ref.fact_key && item.key === ref.option_key)?.label ??
      ref.option_key;
    return { ref, fact: factLabel, option: optionLabel, removed: option === undefined };
  });
}

/** What a refusal of a route of the profiles shows in the window (E-INS-4). */
export type ProfileRefusal = { kind: 'name_taken' } | { kind: 'focus' } | { kind: 'other'; error: unknown };

export function profileRefusalOf(error: unknown): ProfileRefusal {
  if (error instanceof ApiError && error.code === 'validation') {
    if (error.check === 'profile_name_taken') return { kind: 'name_taken' };
    if (error.check === 'focus' || error.check === 'no_published_config') return { kind: 'focus' };
  }
  return { kind: 'other', error };
}

/** The references of `profile_focus_outdated` (`details.missing`, fiche 16). */
export function missingOf(error: unknown): FocusRef[] {
  if (!(error instanceof ApiError) || error.code !== 'profile_focus_outdated') return [];
  const details = error.details;
  if (typeof details !== 'object' || details === null || !('missing' in details) || !Array.isArray(details.missing)) {
    return [];
  }
  return details.missing.flatMap((item: unknown) =>
    typeof item === 'object' && item !== null && 'fact_key' in item && typeof item.fact_key === 'string'
      ? [
          {
            fact_key: item.fact_key,
            ...('option_key' in item && typeof item.option_key === 'string' ? { option_key: item.option_key } : {}),
          },
        ]
      : [],
  );
}

/** What a refused publication shows under the header (fiche 16). */
export type PublishRefusal =
  | { kind: 'profiles'; names: string[] }
  | { kind: 'outdated' }
  | { kind: 'banner'; error: unknown };

export function publishRefusalOf(error: unknown): PublishRefusal {
  if (error instanceof ApiError && error.code === 'draft_outdated') return { kind: 'outdated' };
  if (error instanceof ApiError && error.code === 'profile_without_facts') {
    const details = error.details;
    const names =
      typeof details === 'object' && details !== null && 'profiles' in details && Array.isArray(details.profiles)
        ? details.profiles.flatMap((item: unknown) =>
            typeof item === 'object' && item !== null && 'name' in item && typeof item.name === 'string'
              ? [item.name]
              : [],
          )
        : [];
    return { kind: 'profiles', names };
  }
  return { kind: 'banner', error };
}

/** « Profils visés mis à jour : … » (E-INS-9): the names of the profiles reduced, read in the profiles. */
export function revisedNames(
  revised: readonly { id: number }[],
  profiles: readonly Pick<TargetProfileView, 'id' | 'name'>[],
): string[] {
  return revised.flatMap(({ id }) => {
    const name = profiles.find((profile) => profile.id === id)?.name;
    return name === undefined ? [] : [name];
  });
}

/**
 * What Consignes shows (revue du lot 4, point 4): the editor as soon as its
 * reads arrived after the opening (`fresh`), and it stays, a later read that
 * fails shown beside it (the input is never lost); before, the failure with
 * « Réessayer », or the loading.
 */
export function instructionsScreen(input: { fresh: boolean; failure: boolean }): 'editor' | 'failure' | 'loading' {
  if (input.fresh) return 'editor';
  return input.failure ? 'failure' : 'loading';
}
