import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appAccountOf, forgetIntendedRepo, intendedRepo, rememberIntendedRepo } from './appAccount.js';

describe('the account of the GitHub App, from the repository typed (fiche 11)', () => {
  it('is the owner of the repository, given by owner/name or by its URL', () => {
    expect(appAccountOf('Notifuse/notifuse')).toEqual({ repo: 'Notifuse/notifuse', owner: 'Notifuse' });
    expect(appAccountOf(' https://github.com/Notifuse/notifuse.git ')).toEqual({
      repo: 'Notifuse/notifuse',
      owner: 'Notifuse',
    });
  });

  it('accepts a GitHub URL with a sub-path (fiche 11)', () => {
    expect(appAccountOf('https://github.com/Notifuse/notifuse/tree/main')).toEqual({
      repo: 'Notifuse/notifuse',
      owner: 'Notifuse',
    });
    expect(appAccountOf('https://github.com/Notifuse/notifuse/stargazers/')?.repo).toBe('Notifuse/notifuse');
  });

  it('is none without a valid owner/name', () => {
    for (const input of ['', 'Notifuse', 'https://gitlab.com/a/b', 'a/b/c', '12Megavolt/']) {
      expect(appAccountOf(input)).toBeNull();
    }
  });
});

describe('the repository kept in the browser during the round trip to GitHub (fiche 11)', () => {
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

  it('is remembered with the personal box, read back and forgotten; an invalid stored value reads as none', () => {
    expect(intendedRepo()).toBeNull();
    rememberIntendedRepo({ repo: 'Notifuse/notifuse', personal: false });
    expect(intendedRepo()).toEqual({ repo: 'Notifuse/notifuse', personal: false });
    rememberIntendedRepo({ repo: 'acme-example/tool', personal: true });
    expect(intendedRepo()).toEqual({ repo: 'acme-example/tool', personal: true });
    forgetIntendedRepo();
    expect(intendedRepo()).toBeNull();
    for (const stored of ['not json', '{"repo":"not a repo","personal":false}', '{"repo":"a/b"}', '"a/b"']) {
      store.set('gitaudience.intendedRepo', stored);
      expect(intendedRepo()).toBeNull();
    }
  });
});
