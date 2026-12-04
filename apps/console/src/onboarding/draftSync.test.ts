import { DEFAULT_SUBAGENTS, exampleImportData, startingInstructions } from '@gitaudience/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.js';
import type { Draft } from './draft.js';
import { DraftSync } from './draftSync.js';

function base(): Draft {
  const example = exampleImportData('en');
  return {
    project: { ...example.project },
    alternatives: [...example.alternatives],
    facts: example.facts.map((fact) => ({ ...fact })),
    instructions: startingInstructions(['customers'], 'en'),
    subagents: DEFAULT_SUBAGENTS,
    draft_profiles: example.profiles.map((profile) => ({
      ...profile,
      focus: profile.focus.map((ref) => ({ ...ref })),
    })),
  };
}
const withSummary = (summary: string): Draft => ({ ...base(), project: { summary } });

function fakeApi(start = 3) {
  let revision = start;
  const writes: { summary: string; revision: number }[] = [];
  const api = {
    outdated: false,
    saveDraft: vi.fn(async (draft: Draft, draftRevision: number) => {
      if (api.outdated || draftRevision !== revision) throw new ApiError(409, 'draft_outdated');
      writes.push({ summary: draft.project.summary, revision: draftRevision });
      revision += 1;
      return { draftRevision: revision };
    }),
    importDraft: vi.fn(async (_data: unknown, draftRevision: number) => {
      if (draftRevision !== revision) throw new ApiError(409, 'draft_outdated');
      revision += 1;
      return { draftRevision: revision };
    }),
  };
  return { api, writes, current: () => revision };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((ok, ko) => {
    resolve = ok;
    reject = ko;
  });
  return { promise, resolve, reject };
}

describe('the writes of the draft of the onboarding (fiches 16 & 21)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('writes edits after debounce with monotonic revision tracking', async () => {
    const { api, writes } = fakeApi();
    const sync = new DraftSync({ api, revision: 3, delayMs: 600, onError: () => undefined });
    sync.edit(withSummary('a'));
    sync.edit(withSummary('ab'));
    await vi.advanceTimersByTimeAsync(599);
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toEqual([{ summary: 'ab', revision: 3 }]);
    sync.edit(withSummary('abc'));
    await sync.flush();
    expect(writes).toEqual([
      { summary: 'ab', revision: 3 },
      { summary: 'abc', revision: 4 },
    ]);
    expect(sync.revision).toBe(5);
  });

  it('T21.25 locks writes after draft_outdated conflict', async () => {
    const { api, writes } = fakeApi();
    const errors: unknown[] = [];
    const sync = new DraftSync({ api, revision: 3, delayMs: 600, onError: (error) => errors.push(error) });
    api.outdated = true;
    sync.edit(withSummary('mine'));
    await expect(sync.flush()).rejects.toMatchObject({ code: 'draft_outdated' });
    expect(sync.outdated).toBe(true);
    api.outdated = false;
    sync.edit(withSummary('again'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes).toEqual([]);
    expect(errors.at(-1)).toMatchObject({ code: 'draft_outdated' });
  });

  it('handles keepalive leave writes and folds revision into subsequent exclusive calls', async () => {
    const answers: ReturnType<typeof deferred<{ draftRevision: number }>>[] = [];
    const api = {
      saveDraft: vi.fn(() => {
        const answer = deferred<{ draftRevision: number }>();
        answers.push(answer);
        return answer.promise;
      }),
      importDraft: vi.fn(async () => ({ draftRevision: 99 })),
    };
    const keepalive = deferred<{ draftRevision: number } | null>();
    const sync = new DraftSync({
      api: { ...api, saveOnLeave: () => keepalive.promise },
      revision: 7,
      delayMs: 600,
      onError: () => undefined,
    });
    sync.edit(withSummary('edited'));
    await vi.advanceTimersByTimeAsync(600);
    expect(sync.leave()).toBe(true);
    answers[0]?.resolve({ draftRevision: 8 });
    const importing = sync.importData({ any: 'json' });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.importDraft).not.toHaveBeenCalled();
    keepalive.resolve({ draftRevision: 9 });
    await importing;
    expect(api.importDraft).toHaveBeenCalledWith({ any: 'json' }, 9);
    expect(sync.revision).toBe(99);
  });

  it('dispose cancels pending debounced writes and silences late draft_outdated callbacks from in-flight writes', async () => {
    const inflight = deferred<{ draftRevision: number }>();
    const api = {
      saveDraft: vi.fn(() => inflight.promise),
      importDraft: vi.fn(async () => ({ draftRevision: 99 })),
    };
    const errors: unknown[] = [];
    const stopped = vi.fn();

    // Case 1: pending debounce timer is cancelled by dispose() — never fires.
    const pendingSync = new DraftSync({
      api,
      revision: 1,
      delayMs: 600,
      onError: (error) => errors.push(error),
      onStopped: stopped,
    });
    pendingSync.edit(withSummary('stale'));
    pendingSync.dispose();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.saveDraft).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(stopped).not.toHaveBeenCalled();

    // Case 2: already in-flight write fails with draft_outdated after dispose() — callbacks stay silent.
    const runningSync = new DraftSync({
      api,
      revision: 1,
      delayMs: 600,
      onError: (error) => errors.push(error),
      onStopped: stopped,
    });
    runningSync.edit(withSummary('in flight'));
    await vi.advanceTimersByTimeAsync(600);
    expect(api.saveDraft).toHaveBeenCalledTimes(1);
    runningSync.dispose();
    inflight.reject(new ApiError(409, 'draft_outdated'));
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([]);
    expect(stopped).not.toHaveBeenCalled();
  });
});
