import { type FixtureMarker, fixtureMarkerSchema } from '@gitaudience/shared';
import { is, sql } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import type { Executor } from '../client.js';
import {
  type LockToTake,
  lockPicked,
  type PickedPerson,
  pickQueue,
  type TakeLocksInput,
  type TakenLock,
} from '../enrichment/write.js';
import { JOBS_SCHEMA } from '../migrator/jobs-schema.js';
import { inAudience } from '../people/audience.js';
import * as schema from '../schema/index.js';
import { deferredForeignKeys, instanceSettings, people } from '../schema/index.js';
import { seedGuardTables } from './read.js';

/**
 * Writes of the fictitious data (model §2.6, owner `packages/fixtures`,
 * imported by it only, T23.9): the deletion of all the data and the marker
 * `instance_settings.fixture`; and the locks of the second service of the
 * generator (`takeLocksForFixtures`, #96). Every other write of the
 * generator goes through the write.ts of the modules, as they do.
 */

/**
 * The tables of the schema, children before their parents: the order of the
 * deletion (model §2.6: v16, `person_emails`, `person_profile_scores`,
 * `person_fact_values` and `lock_dossiers` before the tables they reference,
 * the target profiles after the scores). A `SET NULL` reference does not
 * order the tables, nor a deferred one (checked at the COMMIT of the
 * caller's transaction, when both tables are empty): the current version of
 * a target profile, which closes the cycle `target_profiles` ↔
 * `target_profile_versions`.
 */
export function deletionOrder(): PgTable[] {
  const exported: unknown[] = Object.values(schema);
  const tables = exported.filter((value): value is PgTable => is(value, PgTable));
  const name = (table: PgTable) => getTableConfig(table).name;
  // parent → children that reference it (a SET NULL or deferred reference does not block the deletion of the parent).
  const children = new Map<PgTable, Set<PgTable>>(tables.map((table) => [table, new Set()]));
  for (const table of tables) {
    for (const foreignKey of getTableConfig(table).foreignKeys) {
      const parent = foreignKey.reference().foreignTable;
      if (parent === table || foreignKey.onDelete === 'set null' || deferredForeignKeys.includes(foreignKey.getName()))
        continue;
      children.get(parent)?.add(table);
    }
  }
  const order: PgTable[] = [];
  const left = new Set(tables);
  while (left.size > 0) {
    const ready = [...left]
      .filter((table) => [...(children.get(table) ?? [])].every((child) => !left.has(child)))
      .sort((a, b) => (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0)); // code units, not the locale
    const next = ready[0];
    if (next === undefined) throw new Error('deletionOrder: a cycle of foreign keys without SET NULL nor deferred key');
    order.push(next);
    left.delete(next);
  }
  return order;
}

/**
 * Deletes all the data (model §2.6, §8 bis): every table of the schema in
 * the order of the foreign keys, the migration registry aside (it is not in
 * the schema), and the waiting pg-boss jobs. Sequences are not reset. Runs
 * in the caller's transaction (one transaction with the regeneration for
 * `demo.reset`): the deferred key of the target profiles is checked at its
 * COMMIT. Not a write of the state of a person in the sense of model §1.9
 * (T01.3).
 */
export async function deleteAllData(tx: Executor, options?: { skipMatviewRefresh?: boolean }): Promise<void> {
  for (const table of deletionOrder()) await tx.delete(table);
  if (options?.skipMatviewRefresh !== true) {
    // The view derived from the tables is emptied with them: a regenerated base never shows the counts of the
    // previous one (#91 (3), checkInvariants: a view with rows has its date).
    // `demo.reset` skips this inside its transaction to avoid taking an ACCESS EXCLUSIVE lock while demo
    // visitors are reading `audience_repo_counts`, then runs `REFRESH MATERIALIZED VIEW CONCURRENTLY` after COMMIT.
    await tx.execute(sql`REFRESH MATERIALIZED VIEW audience_repo_counts`);
  }
  await tx.execute(sql`DELETE FROM ${sql.identifier(JOBS_SCHEMA)}.job WHERE state IN ('created', 'retry')`);
}

/** Refresh planner estimates after bulk fixture writes, before serving their reports. */
export async function analyzeFixtureData(db: Executor): Promise<void> {
  const tables = [...deletionOrder().map((table) => getTableConfig(table).name), 'audience_repo_counts'];
  await db.execute(
    sql`ANALYZE ${sql.join(
      tables.map((name) => sql.identifier(name)),
      sql`, `,
    )}`,
  );
}

/**
 * Lifts `statement_timeout` for the caller's transaction only (`SET LOCAL`,
 * fiche 23 `demo.reset` / T23.17): allows the single-transaction regeneration
 * of the demo under `gitaudience` while keeping `lock_timeout` and
 * `idle_in_transaction_session_timeout` intact.
 */
export async function liftStatementTimeout(tx: Executor): Promise<void> {
  await tx.execute(sql`SET LOCAL statement_timeout = 0`);
}

/**
 * Locks the tables of the guard and `instance_settings` against writes
 * until the end of the caller's transaction (readers go on): the guard is
 * read, then the data deleted, without a concurrent write in between
 * (review G6). `SHARE ROW EXCLUSIVE` needs the `DELETE` right the worker
 * role already has.
 */
export async function lockForSeed(tx: Executor): Promise<void> {
  const tables = [instanceSettings, ...seedGuardTables().values()].map((table) =>
    sql.identifier(getTableConfig(table).name),
  );
  await tx.execute(sql`LOCK TABLE ${sql.join(tables, sql`, `)} IN SHARE ROW EXCLUSIVE MODE`);
}

/**
 * Sets the marker of the fictitious data (`instance_settings.fixture`), at
 * the end of a generation; creates the single row when a deletion removed
 * it (model §2.1).
 */
export async function setFixtureMarker(tx: Executor, marker: FixtureMarker, now: Date): Promise<void> {
  const fixture = fixtureMarkerSchema.parse(marker);
  await tx
    .insert(instanceSettings)
    .values({ id: true, fixture, createdAt: now })
    .onConflictDoUpdate({ target: instanceSettings.id, set: { fixture } });
}

/**
 * The locks of the agent of the generator (fiche 23, #96, T23.9): the
 * instructions of `next_people`, with two liberties only `packages/fixtures`
 * takes. The people are picked by the statement of the queue (`pickQueue`),
 * or, for the second service, among `personIds` only (`pending`, in the
 * audience, without an active lock, locked `FOR UPDATE SKIP LOCKED` and
 * numbered by id); then `locksFor` gives the `lock_id` of each by its rank,
 * knowing who it is (an imposed case gets one out of the draw of review);
 * then the end of `next_people` itself (`lockPicked`: the old dossiers
 * deleted, the locks taken with their snapshot). Only `packages/fixtures`
 * imports this file, and `lockPicked` is imported only here and by
 * `takeLocks`: no other module can choose the people of a lock.
 */
export async function takeLocksForFixtures(
  tx: Executor,
  input: Omit<TakeLocksInput, 'locks'> & {
    personIds?: readonly number[];
    locksFor: (picked: readonly PickedPerson[]) => Promise<LockToTake[]> | LockToTake[];
  },
  now: Date,
): Promise<TakenLock[]> {
  if (input.n <= 0) return [];
  let picked: PickedPerson[];
  if (input.personIds === undefined) {
    picked = await pickQueue(tx, input, now);
  } else {
    const ids = [...input.personIds].sort((a, b) => a - b);
    if (ids.length === 0) return [];
    const result = await tx.execute<{ id: number; rn: string | number }>(sql`
      WITH picked AS (
        SELECT ${people.id} AS id FROM ${people}
        WHERE ${people.projectId} = ${input.projectId} AND ${people.id} = ANY(${sql.param(ids)}::int[])
          AND ${people.enrichState} = 'pending' AND ${inAudience(people)}
          AND (${input.calibrationOnly}::boolean = false OR ${people.calibration})
          AND NOT EXISTS (SELECT 1 FROM locks l WHERE l.person_id = ${people.id}
                          AND l.status = 'active' AND l.expires_at > ${now})
        ORDER BY ${people.id}
        LIMIT ${input.n}
        FOR UPDATE OF ${people} SKIP LOCKED
      )
      SELECT id, row_number() OVER (ORDER BY id) AS rn FROM picked`);
    picked = result.rows.map((row) => ({ personId: row.id, rank: Number(row.rn) }));
  }
  if (picked.length === 0) return [];
  const locks = await input.locksFor([...picked].sort((a, b) => a.rank - b.rank));
  return lockPicked(tx, { ...input, locks }, picked, now);
}
