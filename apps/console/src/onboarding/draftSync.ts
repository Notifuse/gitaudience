import { ApiError } from '../api/client.js';
import type { Draft } from './draft.js';

/** The calls the writer makes (`api`, or a fake in tests). */
export interface DraftSyncApi {
  saveDraft(draft: Draft, draftRevision: number): Promise<{ draftRevision: number }>;
  importDraft(data: unknown, draftRevision: number): Promise<{ draftRevision: number }>;
  /**
   * The tab leaves (`leave`): the latest edit not confirmed, sent by a request that outlives the page (`keepalive`).
   * Returns a promise of the answered revision (or null) when sent, or null when it cannot be sent (too large).
   * Absent: nothing is sent at the closing.
   */
  saveOnLeave?(draft: Draft): Promise<{ draftRevision: number } | null> | null;
}

export interface DraftSyncOptions {
  api: DraftSyncApi;
  /** The revision of the draft read at the opening (`GET /api/projects/:slug/config`). */
  revision: number;
  /** Pause after the last edit (fiche 16: about 600 ms). */
  delayMs: number;
  /** A write failed (its error), or the next one succeeded (null). */
  onError: (error: unknown) => void;
  /** A call was refused by `draft_outdated`: nothing more is written, the form locks (revue du lot 4, point 6). */
  onStopped?: () => void;
}

/** An edit and its generation: only the latest one may be written again after a failure. */
interface Edit {
  draft: Draft;
  generation: number;
}

/**
 * The draft follows the edits (fiche 21, fiche 16): an edit is written
 * after a pause. Every call on the draft runs in one queue, one after the
 * other: the writes of the edits, the import, the publication and the
 * cancellation, each with the revision the previous one answered. An edit
 * made while an import or a publication runs waits for it. Each edit has a
 * generation: a write that failed is pending again only when no newer edit
 * was made since (a later edit, queued or confirmed, is never overwritten
 * by an older one). A call refused by `draft_outdated` (a draft written in
 * another tab) stops every later write: the screen asks to reload, and
 * never overwrites a draft it did not read (T21.25). No React here.
 */
export class DraftSync {
  private readonly options: DraftSyncOptions;
  private current: number;
  /** The generation of the latest edit (or cancellation). */
  private generation = 0;
  private pending: Edit | null = null;
  /** The latest edit not yet confirmed by the server (pending, queued or under way). */
  private latestUnconfirmed: Edit | null = null;
  /** The edits up to this generation were dropped by « Annuler le brouillon ». */
  private discardedUpTo = 0;
  private failure: unknown = null;
  private stopped = false;
  private disposed = false;
  /** Calls queued or under way (writes, import, publication). */
  private running = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  /** `keepalive` writes sent on leave: awaited before any exclusive call if the page survives. */
  private leaveWrites: Promise<void> = Promise.resolve();

  constructor(options: DraftSyncOptions) {
    this.options = options;
    this.current = options.revision;
  }

  /** The revision of the last write (or the one read): the publication sends it. */
  get revision(): number {
    return this.current;
  }

  /** A call was refused by `draft_outdated`: nothing more is written until a reload. */
  get outdated(): boolean {
    return this.stopped;
  }

  /** An edit waits for its write, or a call on the draft is under way: leaving now could lose it. */
  get dirty(): boolean {
    return !this.stopped && (this.pending !== null || this.running > 0);
  }

  /** An edit of the screen, written after the pause. */
  edit(draft: Draft): void {
    if (this.disposed) return;
    if (this.stopped) {
      this.options.onError(new ApiError(409, 'draft_outdated'));
      return;
    }
    this.cancelTimer();
    this.generation += 1;
    const next: Edit = { draft, generation: this.generation };
    this.pending = next;
    this.latestUnconfirmed = next;
    this.timer = setTimeout(() => this.writePending(), this.options.delayMs);
  }

  /** « Continuer », « Retour », the column: the pending edit now; settles once the server confirmed every call. */
  async flush(): Promise<void> {
    this.cancelTimer();
    if (this.pending !== null) this.writePending();
    await this.queue;
    await this.leaveWrites;
    if (this.failure !== null) throw this.failure;
  }

  /** A whole draft written now (a strategy chosen, the drawer of the sub-agents), replacing the pending edit. */
  async write(draft: Draft): Promise<void> {
    this.cancelTimer();
    this.generation += 1;
    const next: Edit = { draft, generation: this.generation };
    this.pending = next;
    this.latestUnconfirmed = next;
    await this.flush();
  }

  /** « Importer » (fiche 21, #110): in the queue, with the current revision; its revision is kept. */
  async importData(data: unknown): Promise<void> {
    await this.exclusive(async (revision, noteRevision) => {
      const { draftRevision } = await this.options.api.importDraft(data, revision);
      noteRevision(draftRevision);
    });
  }

  /**
   * A call on the draft that nothing may cross (the publication, the
   * import): the pending edit is written first, then the call runs alone,
   * with the current revision; an edit made meanwhile waits for it.
   * `noteRevision` records a revision answered by a write inside the task,
   * even if a later step of the task fails.
   */
  async exclusive<T>(task: (revision: number, noteRevision: (next: number) => void) => Promise<T>): Promise<T> {
    await this.flush();
    return this.alone(task);
  }

  /**
   * « Annuler le brouillon » (fiche 16, revue du lot 4, point 5): the edits
   * not written yet are dropped (never sent: an edit the schema refuses does
   * not block the cancellation), the write under way is awaited (its
   * failure, if any, is forgotten), then the call runs alone.
   */
  async discard<T>(task: (revision: number, noteRevision: (next: number) => void) => Promise<T>): Promise<T> {
    this.cancelTimer();
    this.pending = null;
    this.latestUnconfirmed = null;
    // The writes queued and not started are dropped; one under way that fails now is not pending again.
    this.discardedUpTo = this.generation;
    this.generation += 1;
    await this.queue;
    this.failure = null;
    return this.alone(task);
  }

  /** The tab closes: the pending edit is sent now, in the queue (the page warns that it is not confirmed yet). */
  sendPending(): void {
    if (this.disposed) return;
    this.cancelTimer();
    if (this.pending !== null) this.writePending();
  }

  /**
   * Permanently detaches the synchronizer (e.g. after publication in this or
   * another tab): cancels any pending debounce timer, drops unconfirmed edits,
   * and silences late callbacks from already in-flight requests.
   */
  dispose(): void {
    this.disposed = true;
    this.stopped = true;
    this.cancelTimer();
    this.pending = null;
    this.latestUnconfirmed = null;
    this.discardedUpTo = this.generation;
    this.failure = null;
  }

  /**
   * The tab leaves (fiche 16, revue du lot 4, point 2): the latest edit not
   * confirmed (pending, queued or under way) is handed to `saveOnLeave`, a
   * request that outlives the page. True when nothing is left to send or
   * when it was sent; false otherwise. If the page survives, the revision
   * answered by `keepalive` is folded into `this.current` before any next call.
   */
  leave(): boolean {
    // The timer stays: if the page stays alive, the edit is still written by the queue.
    if (this.stopped) return true;
    if (this.latestUnconfirmed === null) return true;
    const sent = this.options.api.saveOnLeave?.(this.latestUnconfirmed.draft) ?? null;
    if (sent === null) return false;
    this.leaveWrites = this.leaveWrites.then(async () => {
      const saved = await sent.catch(() => null);
      if (saved !== null && saved.draftRevision > this.current) {
        this.current = saved.draftRevision;
      }
    });
    return true;
  }

  private async alone<T>(task: (revision: number, noteRevision: (next: number) => void) => Promise<T>): Promise<T> {
    if (this.stopped) throw new ApiError(409, 'draft_outdated');
    let result: { value: T } | { error: unknown } | undefined;
    const noteRevision = (next: number) => {
      if (next > this.current) this.current = next;
    };
    this.enqueue(async () => {
      await this.leaveWrites;
      try {
        result = { value: await task(this.current, noteRevision) };
      } catch (error) {
        this.refused(error);
        result = { error };
      }
    });
    await this.queue;
    if (result === undefined) throw new Error('the call on the draft did not run');
    if ('error' in result) throw result.error;
    return result.value;
  }

  private refused(error: unknown): void {
    if (this.disposed) return;
    if (error instanceof ApiError && error.code === 'draft_outdated' && !this.stopped) {
      this.stopped = true;
      this.options.onStopped?.();
    }
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private enqueue(call: () => Promise<void>): void {
    this.running += 1;
    this.queue = this.queue.then(async () => {
      try {
        await call();
      } finally {
        this.running -= 1;
      }
    });
  }

  private writePending(): void {
    this.cancelTimer();
    const target = this.pending;
    this.pending = null;
    if (target === null) return;
    this.enqueue(async () => {
      if (this.stopped) return;
      // Dropped by a cancellation before its turn: never sent.
      if (target.generation <= this.discardedUpTo) return;
      try {
        const { draftRevision } = await this.options.api.saveDraft(target.draft, this.current);
        if (this.disposed) return;
        if (draftRevision > this.current) this.current = draftRevision;
        if (this.latestUnconfirmed !== null && target.generation === this.latestUnconfirmed.generation) {
          this.latestUnconfirmed = null;
        }
        this.failure = null;
        this.options.onError(null);
      } catch (error) {
        if (this.disposed) return;
        this.refused(error);
        this.failure = error;
        // Not confirmed: pending again only when it is still the latest edit, written again by the next flush.
        if (!this.stopped && target.generation === this.generation && this.pending === null) this.pending = target;
        this.options.onError(error);
      }
    });
  }
}
