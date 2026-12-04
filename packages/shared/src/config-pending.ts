import type { AgentClient } from './agent-clients.js';
import {
  type ConfigChange,
  type FocusRef,
  type ImportData,
  labelForm,
  type PendingParts,
  type StoredConfig,
  sameConfigContent,
} from './config.js';
import { applyImport, type ImportedDraft } from './config-import.js';

/**
 * The parts of an import applied at the publication (fiche 16, #146): the
 * target profiles, the compare repositories and the highlighted reports of
 * the file are kept in the draft (`pending_*`) only when they change
 * something, and the publication applies them. The same pure functions give
 * the plan of the publication (the api), the summary of the draft bar and the
 * preview of the import (the console).
 */

/** A target profile of the project as the plan reads it: its current version, active or archived. */
export interface CurrentProfile {
  id: number;
  name: string;
  description: string;
  focus: readonly FocusRef[];
  archived: boolean;
}

/** A profile of the file (the form of `pending_profiles`). */
export interface FileProfile {
  id?: number | undefined;
  name: string;
  description: string;
  focus: readonly FocusRef[];
}

/** What becomes of a profile of the file. */
export interface PlanEntry {
  /** Its index in the file. */
  index: number;
  status: 'unchanged' | 'changed' | 'reactivated' | 'created';
  /** The profile of the project it is matched with; null for a creation. */
  profile: CurrentProfile | null;
  /** Reactivated with another name, description or focus: a new version too. */
  changed: boolean;
}

export interface ProfilePlan {
  entries: PlanEntry[];
  /** The active profiles absent from the file: archived, as by « Retirer ». */
  archive: CurrentProfile[];
  /** The archived profiles cited by the file. */
  reactivate: { profile: CurrentProfile; index: number; changed: boolean }[];
  /** Whether the publication writes anything for the profiles. */
  changed: boolean;
}

function focusText(focus: readonly FocusRef[]): string {
  return JSON.stringify(focus.map((ref) => [ref.fact_key, ref.option_key ?? null]));
}

/** Same name, description and focus (the order of the focus counts, as for a version written on the screen). */
export function sameProfileContent(a: Omit<FileProfile, 'id'>, b: Omit<FileProfile, 'id'>): boolean {
  return a.name === b.name && a.description === b.description && focusText(a.focus) === focusText(b.focus);
}

/**
 * Matches the profiles of a file with those of the project (#146, R5): pass
 * 1, every profile of the file whose `id` is a profile of the project; pass 2,
 * the others by name (`labelForm`: case ignored, spaces reduced) among the
 * profiles not yet taken, the active ones first, then the archived ones by
 * descending id; pass 3, a creation. An `id` that is not a profile of the
 * project is never an error nor a clue: it is read by name. The active
 * profiles absent from the file are archived.
 */
export function planProfiles(file: readonly FileProfile[], current: readonly CurrentProfile[]): ProfilePlan {
  const byId = new Map(current.map((profile) => [profile.id, profile]));
  const taken = new Set<number>();
  const matched: (CurrentProfile | null)[] = file.map(() => null);
  file.forEach((item, index) => {
    const profile = item.id === undefined ? undefined : byId.get(item.id);
    if (profile === undefined || taken.has(profile.id)) return;
    taken.add(profile.id);
    matched[index] = profile;
  });
  const candidates = [
    ...current.filter((profile) => !profile.archived),
    ...current.filter((profile) => profile.archived).sort((a, b) => b.id - a.id),
  ];
  file.forEach((item, index) => {
    if (matched[index] !== null) return;
    const form = labelForm(item.name);
    const profile = candidates.find((candidate) => !taken.has(candidate.id) && labelForm(candidate.name) === form);
    if (profile === undefined) return;
    taken.add(profile.id);
    matched[index] = profile;
  });
  const entries: PlanEntry[] = file.map((item, index) => {
    const profile = matched[index] ?? null;
    if (profile === null) return { index, status: 'created', profile, changed: true };
    const changed = !sameProfileContent(item, profile);
    if (profile.archived) return { index, status: 'reactivated', profile, changed };
    return { index, status: changed ? 'changed' : 'unchanged', profile, changed };
  });
  const archive = current.filter((profile) => !profile.archived && !taken.has(profile.id));
  const reactivate = entries.flatMap((entry) =>
    entry.status === 'reactivated' && entry.profile !== null
      ? [{ profile: entry.profile, index: entry.index, changed: entry.changed }]
      : [],
  );
  return {
    entries,
    archive,
    reactivate,
    changed: archive.length > 0 || entries.some((entry) => entry.status !== 'unchanged'),
  };
}

/** The state of the project the pending parts are compared with. */
export interface ProjectParts {
  profiles: readonly CurrentProfile[];
  /** The `full_name` of the compare repositories, by id. */
  compareRepos: readonly string[];
  /** `projects.highlighted_reports` as stored; null reads as `[]`. */
  highlightedReports: readonly string[] | null;
}

function repoKey(name: string): string {
  return name.toLowerCase();
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

/** The compare repositories of the file absent from the project, and those of the project absent from the file. */
export function compareRepoChanges(
  current: readonly string[],
  file: readonly string[],
): { added: string[]; removed: string[] } {
  const before = new Set(current.map(repoKey));
  const after = new Set(file.map(repoKey));
  return {
    added: file.filter((name) => !before.has(repoKey(name))),
    removed: current.filter((name) => !after.has(repoKey(name))),
  };
}

/**
 * What the pending parts of a draft will change at the publication (#146,
 * Q3), each named: the profiles created, changed, reactivated, then archived;
 * the compare repositories added, then removed; the highlighted reports
 * added, then removed, or a new order only.
 */
export function pendingChanges(project: ProjectParts, pending: PendingParts): ConfigChange[] {
  const changes: ConfigChange[] = [];
  if (pending.pending_profiles !== undefined) {
    const plan = planProfiles(pending.pending_profiles, project.profiles);
    const named = (status: PlanEntry['status']) =>
      plan.entries.filter((entry) => entry.status === status).map((entry) => pending.pending_profiles?.[entry.index]);
    for (const item of named('created'))
      if (item !== undefined) changes.push({ kind: 'profile_added', name: item.name });
    for (const item of named('changed'))
      if (item !== undefined) changes.push({ kind: 'profile_changed', name: item.name });
    for (const item of named('reactivated')) {
      if (item !== undefined) changes.push({ kind: 'profile_reactivated', name: item.name });
    }
    for (const profile of plan.archive) changes.push({ kind: 'profile_archived', name: profile.name });
  }
  if (pending.pending_compare_repos !== undefined) {
    const { added, removed } = compareRepoChanges(project.compareRepos, pending.pending_compare_repos);
    for (const name of added) changes.push({ kind: 'compare_repo_added', name });
    for (const name of removed) changes.push({ kind: 'compare_repo_removed', name });
  }
  if (pending.pending_highlighted_reports !== undefined) {
    const before = project.highlightedReports ?? [];
    const after = pending.pending_highlighted_reports;
    const added = after.filter((key) => !before.includes(key));
    const removed = before.filter((key) => !after.includes(key));
    for (const key of added) changes.push({ kind: 'highlighted_report_added', key });
    for (const key of removed) changes.push({ kind: 'highlighted_report_removed', key });
    if (added.length === 0 && removed.length === 0 && !sameList(before, after)) {
      changes.push({ kind: 'highlighted_reports_reordered' });
    }
  }
  return changes;
}

/** A draft after an import in Consignes: the configuration and its pending parts. */
export type ImportedStore = ImportedDraft & PendingParts;

/** What an import in Consignes reads (#146): the published version, the draft, the project. */
export interface ImportBase extends ProjectParts {
  published: StoredConfig;
  /** The draft as stored, its pending parts included; null without one. */
  draft: (StoredConfig & PendingParts) | null;
  /** The repository of the project: never one of its compare repositories. */
  repoFullName: string;
  agentClient: AgentClient;
}

function pendingOf(draft: PendingParts | null): PendingParts {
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
 * The draft after an import in Consignes (fiche 16, #146): the parts of the
 * configuration by `applyImport` (present replace, absent kept from the
 * draft, else from the published version); `profiles`, `compare_repos` (the
 * repository of the project removed, case ignored) and `highlighted_reports`,
 * when given, become pending parts if they change something, and are removed
 * from the draft when they bring it back to the state of the project; absent,
 * the pending parts of the draft are kept. The caller checks the result with
 * the schema of the draft and the references of the profiles against its
 * facts.
 */
export function importIntoDraft(data: ImportData, base: ImportBase): ImportedStore {
  const config = applyImport(data, base.draft, {
    published: base.published,
    locale: 'en',
    agentClient: base.agentClient,
  });
  const pending = pendingOf(base.draft);
  if (data.profiles !== undefined) {
    if (planProfiles(data.profiles, base.profiles).changed) pending.pending_profiles = data.profiles;
    else delete pending.pending_profiles;
  }
  if (data.compare_repos !== undefined) {
    const own = repoKey(base.repoFullName);
    const repos = data.compare_repos.filter((name) => repoKey(name) !== own);
    const { added, removed } = compareRepoChanges(base.compareRepos, repos);
    if (added.length > 0 || removed.length > 0) pending.pending_compare_repos = repos;
    else delete pending.pending_compare_repos;
  }
  if (data.highlighted_reports !== undefined) {
    if (sameList(data.highlighted_reports, base.highlightedReports ?? [])) delete pending.pending_highlighted_reports;
    else pending.pending_highlighted_reports = data.highlighted_reports;
  }
  return { ...config, ...pending };
}

/** The configuration of a draft, without its profiles nor its pending parts. */
export function configPart(draft: StoredConfig): StoredConfig {
  return {
    project: draft.project,
    alternatives: draft.alternatives,
    facts: draft.facts,
    instructions: draft.instructions,
    subagents: draft.subagents,
  };
}

function hasPending(draft: PendingParts): boolean {
  return (
    draft.pending_profiles !== undefined ||
    draft.pending_compare_repos !== undefined ||
    draft.pending_highlighted_reports !== undefined
  );
}

/** Whether a draft has pending parts (#146): such a draft is kept even when its configuration equals the published one. */
export function hasPendingParts(draft: PendingParts | null): boolean {
  return draft !== null && hasPending(draft);
}

/**
 * Two drafts say the same thing (#146): the same configuration
 * (`sameConfigContent`) and the same pending parts. A published version reads
 * as a draft without pending parts. An import that would leave the draft as it
 * is changes nothing (« This file changes nothing »).
 */
export function sameDraftContent(a: StoredConfig & PendingParts, b: StoredConfig & PendingParts): boolean {
  if (!sameConfigContent(configPart(a), configPart(b))) return false;
  return canonical(pendingOf(a)) === canonical(pendingOf(b));
}

/** JSON with the keys of every object sorted: JSONB does not keep the order of the keys. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'object' && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}
