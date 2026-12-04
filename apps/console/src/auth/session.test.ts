import type { MemberView } from '@gitaudience/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../i18n/i18n.js', () => ({ activateLocale: vi.fn() }));

import { api } from '../api/v17.js';
import { currentLocaleChoiceVersion, meQuery, persistMemberLocale, shouldApplyFetchedLocale } from './session.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const owner: MemberView = {
  id: 1,
  email: 'owner@example.test',
  role: 'owner',
  isRoot: true,
  locale: 'en',
};

describe('member locale switching race protection', () => {
  it('ignores a stale /api/auth/me locale after an explicit switch and updates meQuery optimistically', async () => {
    const qc = new QueryClient();
    qc.setQueryData(meQuery.queryKey, owner);

    const versionBefore = currentLocaleChoiceVersion();
    expect(shouldApplyFetchedLocale(versionBefore)).toBe(true);

    const firstPut = deferred<MemberView>();
    const secondPut = deferred<MemberView>();
    const setLocale = vi
      .spyOn(api, 'setLocale')
      .mockReturnValueOnce(firstPut.promise)
      .mockReturnValueOnce(secondPut.promise);

    persistMemberLocale(qc, 'fr');
    expect(shouldApplyFetchedLocale(versionBefore)).toBe(false);
    expect(qc.getQueryData<MemberView>(meQuery.queryKey)?.locale).toBe('fr');

    // A second switch to 'en' while the first PUT ('fr') is still in flight:
    persistMemberLocale(qc, 'en');
    expect(qc.getQueryData<MemberView>(meQuery.queryKey)?.locale).toBe('en');

    // First PUT resolves late: must NOT overwrite the newer 'en' choice in cache.
    firstPut.resolve({ ...owner, locale: 'fr' });
    await Promise.resolve();
    expect(qc.getQueryData<MemberView>(meQuery.queryKey)?.locale).toBe('en');

    // Second PUT resolves: cache reflects server response.
    secondPut.resolve({ ...owner, locale: 'en' });
    await Promise.resolve();
    expect(qc.getQueryData<MemberView>(meQuery.queryKey)?.locale).toBe('en');

    setLocale.mockRestore();
  });
});
