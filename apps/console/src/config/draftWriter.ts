import { type ConfigDraft, type StoredConfig, sameConfigContent } from '@gitaudience/shared';
import type { Draft } from '../onboarding/draft.js';
import { DraftSync } from '../onboarding/draftSync.js';
import { contentOf } from './instructions.js';

/** The calls of the draft of Consignes (`api`, or a fake in tests). */
export interface DraftWriterApi {
  /** Always without the revision (`null`): in Consignes the last writer wins (fiche 16). */
  saveDraft(draft: ConfigDraft, draftRevision: number | null): Promise<{ draftRevision: number }>;
  importDraft(data: unknown, draftRevision: number): Promise<{ draftRevision: number }>;
  /** The body of `PUT /api/projects/:slug/config/draft`, sent by a request that outlives the page (`keepalive`). */
  saveDraftOnLeave(body: string): Promise<{ draftRevision: number } | null>;
}

/**
 * The largest body sent at the closing of the tab: a `keepalive` request
 * carries 64 KiB at most (Fetch); above, the page only asks to stay.
 */
export const LEAVE_BODY_MAX_BYTES = 60_000;

/**
 * The draft of Consignes follows the screen (fiche 16): the queue of the
 * onboarding (`DraftSync`: one call at a time, the pending edit written
 * about 600 ms after the last change, the import and the publication alone
 * in the queue), writing the configuration as `configSchema` reads it
 * (`contentOf`, edge spaces trimmed, without `draft_profiles`). A content
 * equal to the last one the server confirmed is not written again: a change
 * the schema erases, or a value set back, opens no draft (#87, T16.12).
 * Closing the tab sends the edit not confirmed by `keepalive` when it fits
 * (revue du lot 4, point 2).
 */
export function draftWriter(options: {
  api: DraftWriterApi;
  /** `draftRevision` of `GET /api/config`. */
  revision: number;
  /** What the server holds: the draft read, or the published version without one. */
  confirmed: StoredConfig;
  delayMs: number;
  onError: (error: unknown) => void;
  /** A call refused by `draft_outdated`: the queue stops (the form locks). */
  onStopped?: () => void;
}): DraftSync {
  let confirmed = options.confirmed;
  let inFlight = 0;
  return new DraftSync({
    revision: options.revision,
    delayMs: options.delayMs,
    onError: options.onError,
    ...(options.onStopped === undefined ? {} : { onStopped: options.onStopped }),
    api: {
      saveDraft: async (draft: Draft, draftRevision: number) => {
        const content = contentOf(draft);
        if (sameConfigContent(content, confirmed)) return { draftRevision };
        // Without the revision: two screens of Consignes overwrite each other, the last one wins (fiche 16).
        inFlight += 1;
        try {
          const saved = await options.api.saveDraft(content, null);
          confirmed = content;
          return saved;
        } finally {
          inFlight -= 1;
        }
      },
      importDraft: (data: unknown, draftRevision: number) => options.api.importDraft(data, draftRevision),
      saveOnLeave: (draft: Draft) => {
        const content = contentOf(draft);
        // If another write is still under way, editing back to `confirmed` must still be sent so the in-flight write
        // cannot be the last one recorded by the server (revue du lot 4, tour 2).
        if (inFlight === 0 && sameConfigContent(content, confirmed)) return Promise.resolve(null);
        const body = JSON.stringify(content);
        if (new TextEncoder().encode(body).length > LEAVE_BODY_MAX_BYTES) return null;
        return options.api.saveDraftOnLeave(body);
      },
    },
  });
}
