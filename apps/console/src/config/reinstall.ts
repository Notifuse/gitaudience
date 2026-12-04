import { type AgentClient, replaceRetiredModels } from '@gitaudience/shared';

/**
 * The sub-agent files follow the models and efforts of the published version
 * (fiche 16, fiche 22): a draft that changes them is not in the files yet, and
 * a publication that changes them makes the installed files stale until they
 * are reinstalled and the session restarted. The previous version is read with
 * `GET /api/projects/:slug/config/versions/:version`; « Done » is kept in the
 * browser, per project and per version, never in the database.
 */

interface SubagentSetting {
  model: string;
  effort?: string | undefined;
}

export interface SubagentFileSettings {
  crawl: SubagentSetting;
  decision: SubagentSetting;
}

const same = (a: SubagentSetting, b: SubagentSetting) =>
  a.model.trim() === b.model.trim() && (a.effort ?? '').trim() === (b.effort ?? '').trim();

/**
 * The model or the effort of a sub-agent differs between two settings, both read as the files are written: a
 * retired light model as the default of its role for `client` (#142); `parallel` is not written in the files.
 */
export function subagentFilesChanged(before: SubagentFileSettings, after: SubagentFileSettings, client?: AgentClient) {
  const a = replaceRetiredModels(before, client);
  const b = replaceRetiredModels(after, client);
  return !same(a.crawl, b.crawl) || !same(a.decision, b.decision);
}

/** « Cancel the changes »: the models and efforts of the published version back in the draft, the rest kept. */
export function revertSubagentFiles<T extends SubagentFileSettings>(edited: T, published: SubagentFileSettings): T {
  return { ...edited, crawl: { ...published.crawl }, decision: { ...published.decision } };
}

/**
 * Which banners the sub-agent form shows: `draft` when the screen (or the stored draft) changes a model or an
 * effort of the published version; `reinstall` when the published version changed one against the version before
 * it (`previous`, null while unread or for version 1), until « Done » for that version.
 */
export function subagentsNotices(input: {
  published: { version: number; subagents: SubagentFileSettings } | null;
  previous: SubagentFileSettings | null;
  edited: SubagentFileSettings | null;
  dismissed: boolean;
  client?: AgentClient;
}): { draft: boolean; reinstall: boolean } {
  const { published, previous, edited, dismissed, client } = input;
  if (published === null) return { draft: false, reinstall: false };
  return {
    draft: edited !== null && subagentFilesChanged(published.subagents, edited, client),
    reinstall: previous !== null && !dismissed && subagentFilesChanged(previous, published.subagents, client),
  };
}

const keyOf = (slug: string) => `gitaudience.subagentsReinstalled.${slug}`;

/** « Done » was clicked for this version of this project in this browser. */
export function reinstallDismissed(slug: string, version: number): boolean {
  try {
    return localStorage.getItem(keyOf(slug)) === String(version);
  } catch {
    return false;
  }
}

export function dismissReinstall(slug: string, version: number): void {
  try {
    localStorage.setItem(keyOf(slug), String(version));
  } catch {
    // A browser that refuses the storage: the banner comes back at the next visit.
  }
}
