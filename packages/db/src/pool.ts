import type { Pool, PoolClient } from 'pg';

/** How long a client whose connection ended while checked out is left to its borrower before the pool takes it back. */
export const ENDED_CLIENT_GRACE_MS = 1000;

/**
 * Protects a pg pool against the loss of the connections of its checked-out
 * clients (session terminated, `57P01`, Postgres restarted, network cut):
 *
 * - the `error` event of such a client is listened to, so that it never
 *   crashes the process: the query in flight fails with the error, and the
 *   next query on the client fails as it is no longer queryable;
 * - a client whose connection ended while checked out is taken back by the
 *   pool if its borrower did not release it within `graceMs`. Drizzle
 *   (`drizzle-orm/node-postgres`) sends `BEGIN` before its `try`: a
 *   transaction whose `BEGIN` fails never releases its client, so each loss
 *   could take one client from the pool, until the pool is exhausted and
 *   `pool.end()` waits for ever. The borrower is given a moment first: a
 *   transaction that fails later releases its client itself. A release by the
 *   borrower after the pool took the client back does nothing (it would throw
 *   otherwise); the client, released with an error, is never handed out again.
 *
 * The idle connections are the pool's own business: its `error` event is left
 * to the caller.
 */
export function protectPool(pool: Pool, graceMs: number = ENDED_CLIENT_GRACE_MS): Pool {
  const checkedOut = new Set<PoolClient>();
  pool.on('acquire', (client) => checkedOut.add(client));
  pool.on('release', (_error, client) => checkedOut.delete(client));
  pool.on('connect', (client) => {
    client.on('error', () => undefined);
    client.on('end', () => {
      if (!checkedOut.has(client)) return;
      setTimeout(() => {
        if (!checkedOut.has(client)) return;
        client.release(new Error('connection ended while checked out'));
        client.release = () => undefined;
      }, graceMs);
    });
  });
  return pool;
}
