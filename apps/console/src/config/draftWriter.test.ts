import {
  type ConfigDraft,
  DEFAULT_SUBAGENTS,
  exampleImportData,
  type StoredConfig,
  startingInstructions,
} from '@gitaudience/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Draft } from '../onboarding/draft.js';
import { draftWriter } from './draftWriter.js';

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

function fakeApi() {
  let revision = 7;
  const writes: ConfigDraft[] = [];
  const revisions: (number | null)[] = [];
  const left: string[] = [];
  return {
    writes,
    revisions,
    left,
    api: {
      saveDraftOnLeave: vi.fn(async (body: string) => {
        left.push(body);
        revision += 1;
        return { draftRevision: revision };
      }),
      saveDraft: vi.fn(async (draft: ConfigDraft, draftRevision: number | null) => {
        writes.push(draft);
        revisions.push(draftRevision);
        revision += 1;
        return { draftRevision: revision };
      }),
      importDraft: vi.fn(async () => {
        revision += 1;
        return { draftRevision: revision };
      }),
    },
  };
}

function draftOf(config: StoredConfig, summary: string): Draft {
  return {
    ...config,
    project: { summary },
    subagents: { ...config.subagents, web_search: false },
    draft_profiles: [],
  };
}

describe('the draft of Consignes (fiche 16, #87)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('writes about 600 ms after the last change the content as the schema reads it, without draft_profiles', async () => {
    const { api, writes } = fakeApi();
    const sync = draftWriter({ api, revision: 7, confirmed: published(), delayMs: 600, onError: () => undefined });
    const draft = draftOf(published(), 'A new summary');
    sync.edit({
      ...draft,
      facts: draft.facts.map((fact, i) => (i === 0 ? { ...fact, label: ` ${fact.label} ` } : fact)),
    });
    await vi.advanceTimersByTimeAsync(599);
    expect(writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.project.summary).toBe('A new summary');
    expect(writes[0]?.facts[0]?.label).toBe(published().facts[0]?.label);
    expect(writes[0] !== undefined && 'draft_profiles' in writes[0]).toBe(false);
    expect(sync.revision).toBe(8);
  });

  it('a change the schema erases, or a value set back, is not written: it opens no draft', async () => {
    const { api, writes } = fakeApi();
    const sync = draftWriter({ api, revision: 7, confirmed: published(), delayMs: 600, onError: () => undefined });
    const same = draftOf(published(), 'An emailing platform.');
    sync.edit({
      ...same,
      facts: same.facts.map((fact, i) => (i === 0 ? { ...fact, label: `${fact.label}  ` } : fact)),
    });
    await sync.flush();
    expect(writes).toEqual([]);
    sync.edit(draftOf(published(), 'Changed'));
    await sync.flush();
    sync.edit(draftOf(published(), 'Changed'));
    await sync.flush();
    expect(writes).toHaveLength(1);
    sync.edit(draftOf(published(), 'An emailing platform.'));
    await sync.flush();
    expect(writes).toHaveLength(2);
    expect(sync.revision).toBe(9);
  });

  it('the autosave of Consignes sends no revision: the last writer wins (fiche 16, Un seul brouillon par projet)', async () => {
    const { api, revisions } = fakeApi();
    const sync = draftWriter({ api, revision: 7, confirmed: published(), delayMs: 600, onError: () => undefined });
    sync.edit(draftOf(published(), 'One'));
    await sync.flush();
    sync.edit(draftOf(published(), 'Two'));
    await sync.flush();
    expect(revisions).toEqual([null, null]);
  });

  it('closing the tab sends the content not confirmed by keepalive up to 60 kB, and says so; above, nothing is sent', () => {
    const { api, left } = fakeApi();
    const sync = draftWriter({ api, revision: 7, confirmed: published(), delayMs: 600, onError: () => undefined });
    sync.edit(draftOf(published(), 'Typed before closing'));
    expect(sync.leave()).toBe(true);
    expect(left).toHaveLength(1);
    expect(JSON.parse(left[0] ?? '{}').project.summary).toBe('Typed before closing');
    expect(JSON.parse(left[0] ?? '{}')).not.toHaveProperty('draft_revision');
    sync.edit({ ...draftOf(published(), 'Long'), instructions: 'x'.repeat(61_000) });
    expect(sync.leave()).toBe(false);
    expect(left).toHaveLength(1);
  });

  it('closing after editing back to the confirmed value while another write is under way still sends the value back by keepalive', async () => {
    let resolveInFlight: (value: { draftRevision: number }) => void = () => undefined;
    const left: string[] = [];
    const api = {
      saveDraftOnLeave: vi.fn(async (body: string) => {
        left.push(body);
        return { draftRevision: 9 };
      }),
      saveDraft: vi
        .fn<(_draft: ConfigDraft, _draftRevision: number | null) => Promise<{ draftRevision: number }>>()
        .mockImplementationOnce(
          () =>
            new Promise<{ draftRevision: number }>((resolve) => {
              resolveInFlight = resolve;
            }),
        )
        .mockResolvedValue({ draftRevision: 10 }),
      importDraft: vi.fn(async () => ({ draftRevision: 11 })),
    };
    const sync = draftWriter({ api, revision: 7, confirmed: published(), delayMs: 600, onError: () => undefined });
    sync.edit(draftOf(published(), 'In flight'));
    await vi.advanceTimersByTimeAsync(600);
    sync.edit(draftOf(published(), 'An emailing platform.'));
    expect(sync.leave()).toBe(true);
    expect(left).toHaveLength(1);
    expect(JSON.parse(left[0] ?? '{}').project.summary).toBe('An emailing platform.');
    resolveInFlight({ draftRevision: 8 });
    await sync.flush();
  });

  it('cancelled close where the normal PUT answers 8 and the keepalive PUT answers 9: the following import uses 9', async () => {
    let resolveNormal: (value: { draftRevision: number }) => void = () => undefined;
    let resolveKeepalive: (value: { draftRevision: number } | null) => void = () => undefined;
    const api = {
      saveDraftOnLeave: vi.fn(
        () =>
          new Promise<{ draftRevision: number } | null>((resolve) => {
            resolveKeepalive = resolve;
          }),
      ),
      saveDraft: vi.fn(
        () =>
          new Promise<{ draftRevision: number }>((resolve) => {
            resolveNormal = resolve;
          }),
      ),
      importDraft: vi.fn(async (_data: unknown, draftRevision: number) => ({ draftRevision: draftRevision + 1 })),
    };
    const sync = draftWriter({ api, revision: 7, confirmed: published(), delayMs: 600, onError: () => undefined });
    sync.edit(draftOf(published(), 'Changed'));
    await vi.advanceTimersByTimeAsync(600);
    expect(sync.leave()).toBe(true);
    resolveNormal({ draftRevision: 8 });
    const imported = sync.importData({ any: 'json' });
    resolveKeepalive({ draftRevision: 9 });
    await imported;
    expect(api.importDraft).toHaveBeenCalledWith({ any: 'json' }, 9);
    expect(sync.revision).toBe(10);
  });
});
