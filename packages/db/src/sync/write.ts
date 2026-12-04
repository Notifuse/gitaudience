import {
  companyNameKey,
  type GithubRepoSummary,
  type JobSink,
  normalizeLocation,
  type OwnRepoFailureReason,
  type OwnRepoRunDetail,
  ownRepoRunDetailSchema,
  passIsComplete,
  type StarredPlanKind,
  type StarredReadState,
  starredReadMode,
  starredReadStates,
  starredRules,
  starredRunDetailSchema,
  starredRunKind,
  starredStateAfterRead,
  syncAlertKey,
  syncRules,
  type TrackedProfileField,
  trackedProfileFields,
} from '@gitaudience/shared';
import { and, eq, sql } from 'drizzle-orm';
import { raiseAlert, resolveAlert } from '../alerts/write.js';
import { type ListedRepo, upsertListedRepoGroups, upsertListedRepos } from '../catalog/write.js';
import type { Executor } from '../client.js';
import {
  applyPersonCreatedEvents,
  applyPersonEvent,
  writeGithubEmails,
  writeLastCompareStarredAt,
} from '../lifecycle/write.js';
import {
  advanceRun,
  closeLostRuns,
  closeRun,
  finishRunLot,
  openRun,
  openRunOnce,
  type SyncRunRow,
  setRunExpected,
} from '../runs/write.js';
import { people, projects, starredReads, syncRunLots, syncRuns, syncSeen } from '../schema/index.js';
import { excludeLockKey, readInPass, starredTargetSql } from './read.js';

/**
 * Writes of SyncModule (model §2.6, v17): `stars`, `starred_reads`,
 * `audience_stars`, `sync_seen`, `people` profile/audience/suspect columns
 * (never `enrich_state` nor `pending_reason`), events E1/E10/E16/E17/E18
 * through `applyPersonEvent`, `person_emails.from_github` and
 * `person_facts.last_compare_starred_at` through `lifecycle`, passes through
 * `runs`, and alerts through `alerts`. All scoped by `project_id`.
 */

export interface Stargazer {
  githubId: number;
  login: string;
  name: string | null;
  bio: string | null;
  company: string | null;
  blog: string | null;
  location: string | null;
  twitter: string | null;
  email: string | null;
  followers: number;
  publicRepos: number;
  githubCreatedAt: Date | null;
  starredAt: Date;
}

export type PassGone = { status: 'gone' };
export type PassSuperseded = { status: 'superseded' };

async function lockRunningPass(tx: Executor, runId: number): Promise<boolean> {
  const [run] = await tx.select({ status: syncRuns.status }).from(syncRuns).where(eq(syncRuns.id, runId)).for('update');
  return run?.status === 'running';
}

/**
 * Opens an `own_repo` pass for a project (model §3): closes any interrupted
 * running pass of the same project as `failed`, cleans stale `sync_seen` rows,
 * and opens a new `own_repo` run. Null when the project no longer exists.
 */
export async function startOwnRepoPass(
  tx: Executor,
  input: { projectId: number; expectedPages: number | null },
  now: Date,
): Promise<SyncRunRow | null> {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .for('share');
  if (project === undefined) return null;
  const interrupted = await tx
    .select({ id: syncRuns.id })
    .from(syncRuns)
    .where(and(eq(syncRuns.projectId, input.projectId), eq(syncRuns.kind, 'own_repo'), eq(syncRuns.status, 'running')))
    .for('update');
  for (const run of interrupted) {
    await closeRun(tx, run.id, 'failed', now, ownRepoRunDetailSchema.parse({ reason: 'interrupted' }));
  }
  await tx.execute(
    sql`DELETE FROM ${syncSeen} WHERE NOT EXISTS (SELECT 1 FROM ${syncRuns} r WHERE r.id = ${syncSeen.runId} AND r.status = 'running')`,
  );
  return openRun(tx, { projectId: input.projectId, kind: 'own_repo', expected: input.expectedPages }, now);
}

export interface LotResult {
  status: 'written';
  created: number;
  rewritten: number;
  excluded: number;
}

function rowOf(stargazer: Stargazer) {
  const location = normalizeLocation(stargazer.location);
  return {
    github_id: stargazer.githubId,
    login: stargazer.login,
    name: stargazer.name,
    bio: stargazer.bio,
    company: stargazer.company,
    blog: stargazer.blog,
    location: stargazer.location,
    twitter: stargazer.twitter,
    email: stargazer.email === null ? null : stargazer.email.toLowerCase(),
    followers: stargazer.followers,
    public_repos: stargazer.publicRepos,
    github_created_at: stargazer.githubCreatedAt?.toISOString() ?? null,
    country_code: location.countryCode,
    city: location.city,
    location_state: location.state,
    company_key: stargazer.company === null ? null : companyNameKey(stargazer.company),
    starred_at: stargazer.starredAt.toISOString(),
  };
}

export function sortedStargazers(stargazers: readonly Stargazer[]): Stargazer[] {
  const byId = new Map<number, Stargazer>();
  for (const stargazer of stargazers) if (!byId.has(stargazer.githubId)) byId.set(stargazer.githubId, stargazer);
  return [...byId.values()].sort((a, b) => a.githubId - b.githubId);
}

function suspectSql(createdAt: string, firstStarredAt: string, followers: string, publicRepos: string) {
  const young = `(${createdAt} IS NOT NULL AND ${firstStarredAt} - ${createdAt} < interval '30 days')`;
  const idle = `(${followers} = 0 AND ${publicRepos} = 0)`;
  return {
    suspect: sql.raw(`(${young} OR ${idle})`),
    reasons: sql.raw(
      `array_remove(ARRAY[CASE WHEN ${young} THEN 'young_account' END, CASE WHEN ${idle} THEN 'no_activity' END]::text[], NULL)`,
    ),
  };
}

const TRACKED = sql.raw(trackedProfileFields.map((field) => `p.${field}`).join(', '));
const TRACKED_NEW = sql.raw(trackedProfileFields.map((field) => `EXCLUDED.${field}`).join(', '));

type UpsertedRow = {
  id: number;
  inserted: boolean;
  old_company: string | null;
  old_blog: string | null;
  old_bio: string | null;
  old_location: string | null;
  old_email: string | null;
  new_company: string | null;
  new_blog: string | null;
  new_bio: string | null;
  new_location: string | null;
  new_email: string | null;
  old_suspect: boolean | null;
  new_suspect: boolean;
  old_in_audience: boolean | null;
};

/** One lot of an `own_repo` pass for a project (model §3, P5, D7). */
export async function writeOwnRepoLot(
  tx: Executor,
  jobs: JobSink,
  input: { runId: number; projectId: number; stargazers: readonly Stargazer[]; pages: number; cost: number },
  now: Date,
): Promise<LotResult | PassGone | PassSuperseded> {
  const sorted = sortedStargazers(input.stargazers);
  const rows = sorted.map(rowOf);
  const nowIso = now.toISOString();

  // Lock hierarchy (model §2.3, fiche 24): `people (id ASC)` before `projects` and `sync_runs`
  // so concurrent `DELETE /api/projects/:slug` never AB/BA-deadlocks with `writeOwnRepoLot`.
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${excludeLockKey(input.projectId)}, 0))`);
  if (sorted.length > 0) {
    await tx.execute(
      sql`SELECT id FROM people WHERE project_id = ${input.projectId} AND github_id = ANY(${sql.param(
        sorted.map((stargazer) => stargazer.githubId),
      )}::bigint[]) ORDER BY id FOR UPDATE`,
    );
  }
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .for('share');
  if (project === undefined) return { status: 'gone' };
  if (!(await lockRunningPass(tx, input.runId))) return { status: 'superseded' };

  const fresh = suspectSql('v.github_created_at', 'v.starred_at', 'v.followers', 'v.public_repos');
  const stored = suspectSql(
    'EXCLUDED.github_created_at',
    'p.first_starred_at',
    'EXCLUDED.followers',
    'EXCLUDED.public_repos',
  );
  const upserted =
    rows.length === 0
      ? []
      : (
          await tx.execute<UpsertedRow>(sql`
    INSERT INTO people AS p (project_id, github_id, login, name, bio, company, blog, location, twitter, email, followers,
      public_repos, github_created_at, country_code, city, location_state, company_key, suspect_auto,
      suspect_reasons, in_audience, first_starred_at, queue_at)
    SELECT ${input.projectId}, v.github_id, v.login, v.name, v.bio, v.company, v.blog, v.location, v.twitter, v.email,
      v.followers, v.public_repos, v.github_created_at, v.country_code, v.city, v.location_state, v.company_key,
      ${fresh.suspect}, ${fresh.reasons}, true, v.starred_at, v.starred_at
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(github_id bigint, login text, name text, bio text,
      company text, blog text, location text, twitter text, email text, followers int, public_repos int,
      github_created_at timestamptz, country_code text, city text, location_state text,
      company_key text, starred_at timestamptz)
    WHERE NOT EXISTS (SELECT 1 FROM excluded_people e WHERE e.project_id = ${input.projectId} AND e.github_id = v.github_id)
    ORDER BY v.github_id
    ON CONFLICT (project_id, github_id) DO UPDATE SET
      login = EXCLUDED.login, name = EXCLUDED.name, bio = EXCLUDED.bio, company = EXCLUDED.company,
      blog = EXCLUDED.blog, location = EXCLUDED.location, twitter = EXCLUDED.twitter, email = EXCLUDED.email,
      followers = EXCLUDED.followers, public_repos = EXCLUDED.public_repos,
      github_created_at = EXCLUDED.github_created_at,
      orgs_read_at = CASE WHEN p.login IS DISTINCT FROM EXCLUDED.login THEN NULL ELSE p.orgs_read_at END,
      repos = CASE WHEN p.login IS DISTINCT FROM EXCLUDED.login THEN '[]'::jsonb ELSE p.repos END,
      repos_read_at = CASE WHEN p.login IS DISTINCT FROM EXCLUDED.login THEN NULL ELSE p.repos_read_at END,
      country_code = EXCLUDED.country_code, city = EXCLUDED.city, location_state = EXCLUDED.location_state,
      company_key = EXCLUDED.company_key,
      suspect_auto = ${stored.suspect}, suspect_reasons = ${stored.reasons}, in_audience = true,
      profile_updated_at = CASE WHEN (${TRACKED}) IS DISTINCT FROM (${TRACKED_NEW})
        THEN ${nowIso}::timestamptz ELSE p.profile_updated_at END
    WHERE (p.login, p.name, p.bio, p.company, p.blog, p.location, p.twitter, p.email, p.github_created_at,
        p.followers > 0, p.public_repos > 0, p.in_audience)
      IS DISTINCT FROM (EXCLUDED.login, EXCLUDED.name, EXCLUDED.bio, EXCLUDED.company, EXCLUDED.blog,
        EXCLUDED.location, EXCLUDED.twitter, EXCLUDED.email, EXCLUDED.github_created_at, EXCLUDED.followers > 0,
        EXCLUDED.public_repos > 0, true)
    RETURNING p.id, (old.id IS NULL) AS inserted,
      old.company AS old_company, old.blog AS old_blog, old.bio AS old_bio, old.location AS old_location,
      old.email AS old_email, p.company AS new_company, p.blog AS new_blog, p.bio AS new_bio,
      p.location AS new_location, p.email AS new_email,
      old.suspect_auto AS old_suspect, p.suspect_auto AS new_suspect, old.in_audience AS old_in_audience
  `)
        ).rows;

  const githubIds = sorted.map((stargazer) => stargazer.githubId);
  const present =
    githubIds.length === 0
      ? []
      : (
          await tx.execute<{ id: number; github_id: string }>(
            sql`SELECT id, github_id::text AS github_id FROM people
              WHERE project_id = ${input.projectId} AND github_id = ANY(${sql.param(githubIds)}::bigint[]) ORDER BY id`,
          )
        ).rows;
  const starredAtOf = new Map(sorted.map((stargazer) => [String(stargazer.githubId), stargazer.starredAt]));
  const seen = present.map((row) => ({ personId: row.id, starredAt: starredAtOf.get(row.github_id) ?? now }));
  const excluded = sorted.length - present.length;

  const created = upserted.filter((row) => row.inserted).map((row) => row.id);
  if (created.length > 0) {
    await tx
      .insert(starredReads)
      .values([...created].sort((a, b) => a - b).map((personId) => ({ personId, projectId: input.projectId })))
      .onConflictDoNothing();
  }

  if (seen.length > 0) {
    const personIds = seen.map((row) => row.personId);
    const starredAts = seen.map((row) => row.starredAt.toISOString());
    await tx.execute(sql`
      WITH input AS (
        SELECT * FROM unnest(${sql.param(personIds)}::int[], ${sql.param(starredAts)}::timestamptz[]) AS i(person_id, starred_at)
      ), missing AS (
        SELECT i.* FROM input i
        WHERE NOT EXISTS (SELECT 1 FROM stars s WHERE s.project_id = ${input.projectId} AND s.person_id = i.person_id
          AND s.removed_at IS NULL)
      ), last_removed AS (
        SELECT DISTINCT ON (s.person_id) s.id, s.person_id, s.starred_at
        FROM stars s JOIN missing m ON m.person_id = s.person_id
        WHERE s.project_id = ${input.projectId}
        ORDER BY s.person_id, s.removed_at DESC, s.id DESC
      ), reopened AS (
        UPDATE stars s SET removed_at = NULL
        FROM last_removed l JOIN missing m ON m.person_id = l.person_id
        WHERE s.id = l.id AND l.starred_at = m.starred_at
        RETURNING s.person_id
      )
      INSERT INTO stars (project_id, person_id, starred_at)
      SELECT ${input.projectId}, m.person_id, m.starred_at FROM missing m
      WHERE m.person_id NOT IN (SELECT person_id FROM reopened)
      ORDER BY m.person_id
    `);
    await tx.execute(sql`
      INSERT INTO sync_seen (run_id, person_id, starred_at)
      SELECT ${input.runId}, i.person_id, i.starred_at
      FROM unnest(${sql.param(personIds)}::int[], ${sql.param(starredAts)}::timestamptz[]) AS i(person_id, starred_at)
      ORDER BY i.person_id
      ON CONFLICT DO NOTHING
    `);
  }

  // E1 for the people created by the lot, at once (no job, no person_events: the order with the events below is free).
  await applyPersonCreatedEvents(tx, { projectId: input.projectId, personIds: created, now });
  for (const row of [...upserted].sort((a, b) => a.id - b.id)) {
    if (row.inserted) continue;
    const fields = changedFields(row);
    if (fields.length > 0) {
      await applyPersonEvent(tx, jobs, {
        projectId: input.projectId,
        personId: row.id,
        event: { type: 'profile_changed', fields },
        now,
      });
    }
    if (row.old_suspect !== row.new_suspect) {
      await applyPersonEvent(tx, jobs, {
        projectId: input.projectId,
        personId: row.id,
        event: { type: 'suspect_changed', actor: null },
        now,
      });
    }
    if (row.old_in_audience === false) {
      await applyPersonEvent(tx, jobs, {
        projectId: input.projectId,
        personId: row.id,
        event: { type: 'audience_changed' },
        now,
      });
    }
  }
  await writeGithubEmails(
    tx,
    input.projectId,
    upserted.map((row) => ({ personId: row.id, before: row.inserted ? null : row.old_email, after: row.new_email })),
    now,
  );

  // Safety net (D9): a person excluded while the lot ran is not kept.
  await tx.execute(sql`
    DELETE FROM people p USING excluded_people e
    WHERE p.project_id = ${input.projectId} AND e.project_id = ${input.projectId} AND p.github_id = e.github_id
  `);
  await advanceRun(tx, input.runId, input.pages, input.cost);
  return { status: 'written', created: created.length, rewritten: upserted.length - created.length, excluded };
}

function changedFields(row: UpsertedRow): TrackedProfileField[] {
  const pairs: Record<TrackedProfileField, [string | null, string | null]> = {
    company: [row.old_company, row.new_company],
    blog: [row.old_blog, row.new_blog],
    bio: [row.old_bio, row.new_bio],
    location: [row.old_location, row.new_location],
    email: [row.old_email, row.new_email],
  };
  return trackedProfileFields.filter((field) => pairs[field][0] !== pairs[field][1]);
}

export type PassEnd =
  | { status: 'complete'; read: number; removed: number }
  | { status: 'incomplete'; read: number }
  | PassGone
  | PassSuperseded;

export async function finishOwnRepoPass(
  tx: Executor,
  jobs: JobSink,
  input: {
    runId: number;
    projectId: number;
    expected: number;
    publicCount: number | null;
    excludedSeen: number;
    paginationComplete: boolean;
  },
  now: Date,
): Promise<PassEnd> {
  // Lock hierarchy (model §2.3, fiche 24): lock candidate `people` rows (`id ASC`) before
  // `projects` and `sync_runs` so concurrent `DELETE /api/projects/:slug` cannot AB/BA-deadlock.
  // Computed via `EXCEPT` so Postgres always scans `stars` and `sync_seen` once (O(N log N)),
  // avoiding a cubic nested-loop plan when `pg_stats` has not yet analyzed a new `project_id`
  // or an ephemeral `sync_seen` batch (e.g. a newly added project or `demo.reset`).
  await tx.execute(sql`
    WITH gone AS (
      SELECT s.person_id FROM stars s
      WHERE s.project_id = ${input.projectId} AND s.removed_at IS NULL
      EXCEPT
      SELECT v.person_id FROM sync_seen v WHERE v.run_id = ${input.runId}
    )
    SELECT p.id FROM people p
    WHERE p.id = ANY(ARRAY(SELECT person_id FROM gone)) AND p.project_id = ${input.projectId}
    ORDER BY p.id FOR UPDATE
  `);
  const [project] = await tx
    .select({ id: projects.id, fullName: projects.repoFullName })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .for('share');
  if (project === undefined) return { status: 'gone' };
  if (!(await lockRunningPass(tx, input.runId))) return { status: 'superseded' };
  const [counted] = (
    await tx.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM sync_seen WHERE run_id = ${input.runId}`)
  ).rows;
  const read = (counted?.n ?? 0) + input.excludedSeen;
  const complete = passIsComplete({
    paginationComplete: input.paginationComplete,
    read,
    expected: input.expected,
    publicCount: input.publicCount,
  });
  const key = syncAlertKey(project.fullName);
  const scope = { projectId: input.projectId };
  const detail: OwnRepoRunDetail = { excluded_seen: input.excludedSeen, read, expected: input.expected };
  let removed = 0;
  if (complete) {
    await closeRun(tx, input.runId, 'complete', now, ownRepoRunDetailSchema.parse(detail));
    const gone = (
      await tx.execute<{ person_id: number }>(sql`
        WITH gone AS (
          SELECT s.person_id FROM stars s
          WHERE s.project_id = ${input.projectId} AND s.removed_at IS NULL
          EXCEPT
          SELECT v.person_id FROM sync_seen v WHERE v.run_id = ${input.runId}
        )
        UPDATE stars s SET removed_at = ${now.toISOString()}::timestamptz
        WHERE s.project_id = ${input.projectId} AND s.removed_at IS NULL
          AND s.person_id = ANY(ARRAY(SELECT person_id FROM gone))
        RETURNING s.person_id
      `)
    ).rows.map((row) => row.person_id);
    removed = gone.length;
    await leaveAudienceWithoutStar(tx, jobs, input.projectId, gone, now);
    await resolveAlert(tx, scope, 'sync_incomplete', key, now);
  } else {
    await closeRun(tx, input.runId, 'incomplete', now, ownRepoRunDetailSchema.parse(detail));
    await raiseAlert(
      tx,
      jobs,
      { scope, kind: 'sync_incomplete', key, detail: { full_name: project.fullName, read, expected: input.expected } },
      now,
    );
  }
  await resolveAlert(tx, scope, 'repo_inaccessible', key, now);
  await resolveAlert(tx, scope, 'repo_private', key, now);
  await sendDerivedJobs(tx, jobs, input.projectId);
  await tx.delete(syncSeen).where(eq(syncSeen.runId, input.runId));
  return complete ? { status: 'complete', read, removed } : { status: 'incomplete', read };
}

export async function failOwnRepoPass(
  tx: Executor,
  jobs: JobSink,
  input: {
    runId: number;
    projectId: number;
    reason: OwnRepoFailureReason;
    excludedSeen: number;
    inaccessible: boolean;
    alert?: 'repo_inaccessible' | 'repo_private';
  },
  now: Date,
): Promise<boolean> {
  if (!(await lockRunningPass(tx, input.runId))) return false;
  await closeRun(
    tx,
    input.runId,
    'failed',
    now,
    ownRepoRunDetailSchema.parse({ reason: input.reason, excluded_seen: input.excludedSeen }),
  );
  await tx.delete(syncSeen).where(eq(syncSeen.runId, input.runId));
  const alertKind = input.alert ?? (input.inaccessible ? 'repo_inaccessible' : undefined);
  if (alertKind !== undefined) {
    const [project] = await tx
      .select({ fullName: projects.repoFullName })
      .from(projects)
      .where(eq(projects.id, input.projectId));
    if (project !== undefined) {
      await raiseAlert(
        tx,
        jobs,
        {
          scope: { projectId: input.projectId },
          kind: alertKind,
          key: syncAlertKey(project.fullName),
          detail: { full_name: project.fullName },
        },
        now,
      );
    }
  }
  return true;
}

async function leaveAudienceWithoutStar(
  tx: Executor,
  jobs: JobSink,
  projectId: number,
  personIds: readonly number[],
  now: Date,
) {
  if (personIds.length === 0) return;
  const sorted = [...new Set(personIds)].sort((a, b) => a - b);
  const left = (
    await tx.execute<{ id: number }>(sql`
      UPDATE people p SET in_audience = false
      FROM (SELECT id FROM people WHERE project_id = ${projectId} AND id = ANY(${sql.param(sorted)}::int[])
            ORDER BY id FOR UPDATE) AS l
      WHERE p.id = l.id AND p.in_audience
        AND NOT EXISTS (SELECT 1 FROM stars s
          WHERE s.project_id = ${projectId} AND s.person_id = p.id AND s.removed_at IS NULL)
      RETURNING p.id
    `)
  ).rows
    .map((row) => row.id)
    .sort((a, b) => a - b);
  for (const personId of left) {
    await applyPersonEvent(tx, jobs, { projectId, personId, event: { type: 'audience_changed' }, now });
  }
}

async function sendDerivedJobs(tx: Executor, jobs: JobSink, projectId: number): Promise<void> {
  await jobs.send('people.orgs', { project_id: projectId });
  await jobs.send('people.repos', { project_id: projectId });
  const [pending] = (
    await tx.execute<{ found: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM ${starredReads} r JOIN people p ON p.id = r.person_id
        WHERE p.project_id = ${projectId} AND r.state = 'pending' AND p.in_audience AND p.gone_at IS NULL) AS found
    `)
  ).rows;
  if (pending?.found === true) await jobs.send('sync.starred_plan', { project_id: projectId, kind: 'new' });
  const [project] = await tx
    .select({ phase: projects.enrichmentPhase, seed: projects.calibrationSeed })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (project === undefined) return;
  if (project.phase !== 'calibration' || project.seed !== null) return;
  await jobs.send('enrichment.calibration_draw', { project_id: projectId });
}

export type StarredPlanResult =
  | { status: 'gone' }
  | { status: 'running_already' }
  | { status: 'empty'; runId: number }
  | { status: 'planned'; runId: number; lots: number };

export async function planStarredPass(
  tx: Executor,
  jobs: JobSink,
  input: { projectId: number; kind: StarredPlanKind },
  now: Date,
): Promise<StarredPlanResult> {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .for('share');
  if (project === undefined) return { status: 'gone' };
  const runKind = starredRunKind(input.kind);
  await closeLostRuns(
    tx,
    {
      projectId: input.projectId,
      kind: runKind,
      before: new Date(now.getTime() - starredRules.lostPassMs),
      detail: starredRunDetailSchema.parse({ reason: 'lost' }),
    },
    now,
  );
  const run = await openRunOnce(tx, { projectId: input.projectId, kind: runKind }, now);
  if (run === null) return { status: 'running_already' };
  const { rows } = await tx.execute<{ lot: number; first_id: number; last_id: number }>(sql`
    SELECT (n / ${starredRules.lotSize})::int AS lot, min(id)::int AS first_id, max(id)::int AS last_id
    FROM (SELECT ${people.id} AS id, (row_number() OVER (ORDER BY ${people.id}) - 1) AS n
          FROM ${people} JOIN starred_reads r ON r.person_id = ${people.id}
          WHERE ${people.projectId} = ${input.projectId} AND ${starredTargetSql(input.kind)}) AS targets
    GROUP BY 1
    ORDER BY 1
  `);
  if (rows.length === 0) {
    await setRunExpected(tx, run.id, 0);
    await closeRun(tx, run.id, 'complete', now);
    return { status: 'empty', runId: run.id };
  }
  await tx
    .insert(syncRunLots)
    .values(
      rows.map((row) => ({ runId: run.id, lot: row.lot, firstPersonId: row.first_id, lastPersonId: row.last_id })),
    );
  await setRunExpected(tx, run.id, rows.length);
  for (const row of rows) await jobs.send('sync.starred_lot', { run_id: run.id, lot: row.lot });
  return { status: 'planned', runId: run.id, lots: rows.length };
}

export interface ListedStar extends ListedRepo {
  starredAt: Date;
}

export type ListSkipped = { status: 'skipped'; reason: 'no_person' | 'already_read' };

async function lockListRead(
  tx: Executor,
  personId: number,
  run: { startedAt: Date; kind: StarredPlanKind },
): Promise<{
  projectId: number;
  state: StarredReadState;
  newestStarredAt: Date | null;
  alreadyRead: boolean;
} | null> {
  const { rows } = await tx.execute<{
    project_id: number;
    state: string;
    newest_starred_at: string | null;
    last_full_at: string | null;
    last_incremental_at: string | null;
    last_error_at: string | null;
  }>(sql`
    SELECT p.project_id, r.state, r.newest_starred_at::text AS newest_starred_at, r.last_full_at::text AS last_full_at,
      r.last_incremental_at::text AS last_incremental_at, r.last_error_at::text AS last_error_at
    FROM people p JOIN starred_reads r ON r.person_id = p.id
    WHERE p.id = ${personId}
    FOR KEY SHARE OF p FOR UPDATE OF r
  `);
  const [read] = rows;
  if (read === undefined) return null;
  const date = (value: string | null) => (value === null ? null : new Date(value));
  const alreadyRead = readInPass(run.kind, run.startedAt, {
    lastFullAt: date(read.last_full_at),
    lastIncrementalAt: date(read.last_incremental_at),
    lastErrorAt: date(read.last_error_at),
  });
  return {
    projectId: read.project_id,
    state: starredReadStates.find((state) => state === read.state) ?? 'pending',
    newestStarredAt: date(read.newest_starred_at),
    alreadyRead,
  };
}

/** `lockListRead` for a group of people, in one statement (ids ascending). */
async function lockListReads(
  tx: Executor,
  personIds: readonly number[],
  run: { startedAt: Date; kind: StarredPlanKind },
): Promise<
  Map<number, { projectId: number; state: StarredReadState; newestStarredAt: Date | null; alreadyRead: boolean }>
> {
  const { rows } = await tx.execute<{
    person_id: number;
    project_id: number;
    state: string;
    newest_starred_at: string | null;
    last_full_at: string | null;
    last_incremental_at: string | null;
    last_error_at: string | null;
  }>(sql`
    SELECT p.id AS person_id, p.project_id, r.state, r.newest_starred_at::text AS newest_starred_at,
      r.last_full_at::text AS last_full_at, r.last_incremental_at::text AS last_incremental_at,
      r.last_error_at::text AS last_error_at
    FROM people p JOIN starred_reads r ON r.person_id = p.id
    WHERE p.id = ANY(${sql.param([...personIds])}::int[])
    ORDER BY p.id
    FOR KEY SHARE OF p FOR UPDATE OF r
  `);
  const date = (value: string | null) => (value === null ? null : new Date(value));
  return new Map(
    rows.map((read) => [
      read.person_id,
      {
        projectId: read.project_id,
        state: starredReadStates.find((state) => state === read.state) ?? 'pending',
        newestStarredAt: date(read.newest_starred_at),
        alreadyRead: readInPass(run.kind, run.startedAt, {
          lastFullAt: date(read.last_full_at),
          lastIncrementalAt: date(read.last_incremental_at),
          lastErrorAt: date(read.last_error_at),
        }),
      },
    ]),
  );
}

function readAt(mode: 'full' | 'incremental', now: Date) {
  return mode === 'full' ? { lastFullAt: now } : { lastIncrementalAt: now };
}

/** What a list read writes into `starred_reads` (fiche 13): the newest star kept, the state, the count. */
function listOutcome(
  read: { state: StarredReadState; newestStarredAt: Date | null },
  input: {
    stars: readonly ListedStar[];
    totalCount?: number | null;
    reachedCap: boolean;
    stoppedAtPoint: boolean;
    skipRemovals?: boolean;
  },
  mode: 'full' | 'incremental',
  distinctRepos: number,
): { newest: Date | null; state: 'complete' | 'capped'; totalUpdate: { totalCount?: number | null } } {
  const newestRead = input.stars.reduce<Date | null>(
    (max, star) => (max === null || star.starredAt.getTime() > max.getTime() ? star.starredAt : max),
    null,
  );
  const previous = read.newestStarredAt;
  let newest = newestRead;
  if (
    (mode === 'incremental' || input.skipRemovals === true) &&
    previous !== null &&
    (newestRead === null || previous > newestRead)
  ) {
    newest = previous;
  }
  const state = starredStateAfterRead({
    mode,
    previous: read.state,
    reachedCap: input.reachedCap,
    stoppedAtPoint: input.stoppedAtPoint,
  });
  const totalUpdate =
    input.totalCount !== undefined
      ? { totalCount: input.totalCount }
      : mode === 'full' && input.skipRemovals !== true
        ? { totalCount: state === 'capped' ? null : distinctRepos }
        : {};
  return { newest, state, totalUpdate };
}

export async function writeStarredList(
  tx: Executor,
  input: {
    personId: number;
    runStartedAt: Date;
    kind: StarredPlanKind;
    stars: readonly ListedStar[];
    totalCount?: number | null;
    reachedCap: boolean;
    stoppedAtPoint: boolean;
    skipRemovals?: boolean;
    emptyRawList?: boolean;
  },
  now: Date,
): Promise<
  { status: 'written'; state: 'complete' | 'capped' | 'hidden'; removed: number; metaUpdated: number } | ListSkipped
> {
  const read = await lockListRead(tx, input.personId, { startedAt: input.runStartedAt, kind: input.kind });
  if (read === null) return { status: 'skipped', reason: 'no_person' };
  if (read.alreadyRead) return { status: 'skipped', reason: 'already_read' };
  const mode: 'full' | 'incremental' = read.state === 'hidden' ? 'full' : starredReadMode(input.kind);

  if (mode === 'full' && read.state !== 'pending' && input.emptyRawList === true) {
    const [existing] = (
      await tx.execute<{ found: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM audience_stars WHERE person_id = ${input.personId}) AS found`,
      )
    ).rows;
    if (read.state === 'hidden' || existing?.found === true) {
      await tx
        .update(starredReads)
        .set({ state: 'hidden', totalCount: null, lastFullAt: now })
        .where(eq(starredReads.personId, input.personId));
      await writeLastCompareStarredAt(tx, read.projectId, [input.personId]);
      return { status: 'written', state: 'hidden', removed: 0, metaUpdated: 0 };
    }
  }

  const { ids, metaUpdated } = await upsertListedRepos(tx, input.stars, now);
  const byRepo = new Map<number, Date>();
  for (const star of input.stars) {
    const repoId = ids.get(star.githubId);
    if (repoId === undefined) throw new Error(`github_repos: no row for ${star.githubId}`);
    const known = byRepo.get(repoId);
    if (known === undefined || known.getTime() < star.starredAt.getTime()) byRepo.set(repoId, star.starredAt);
  }
  const repoIds = [...byRepo.keys()].sort((a, b) => a - b);
  const starredAts = repoIds.map((repoId) => (byRepo.get(repoId) ?? now).toISOString());
  if (repoIds.length > 0) {
    await tx.execute(sql`
      INSERT INTO audience_stars (person_id, project_id, repo_id, starred_at)
      SELECT ${input.personId}, ${read.projectId}, i.repo_id, i.starred_at
      FROM unnest(${sql.param(repoIds)}::int[], ${sql.param(starredAts)}::timestamptz[]) AS i(repo_id, starred_at)
      ORDER BY i.repo_id
      ON CONFLICT (person_id, repo_id) DO UPDATE SET starred_at = excluded.starred_at
        WHERE audience_stars.starred_at < excluded.starred_at
    `);
  }

  if (read.state === 'hidden' && input.skipRemovals === true) {
    await tx
      .update(starredReads)
      .set({ state: 'hidden', totalCount: null, lastFullAt: now })
      .where(eq(starredReads.personId, input.personId));
    await writeLastCompareStarredAt(tx, read.projectId, [input.personId]);
    return { status: 'written', state: 'hidden', removed: 0, metaUpdated };
  }

  let removed = 0;
  if (mode === 'full' && read.state !== 'pending' && input.skipRemovals !== true) {
    const oldest = input.stars.reduce<Date | null>(
      (min, star) => (min === null || star.starredAt.getTime() < min.getTime() ? star.starredAt : min),
      null,
    );
    const window =
      input.reachedCap && oldest !== null ? sql`AND starred_at >= ${oldest.toISOString()}::timestamptz` : sql``;
    const deleted = await tx.execute(sql`
      DELETE FROM audience_stars
      WHERE person_id = ${input.personId} AND NOT (repo_id = ANY(${sql.param(repoIds)}::int[])) ${window}
    `);
    removed = deleted.rowCount ?? 0;
  }
  const { newest, state, totalUpdate } = listOutcome(read, input, mode, repoIds.length);
  await tx
    .update(starredReads)
    .set({ newestStarredAt: newest, ...totalUpdate, state, ...readAt(mode, now) })
    .where(eq(starredReads.personId, input.personId));
  await writeLastCompareStarredAt(tx, read.projectId, [input.personId]);
  return { status: 'written', state, removed, metaUpdated };
}

export async function writeHiddenList(
  tx: Executor,
  input: { personId: number; runStartedAt: Date; kind: StarredPlanKind },
  now: Date,
): Promise<{ status: 'written' } | ListSkipped> {
  const read = await lockListRead(tx, input.personId, { startedAt: input.runStartedAt, kind: input.kind });
  if (read === null) return { status: 'skipped', reason: 'no_person' };
  if (read.alreadyRead) return { status: 'skipped', reason: 'already_read' };
  await tx
    .update(starredReads)
    .set({ state: 'hidden', totalCount: null, ...readAt(starredReadMode(input.kind), now) })
    .where(eq(starredReads.personId, input.personId));
  await writeLastCompareStarredAt(tx, read.projectId, [input.personId]);
  return { status: 'written' };
}

/** One list of `writeStarredLists`: the stars read, or a list found hidden (`writeHiddenList`). */
export type StarredListWrite =
  | { personId: number; hidden: true }
  | {
      personId: number;
      hidden?: false;
      stars: readonly ListedStar[];
      totalCount?: number | null;
      reachedCap: boolean;
      stoppedAtPoint: boolean;
    };

export type StarredListWritten = { status: 'written'; state: 'complete' | 'capped' | 'hidden'; removed: number };

/**
 * The starred lists of a group of people of the same pass, written at once
 * (fiche 23: the generator writes its passes by lots of about 500 people),
 * with the same rows as `writeStarredList` and `writeHiddenList` called for
 * each person in the order of the ids: the people locked in one statement
 * (`people` `FOR KEY SHARE`, `starred_reads` `FOR UPDATE`, ids ascending),
 * the repositories by `upsertListedRepoGroups`, then one statement per table
 * for the whole group. Without the options of the worker (`skipRemovals`,
 * `emptyRawList`). A person given twice is refused.
 */
export async function writeStarredLists(
  tx: Executor,
  input: { runStartedAt: Date; kind: StarredPlanKind; lists: readonly StarredListWrite[] },
  now: Date,
): Promise<{ results: Map<number, StarredListWritten | ListSkipped>; metaUpdated: number }> {
  const sorted = [...input.lists].sort((a, b) => a.personId - b.personId);
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index]?.personId === sorted[index - 1]?.personId) {
      throw new Error(`writeStarredLists: the person ${sorted[index]?.personId} is given twice`);
    }
  }
  const results = new Map<number, StarredListWritten | ListSkipped>();
  if (sorted.length === 0) return { results, metaUpdated: 0 };
  const reads = await lockListReads(
    tx,
    sorted.map((list) => list.personId),
    { startedAt: input.runStartedAt, kind: input.kind },
  );
  const lists = sorted.flatMap((list) => {
    const read = reads.get(list.personId);
    if (read === undefined) {
      results.set(list.personId, { status: 'skipped', reason: 'no_person' });
      return [];
    }
    if (read.alreadyRead) {
      results.set(list.personId, { status: 'skipped', reason: 'already_read' });
      return [];
    }
    return [{ list, read }];
  });

  const starLists = lists.flatMap(({ list, read }) => (list.hidden === true ? [] : [{ list, read }]));
  const { ids, metaUpdated } = await upsertListedRepoGroups(
    tx,
    starLists.map(({ list }) => list.stars),
    now,
  );

  const stars: { person_id: number; project_id: number; repo_id: number; starred_at: string }[] = [];
  const removals: { person_id: number; repo_ids: number[]; window_from: string | null }[] = [];
  const updates: {
    person_id: number;
    set_newest: boolean;
    newest: string | null;
    set_total: boolean;
    total_count: number | null;
    state: string;
    is_full: boolean;
  }[] = [];
  for (const { list, read } of lists) {
    if (list.hidden === true) {
      updates.push({
        person_id: list.personId,
        set_newest: false,
        newest: null,
        set_total: true,
        total_count: null,
        state: 'hidden',
        is_full: starredReadMode(input.kind) === 'full',
      });
      results.set(list.personId, { status: 'written', state: 'hidden', removed: 0 });
      continue;
    }
    const mode: 'full' | 'incremental' = read.state === 'hidden' ? 'full' : starredReadMode(input.kind);
    const byRepo = new Map<number, Date>();
    for (const star of list.stars) {
      const repoId = ids.get(star.githubId);
      if (repoId === undefined) throw new Error(`github_repos: no row for ${star.githubId}`);
      const known = byRepo.get(repoId);
      if (known === undefined || known.getTime() < star.starredAt.getTime()) byRepo.set(repoId, star.starredAt);
    }
    const repoIds = [...byRepo.keys()].sort((a, b) => a - b);
    for (const repoId of repoIds) {
      stars.push({
        person_id: list.personId,
        project_id: read.projectId,
        repo_id: repoId,
        starred_at: (byRepo.get(repoId) ?? now).toISOString(),
      });
    }
    if (mode === 'full' && read.state !== 'pending') {
      const oldest = list.stars.reduce<Date | null>(
        (min, star) => (min === null || star.starredAt.getTime() < min.getTime() ? star.starredAt : min),
        null,
      );
      removals.push({
        person_id: list.personId,
        repo_ids: repoIds,
        window_from: list.reachedCap && oldest !== null ? oldest.toISOString() : null,
      });
    }
    const { newest, state, totalUpdate } = listOutcome(read, list, mode, repoIds.length);
    updates.push({
      person_id: list.personId,
      set_newest: true,
      newest: newest === null ? null : newest.toISOString(),
      set_total: 'totalCount' in totalUpdate,
      total_count: totalUpdate.totalCount ?? null,
      state,
      is_full: mode === 'full',
    });
    results.set(list.personId, { status: 'written', state, removed: 0 });
  }

  if (stars.length > 0) {
    await tx.execute(sql`
      INSERT INTO audience_stars (person_id, project_id, repo_id, starred_at)
      SELECT i.person_id, i.project_id, i.repo_id, i.starred_at
      FROM jsonb_to_recordset(${JSON.stringify(stars)}::jsonb)
        AS i(person_id int, project_id int, repo_id int, starred_at timestamptz)
      ORDER BY i.person_id, i.repo_id
      ON CONFLICT (person_id, repo_id) DO UPDATE SET starred_at = excluded.starred_at
        WHERE audience_stars.starred_at < excluded.starred_at
    `);
  }
  if (removals.length > 0) {
    const { rows: deleted } = await tx.execute<{ person_id: number }>(sql`
      DELETE FROM audience_stars a
      USING jsonb_to_recordset(${JSON.stringify(removals)}::jsonb) AS v(person_id int, repo_ids int[], window_from timestamptz)
      WHERE a.person_id = v.person_id AND NOT (a.repo_id = ANY(v.repo_ids))
        AND (v.window_from IS NULL OR a.starred_at >= v.window_from)
      RETURNING a.person_id
    `);
    for (const row of deleted) {
      const result = results.get(row.person_id);
      if (result?.status === 'written') result.removed += 1;
    }
  }
  if (updates.length > 0) {
    const nowIso = now.toISOString();
    await tx.execute(sql`
      UPDATE starred_reads r SET
        newest_starred_at = CASE WHEN v.set_newest THEN v.newest ELSE r.newest_starred_at END,
        total_count = CASE WHEN v.set_total THEN v.total_count ELSE r.total_count END,
        state = v.state,
        last_full_at = CASE WHEN v.is_full THEN ${nowIso}::timestamptz ELSE r.last_full_at END,
        last_incremental_at = CASE WHEN v.is_full THEN r.last_incremental_at ELSE ${nowIso}::timestamptz END
      FROM (SELECT * FROM jsonb_to_recordset(${JSON.stringify(updates)}::jsonb) AS u(person_id int, set_newest boolean,
          newest timestamptz, set_total boolean, total_count int, state text, is_full boolean)
        ORDER BY u.person_id) AS v
      WHERE r.person_id = v.person_id
    `);
  }
  const byProject = new Map<number, number[]>();
  for (const { list, read } of lists) {
    byProject.set(read.projectId, [...(byProject.get(read.projectId) ?? []), list.personId]);
  }
  for (const [projectId, personIds] of [...byProject.entries()].sort((a, b) => a[0] - b[0])) {
    await writeLastCompareStarredAt(tx, projectId, personIds);
  }
  return { results, metaUpdated };
}

export async function writeStarredReadError(
  tx: Executor,
  input: { personId: number; runStartedAt: Date; kind: StarredPlanKind },
  now: Date,
): Promise<{ status: 'written' } | ListSkipped> {
  const read = await lockListRead(tx, input.personId, { startedAt: input.runStartedAt, kind: input.kind });
  if (read === null) return { status: 'skipped', reason: 'no_person' };
  if (read.alreadyRead) return { status: 'skipped', reason: 'already_read' };
  await tx.update(starredReads).set({ lastErrorAt: now }).where(eq(starredReads.personId, input.personId));
  return { status: 'written' };
}

export async function markPersonGone(
  tx: Executor,
  jobs: JobSink,
  input: { projectId: number; personId: number },
  now: Date,
): Promise<boolean> {
  const marked = await tx.execute(sql`
    UPDATE people p SET gone_at = ${now.toISOString()}::timestamptz
    FROM (SELECT id FROM people WHERE project_id = ${input.projectId} AND id = ${input.personId} FOR UPDATE) AS l
    WHERE p.id = l.id AND p.gone_at IS NULL
  `);
  if ((marked.rowCount ?? 0) === 0) return false;
  await applyPersonEvent(tx, jobs, {
    projectId: input.projectId,
    personId: input.personId,
    event: { type: 'gone' },
    now,
  });
  return true;
}

export async function finishStarredLot(
  tx: Executor,
  jobs: JobSink,
  input: { runId: number; lot: number; failed: boolean; cost: number },
  now: Date,
): Promise<{ counted: boolean; closed: boolean }> {
  const result = await finishRunLot(tx, input, now);
  if (!result.closed) return result;
  await jobs.send('views.refresh_repo_counts', {});
  const [run] = await tx
    .select({ kind: syncRuns.kind, projectId: syncRuns.projectId })
    .from(syncRuns)
    .where(eq(syncRuns.id, input.runId));
  if (run === undefined || run.kind !== 'starred_new') return result;
  const { rows } = await tx.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${people} JOIN starred_reads r ON r.person_id = ${people.id}
      WHERE ${people.projectId} = ${run.projectId} AND ${starredTargetSql('new')}
        AND ${people.id} > (SELECT max(l.last_person_id) FROM sync_run_lots l WHERE l.run_id = ${input.runId})
    ) AS found
  `);
  if (rows[0]?.found === true) await jobs.send('sync.starred_plan', { project_id: run.projectId, kind: 'new' });
  return result;
}

export interface PersonOrgs {
  personId: number;
  orgs: string[];
}

/**
 * One lot of `people.orgs` (model §3, #101): `orgs` and `orgs_read_at` of
 * the people read, deduplicated and sorted by `id`, the rows `people` locked
 * first in that order (lock hierarchy of the model §2.3: `people` by `id
 * ASC`). An UPDATE only: a person deleted or excluded meanwhile is not
 * created again.
 */
export async function writePeopleOrgs(
  tx: Executor,
  projectId: number,
  read: readonly PersonOrgs[],
  now: Date,
): Promise<void> {
  const rows = [...new Map(read.map((row) => [row.personId, row])).values()]
    .sort((a, b) => a.personId - b.personId)
    .map((row) => ({ person_id: row.personId, orgs: row.orgs.slice(0, syncRules.orgsPerProfile) }));
  if (rows.length === 0) return;
  await tx.execute(sql`
    UPDATE people AS p SET orgs = v.orgs, orgs_read_at = ${now.toISOString()}::timestamptz
    FROM (SELECT id FROM people WHERE project_id = ${projectId}
            AND id = ANY(${sql.param(rows.map((row) => row.person_id))}::int[]) ORDER BY id FOR UPDATE) AS l,
      jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(person_id int, orgs text[])
    WHERE p.project_id = ${projectId} AND p.id = l.id AND v.person_id = l.id
  `);
}

export interface PersonRepos {
  personId: number;
  repos: GithubRepoSummary[];
}

/**
 * One lot of `people.repos` (model §3, #144): `repos` and `repos_read_at`
 * of the people read, deduplicated and sorted by `id`, the rows `people`
 * locked first in that order (lock hierarchy of the model §2.3: `people`
 * by `id ASC`). An UPDATE only: a person deleted or excluded meanwhile is
 * not created again.
 */
export async function writePeopleRepos(
  tx: Executor,
  projectId: number,
  read: readonly PersonRepos[],
  now: Date,
): Promise<void> {
  const rows = [...new Map(read.map((row) => [row.personId, row])).values()]
    .sort((a, b) => a.personId - b.personId)
    .map((row) => ({ person_id: row.personId, repos: row.repos.slice(0, syncRules.reposPerProfile) }));
  if (rows.length === 0) return;
  await tx.execute(sql`
    UPDATE people AS p SET repos = v.repos, repos_read_at = ${now.toISOString()}::timestamptz
    FROM (SELECT id FROM people WHERE project_id = ${projectId}
            AND id = ANY(${sql.param(rows.map((row) => row.person_id))}::int[]) ORDER BY id FOR UPDATE) AS l,
      jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS v(person_id int, repos jsonb)
    WHERE p.project_id = ${projectId} AND p.id = l.id AND v.person_id = l.id
  `);
}
