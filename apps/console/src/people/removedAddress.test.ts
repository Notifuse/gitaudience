import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { projectQueryKey } from '../projects/queries.js';
import { forgetRemovedAddress } from './removedAddress.js';

const slug = 'orbit';
const dashboardKey = [...projectQueryKey(slug), 'reports', 'dashboard', {}];
const companiesKey = [...projectQueryKey(slug), 'companies', 'list', {}];
const peopleKey = [...projectQueryKey(slug), 'people', 'list', {}];
const otherProjectKey = [...projectQueryKey('beacon'), 'reports', 'dashboard', {}];

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Removal of an address from a stargazer record (E21, #109) opened in a drawer over a report (#130): the page under
 * the drawer keeps its content while it reads again, so the drawer stays open and shows « Address removed. »; a page
 * not shown keeps nothing it read before the removal.
 */
describe('forgetRemovedAddress — caches after the removal of an address (E21, #130)', () => {
  it('E21 #130 the dashboard shown under the drawer keeps its data while it is read again, then shows the new read', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let reads = 0;
    const second = deferred<{ latest: string }>();
    const observer = new QueryObserver(client, {
      queryKey: dashboardKey,
      queryFn: () => {
        reads += 1;
        return reads === 1 ? Promise.resolve({ latest: 'ada@example.com' }) : second.promise;
      },
    });
    const shown: Array<{ status: string; data: unknown }> = [];
    const unsubscribe = observer.subscribe((result) => shown.push({ status: result.status, data: result.data }));
    await observer.refetch();
    expect(client.getQueryData(dashboardKey)).toEqual({ latest: 'ada@example.com' });
    shown.length = 0;

    await forgetRemovedAddress(client, slug);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toBe(2);
    second.resolve({ latest: '[email removed]' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Never back to the loading state: the page under the drawer (and the drawer it hosts) stays mounted.
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.filter((result) => result.status !== 'success' || result.data === undefined)).toEqual([]);
    expect(client.getQueryData(dashboardKey)).toEqual({ latest: '[email removed]' });
    unsubscribe();
  });

  it('E21 a report or a list read before the removal and not shown keeps nothing: it is read again when opened', async () => {
    const client = new QueryClient();
    client.setQueryData(companiesKey, { name: 'ada@example.com' });
    client.setQueryData(peopleKey, { name: 'ada@example.com' });
    client.setQueryData(otherProjectKey, { name: 'kept' });
    await forgetRemovedAddress(client, slug);
    expect(client.getQueryData(companiesKey)).toBeUndefined();
    expect(client.getQueryData(peopleKey)).toBeUndefined();
    // Another project is not touched (the mask of a report is the one of its project, fiche 18).
    expect(client.getQueryData(otherProjectKey)).toEqual({ name: 'kept' });
  });
});
