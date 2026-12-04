import type { Pool, PoolClient } from 'pg';

/**
 * Runs `work` in a transaction on one connection of the pool: COMMIT when it
 * resolves, ROLLBACK when it throws (its error is rethrown). A connection
 * that fails while checked out (its error event would otherwise crash the
 * process) or whose ROLLBACK fails is destroyed instead of going back to the
 * pool.
 * Used by the UnitOfWork of the api (AGENTS.md §8: SQL lives in packages/db).
 */
export async function withTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (error: Error): void => {
    broken = error;
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: unknown) => {
      broken = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    });
    throw error;
  } finally {
    client.off('error', onError);
    client.release(broken);
  }
}

/**
 * The senders of a queue whose handler computes again from a snapshot
 * (`afterSenders`, review of step 6): a send in a transaction takes this
 * shared lock first, held until the commit (senders never wait for each
 * other). Parameter: the key of `jobSendersLockKey`.
 */
export const JOB_SENDERS_SHARED_LOCK_SQL = 'SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))';

/** How often `waitForJobSenders` reads `pg_locks` again. */
const SENDERS_POLL_MS = 20;

/**
 * The transactions (`virtualtransaction`) holding the shared lock of a key
 * now, from `pg_locks` (readable by every role): an advisory lock on a
 * bigint key keeps its high half in `classid`, its low half in `objid`,
 * `objsubid` 1, in the current database.
 */
const SENDERS_HOLDING_SQL = `
  SELECT l.virtualtransaction
  FROM pg_locks AS l, (SELECT hashtextextended($1, 0) AS k) AS key
  WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
    AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
    AND l.classid = ((key.k >> 32) & 4294967295)::oid AND l.objid = (key.k & 4294967295)::oid
    AND ($2::text[] IS NULL OR l.virtualtransaction = ANY($2::text[]))`;

/**
 * A connection of the pool, or an error once `end` (a `Date.now()`) is
 * passed: the wait for a saturated pool counts in the delay. A connection
 * that arrives after it goes straight back to the pool.
 */
async function connectBefore(pool: Pool, end: number, key: string, deadlineMs: number): Promise<PoolClient> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connecting = pool.connect();
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`waitForJobSenders: no connection for the senders of ${key} after ${deadlineMs} ms`)),
      Math.max(0, end - Date.now()),
    );
  });
  try {
    return await Promise.race([connecting, late]);
  } catch (error) {
    connecting.then((client) => client.release()).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** At most this long for one read of `pg_locks` (precision 114), and never past the delay of the barrier. */
const SENDERS_READ_TIMEOUT_MS = 5_000;

/**
 * One read of `pg_locks` under a `statement_timeout` bounded by the time
 * left (precision 114): a read that cannot be served (a catalog locked, a
 * saturated server) fails the barrier at its delay, never later.
 */
async function holdersNow(
  client: PoolClient,
  key: string,
  among: string[] | null,
  end: number,
  deadlineMs: number,
): Promise<string[]> {
  const left = end - Date.now();
  if (left <= 0) throw new Error(`waitForJobSenders: the senders of ${key} were not read within ${deadlineMs} ms`);
  await client.query("SELECT set_config('statement_timeout', $1, false)", [
    `${Math.max(1, Math.min(SENDERS_READ_TIMEOUT_MS, Math.ceil(left)))}ms`,
  ]);
  try {
    const { rows } = await client.query<{ virtualtransaction: string }>(SENDERS_HOLDING_SQL, [key, among]);
    return rows.map((row) => row.virtualtransaction);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '57014') {
      throw new Error(`waitForJobSenders: a read of the senders of ${key} took too long (delay ${deadlineMs} ms)`);
    }
    throw error;
  }
}

/**
 * Waits until every transaction that held the shared lock of the queue of
 * `key` when it started has ended (second review of step 6): the handler
 * then takes its snapshot after every write whose send was merged into its
 * job. It reads `pg_locks` once (the set E of the holders at its start),
 * then reads it again every 20 ms until no transaction of E holds the lock;
 * the holders that come after are never waited for. It never asks for the
 * lock itself: nothing waits behind it, so it can form no deadlock.
 * `deadlineMs` bounds the whole barrier from its entry (precision 114): the
 * wait for a connection of the pool, each read (its own `statement_timeout`,
 * at most the time left) and the pauses; past it, the job fails (retried by
 * pg-boss) with a clear error. One connection serves every read, its
 * `statement_timeout` set back before it returns to the pool.
 */
export async function waitForJobSenders(pool: Pool, key: string, deadlineMs = 10 * 60 * 1000): Promise<void> {
  const end = Date.now() + deadlineMs;
  const client = await connectBefore(pool, end, key, deadlineMs);
  let broken = false;
  try {
    // The holders of the first read only.
    const holders = await holdersNow(client, key, null, end, deadlineMs);
    if (holders.length === 0) return;
    for (;;) {
      const still = await holdersNow(client, key, holders, end, deadlineMs);
      if (still.length === 0) return;
      await new Promise((resolve) => setTimeout(resolve, Math.min(SENDERS_POLL_MS, Math.max(0, end - Date.now()))));
      if (Date.now() >= end) {
        throw new Error(`waitForJobSenders: ${still.length} senders of ${key} still running after ${deadlineMs} ms`);
      }
    }
  } finally {
    await client.query('RESET statement_timeout').catch(() => {
      broken = true;
    });
    client.release(broken);
  }
}
