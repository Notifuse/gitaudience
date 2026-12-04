import { DEFAULT_SUBAGENTS, type Subagents } from '@gitaudience/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  dismissReinstall,
  reinstallDismissed,
  revertSubagentFiles,
  subagentFilesChanged,
  subagentsNotices,
} from './reinstall.js';

const subagents = (overrides: Partial<Subagents> = {}): Subagents => ({ ...DEFAULT_SUBAGENTS, ...overrides });

describe('the sub-agent files after a publication (Agent instructions, Settings › MCP agent)', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    globalThis.localStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
      clear: () => store.clear(),
      key: () => null,
      length: 0,
    };
  });
  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it('a model or an effort changed changes the files; the parallelism, spaces or a retired light model read as its default do not', () => {
    const base = subagents();
    expect(subagentFilesChanged(base, subagents({ parallel: 9 }))).toBe(false);
    expect(subagentFilesChanged(base, subagents({ crawl: { model: ' opus ', effort: 'medium' } }))).toBe(false);
    expect(subagentFilesChanged(base, subagents({ crawl: { model: 'haiku', effort: 'low' } }), 'claude')).toBe(false);
    expect(subagentFilesChanged(base, subagents({ crawl: { model: 'sonnet', effort: 'medium' } }))).toBe(true);
    expect(subagentFilesChanged(base, subagents({ decision: { model: 'opus', effort: 'high' } }))).toBe(true);
    expect(subagentFilesChanged(base, subagents({ decision: { model: 'opus' } }))).toBe(true);
  });

  it('the banners follow the state: draft changed against the published version, then models changed by the publication until « Done »', () => {
    const published = { version: 4, subagents: subagents({ crawl: { model: 'sonnet', effort: 'medium' } }) };
    const previous = subagents();
    // Nothing changed anywhere.
    expect(
      subagentsNotices({
        published: { version: 3, subagents: previous },
        previous,
        edited: previous,
        dismissed: false,
      }),
    ).toEqual({ draft: false, reinstall: false });
    // A model changed in the draft only.
    expect(
      subagentsNotices({
        published: { version: 3, subagents: previous },
        previous,
        edited: subagents({ decision: { model: 'sonnet', effort: 'medium' } }),
        dismissed: false,
      }),
    ).toEqual({ draft: true, reinstall: false });
    // Version 4 published with another model: reinstall, until « Done ».
    expect(subagentsNotices({ published, previous, edited: published.subagents, dismissed: false })).toEqual({
      draft: false,
      reinstall: true,
    });
    expect(subagentsNotices({ published, previous, edited: published.subagents, dismissed: true })).toEqual({
      draft: false,
      reinstall: false,
    });
    // The previous version not read yet (or version 1): no reinstall banner.
    expect(subagentsNotices({ published, previous: null, edited: null, dismissed: false })).toEqual({
      draft: false,
      reinstall: false,
    });
  });

  it('« Done » is kept in the browser per project and per version', () => {
    expect(reinstallDismissed('orbit', 4)).toBe(false);
    dismissReinstall('orbit', 4);
    expect(reinstallDismissed('orbit', 4)).toBe(true);
    expect(reinstallDismissed('orbit', 5)).toBe(false);
    expect(reinstallDismissed('beacon', 4)).toBe(false);
  });

  it('a browser that refuses the storage shows the banner and keeps nothing, without failing', () => {
    globalThis.localStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    };
    expect(() => dismissReinstall('orbit', 4)).not.toThrow();
    expect(reinstallDismissed('orbit', 4)).toBe(false);
  });

  it('« Cancel the changes » puts back the models and efforts of the published version, the parallelism kept', () => {
    const edited = subagents({ crawl: { model: 'opus', effort: 'max' }, decision: { model: 'sonnet' }, parallel: 3 });
    expect(revertSubagentFiles(edited, subagents())).toEqual(subagents({ parallel: 3 }));
  });
});
