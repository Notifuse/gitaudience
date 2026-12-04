import type { SyncRunKind, SyncRunStatus } from '@gitaudience/shared';
import { and, eq, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { syncRuns } from '../schema/index.js';

/**
 * The shared write `runs` (model §2.6; owner: Sync; granted to People and
 * Enrichment): creation of a pass of `sync_runs` (always scoped to a project),
 * progress of `done` and `cost`, close. Every function takes the executor
 * first and `now` as a parameter.
 */

export type SyncRunRow = typeof syncRuns.$inferSelect;

export interface NewRun {
  projectId: number;
  kind: SyncRunKind;
  expected?: number | null;
  detail?: Record<string, unknown>;
}

/** A new pass, `running`, started at `now`. */
export async function openRun(tx: Executor, run: NewRun, now: Date): Promise<SyncRunRow> {
  const [row] = await tx
    .insert(syncRuns)
    .values({
      projectId: run.projectId,
      kind: run.kind,
      startedAt: now,
      status: 'running',
      expected: run.expected ?? null,
      detail: run.detail ?? {},
    })
    .returning();
  if (row === undefined) throw new Error('openRun: no row');
  return row;
}

/**
 * A new pass of a kind that has at most one `running` pass per project (model
 * §3, fiche 13): `INSERT … ON CONFLICT DO NOTHING` on the unique index
 * `(project_id, kind) WHERE status = 'running' AND kind <> 'bulk'`. Null when
 * a pass of the kind is already `running` for that project.
 */
export async function openRunOnce(
  tx: Executor,
  run: { projectId: number; kind: SyncRunKind; detail?: Record<string, unknown> },
  now: Date,
): Promise<SyncRunRow | null> {
  const { rows } = await tx.execute<{ id: number }>(sql`
    INSERT INTO sync_runs (project_id, kind, started_at, status, detail)
    VALUES (${run.projectId}, ${run.kind}, ${now.toISOString()}::timestamptz, 'running',
            ${JSON.stringify(run.detail ?? {})}::jsonb)
    ON CONFLICT (project_id, kind) WHERE status = 'running' AND kind <> 'bulk' DO NOTHING
    RETURNING id
  `);
  const id = rows[0]?.id;
  if (id === undefined) return null;
  const [row] = await tx.select().from(syncRuns).where(eq(syncRuns.id, id));
  return row ?? null;
}

/**
 * Serializes requests to requalify every target of a project: takes the
 * transaction-level advisory lock `requalify_all:<projectId>`, then returns
 * the running `bulk` pass for `requalify` (`all = true`) of that project, or
 * null.
 */
export async function lockRunningRequalifyAll(tx: Executor, projectId: number): Promise<SyncRunRow | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`requalify_all:${projectId}`}, 0))`);
  const [row] = await tx
    .select()
    .from(syncRuns)
    .where(
      and(
        eq(syncRuns.projectId, projectId),
        eq(syncRuns.kind, 'bulk'),
        eq(syncRuns.status, 'running'),
        sql`${syncRuns.detail} ->> 'action' = 'requalify'`,
        sql`(${syncRuns.detail} -> 'all') = 'true'::jsonb`,
      ),
    )
    .orderBy(syncRuns.id)
    .limit(1);
  return row ?? null;
}

/**
 * Serializes requests to trim excess enrichments of a project (fiche 25): takes
 * the transaction-level advisory lock `trim_excess:<projectId>`, then returns
 * the running `bulk` pass for `trim_excess` of that project, or null.
 */
export async function lockRunningTrimExcess(tx: Executor, projectId: number): Promise<SyncRunRow | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`trim_excess:${projectId}`}, 0))`);
  const [row] = await tx
    .select()
    .from(syncRuns)
    .where(
      and(
        eq(syncRuns.projectId, projectId),
        eq(syncRuns.kind, 'bulk'),
        eq(syncRuns.status, 'running'),
        sql`${syncRuns.detail} ->> 'action' = 'trim_excess'`,
      ),
    )
    .orderBy(syncRuns.id)
    .limit(1);
  return row ?? null;
}

/** The number of lots of a pass of starred lists (`expected`), set by its plan in the transaction that creates it. */
export async function setRunExpected(tx: Executor, runId: number, expected: number): Promise<void> {
  await tx.update(syncRuns).set({ expected }).where(eq(syncRuns.id, runId));
}

/**
 * Closes `incomplete` the passes of `kind` (optionally for one project) still
 * `running` without any lot finished since `before` (a lost lot after a crash,
 * fiche 13), the start of the pass counting as its last sign of life. Returns
 * their ids.
 */
export async function closeLostRuns(
  tx: Executor,
  input: { projectId?: number; kind: SyncRunKind; before: Date; detail: Record<string, unknown> },
  now: Date,
): Promise<number[]> {
  const byProject = input.projectId === undefined ? sql`` : sql`AND r.project_id = ${input.projectId}`;
  const { rows } = await tx.execute<{ id: number }>(sql`
    UPDATE sync_runs r
    SET status = 'incomplete', finished_at = ${now.toISOString()}::timestamptz,
        detail = (r.detail - 'paused_until') || ${JSON.stringify(input.detail)}::jsonb
    WHERE r.kind = ${input.kind} AND r.status = 'running' ${byProject}
      AND greatest(r.started_at, (SELECT max(l.finished_at) FROM sync_run_lots l WHERE l.run_id = r.id))
        < ${input.before.toISOString()}::timestamptz
    RETURNING r.id
  `);
  return rows.map((row) => row.id).sort((a, b) => a - b);
}

/**
 * The end of a lot of a pass of starred lists (model §3, the exact
 * statement): the lot is marked finished only when it was not
 * (`finished_at IS NULL`), `done` moves only then, and the pass closes only
 * when it is still `running` — `complete`, or `incomplete` when a lot
 * failed — once `done` reaches `expected`.
 */
export async function finishRunLot(
  tx: Executor,
  input: { runId: number; lot: number; failed: boolean; cost: number },
  now: Date,
): Promise<{ counted: boolean; closed: boolean }> {
  if (input.cost > 0) {
    await tx
      .update(syncRuns)
      .set({ cost: sql`${syncRuns.cost} + ${input.cost}` })
      .where(and(eq(syncRuns.id, input.runId), eq(syncRuns.status, 'running')));
  }
  const nowIso = now.toISOString();
  const { rows } = await tx.execute<{ closed: boolean }>(sql`
    WITH fin AS (
      UPDATE sync_run_lots SET finished_at = ${nowIso}::timestamptz, failed = ${input.failed}
      WHERE run_id = ${input.runId} AND lot = ${input.lot} AND finished_at IS NULL
      RETURNING run_id
    )
    UPDATE sync_runs r
    SET done = r.done + 1,
        status = CASE WHEN r.done + 1 < r.expected THEN 'running'
                      WHEN ${input.failed} OR EXISTS (SELECT 1 FROM sync_run_lots l
                           WHERE l.run_id = r.id AND l.failed) THEN 'incomplete'
                      ELSE 'complete' END,
        finished_at = CASE WHEN r.done + 1 = r.expected THEN ${nowIso}::timestamptz END,
        detail = CASE WHEN r.done + 1 = r.expected THEN r.detail - 'paused_until' ELSE r.detail END
    FROM fin
    WHERE r.id = fin.run_id AND r.status = 'running'
    RETURNING r.status <> 'running' AS closed
  `);
  const [row] = rows;
  return { counted: row !== undefined, closed: row?.closed === true };
}

/** Adds to `done` and `cost` of a pass still running, its detail merged with `detail`; false when it is closed or gone. */
export async function advanceRun(
  tx: Executor,
  runId: number,
  done: number,
  cost: number,
  detail: Record<string, unknown> = {},
): Promise<boolean> {
  const rows = await tx
    .update(syncRuns)
    .set({
      done: sql`${syncRuns.done} + ${done}`,
      cost: sql`${syncRuns.cost} + ${cost}`,
      detail: sql`${syncRuns.detail} || ${JSON.stringify(detail)}::jsonb`,
    })
    .where(and(eq(syncRuns.id, runId), eq(syncRuns.status, 'running')))
    .returning({ id: syncRuns.id });
  return rows.length > 0;
}

/**
 * Closes a pass still running (`complete`, `incomplete` or `failed`), its
 * detail merged with `detail`; false when it was already closed or is gone.
 */
export async function closeRun(
  tx: Executor,
  runId: number,
  status: Exclude<SyncRunStatus, 'running'>,
  now: Date,
  detail: Record<string, unknown> = {},
): Promise<boolean> {
  const rows = await tx
    .update(syncRuns)
    .set({ status, finishedAt: now, detail: sql`${syncRuns.detail} || ${JSON.stringify(detail)}::jsonb` })
    .where(and(eq(syncRuns.id, runId), eq(syncRuns.status, 'running')))
    .returning({ id: syncRuns.id });
  return rows.length > 0;
}

/**
 * The pass `bulk` of a job of `people.bulk`, under `SELECT … FOR UPDATE`:
 * its project, its status and the last id written (`detail.cursor`, 0 at
 * first); null when it is gone (project deleted or unknown run).
 */
export async function lockBulkRun(
  db: Executor,
  runId: number,
): Promise<{ projectId: number; running: boolean; cursor: number } | null> {
  const { rows } = await db.execute<{ project_id: number; status: string; cursor: string | null }>(sql`
    SELECT project_id, status, detail->>'cursor' AS cursor FROM sync_runs WHERE id = ${runId} AND kind = 'bulk' FOR UPDATE
  `);
  const row = rows[0];
  if (row === undefined) return null;
  const cursor = Number(row.cursor ?? 0);
  return {
    projectId: row.project_id,
    running: row.status === 'running',
    cursor: Number.isSafeInteger(cursor) ? cursor : 0,
  };
}
