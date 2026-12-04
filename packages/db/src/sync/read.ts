import {
  type StarredPlanKind,
  type StarredReadState,
  type StarredRunKind,
  starredPlanKindOf,
  starredPlanKinds,
  starredReadStates,
  starredRules,
  starredRunKind,
  syncRules,
} from '@gitaudience/shared';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { inAudience } from '../people/audience.js';
import { githubApps, instanceSettings, people, projects, stars, syncRunLots, syncRuns } from '../schema/index.js';

/**
 * Reads of the sync (fiche 12 & 13, model §2.2): per-project `own_repo` and
 * starred list passes.
 */

/** Per-project advisory lock key for exclusion vs sync (model §3, D9). */
export function excludeLockKey(projectId: number): string {
  return `exclude:${projectId}`;
}

export type SyncRunRow = typeof syncRuns.$inferSelect;

/** The `running` `own_repo` pass of a project, if any (« Synchroniser » refused with `sync_running`). */
export async function readRunningOwnRepoRun(db: Executor, projectId: number): Promise<SyncRunRow | null> {
  const [row] = await db
    .select()
    .from(syncRuns)
    .where(and(eq(syncRuns.projectId, projectId), eq(syncRuns.kind, 'own_repo'), eq(syncRuns.status, 'running')));
  return row ?? null;
}

/** The last `own_repo` pass of a single project, or null. */
export async function readLastOwnRepoRun(db: Executor, projectId: number): Promise<SyncRunRow | null> {
  const [row] = await db
    .select()
    .from(syncRuns)
    .where(and(eq(syncRuns.projectId, projectId), eq(syncRuns.kind, 'own_repo')))
    .orderBy(desc(syncRuns.startedAt), desc(syncRuns.id))
    .limit(1);
  return row ?? null;
}

/** The last `own_repo` pass of each project, keyed by `projectId`. */
export async function readLastOwnRepoRuns(db: Executor): Promise<Map<number, SyncRunRow>> {
  const rows = await db
    .selectDistinctOn([syncRuns.projectId])
    .from(syncRuns)
    .where(eq(syncRuns.kind, 'own_repo'))
    .orderBy(syncRuns.projectId, desc(syncRuns.startedAt), desc(syncRuns.id));
  return new Map(rows.map((row) => [row.projectId, row] as const));
}

/** The `own_repo` passes of a project, oldest first. */
export async function readOwnRepoRuns(db: Executor, projectId: number): Promise<SyncRunRow[]> {
  return db
    .select()
    .from(syncRuns)
    .where(and(eq(syncRuns.projectId, projectId), eq(syncRuns.kind, 'own_repo')))
    .orderBy(syncRuns.startedAt, syncRuns.id);
}

/** The ids of all projects, sorted. */
export async function readOwnProjectIds(db: Executor): Promise<number[]> {
  const rows = await db.select({ id: projects.id }).from(projects).orderBy(projects.id);
  return rows.map((row) => row.id);
}

/**
 * The ids of projects whose owner account has a `ready` GitHub App, sorted
 * (fiche 03 & 12: global fan-out of `sync.own_repo` and `people.orgs`).
 */
export async function readOwnProjectIdsWithReadyApp(db: Executor): Promise<number[]> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .innerJoin(
      githubApps,
      and(eq(githubApps.ownerGithubId, projects.repoOwnerGithubId), eq(githubApps.status, 'ready')),
    )
    .orderBy(projects.id);
  return rows.map((row) => row.id);
}

/** Of `personIds` in a project, those with an active star on the project's repository. */
export async function readPeopleWithOwnStar(
  db: Executor,
  projectId: number,
  personIds: readonly number[],
): Promise<Set<number>> {
  if (personIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ personId: stars.personId })
    .from(stars)
    .where(and(eq(stars.projectId, projectId), inArray(stars.personId, [...personIds]), isNull(stars.removedAt)));
  return new Set(rows.map((row) => row.personId));
}

export interface OwnRepoPassFacts {
  projectId: number;
  fullName: string;
  stargazerCountApi: number | null;
  activeStars: number;
  lastStatus: string | null;
  completeDetails: unknown[];
}

export async function readOwnRepoPassFacts(db: Executor, projectId?: number): Promise<OwnRepoPassFacts[]> {
  const own =
    projectId === undefined
      ? await db
          .select({
            id: projects.id,
            fullName: projects.repoFullName,
            stargazerCountApi: projects.stargazerCountApi,
          })
          .from(projects)
          .orderBy(projects.id)
      : await db
          .select({
            id: projects.id,
            fullName: projects.repoFullName,
            stargazerCountApi: projects.stargazerCountApi,
          })
          .from(projects)
          .where(eq(projects.id, projectId));
  const facts: OwnRepoPassFacts[] = [];
  for (const project of own) {
    const [active] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(stars)
      .where(and(eq(stars.projectId, project.id), isNull(stars.removedAt)));
    const runs = await readOwnRepoRuns(db, project.id);
    facts.push({
      projectId: project.id,
      fullName: project.fullName,
      stargazerCountApi: project.stargazerCountApi,
      activeStars: active?.n ?? 0,
      lastStatus: runs.at(-1)?.status ?? null,
      completeDetails: runs.filter((run) => run.status === 'complete').map((run) => run.detail),
    });
  }
  return facts;
}

export interface StarredLotRow {
  runId: number;
  projectId: number;
  lot: number;
  kind: StarredRunKind;
  runStatus: string;
  runStartedAt: Date;
  firstPersonId: number;
  lastPersonId: number;
  finishedAt: Date | null;
}

export async function readStarredLot(db: Executor, runId: number, lot: number): Promise<StarredLotRow | null> {
  const [row] = await db
    .select({
      runId: syncRunLots.runId,
      projectId: syncRuns.projectId,
      lot: syncRunLots.lot,
      kind: syncRuns.kind,
      runStatus: syncRuns.status,
      runStartedAt: syncRuns.startedAt,
      firstPersonId: syncRunLots.firstPersonId,
      lastPersonId: syncRunLots.lastPersonId,
      finishedAt: syncRunLots.finishedAt,
    })
    .from(syncRunLots)
    .innerJoin(syncRuns, eq(syncRuns.id, syncRunLots.runId))
    .where(and(eq(syncRunLots.runId, runId), eq(syncRunLots.lot, lot)));
  if (row === undefined) return null;
  const plan = starredPlanKindOf(row.kind);
  if (plan === null) return null;
  return { ...row, kind: starredRunKind(plan) };
}

export interface StarredListTarget {
  personId: number;
  githubId: number;
  login: string;
  state: StarredReadState;
  newestStarredAt: Date | null;
}

export function starredTargetSql(kind: StarredPlanKind) {
  const audience = inAudience({
    inAudience: people.inAudience,
    suspectEffective: people.suspectEffective,
    goneAt: people.goneAt,
  });
  return kind === 'new' ? sql`${audience} AND r.state = 'pending'` : sql`${audience} AND r.state <> 'pending'`;
}

export function readInPassSql(kind: StarredPlanKind, startedAt: Date) {
  const since = startedAt.toISOString();
  const full = sql`(coalesce(r.last_full_at >= ${since}::timestamptz, false)
    OR coalesce(r.last_error_at >= ${since}::timestamptz, false))`;
  return kind === 'incremental'
    ? sql`(${full} OR coalesce(r.last_incremental_at >= ${since}::timestamptz, false))`
    : full;
}

export function readInPass(
  kind: StarredPlanKind,
  startedAt: Date,
  read: { lastFullAt: Date | null; lastIncrementalAt: Date | null; lastErrorAt: Date | null },
): boolean {
  const since = startedAt.getTime();
  const at = (date: Date | null) => date !== null && date.getTime() >= since;
  const full = at(read.lastFullAt) || at(read.lastErrorAt);
  if (kind !== 'incremental') return full;
  return full || at(read.lastIncrementalAt);
}

export async function readStarredLotPeople(db: Executor, lot: StarredLotRow): Promise<StarredListTarget[]> {
  const kind = starredPlanKindOf(lot.kind);
  if (kind === null) return [];
  const { rows } = await db.execute<{
    person_id: number;
    github_id: string;
    login: string;
    state: string;
    newest_starred_at: string | null;
  }>(sql`
    SELECT ${people.id} AS person_id, ${people.githubId}::text AS github_id, ${people.login} AS login, r.state,
      r.newest_starred_at::text AS newest_starred_at
    FROM ${people} JOIN starred_reads r ON r.person_id = ${people.id}
    WHERE ${people.projectId} = ${lot.projectId}
      AND ${people.id} BETWEEN ${lot.firstPersonId} AND ${lot.lastPersonId} AND ${starredTargetSql(kind)}
      AND NOT ${readInPassSql(kind, lot.runStartedAt)}
    ORDER BY ${people.id}
  `);
  return rows.map((row) => ({
    personId: row.person_id,
    githubId: Number(row.github_id),
    login: row.login,
    state: starredReadStates.find((state) => state === row.state) ?? 'pending',
    newestStarredAt: row.newest_starred_at === null ? null : new Date(row.newest_starred_at),
  }));
}

/**
 * The public star counts (`stargazer_count_api`, null when unknown) of the
 * projects whose repository has this owner (#148, model §3): one App per
 * account and the installation of that account (fiche 11), so the projects
 * that share the GraphQL quota `people.repos` reads; `ownRepoReserve` of
 * these counts protects their `sync.own_repo`.
 */
export async function readOwnerStargazerCounts(db: Executor, repoOwnerGithubId: number): Promise<(number | null)[]> {
  const rows = await db
    .select({ count: projects.stargazerCountApi })
    .from(projects)
    .where(eq(projects.repoOwnerGithubId, repoOwnerGithubId))
    .orderBy(projects.id);
  return rows.map((row) => row.count);
}

export async function readStarredBudget(db: Executor): Promise<{ reserve: number; pointsPerHour: number | null }> {
  const [settings] = await db.select({ pointsPerHour: instanceSettings.githubPointsPerHour }).from(instanceSettings);
  return {
    reserve: starredRules.restReserve,
    pointsPerHour: settings?.pointsPerHour ?? null,
  };
}

export async function readStarredRuns(db: Executor, projectId: number, kind?: StarredRunKind): Promise<SyncRunRow[]> {
  const kinds = kind === undefined ? starredPlanKinds.map(starredRunKind) : [kind];
  return db
    .select()
    .from(syncRuns)
    .where(and(eq(syncRuns.projectId, projectId), inArray(syncRuns.kind, kinds)))
    .orderBy(syncRuns.startedAt, syncRuns.id);
}

export async function readStarredRunLots(db: Executor, runId: number) {
  return db.select().from(syncRunLots).where(eq(syncRunLots.runId, runId)).orderBy(syncRunLots.lot);
}

/** True when any project has its first `starred_new` pass running (for hourly matview refresh). */
export async function readFirstStarredPassRunning(db: Executor): Promise<boolean> {
  const { rows } = await db.execute<{ first: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM sync_runs sr
      WHERE sr.kind = 'starred_new' AND sr.status = 'running'
        AND NOT EXISTS (
          SELECT 1 FROM sync_runs r
          WHERE r.project_id = sr.project_id
            AND r.kind IN ('starred_new', 'starred_incremental', 'starred_full')
            AND r.status <> 'running'
            AND EXISTS (SELECT 1 FROM sync_run_lots l
              WHERE l.run_id = r.id AND l.finished_at IS NOT NULL AND NOT l.failed)
        )
    ) AS first
  `);
  return rows[0]?.first === true;
}

export async function readStarredCoverage(
  db: Executor,
  projectId: number,
): Promise<{ audience: number; listsRead: number }> {
  const audience = inAudience({
    inAudience: people.inAudience,
    suspectEffective: people.suspectEffective,
    goneAt: people.goneAt,
  });
  const { rows } = await db.execute<{ audience: number; lists_read: number }>(sql`
    SELECT count(*)::int AS audience,
           count(*) FILTER (WHERE r.state IN ('complete', 'capped'))::int AS lists_read
    FROM ${people} LEFT JOIN starred_reads r ON r.person_id = ${people.id}
    WHERE ${people.projectId} = ${projectId} AND ${audience}
  `);
  return { audience: rows[0]?.audience ?? 0, listsRead: rows[0]?.lists_read ?? 0 };
}

export async function readAudienceStarCounts(
  db: Executor,
  projectId: number,
  githubRepoIds: readonly number[],
): Promise<Map<number, number>> {
  if (githubRepoIds.length === 0) return new Map();
  const ids = [...new Set(githubRepoIds)].sort((a, b) => a - b);
  const audience = inAudience({
    inAudience: people.inAudience,
    suspectEffective: people.suspectEffective,
    goneAt: people.goneAt,
  });
  const { rows } = await db.execute<{ repo_id: number; n: number }>(sql`
    SELECT s.repo_id, count(*)::int AS n
    FROM audience_stars s
    JOIN ${people} ON ${people.id} = s.person_id AND ${audience}
    JOIN starred_reads r ON r.person_id = s.person_id AND r.state IN ('complete', 'capped')
    WHERE s.project_id = ${projectId} AND s.repo_id = ANY(${sql.param(ids)}::int[])
    GROUP BY s.repo_id
  `);
  return new Map(rows.map((row) => [row.repo_id, row.n]));
}

export async function readRepoCountsState(
  db: Executor,
  projectId?: number,
): Promise<{ rows: boolean; refreshedAt: Date | null }> {
  const existsSql =
    projectId === undefined
      ? sql`SELECT EXISTS (SELECT 1 FROM audience_repo_counts) AS found`
      : sql`SELECT EXISTS (SELECT 1 FROM audience_repo_counts WHERE project_id = ${projectId}) AS found`;
  const { rows } = await db.execute<{ found: boolean; refreshed_at: string | null }>(sql`
    SELECT (${existsSql}) AS found,
           (SELECT repo_counts_refreshed_at::text FROM instance_settings) AS refreshed_at
  `);
  const row = rows[0];
  return {
    rows: row?.found === true,
    refreshedAt: row?.refreshed_at == null ? null : new Date(row.refreshed_at),
  };
}

export interface StarredPassFacts {
  runId: number;
  projectId: number;
  kind: string;
  status: string;
  done: number;
  expected: number | null;
  failedLots: number;
}

export async function readClosedStarredPassFacts(db: Executor, projectId?: number): Promise<StarredPassFacts[]> {
  const filter = projectId === undefined ? sql`` : sql`AND r.project_id = ${projectId}`;
  const { rows } = await db.execute<{
    id: number;
    project_id: number;
    kind: string;
    status: string;
    done: number;
    expected: number | null;
    failed_lots: number;
  }>(sql`
    SELECT r.id, r.project_id, r.kind, r.status, r.done, r.expected,
           (SELECT count(*) FROM sync_run_lots l WHERE l.run_id = r.id AND l.failed)::int AS failed_lots
    FROM sync_runs r
    WHERE r.kind IN ('starred_new', 'starred_incremental', 'starred_full') AND r.status <> 'running' ${filter}
    ORDER BY r.id
  `);
  return rows.map((row) => ({
    runId: row.id,
    projectId: row.project_id,
    kind: row.kind,
    status: row.status,
    done: row.done,
    expected: row.expected,
    failedLots: row.failed_lots,
  }));
}

/** A person whose repositories `people.repos` reads (#144): its id, its durable GitHub id and its current login. */
export interface ReposTarget {
  id: number;
  githubId: number;
  login: string;
}

/**
 * The people of a project whose repositories to read (model §3, #144): the
 * audience never read first (index `people_repos_unread`: calibration, then
 * pending, then not suspect, then the most recent `queue_at`, then `id`),
 * then those read more than 30 days ago, oldest first (`people_repos_stale`).
 */
export async function readReposTargets(
  db: Executor,
  projectId: number,
  now: Date,
  limit: number,
  skip: readonly number[] = [],
): Promise<ReposTarget[]> {
  const staleBefore = new Date(now.getTime() - syncRules.reposStaleMs).toISOString();
  const skipped = sql.param([...skip]);
  const { rows } = await db.execute<{ id: number; github_id: string; login: string }>(sql`
    (SELECT id, github_id::text AS github_id, login FROM people
      WHERE project_id = ${projectId} AND repos_read_at IS NULL AND in_audience AND gone_at IS NULL
        AND NOT (id = ANY(${skipped}::int[]))
      ORDER BY calibration DESC NULLS FIRST, (enrich_state = 'pending') DESC, suspect_effective,
        queue_at DESC NULLS FIRST, id
      LIMIT ${limit})
    UNION ALL
    (SELECT id, github_id::text AS github_id, login FROM people
      WHERE project_id = ${projectId} AND repos_read_at IS NOT NULL AND in_audience AND gone_at IS NULL
        AND repos_read_at < ${staleBefore}::timestamptz AND NOT (id = ANY(${skipped}::int[]))
      ORDER BY repos_read_at, id
      LIMIT ${limit})
    LIMIT ${limit}
  `);
  return rows.map((row) => ({ id: row.id, githubId: Number(row.github_id), login: row.login }));
}

export interface OrgsTarget {
  id: number;
  githubId: number;
  login: string;
}

export async function readOrgsTargets(
  db: Executor,
  projectId: number,
  now: Date,
  limit: number,
  skip: readonly number[] = [],
): Promise<OrgsTarget[]> {
  const staleBefore = new Date(now.getTime() - syncRules.orgsStaleMs).toISOString();
  const skipped = sql.param([...skip]);
  const { rows } = await db.execute<{ id: number; github_id: string; login: string }>(sql`
    (SELECT id, github_id::text AS github_id, login FROM people
      WHERE project_id = ${projectId} AND orgs_read_at IS NULL AND in_audience AND gone_at IS NULL
        AND NOT (id = ANY(${skipped}::int[]))
      ORDER BY calibration DESC NULLS FIRST, (enrich_state = 'pending') DESC, suspect_effective,
        queue_at DESC NULLS FIRST, id
      LIMIT ${limit})
    UNION ALL
    (SELECT id, github_id::text AS github_id, login FROM people
      WHERE project_id = ${projectId} AND orgs_read_at IS NOT NULL AND in_audience AND gone_at IS NULL
        AND orgs_read_at < ${staleBefore}::timestamptz AND NOT (id = ANY(${skipped}::int[]))
      ORDER BY orgs_read_at, id
      LIMIT ${limit})
    LIMIT ${limit}
  `);
  return rows.map((row) => ({ id: row.id, githubId: Number(row.github_id), login: row.login }));
}
