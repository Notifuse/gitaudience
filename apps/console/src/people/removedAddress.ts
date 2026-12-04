import type { QueryClient } from '@tanstack/react-query';
import { projectQueryKey } from '../projects/queries.js';

/**
 * The caches of a project after the removal of an address (E21, #109), the record already stored from the answer.
 * A read begun before the removal is cancelled (its answer could still hold the address). A query no page shows is
 * reset: opened again, it is read again and never shows what it read before. A query a page shows (the dashboard
 * under the record opened in a drawer, #130) is read again in place: the page keeps its content meanwhile, so it
 * neither falls back to its loading state nor unmounts the drawer it hosts, which keeps « Address removed. ».
 */
export async function forgetRemovedAddress(client: QueryClient, slug: string): Promise<void> {
  const keys = [
    [...projectQueryKey(slug), 'enrichments'],
    [...projectQueryKey(slug), 'review'],
    [...projectQueryKey(slug), 'people', 'list'],
    [...projectQueryKey(slug), 'people', 'labels'],
    [...projectQueryKey(slug), 'people', 'saved-filters'],
    [...projectQueryKey(slug), 'reports'],
    [...projectQueryKey(slug), 'companies'],
  ];
  await Promise.all(keys.map((queryKey) => client.cancelQueries({ queryKey })));
  await Promise.all(keys.map((queryKey) => client.resetQueries({ queryKey, type: 'inactive' })));
  for (const queryKey of keys) void client.invalidateQueries({ queryKey, refetchType: 'active' });
}
