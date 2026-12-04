import {
  type CrawlDossier,
  enrichmentRules,
  FREE_TIER_LIMIT,
  type InitialReviewState,
  type JobSink,
  type LockStatus,
  type ReviewResult,
  type StoredCrawlDossier,
  type StoredPayload,
} from '@gitaudience/shared';
import { and, asc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { applyPersonEvent } from '../lifecycle/write.js';
import { inAudience } from '../people/audience.js';
import { countProcessedCapped, lockProjectQuota } from '../projects/read.js';
import { enrichments, excludedPeople, lockDossiers, locks, people, personFacts, projects } from '../schema/index.js';
import type { AcceptedToolCall, CalibrationState, LockRow, ToolCall } from './read.js';
import { acceptedToolCallSchema, ownRepoHasClosedPass, toolLockConditions } from './read.js';

/**
 * Writes of EnrichmentModule (model §2.6, fiche 14, v17): the locks,
 * enrichments insertion (initial `review_state`), `lock_dossiers`, proof of
 * sub-agent tools (`projects.subagent_tools_checked_at`, `subagent_mode`,
 * `subagent_tools_missing_at`: set only), and calibration (`people.calibration`,
 * `projects.calibration_seed`, `projects.enrichment_phase`,
 * `projects.enrichment_opened_at`).
 */

// ---------------------------------------------------------------------------
// next_people (model §4.2, E2).

export interface SharedProject {
  configVersion: number | null;
  profilesRevision: number;
  mcpServerName: string;
  mcpServerNameRevision: number;
  phase: 'calibration' | 'open';
}

/**
 * Reads a project row under `FOR SHARE` (or `FOR NO KEY UPDATE` when the
 * transaction may also write tool proof columns on `projects`). Null when the
 * project does not exist.
 */
export async function shareProject(
  tx: Executor,
  projectId: number,
  strength: 'share' | 'no key update' = 'share',
): Promise<SharedProject | null> {
  const [row] = await tx
    .select({
      configVersion: projects.configVersion,
      profilesRevision: projects.profilesRevision,
      mcpServerName: projects.mcpServerName,
      mcpServerNameRevision: projects.mcpServerNameRevision,
      phase: projects.enrichmentPhase,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for(strength);
  if (row === undefined) return null;
  return { ...row, phase: row.phase === 'open' ? 'open' : 'calibration' };
}

export interface LockToTake {
  lockId: string;
  crawlCapabilityHash: Buffer;
  decideCapabilityHash: Buffer;
}

export interface TakeLocksInput {
  projectId: number;
  tokenId: number;
  n: number;
  locks: readonly LockToTake[];
  calibrationOnly: boolean;
  configVersion: number;
  profileVersions: Readonly<Record<string, number>>;
  mcpServerNameRevision: number;
  lockMinutes: number;
}

export interface TakenLock {
  personId: number;
  lockId: string;
  login: string;
}

const pickedSchema = z.array(z.object({ id: z.number().int(), rn: z.coerce.number().int() }).strict());
const takenSchema = z.array(z.object({ person_id: z.number().int(), lock_id: z.string(), login: z.string() }).strict());

export interface PickedPerson {
  personId: number;
  rank: number;
}

export function pickQueueSql(input: Pick<TakeLocksInput, 'projectId' | 'n' | 'calibrationOnly'>, now: Date) {
  return sql`
    WITH picked AS (
      SELECT ${people.id} AS id, ${people.calibration} AS calibration, ${people.queueRank} AS queue_rank,
             ${people.queueAt} AS queue_at
      FROM ${people}
      WHERE ${people.projectId} = ${input.projectId} AND ${people.enrichState} = 'pending' AND ${inAudience(people)}
        AND (${input.calibrationOnly}::boolean = false OR ${people.calibration})
        AND NOT EXISTS (SELECT 1 FROM locks l WHERE l.person_id = ${people.id}
                        AND l.status = 'active' AND l.expires_at > ${now})
      ORDER BY ${people.calibration} DESC, ${people.queueRank}, ${people.queueAt} DESC, ${people.id}
      LIMIT ${input.n}
      FOR UPDATE OF ${people} SKIP LOCKED
    )
    SELECT id, row_number() OVER (ORDER BY calibration DESC, queue_rank, queue_at DESC, id) AS rn
    FROM picked
  `;
}

export async function pickQueue(
  tx: Executor,
  input: Pick<TakeLocksInput, 'projectId' | 'n' | 'calibrationOnly'>,
  now: Date,
): Promise<PickedPerson[]> {
  if (input.n <= 0) return [];
  const result = await tx.execute(pickQueueSql(input, now));
  return pickedSchema.parse(result.rows).map((row) => ({ personId: row.id, rank: row.rn }));
}

export function deleteOldDossiersSql(picked: readonly number[], now: Date): SQL {
  const ids = [...picked].sort((a, b) => a - b);
  return sql`
    DELETE FROM ${lockDossiers} d USING ${locks} l
    WHERE d.person_id = ANY(${sql.param(ids)}::int[]) AND l.person_id = d.person_id
      AND (l.status <> 'active' OR l.expires_at <= ${now})
  `;
}

export function upsertLocksSql(input: TakeLocksInput, picked: readonly PickedPerson[], now: Date): SQL {
  const rows = JSON.stringify(
    picked.flatMap((person) => {
      const lock = input.locks[person.rank - 1];
      return lock === undefined
        ? []
        : [
            {
              person_id: person.personId,
              lock_id: lock.lockId,
              crawl_hash: lock.crawlCapabilityHash.toString('hex'),
              decide_hash: lock.decideCapabilityHash.toString('hex'),
            },
          ];
    }),
  );
  const expiresAt = new Date(now.getTime() + input.lockMinutes * 60_000);
  return sql`
    WITH taken AS (
      INSERT INTO locks (person_id, project_id, lock_id, token_id, created_at, expires_at, refusals, status,
                         config_version, profile_versions, crawl_capability_hash, decide_capability_hash, tools_seen,
                         mcp_server_name_revision)
      SELECT i.person_id, ${input.projectId}, i.lock_id, ${input.tokenId}, ${now}, ${expiresAt}, 0, 'active',
             ${input.configVersion}, ${JSON.stringify(input.profileVersions)}::jsonb,
             decode(i.crawl_hash, 'hex'), decode(i.decide_hash, 'hex'), 0, ${input.mcpServerNameRevision}
      FROM jsonb_to_recordset(${rows}::jsonb) AS i(person_id int, lock_id uuid, crawl_hash text, decide_hash text)
      ORDER BY i.person_id
      ON CONFLICT (person_id) DO UPDATE
        SET lock_id = excluded.lock_id, token_id = excluded.token_id,
            created_at = excluded.created_at, expires_at = excluded.expires_at,
            refusals = 0, status = 'active',
            config_version = excluded.config_version, profile_versions = excluded.profile_versions,
            crawl_capability_hash = excluded.crawl_capability_hash,
            decide_capability_hash = excluded.decide_capability_hash, tools_seen = 0,
            mcp_server_name_revision = excluded.mcp_server_name_revision
        WHERE locks.status <> 'active' OR locks.expires_at <= ${now}
      RETURNING person_id, lock_id
    )
    SELECT t.person_id, t.lock_id::text AS lock_id, p.login
    FROM taken t JOIN people p ON p.id = t.person_id
  `;
}

export async function lockPicked(
  tx: Executor,
  input: TakeLocksInput,
  picked: readonly PickedPerson[],
  now: Date,
): Promise<TakenLock[]> {
  if (picked.length === 0) return [];
  await tx.execute(
    deleteOldDossiersSql(
      picked.map((person) => person.personId),
      now,
    ),
  );
  const result = await tx.execute(upsertLocksSql(input, picked, now));
  const order = new Map(input.locks.map((lock, index) => [lock.lockId, index]));
  return takenSchema
    .parse(result.rows)
    .map((row) => ({ personId: row.person_id, lockId: row.lock_id, login: row.login }))
    .sort((a, b) => (order.get(a.lockId) ?? 0) - (order.get(b.lockId) ?? 0));
}

const pAlias = alias(people, 'p');

/**
 * Deterministic 500-slot free window CTE shared by `next_people` Branch B and
 * `drawCalibration` when entitlement state is `free` or `unknown` (model §4.1,
 * fiche 25, T14.42, T14.45, T14.46). Bots (`suspect_auto`) are excluded; humans
 * manually marked suspect or excluded (`window_starred_at`) keep their slot.
 */
function freeWindowCte(projectId: number): SQL {
  return sql`
    free_window AS (
      SELECT id AS person_id, github_id, first_starred_at
      FROM (
        (SELECT id, github_id, first_starred_at
         FROM ${people}
         WHERE project_id = ${projectId} AND in_audience AND gone_at IS NULL AND NOT suspect_auto
         ORDER BY first_starred_at DESC, github_id DESC
         LIMIT ${FREE_TIER_LIMIT})
        UNION ALL
        (SELECT NULL::int AS id, github_id, window_starred_at AS first_starred_at
         FROM ${excludedPeople}
         WHERE project_id = ${projectId} AND window_starred_at IS NOT NULL
         ORDER BY window_starred_at DESC, github_id DESC
         LIMIT ${FREE_TIER_LIMIT})
      ) u
      ORDER BY first_starred_at DESC, github_id DESC
      LIMIT ${FREE_TIER_LIMIT}
    )
  `;
}

export async function takeLocks(tx: Executor, input: TakeLocksInput, now: Date): Promise<TakenLock[]> {
  return lockPicked(tx, input, await pickQueue(tx, input, now), now);
}

const freeBranchRowSchema = z.array(
  z
    .object({
      id: z.number().int(),
      calibration: z.boolean(),
    })
    .strict(),
);

/**
 * Two-branch queue selection for `free` / `unknown` state (model §4.1, fiche 25):
 * - Branch A: already counted (`people.processed OR person_facts.shown`), uncapped, `people_queue` order;
 * - Branch B: uncounted inside `free_window`, capped to `min(remaining, n)`.
 * Merged with `calibration DESC`, then Branch A before Branch B, capped to `n`.
 * Caller MUST hold `lockProjectQuota(tx, projectId)`.
 */
export async function pickQueueFree(
  tx: Executor,
  input: Pick<TakeLocksInput, 'projectId' | 'n' | 'calibrationOnly'> & { remaining: number },
  now: Date,
): Promise<PickedPerson[]> {
  if (input.n <= 0) return [];
  const nowIso = now.toISOString();
  const branchARes = await tx.execute(sql`
    SELECT p.id, p.calibration
    FROM ${people} AS p
    LEFT JOIN ${personFacts} AS f ON f.person_id = p.id
    WHERE p.project_id = ${input.projectId}
      AND p.enrich_state = 'pending'
      AND ${inAudience(pAlias)}
      AND (${input.calibrationOnly}::boolean = false OR p.calibration)
      AND (p.processed OR coalesce(f.shown, false))
      AND NOT EXISTS (
        SELECT 1 FROM ${locks} l
        WHERE l.person_id = p.id AND l.status = 'active' AND l.expires_at > ${nowIso}::timestamptz
      )
    ORDER BY p.calibration DESC, p.queue_rank, p.queue_at DESC, p.id
    LIMIT ${input.n}
    FOR UPDATE OF p SKIP LOCKED
  `);
  const branchA = freeBranchRowSchema.parse(branchARes.rows);

  const branchBLimit = Math.min(Math.max(0, input.remaining), input.n);
  let branchB: Array<{ id: number; calibration: boolean }> = [];
  if (branchBLimit > 0) {
    const branchBRes = await tx.execute(sql`
      WITH ${freeWindowCte(input.projectId)}
      SELECT p.id, p.calibration
      FROM free_window fw
      JOIN ${people} AS p ON p.id = fw.person_id
      LEFT JOIN ${personFacts} AS f ON f.person_id = p.id
      WHERE p.project_id = ${input.projectId}
        AND p.enrich_state = 'pending'
        AND ${inAudience(pAlias)}
        AND (${input.calibrationOnly}::boolean = false OR p.calibration)
        AND NOT p.processed
        AND NOT coalesce(f.shown, false)
        AND NOT EXISTS (
          SELECT 1 FROM ${locks} l
          WHERE l.person_id = p.id AND l.status = 'active' AND l.expires_at > ${nowIso}::timestamptz
        )
      ORDER BY p.calibration DESC, p.first_starred_at DESC, p.github_id DESC
      LIMIT ${branchBLimit}
      FOR UPDATE OF p SKIP LOCKED
    `);
    branchB = freeBranchRowSchema.parse(branchBRes.rows);
  }

  // Merge: calibration first, preserving Branch A order then Branch B order, capped to n.
  const merged = [
    ...branchA.filter((row) => row.calibration),
    ...branchB.filter((row) => row.calibration),
    ...branchA.filter((row) => !row.calibration),
    ...branchB.filter((row) => !row.calibration),
  ].slice(0, input.n);
  return merged.map((row, index) => ({ personId: row.id, rank: index + 1 }));
}

export async function takeLocksFree(
  tx: Executor,
  input: TakeLocksInput,
  remaining: number,
  now: Date,
): Promise<TakenLock[]> {
  return lockPicked(tx, input, await pickQueueFree(tx, { ...input, remaining }, now), now);
}

// ---------------------------------------------------------------------------
// The tools of the sub-agents (model §4.1).

export type ToolBit = 1 | 2 | 4;

/**
 * `get_person` accepted (model §4.1): bit 1, in one conditional statement
 * whose conditions include the snapshot (`config_version IS NOT NULL`, #133),
 * so that a refused call sets no bit. Gives the snapshot of the lock from its
 * `RETURNING`, never from a second reading of `locks`.
 */
export async function markPersonRead(db: Executor, call: ToolCall, now: Date): Promise<AcceptedToolCall | null> {
  const [row] = await db
    .update(locks)
    .set({ toolsSeen: sql`${locks.toolsSeen} | 1` })
    .where(toolLockConditions(call, 'crawl', now))
    .returning({
      personId: locks.personId,
      createdAt: locks.createdAt,
      configVersion: locks.configVersion,
      profileVersions: locks.profileVersions,
    });
  return row === undefined ? null : acceptedToolCallSchema.parse(row);
}

/**
 * `get_dossier` accepted (model §4.1): bit 4 when a dossier is deposited, in
 * one statement that also gives the dossier and the snapshot of the lock
 * (#133). Null when refused or without a dossier: nothing set.
 */
export async function markDossierRead(
  db: Executor,
  call: ToolCall,
  now: Date,
): Promise<(AcceptedToolCall & { crawlDossier: unknown }) | null> {
  const result = await db.execute(sql`
    WITH opened AS (
      UPDATE ${locks} SET tools_seen = ${locks.toolsSeen} | 4
      WHERE ${toolLockConditions(call, 'decide', now)}
        AND EXISTS (SELECT 1 FROM ${lockDossiers} d WHERE d.lock_id = ${locks.lockId})
      RETURNING ${locks.personId} AS person_id, ${locks.lockId} AS lock_id, ${locks.createdAt} AS created_at,
        ${locks.configVersion} AS config_version, ${locks.profileVersions} AS profile_versions
    )
    SELECT o.person_id, o.created_at, o.config_version, o.profile_versions, d.crawl_dossier
    FROM opened o JOIN ${lockDossiers} d ON d.lock_id = o.lock_id
  `);
  const row = z
    .object({
      person_id: z.number().int(),
      created_at: z.coerce.date(),
      config_version: z.number().int(),
      profile_versions: z.unknown(),
      crawl_dossier: z.unknown(),
    })
    .array()
    .parse(result.rows)[0];
  if (row === undefined) return null;
  return {
    ...acceptedToolCallSchema.parse({
      personId: row.person_id,
      createdAt: row.created_at,
      configVersion: row.config_version,
      profileVersions: row.profile_versions,
    }),
    crawlDossier: row.crawl_dossier,
  };
}

export async function markDossierSaved(tx: Executor, lockId: string): Promise<void> {
  await tx
    .update(locks)
    .set({ toolsSeen: sql`${locks.toolsSeen} | 2` })
    .where(and(eq(locks.lockId, lockId), eq(locks.status, 'active')));
}

// ---------------------------------------------------------------------------
// The dossiers of the crawler (`lock_dossiers`, model §2.3, #108).

export async function saveLockDossier(
  tx: Executor,
  input: { personId: number; lockId: string; crawlDossier: StoredCrawlDossier },
  now: Date,
): Promise<'saved' | 'same' | 'different'> {
  const inserted = await tx
    .insert(lockDossiers)
    .values({ personId: input.personId, lockId: input.lockId, crawlDossier: input.crawlDossier, savedAt: now })
    .onConflictDoNothing()
    .returning({ lockId: lockDossiers.lockId });
  if (inserted.length > 0) return 'saved';
  const [row] = await tx
    .select({ same: sql<boolean>`${lockDossiers.crawlDossier} = ${JSON.stringify(input.crawlDossier)}::jsonb` })
    .from(lockDossiers)
    .where(and(eq(lockDossiers.personId, input.personId), eq(lockDossiers.lockId, input.lockId)));
  return row?.same === true ? 'same' : 'different';
}

export async function deleteLockDossier(tx: Executor, lockId: string): Promise<boolean> {
  const rows = await tx
    .delete(lockDossiers)
    .where(eq(lockDossiers.lockId, lockId))
    .returning({ lockId: lockDossiers.lockId });
  return rows.length > 0;
}

export async function purgeLockDossiers(
  tx: Executor,
  input: { limit: number; afterMinutes: number; skipLocked: boolean },
  now: Date,
): Promise<number> {
  const before = new Date(now.getTime() - input.afterMinutes * 60_000);
  const locking = input.skipLocked ? sql`FOR UPDATE OF d SKIP LOCKED` : sql`FOR UPDATE OF d`;
  const result = await tx.execute(sql`
    DELETE FROM ${lockDossiers} WHERE person_id IN (
      SELECT d.person_id FROM ${lockDossiers} d
      JOIN ${locks} l ON l.person_id = d.person_id AND l.lock_id = d.lock_id
      WHERE l.status <> 'active' OR l.expires_at < ${before}
      ORDER BY d.person_id
      LIMIT ${input.limit}
      ${locking}
    )
  `);
  return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// The proof of the tools of the sub-agents (model §2.1, §4.1, #108).

function lockUnderCurrentName(lockRevision: number) {
  return eq(projects.mcpServerNameRevision, lockRevision);
}

export async function recordToolsProof(
  tx: Executor,
  projectId: number,
  lockRevision: number,
  now: Date,
): Promise<boolean> {
  const rows = await tx
    .update(projects)
    .set({ subagentToolsCheckedAt: now, subagentMode: 'tools' })
    .where(and(eq(projects.id, projectId), isNull(projects.subagentToolsCheckedAt), lockUnderCurrentName(lockRevision)))
    .returning({ id: projects.id });
  return rows.length > 0;
}

export async function recordFallbackMode(tx: Executor, projectId: number, lockRevision: number): Promise<boolean> {
  const rows = await tx
    .update(projects)
    .set({ subagentMode: 'fallback' })
    .where(and(eq(projects.id, projectId), isNull(projects.subagentMode), lockUnderCurrentName(lockRevision)))
    .returning({ id: projects.id });
  return rows.length > 0;
}

export async function recordToolsMissing(
  tx: Executor,
  projectId: number,
  lockRevision: number,
  now: Date,
): Promise<boolean> {
  const rows = await tx
    .update(projects)
    .set({ subagentToolsMissingAt: now })
    .where(and(eq(projects.id, projectId), isNull(projects.subagentToolsMissingAt), lockUnderCurrentName(lockRevision)))
    .returning({ id: projects.id });
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// save_enrichment and skip_person (E4 to E9).

export interface NewEnrichment {
  projectId: number;
  personId: number;
  lockId: string;
  tokenId: number | null;
  configVersion: number;
  profileVersions: Readonly<Record<string, number>>;
  modelDeclared: string | null;
  payload: StoredPayload;
  crawlDossier: StoredCrawlDossier;
  agentReview: string | null;
  serverReview: string | null;
  reviewState: InitialReviewState;
}

export async function insertEnrichment(tx: Executor, enrichment: NewEnrichment, now: Date): Promise<{ id: number }> {
  const [row] = await tx
    .insert(enrichments)
    .values({
      projectId: enrichment.projectId,
      personId: enrichment.personId,
      lockId: enrichment.lockId,
      tokenId: enrichment.tokenId,
      createdAt: now,
      configVersion: enrichment.configVersion,
      profileVersions: enrichment.profileVersions,
      modelDeclared: enrichment.modelDeclared,
      payload: enrichment.payload,
      crawlDossier: enrichment.crawlDossier,
      agentReview: enrichment.agentReview,
      serverReview: enrichment.serverReview,
      reviewState: enrichment.reviewState,
    })
    .returning({ id: enrichments.id });
  if (row === undefined) throw new Error('insert into enrichments returned no row');
  return row;
}

export async function addLockRefusal(tx: Executor, lockId: string): Promise<number> {
  const [row] = await tx
    .update(locks)
    .set({ refusals: sql`${locks.refusals} + 1` })
    .where(and(eq(locks.lockId, lockId), eq(locks.status, 'active')))
    .returning({ refusals: locks.refusals });
  if (row === undefined) throw new Error('no active lock with this lock_id');
  return row.refusals;
}

export interface ClosedLock {
  toolsSeen: number;
  mcpServerNameRevision: number;
}

export async function closeLock(
  tx: Executor,
  lockId: string,
  status: Exclude<LockStatus, 'active'>,
): Promise<ClosedLock | null> {
  const [row] = await tx
    .update(locks)
    .set({ status })
    .where(and(eq(locks.lockId, lockId), eq(locks.status, 'active')))
    .returning({ toolsSeen: locks.toolsSeen, mcpServerNameRevision: locks.mcpServerNameRevision });
  return row ?? null;
}

export interface AcceptedEnrichment {
  projectId: number;
  personId: number;
  lockId: string;
  tokenId: number;
  configVersion: number;
  profileVersions: Readonly<Record<string, number>>;
  modelDeclared: string | null;
  payload: StoredPayload;
  crawlDossier: StoredCrawlDossier | CrawlDossier;
  review: ReviewResult;
}

export async function recordAcceptedEnrichment(
  tx: Executor,
  jobs: JobSink,
  accepted: AcceptedEnrichment,
  now: Date,
): Promise<{ enrichmentId: number; closed: ClosedLock } | null> {
  const closed = await closeLock(tx, accepted.lockId, 'saved');
  if (closed === null) return null;
  const { id } = await insertEnrichment(
    tx,
    {
      projectId: accepted.projectId,
      personId: accepted.personId,
      lockId: accepted.lockId,
      tokenId: accepted.tokenId,
      configVersion: accepted.configVersion,
      profileVersions: accepted.profileVersions,
      modelDeclared: accepted.modelDeclared,
      payload: accepted.payload,
      crawlDossier: accepted.crawlDossier,
      agentReview: accepted.review.agentReview,
      serverReview: accepted.review.serverReview,
      reviewState: accepted.review.reviewState,
    },
    now,
  );
  await deleteLockDossier(tx, accepted.lockId);
  await applyPersonEvent(tx, jobs, {
    projectId: accepted.projectId,
    personId: accepted.personId,
    event: { type: accepted.review.reviewState === 'ok' ? 'saved_ok' : 'saved_to_review', enrichmentId: id },
    now,
  });
  return { enrichmentId: id, closed };
}

export async function recordSchemaRefusal(
  tx: Executor,
  jobs: JobSink,
  lock: Pick<LockRow, 'projectId' | 'lockId' | 'personId'>,
  now: Date,
): Promise<number> {
  const refusals = await addLockRefusal(tx, lock.lockId);
  if (refusals >= enrichmentRules.refusalsMax) {
    await closeLock(tx, lock.lockId, 'failed');
    await deleteLockDossier(tx, lock.lockId);
    await applyPersonEvent(tx, jobs, {
      projectId: lock.projectId,
      personId: lock.personId,
      event: { type: 'refused_3' },
      now,
    });
  }
  return refusals;
}

// ---------------------------------------------------------------------------
// The calibration (model §4.2, fiche 14, E19).

export interface CalibrationDrawInput {
  seed: string;
  since: Date;
  size: number;
  expected: CalibrationState;
  requireClosedPasses: boolean;
  /** When true (`free` or `unknown` entitlement), restricts candidates to `free_window` (T14.45). */
  restrictedToFreeWindow?: boolean;
}

export type CalibrationDrawResult =
  | { outcome: 'drawn'; drawn: number; changed: number[] }
  | { outcome: 'changed' }
  | { outcome: 'not_due' };

const DRAW_MARGIN = 20;

function activeLockOf(now: Date): SQL {
  return sql`EXISTS (SELECT 1 FROM ${locks} l WHERE l.person_id = ${people.id} AND l.status = 'active'
    AND l.expires_at > ${now.toISOString()}::timestamptz)`;
}

async function drawCandidates(
  tx: Executor,
  projectId: number,
  input: CalibrationDrawInput,
  now: Date,
  limit: number,
): Promise<number[]> {
  if (limit <= 0) return [];
  const since = input.since.toISOString();
  if (input.restrictedToFreeWindow === true) {
    const nowIso = now.toISOString();
    const { rows } = await tx.execute<{ id: number }>(sql`
      WITH ${freeWindowCte(projectId)}
      SELECT p.id AS id
      FROM free_window fw
      JOIN ${people} AS p ON p.id = fw.person_id
      WHERE p.project_id = ${projectId} AND ${inAudience(pAlias)} AND p.enrich_state = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM ${locks} l
          WHERE l.person_id = p.id AND l.status = 'active' AND l.expires_at > ${nowIso}::timestamptz
        )
      ORDER BY (p.first_starred_at >= ${since}::timestamptz) DESC,
        CASE WHEN p.first_starred_at >= ${since}::timestamptz
          THEN md5(${input.seed} || p.github_id::text) END COLLATE "C",
        p.first_starred_at DESC, p.github_id DESC
      LIMIT ${limit}
    `);
    return rows.map((row) => Number(row.id));
  }
  const { rows } = await tx.execute<{ id: number }>(sql`
    SELECT ${people.id} AS id FROM ${people}
    WHERE ${people.projectId} = ${projectId} AND ${inAudience(people)} AND ${people.enrichState} = 'pending'
      AND NOT ${activeLockOf(now)}
    ORDER BY (${people.firstStarredAt} >= ${since}::timestamptz) DESC,
      CASE WHEN ${people.firstStarredAt} >= ${since}::timestamptz
        THEN md5(${input.seed} || ${people.githubId}::text) END COLLATE "C",
      ${people.firstStarredAt} DESC, ${people.id}
    LIMIT ${limit}
  `);
  return rows.map((row) => Number(row.id));
}

async function calibratedIds(tx: Executor, projectId: number): Promise<number[]> {
  const { rows } = await tx.execute<{ id: number }>(
    sql`SELECT ${people.id} AS id FROM ${people} WHERE ${people.projectId} = ${projectId} AND ${people.calibration} ORDER BY ${people.id}`,
  );
  return rows.map((row) => Number(row.id));
}

export async function drawCalibration(
  tx: Executor,
  projectId: number,
  input: CalibrationDrawInput,
  now: Date,
): Promise<CalibrationDrawResult> {
  const before = await calibratedIds(tx, projectId);
  const read = await drawCandidates(tx, projectId, input, now, input.size + DRAW_MARGIN);
  const ids = [...new Set([...before, ...read])].sort((a, b) => a - b);
  if (ids.length > 0) {
    await tx
      .select({ id: people.id })
      .from(people)
      .where(and(eq(people.projectId, projectId), inArray(people.id, ids)))
      .orderBy(asc(people.id))
      .for('update');
  }
  const locked = new Set(ids);
  const calibrated = await calibratedIds(tx, projectId);
  if (calibrated.some((id) => !locked.has(id))) return { outcome: 'changed' };
  const { rows: keptRows } = await tx.execute<{ id: number }>(sql`
    SELECT ${people.id} AS id FROM ${people}
    WHERE ${people.projectId} = ${projectId} AND ${people.calibration}
      AND (${people.enrichState} <> 'pending' OR ${activeLockOf(now)})
  `);
  const kept = new Set(keptRows.map((row) => Number(row.id)));
  const drawn = await drawCandidates(tx, projectId, input, now, input.size - kept.size);
  if (drawn.some((id) => !locked.has(id))) return { outcome: 'changed' };

  const [settings] = await tx
    .select({ phase: projects.enrichmentPhase, seed: projects.calibrationSeed })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('update');
  if (settings === undefined) return { outcome: 'changed' };
  const phase = settings.phase === 'open' ? 'open' : 'calibration';
  if (phase !== input.expected.phase || (settings.seed ?? null) !== input.expected.seed) return { outcome: 'changed' };
  if (input.requireClosedPasses && !(await ownRepoHasClosedPass(tx, projectId))) return { outcome: 'not_due' };

  const drawnSet = new Set(drawn);
  const calibratedSet = new Set(calibrated);
  const unset = calibrated.filter((id) => !kept.has(id) && !drawnSet.has(id));
  const set = drawn.filter((id) => !calibratedSet.has(id)).sort((a, b) => a - b);
  if (unset.length > 0) await tx.update(people).set({ calibration: false }).where(inArray(people.id, unset));
  if (set.length > 0) await tx.update(people).set({ calibration: true }).where(inArray(people.id, set));
  if (drawn.length > 0) {
    await tx.update(projects).set({ calibrationSeed: input.seed }).where(eq(projects.id, projectId));
  }
  return { outcome: 'drawn', drawn: drawn.length, changed: [...unset, ...set].sort((a, b) => a - b) };
}

export async function openEnrichmentPhase(tx: Executor, projectId: number, now: Date): Promise<void> {
  await tx
    .update(projects)
    .set({
      enrichmentPhase: 'open',
      enrichmentOpenedAt: sql`CASE WHEN ${projects.enrichmentPhase} = 'calibration' THEN ${now.toISOString()}::timestamptz
        ELSE ${projects.enrichmentOpenedAt} END`,
    })
    .where(eq(projects.id, projectId));
}

// ---------------------------------------------------------------------------
// Purge of excess enrichments (`enrichment.trim_excess`, E22, model §4.2, fiche 25).

/**
 * Slice 0 of `enrichment.trim_excess` (fiche 25, T25.14): under `projects FOR
 * SHARE -> project_quota`, sets `excluded_people.counted = false` on all
 * counted exclusions of `projectId` without deleting any row nor touching
 * `window_starred_at`.
 */
export async function resetExcludedCounted(tx: Executor, projectId: number): Promise<number> {
  const rows = await tx
    .update(excludedPeople)
    .set({ counted: false })
    .where(and(eq(excludedPeople.projectId, projectId), eq(excludedPeople.counted, true)))
    .returning({ githubId: excludedPeople.githubId });
  return rows.length;
}

export type TrimExcessSliceOutcome =
  | { outcome: 'project_gone'; trimmed: 0 }
  | { outcome: 'stopped'; reason: string; trimmed: 0 }
  | { outcome: 'done'; trimmed: 0 }
  | { outcome: 'trimmed'; trimmed: number };

/**
 * Trims one slice of excess processed people (at most 1,000, model §4.2,
 * fiche 25, T25.7–T25.9):
 * 1. Lock candidate `people` rows in `id ASC` order (`FOR UPDATE`);
 * 2. Lock `projects FOR SHARE`, then `lockProjectQuota`;
 * 3. Re-check live/cached entitlement via `recheckFree()`;
 * 4. Recompute `used` and verify which candidate ids remain outside the top
 *    `keep` (500) by `(first_starred_at DESC, github_id DESC)`;
 * 5. For each excess person: `calibration = false`, delete `lock_dossiers`
 *    then `locks`, call `applyPersonEvent(E22)`, delete `enrichments`.
 */
export async function trimExcessSlice(
  tx: Executor,
  jobs: JobSink,
  input: {
    projectId: number;
    candidateIds: readonly number[];
    actor: number;
    keep: number;
    now: Date;
    recheckFree: () => { ok: true } | { ok: false; reason: string };
  },
): Promise<TrimExcessSliceOutcome> {
  const sortedIds = [...new Set(input.candidateIds)].sort((a, b) => a - b);
  if (sortedIds.length > 0) {
    await tx
      .select({ id: people.id })
      .from(people)
      .where(and(eq(people.projectId, input.projectId), inArray(people.id, sortedIds)))
      .orderBy(asc(people.id))
      .for('update');
  }

  const project = await shareProject(tx, input.projectId, 'share');
  if (project === null) return { outcome: 'project_gone', trimmed: 0 };

  await lockProjectQuota(tx, input.projectId);

  const check = input.recheckFree();
  if (!check.ok) return { outcome: 'stopped', reason: check.reason, trimmed: 0 };

  const used = await countProcessedCapped(tx, input.projectId, input.keep + 1);
  if (used <= input.keep) return { outcome: 'done', trimmed: 0 };
  if (sortedIds.length === 0) return { outcome: 'done', trimmed: 0 };

  // Recompute which of the locked candidate ids remain excess under the quota lock.
  const { rows: stillExcessRows } = await tx.execute<{ id: number }>(sql`
    WITH processed_people AS (
      SELECT p.id, p.first_starred_at, p.github_id
      FROM ${people} AS p
      LEFT JOIN ${personFacts} AS f ON f.person_id = p.id
      WHERE p.project_id = ${input.projectId}
        AND (p.processed OR coalesce(f.shown, false))
    ),
    kept AS (
      SELECT id FROM processed_people
      ORDER BY first_starred_at DESC, github_id DESC
      LIMIT ${input.keep}
    )
    SELECT pp.id
    FROM processed_people pp
    WHERE pp.id = ANY(${sql.param(sortedIds)}::int[])
      AND pp.id NOT IN (SELECT id FROM kept)
    ORDER BY pp.id ASC
  `);
  const toTrim = stillExcessRows.map((row) => Number(row.id));
  if (toTrim.length === 0) return { outcome: 'trimmed', trimmed: 0 };

  // Step 1: unset calibration, delete lock_dossiers then locks.
  await tx
    .update(people)
    .set({ calibration: false })
    .where(and(eq(people.projectId, input.projectId), inArray(people.id, toTrim), eq(people.calibration, true)));
  await tx.delete(lockDossiers).where(inArray(lockDossiers.personId, toTrim));
  await tx.delete(locks).where(and(eq(locks.projectId, input.projectId), inArray(locks.personId, toTrim)));

  // Step 2: E22 (`enrichment_trimmed`) on each person via `applyPersonEvent`.
  for (const personId of toTrim) {
    await applyPersonEvent(tx, jobs, {
      projectId: input.projectId,
      personId,
      event: { type: 'enrichment_trimmed', actor: input.actor },
      now: input.now,
    });
  }

  // Step 3: delete enrichments of the trimmed people (documented D6 exception, model §2.3, §4.2).
  await tx
    .delete(enrichments)
    .where(and(eq(enrichments.projectId, input.projectId), inArray(enrichments.personId, toTrim)));

  return { outcome: 'trimmed', trimmed: toTrim.length };
}
