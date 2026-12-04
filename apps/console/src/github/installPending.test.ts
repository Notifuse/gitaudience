import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forgetInstallPending, installedReturn, installPending, rememberInstallPending } from './installPending.js';

describe('the return from the installation of the App on GitHub (fiche 21, step 1)', () => {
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

  it('is pending for 10 minutes after leaving for GitHub, then not any more; forgotten once read', () => {
    const left = new Date('2026-11-21T20:00:00.000Z');
    expect(installPending(left)).toBe(false);
    rememberInstallPending(left);
    expect(installPending(new Date('2026-11-21T20:09:59.000Z'))).toBe(true);
    expect(installPending(new Date('2026-11-21T20:10:01.000Z'))).toBe(false);
    forgetInstallPending();
    expect(installPending(left)).toBe(false);
  });

  it('a stored value that is not a time reads as not pending', () => {
    store.set('gitaudience.installPending', 'soon');
    expect(installPending(new Date())).toBe(false);
  });
});

describe('the return of an installation (fiche 11, fiche 21, #104)', () => {
  it('is the marker installed=1 of the redirection of GitHub, nothing else', () => {
    expect(installedReturn(1)).toBe(true);
    expect(installedReturn('1')).toBe(true);
    expect(installedReturn(true)).toBe(true);
    for (const value of [undefined, null, 0, '0', '', 'yes', 2, {}]) expect(installedReturn(value)).toBe(false);
  });
});
