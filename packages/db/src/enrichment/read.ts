import {
  type EnrichmentPhase,
  type EnrichmentRecord,
  FREE_TIER_LIMIT,
  type GithubRepoSummary,
  githubRepoSummariesSchema,
  type ProfileLeads,
  profileLeadsOf,
  type ReviewFilter,
  reviewStates,
  type StoredConfig,
  storedCrawlDossierSchema,
  storedFocusRefSchema,
  storedPayloadSchema,
} from '@gitaudience/shared';
import { and, desc, eq, gt, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { readConfigSettings, readConfigVersion } from '../config/read.js';
import { compareStars, inAudience } from '../people/audience.js';
import { readProjectById } from '../projects/read.js';
import {
  enrichments,
  githubRepos,
  lockDossiers,
  locks,
  people,
  personEmails,
  personEvents,
  personFacts,
  projects,
  syncRuns,
  targetProfiles,
  targetProfileVersions,
} from '../schema/index.js';

/**
 * Reads of EnrichmentModule (fiche 14, model §4.1, §4.2): the snapshot of
 * `get_instructions`, the locks, the dossiers and the public profile a crawler
 * reads, all scoped to a project. Readable by every module (model §2.6).
 */

export interface SnapshotProfile {
  id: number;
  version: number;
  name: string;
  description: string;
  focus: { fact_key: string; option_key?: string | undefined }[];
}

export interface InstructionsSnapshot {
  projectSlug: string;
  repoFullName: string;
  configVersion: number;
  profilesRevision: number;
  mcpServerName: string;
  config: StoredConfig;
}

const focusSchema = z.array(storedFocusRefSchema);

// ---------------------------------------------------------------------------
// The tools of the sub-agents (model §4.1, #133).

/** A call of a tool of a sub-agent: its lock, its token and the hash of its capability. */
export interface ToolCall {
  projectId: number;
  lockId: string;
  tokenId: number;
  capabilityHash: Buffer;
}

/**
 * The conditions that accept a call of a tool of a sub-agent (model §4.1):
 * the lock of the calling token and of its project, active, not expired,
 * the capability of the operation, and a snapshot (`config_version`, #133).
 */
export function toolLockConditions(call: ToolCall, role: 'crawl' | 'decide', now: Date) {
  return and(
    eq(locks.projectId, call.projectId),
    eq(locks.lockId, call.lockId),
    eq(locks.tokenId, call.tokenId),
    eq(locks.status, 'active'),
    gt(locks.expiresAt, now),
    eq(role === 'crawl' ? locks.crawlCapabilityHash : locks.decideCapabilityHash, call.capabilityHash),
    isNotNull(locks.configVersion),
  );
}

/** A call accepted, with the snapshot of its lock (`locks.config_version`, `locks.profile_versions`, #133). */
export const acceptedToolCallSchema = z.object({
  personId: z.number().int(),
  createdAt: z.date(),
  configVersion: z.number().int(),
  profileVersions: z.record(z.string(), z.number().int()),
});
export type AcceptedToolCall = z.infer<typeof acceptedToolCallSchema>;

/**
 * `get_dossier` with `context_only` (the fallback, #133): the same
 * conditions as an accepted call of the decider, read without writing (no
 * bit of `locks.tools_seen`), with the snapshot of the lock.
 */
export async function readDecideToolLock(db: Executor, call: ToolCall, now: Date): Promise<AcceptedToolCall | null> {
  const [row] = await db
    .select({
      personId: locks.personId,
      createdAt: locks.createdAt,
      configVersion: locks.configVersion,
      profileVersions: locks.profileVersions,
    })
    .from(locks)
    .where(toolLockConditions(call, 'decide', now));
  return row === undefined ? null : acceptedToolCallSchema.parse(row);
}

/**
 * The published configuration (for `subagents`), both revisions and the
 * name of the MCP server of a project, read in one `REPEATABLE READ`
 * read-only transaction (model §4.1, T14.25); no profile: the instructions of
 * the sub-agents come with their tools (#133). `'no_project'` when the project no longer
 * exists (deleted after the token was authenticated), null before the first
 * publication: the caller answers `not_found` or `no_published_config`.
 */
export async function readInstructionsSnapshot(
  db: Executor,
  projectId: number,
): Promise<InstructionsSnapshot | 'no_project' | null> {
  return db.transaction(
    async (tx) => {
      const project = await readProjectById(tx, projectId);
      if (project === null) return 'no_project';
      const settings = await readConfigSettings(tx, projectId);
      if (settings.configVersion === null) return null;
      const version = await readConfigVersion(tx, projectId, settings.configVersion);
      if (version === null) return null;
      return {
        projectSlug: project.slug,
        repoFullName: project.repoFullName,
        configVersion: settings.configVersion,
        profilesRevision: settings.profilesRevision,
        mcpServerName: project.mcpServerName,
        config: version.config,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

/** The `{ id: current_version }` of the active profiles of a project (`locks.profile_versions`, model §4.1). */
export async function readActiveProfileVersions(db: Executor, projectId: number): Promise<Record<string, number>> {
  const rows = await db
    .select({ id: targetProfiles.id, version: targetProfiles.currentVersion })
    .from(targetProfiles)
    .where(and(eq(targetProfiles.projectId, projectId), isNull(targetProfiles.archivedAt)))
    .orderBy(targetProfiles.id);
  return Object.fromEntries(rows.map((row) => [String(row.id), row.version]));
}

/** The largest `target_profiles.id` (an `integer`). */
const PROFILE_ID_MAX = 2_147_483_647;

/**
 * The target profiles of a snapshot `{ id: version }`, each at its version
 * (the instructions and the payload schema of a lock, #133): profiles of the
 * project only (an id of another project is never read), archived ones
 * included, ordered by id (stable for a lock, unlike the display order). A
 * key that is not a profile id is never read either: the caller compares the
 * count with the snapshot (a profile missing means a snapshot no longer
 * readable).
 */
export async function readSnapshotProfiles(
  db: Executor,
  projectId: number,
  snapshot: Readonly<Record<string, number>>,
): Promise<SnapshotProfile[]> {
  const ids = Object.keys(snapshot)
    .filter((key) => /^[1-9][0-9]{0,9}$/.test(key))
    .map(Number)
    .filter((id) => id <= PROFILE_ID_MAX);
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: targetProfileVersions.profileId,
      version: targetProfileVersions.version,
      name: targetProfileVersions.name,
      description: targetProfileVersions.description,
      focus: targetProfileVersions.focus,
    })
    .from(targetProfileVersions)
    .innerJoin(
      targetProfiles,
      and(eq(targetProfiles.id, targetProfileVersions.profileId), eq(targetProfiles.projectId, projectId)),
    )
    .where(inArray(targetProfileVersions.profileId, ids));
  return rows
    .filter((row) => snapshot[String(row.id)] === row.version)
    .sort((a, b) => a.id - b.id)
    .map((row) => ({ ...row, focus: focusSchema.parse(row.focus) }));
}

export type LockRow = typeof locks.$inferSelect;

/** The lock row that carries this `lock_id` (optionally verified against `projectId`), or null. */
export async function readLockByLockId(db: Executor, lockId: string, projectId?: number): Promise<LockRow | null> {
  const condition =
    projectId === undefined ? eq(locks.lockId, lockId) : and(eq(locks.lockId, lockId), eq(locks.projectId, projectId));
  const [row] = await db.select().from(locks).where(condition);
  return row ?? null;
}

export interface SavedEnrichment {
  id: number;
  projectId: number;
  personId: number;
  tokenId: number | null;
  agentReview: string | null;
  serverReview: string | null;
}

export async function readEnrichmentByLockId(db: Executor, lockId: string): Promise<SavedEnrichment | null> {
  const [row] = await db
    .select({
      id: enrichments.id,
      projectId: enrichments.projectId,
      personId: enrichments.personId,
      tokenId: enrichments.tokenId,
      agentReview: enrichments.agentReview,
      serverReview: enrichments.serverReview,
    })
    .from(enrichments)
    .where(eq(enrichments.lockId, lockId));
  return row ?? null;
}

export async function readLockDossier(db: Executor, lockId: string): Promise<unknown> {
  const [row] = await db
    .select({ crawlDossier: lockDossiers.crawlDossier })
    .from(lockDossiers)
    .where(eq(lockDossiers.lockId, lockId));
  return row === undefined ? null : row.crawlDossier;
}

export interface AgentPerson {
  login: string;
  name: string | null;
  bio: string | null;
  company: string | null;
  blog: string | null;
  location: string | null;
  twitter: string | null;
  followers: number;
  publicRepos: number;
  githubCreatedAt: Date | null;
  orgs: string[];
  /** `people.repos` (#144), read back by its schema; `reposReadAt` null: not read yet (`get_person` gives `null`). */
  repos: GithubRepoSummary[];
  reposReadAt: Date | null;
  countryCode: string | null;
  lastAlternativeStarAt: Date | null;
  comparisonStars: Array<{ repo: string; starredAt: Date }>;
}

export async function readAgentPerson(db: Executor, projectId: number, personId: number): Promise<AgentPerson | null> {
  const [row] = await db
    .select({
      login: people.login,
      name: people.name,
      bio: people.bio,
      company: people.company,
      blog: people.blog,
      location: people.location,
      twitter: people.twitter,
      followers: people.followers,
      publicRepos: people.publicRepos,
      githubCreatedAt: people.githubCreatedAt,
      orgs: people.orgs,
      repos: people.repos,
      reposReadAt: people.reposReadAt,
      countryCode: people.countryCode,
      lastAlternativeStarAt: personFacts.lastCompareStarredAt,
    })
    .from(people)
    .leftJoin(personFacts, eq(personFacts.personId, people.id))
    .where(and(eq(people.projectId, projectId), eq(people.id, personId)));
  if (row === undefined) return null;
  const repos = githubRepoSummariesSchema.parse(row.repos);
  const stars = await db.execute(sql`
    SELECT g.full_name AS repo, c.starred_at FROM (${compareStars(projectId)}) AS c
    JOIN ${githubRepos} g ON g.id = c.repo_id
    WHERE c.person_id = ${personId}
    ORDER BY c.starred_at DESC, g.full_name
  `);
  const comparisonStars = z
    .array(z.object({ repo: z.string(), starred_at: z.coerce.date() }))
    .parse(stars.rows)
    .map((star) => ({ repo: star.repo, starredAt: star.starred_at }));
  return { ...row, repos, comparisonStars };
}

/**
 * The leads of the profile of a person (model §4.5, #144, #145), read in the
 * transaction of `save_enrichment` (its row `people` already locked): a
 * declared site, a non-generic `company`, a non-trivial repository read;
 * whether its repositories are known, a bio, its organisations (a profile
 * without any lead). Null when the person is not in the project.
 */
export async function readProfileLeads(
  db: Executor,
  projectId: number,
  personId: number,
): Promise<ProfileLeads | null> {
  const [row] = await db
    .select({
      login: people.login,
      blog: people.blog,
      company: people.company,
      bio: people.bio,
      orgs: people.orgs,
      orgsReadAt: people.orgsReadAt,
      publicRepos: people.publicRepos,
      repos: people.repos,
      reposReadAt: people.reposReadAt,
    })
    .from(people)
    .where(and(eq(people.projectId, projectId), eq(people.id, personId)));
  if (row === undefined) return null;
  return profileLeadsOf({
    ...row,
    orgs: z.array(z.string()).parse(row.orgs),
    repos: githubRepoSummariesSchema.parse(row.repos),
  });
}

export async function readSkipReasonOfLock(db: Executor, personId: number, lockId: string): Promise<string | null> {
  const [row] = await db
    .select({ reason: sql<string | null>`${personEvents.detail}->>'skip_reason'` })
    .from(personEvents)
    .where(
      and(
        eq(personEvents.personId, personId),
        eq(personEvents.kind, 'skipped'),
        sql`${personEvents.detail}->>'lock_id' = ${lockId}`,
      ),
    )
    .orderBy(personEvents.id)
    .limit(1);
  return row?.reason ?? null;
}

/** `projects.enrichment_phase` (`calibration` by default). */
export async function readEnrichmentPhase(db: Executor, projectId: number): Promise<'calibration' | 'open'> {
  const [row] = await db.select({ phase: projects.enrichmentPhase }).from(projects).where(eq(projects.id, projectId));
  return row?.phase === 'open' ? 'open' : 'calibration';
}

// ---------------------------------------------------------------------------
// The screen « À revoir » (fiche 15, model §4.2).

export interface ReviewQueueRow {
  enrichmentId: number;
  personId: number;
  login: string;
  createdAt: Date;
  modelDeclared: string | null;
  summary: string;
  agentReview: string | null;
  serverReview: string | null;
}

export interface ReviewQueueCounts {
  all: number;
  agent: number;
  server: number;
  sampled: number;
}

/** The filter of reasons of the queue « À revoir » on a row `enrichments` (fiche 15), also read by `people.bulk` (T15.23). */
export function reviewFilterSql(filter: ReviewFilter): SQL {
  switch (filter) {
    case 'all':
      return sql`true`;
    case 'agent':
      return sql`${enrichments.agentReview} IS NOT NULL`;
    case 'server':
      return sql`(${enrichments.serverReview} IS NOT NULL AND ${enrichments.serverReview} <> 'sampled')`;
    case 'sampled':
      return sql`(',' || ${enrichments.serverReview}) LIKE '%,sampled'`;
  }
}

export async function readReviewQueue(
  db: Executor,
  projectId: number,
  input: { filter: ReviewFilter; limit: number; offset: number },
): Promise<{ rows: ReviewQueueRow[]; counts: ReviewQueueCounts }> {
  return db.transaction(
    async (tx) => {
      const rows = await tx
        .select({
          enrichmentId: enrichments.id,
          personId: enrichments.personId,
          login: people.login,
          createdAt: enrichments.createdAt,
          modelDeclared: enrichments.modelDeclared,
          summary: sql<string>`coalesce(${enrichments.payload} ->> 'summary', '')`,
          agentReview: enrichments.agentReview,
          serverReview: enrichments.serverReview,
        })
        .from(enrichments)
        .innerJoin(people, eq(people.id, enrichments.personId))
        .where(
          and(
            eq(enrichments.projectId, projectId),
            eq(enrichments.reviewState, 'to_review'),
            reviewFilterSql(input.filter),
          ),
        )
        .orderBy(desc(enrichments.createdAt), desc(enrichments.id))
        .limit(input.limit)
        .offset(input.offset);
      const [counts] = await tx
        .select({
          all: sql<number>`count(*)::int`,
          agent: sql<number>`(count(*) FILTER (WHERE ${reviewFilterSql('agent')}))::int`,
          server: sql<number>`(count(*) FILTER (WHERE ${reviewFilterSql('server')}))::int`,
          sampled: sql<number>`(count(*) FILTER (WHERE ${reviewFilterSql('sampled')}))::int`,
        })
        .from(enrichments)
        .where(and(eq(enrichments.projectId, projectId), eq(enrichments.reviewState, 'to_review')));
      return { rows, counts: counts ?? { all: 0, agent: 0, server: 0, sampled: 0 } };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

const reviewStateSchema = z.enum(reviewStates);
const profileVersionsSchema = z.record(z.string(), z.number().int());

export async function readEnrichmentRecord(
  db: Executor,
  projectId: number,
  id: number,
): Promise<EnrichmentRecord | null> {
  const [row] = await db
    .select({
      id: enrichments.id,
      personId: enrichments.personId,
      login: people.login,
      createdAt: enrichments.createdAt,
      modelDeclared: enrichments.modelDeclared,
      configVersion: enrichments.configVersion,
      profileVersions: enrichments.profileVersions,
      reviewState: enrichments.reviewState,
      agentReview: enrichments.agentReview,
      serverReview: enrichments.serverReview,
      payload: enrichments.payload,
      crawlDossier: enrichments.crawlDossier,
    })
    .from(enrichments)
    .innerJoin(people, eq(people.id, enrichments.personId))
    .where(and(eq(enrichments.projectId, projectId), eq(enrichments.id, id)));
  if (row === undefined) return null;
  return {
    ...row,
    profileVersions: profileVersionsSchema.parse(row.profileVersions),
    reviewState: reviewStateSchema.parse(row.reviewState),
    payload: storedPayloadSchema.parse(row.payload),
    crawlDossier: row.crawlDossier === null ? null : storedCrawlDossierSchema.parse(row.crawlDossier),
  };
}

export async function readEnrichmentPersonId(
  db: Executor,
  projectId: number,
  id: number,
): Promise<{ enrichmentId: number; personId: number } | null> {
  const [row] = await db
    .select({ enrichmentId: enrichments.id, personId: enrichments.personId })
    .from(enrichments)
    .where(and(eq(enrichments.projectId, projectId), eq(enrichments.id, id)));
  return row ?? null;
}

export async function readDecisionStates(
  db: Executor,
  id: number,
): Promise<{ personId: number; reviewState: string; enrichState: string } | null> {
  const [row] = await db
    .select({
      personId: enrichments.personId,
      reviewState: enrichments.reviewState,
      enrichState: people.enrichState,
    })
    .from(enrichments)
    .innerJoin(people, eq(people.id, enrichments.personId))
    .where(eq(enrichments.id, id));
  return row ?? null;
}

export async function readRemovedEmailsOf(
  db: Executor,
  personIds: readonly number[],
): Promise<Map<number, Set<string>>> {
  const removed = new Map<number, Set<string>>();
  if (personIds.length === 0) return removed;
  const rows = await db
    .select({ personId: personEmails.personId, emailNorm: personEmails.emailNorm })
    .from(personEmails)
    .where(and(inArray(personEmails.personId, [...new Set(personIds)]), isNotNull(personEmails.removedAt)));
  for (const row of rows) {
    const set = removed.get(row.personId) ?? new Set<string>();
    set.add(row.emailNorm);
    removed.set(row.personId, set);
  }
  return removed;
}

export async function readRemovedEmails(db: Executor, personId: number): Promise<Set<string>> {
  const rows = await db
    .select({ emailNorm: personEmails.emailNorm })
    .from(personEmails)
    .where(and(eq(personEmails.personId, personId), isNotNull(personEmails.removedAt)));
  return new Set(rows.map((row) => row.emailNorm));
}

// ---------------------------------------------------------------------------
// The calibration (model §4.2, fiche 14).

export interface CalibrationState {
  phase: EnrichmentPhase;
  seed: string | null;
}

export async function readCalibrationState(db: Executor, projectId: number): Promise<CalibrationState | null> {
  const [row] = await db
    .select({ phase: projects.enrichmentPhase, seed: projects.calibrationSeed })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (row === undefined) return null;
  return { phase: row.phase === 'open' ? 'open' : 'calibration', seed: row.seed ?? null };
}

/** The project's repository has at least one closed `own_repo` pass (`complete` or `incomplete`). */
export async function ownRepoHasClosedPass(db: Executor, projectId: number): Promise<boolean> {
  const { rows } = await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${syncRuns} s
      WHERE s.project_id = ${projectId} AND s.kind = 'own_repo' AND s.status IN ('complete', 'incomplete')
    ) AS found
  `);
  return rows[0]?.found === true;
}

// ---------------------------------------------------------------------------
// The screen Enrichissement (fiche 14).

export interface EnrichmentScreenSettings {
  phase: EnrichmentPhase;
  openedAt: Date | null;
  drawn: boolean;
  configVersion: number | null;
}

export async function readEnrichmentScreenSettings(db: Executor, projectId: number): Promise<EnrichmentScreenSettings> {
  const [row] = await db
    .select({
      phase: projects.enrichmentPhase,
      openedAt: projects.enrichmentOpenedAt,
      seed: projects.calibrationSeed,
      configVersion: projects.configVersion,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
  return {
    phase: row?.phase === 'open' ? 'open' : 'calibration',
    openedAt: row?.openedAt ?? null,
    drawn: (row?.seed ?? null) !== null,
    configVersion: row?.configVersion ?? null,
  };
}

export interface CalibrationDrawProgress {
  drawn: boolean;
  count: number;
  processed: number;
  enriched: number;
  toReview: number;
  skipped: number;
  error: number;
}

/**
 * Calibration draw flag, sample size and processed breakdown read in one
 * snapshot over `people_calibration` (fiche 21, T21.23); never reads pg-boss.
 */
export async function readCalibrationDraw(db: Executor, projectId: number): Promise<CalibrationDrawProgress> {
  const { rows } = await db.execute<{
    drawn: boolean;
    count: number;
    processed: number;
    enriched: number;
    to_review: number;
    skipped: number;
    error: number;
  }>(sql`
    SELECT EXISTS (
             SELECT 1 FROM ${projects}
             WHERE ${projects.id} = ${projectId} AND ${projects.calibrationSeed} IS NOT NULL
           ) AS drawn,
           count(*)::int AS count,
           count(*) FILTER (WHERE ${people.enrichState} <> 'pending')::int AS processed,
           count(*) FILTER (WHERE ${people.enrichState} = 'done')::int AS enriched,
           count(*) FILTER (WHERE ${people.enrichState} = 'to_review')::int AS to_review,
           count(*) FILTER (WHERE ${people.enrichState} = 'skipped')::int AS skipped,
           count(*) FILTER (WHERE ${people.enrichState} = 'error')::int AS error
    FROM ${people}
    WHERE ${people.projectId} = ${projectId} AND ${people.calibration}
  `);
  const row = rows[0];
  return {
    drawn: row?.drawn ?? false,
    count: row?.count ?? 0,
    processed: row?.processed ?? 0,
    enriched: row?.enriched ?? 0,
    toReview: row?.to_review ?? 0,
    skipped: row?.skipped ?? 0,
    error: row?.error ?? 0,
  };
}

/**
 * True when at least one person in the project's calibration sample has left
 * `pending` (`done`, `to_review`, `skipped` or `error`; fiche 21, T21.30).
 */
export async function hasProcessedCalibrationPerson(db: Executor, projectId: number): Promise<boolean> {
  const { rows } = await db.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${people}
      WHERE ${people.projectId} = ${projectId} AND ${people.calibration} AND ${people.enrichState} <> 'pending'
    ) AS found
  `);
  return rows[0]?.found === true;
}

export interface ScreenEnrichmentValues {
  hasEnrichment: boolean;
  roles: unknown;
  level: string | null;
  profileVersion: number | null;
  confidence: string | null;
  sources: number | null;
}

type ScreenValuesRow = {
  has_enrichment: boolean;
  roles: unknown;
  level: string | null;
  profile_version: number | null;
  confidence: string | null;
  sources: number | null;
};

function screenValues(profileId: number | null): SQL {
  const key = profileId === null ? null : String(profileId);
  return sql`e.id IS NOT NULL AS has_enrichment, e.payload -> 'facts' -> 'roles' AS roles,
    e.payload -> 'profile_scores' -> ${key}::text ->> 'level' AS level,
    (e.profile_versions ->> ${key}::text)::int AS profile_version,
    e.payload ->> 'confidence' AS confidence, jsonb_array_length(e.crawl_dossier -> 'sources')::int AS sources`;
}

function screenValuesOf(row: ScreenValuesRow): ScreenEnrichmentValues {
  return {
    hasEnrichment: row.has_enrichment,
    roles: row.roles,
    level: row.level,
    profileVersion: row.profile_version,
    confidence: row.confidence,
    sources: row.sources,
  };
}

export interface CalibrationScreenRow extends ScreenEnrichmentValues {
  personId: number;
  login: string;
  enrichState: string;
}

export async function readCalibrationScreen(
  db: Executor,
  projectId: number,
  profileId: number | null,
): Promise<CalibrationScreenRow[]> {
  const { rows } = await db.execute<ScreenValuesRow & { id: number; login: string; enrich_state: string }>(sql`
    SELECT p.id, p.login, p.enrich_state, ${screenValues(profileId)}
    FROM ${people} AS p
    LEFT JOIN LATERAL (
      SELECT x.id, x.payload, x.crawl_dossier, x.profile_versions FROM ${enrichments} AS x
      WHERE x.person_id = p.id
        AND ((p.enrich_state = 'to_review' AND x.review_state = 'to_review') OR x.id = p.current_enrichment_id)
      ORDER BY (p.enrich_state = 'to_review' AND x.review_state = 'to_review') DESC, x.created_at DESC, x.id DESC
      LIMIT 1) AS e ON true
    WHERE p.project_id = ${projectId} AND p.calibration
    ORDER BY p.first_starred_at DESC, p.id DESC`);
  return rows.map((row) => ({
    personId: row.id,
    login: row.login,
    enrichState: row.enrich_state,
    ...screenValuesOf(row),
  }));
}

export interface RecentScreenRow extends ScreenEnrichmentValues {
  enrichmentId: number;
  personId: number;
  login: string;
  createdAt: Date;
  reviewState: string;
}

export async function readRecentEnrichments(
  db: Executor,
  projectId: number,
  profileId: number | null,
  limit: number,
): Promise<RecentScreenRow[]> {
  const { rows } = await db.execute<
    ScreenValuesRow & { id: number | string; person_id: number; login: string; created_at: Date; review_state: string }
  >(sql`
    SELECT e.id, e.person_id, ${people.login} AS login, e.created_at, e.review_state, ${screenValues(profileId)}
    FROM ${enrichments} AS e JOIN ${people} ON ${people.id} = e.person_id
    WHERE e.project_id = ${projectId} AND e.review_state <> 'hidden' AND ${inAudience(people)}
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT ${limit}`);
  return rows.map((row) => ({
    enrichmentId: Number(row.id),
    personId: row.person_id,
    login: row.login,
    createdAt: new Date(row.created_at),
    reviewState: row.review_state,
    ...screenValuesOf(row),
  }));
}

export interface LastRequalification {
  runId: number;
  status: string;
  expected: number | null;
  done: number;
  startedAt: Date;
  stopped: string | null;
}

export async function readLastRequalification(db: Executor, projectId: number): Promise<LastRequalification | null> {
  const { rows } = await db.execute<{
    id: number;
    status: string;
    expected: number | null;
    done: number;
    started_at: Date;
    stopped: string | null;
  }>(sql`
    SELECT r.id, r.status, r.expected, r.done, r.started_at, r.detail ->> 'stopped' AS stopped
    FROM ${syncRuns} AS r
    WHERE r.project_id = ${projectId} AND r.kind = 'bulk' AND r.detail ->> 'action' = 'requalify'
    ORDER BY r.started_at DESC, r.id DESC LIMIT 1`);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    runId: row.id,
    status: row.status,
    expected: row.expected,
    done: row.done,
    startedAt: new Date(row.started_at),
    stopped: row.stopped,
  };
}

// ---------------------------------------------------------------------------
// Free-tier quota helpers and `enrichment.trim_excess` reads (model §4.1, §4.2, fiche 25).

const pAlias = alias(people, 'p');

/**
 * Active non-expired locks of `projectId` held on currently uncounted people
 * (`NOT people.processed AND NOT COALESCE(person_facts.shown, false)`).
 * Must be called under `lockProjectQuota` inside the `next_people` transaction.
 */
export async function countInflightUncountedLocks(tx: Executor, projectId: number, now: Date): Promise<number> {
  const { rows } = await tx.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n
    FROM ${locks} l
    JOIN ${people} p ON p.id = l.person_id
    LEFT JOIN ${personFacts} f ON f.person_id = l.person_id
    WHERE l.project_id = ${projectId}
      AND l.status = 'active'
      AND l.expires_at > ${now.toISOString()}::timestamptz
      AND NOT p.processed
      AND NOT coalesce(f.shown, false)
  `);
  return rows[0]?.n ?? 0;
}

/**
 * True when at least one eligible uncounted `pending` person exists in the
 * project audience (used by `next_people` to emit `limit_reached: true` when
 * `remaining = 0` and 0 people are served, model §4.1).
 */
export async function hasEligibleUncountedPending(
  tx: Executor,
  projectId: number,
  calibrationOnly: boolean,
  now: Date,
): Promise<boolean> {
  const { rows } = await tx.execute<{ found: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1
      FROM ${people} AS p
      LEFT JOIN ${personFacts} AS f ON f.person_id = p.id
      WHERE p.project_id = ${projectId}
        AND p.enrich_state = 'pending'
        AND ${inAudience(pAlias)}
        AND (${calibrationOnly}::boolean = false OR p.calibration)
        AND NOT p.processed
        AND NOT coalesce(f.shown, false)
        AND NOT EXISTS (
          SELECT 1 FROM ${locks} l
          WHERE l.person_id = p.id AND l.status = 'active' AND l.expires_at > ${now.toISOString()}::timestamptz
        )
    ) AS found
  `);
  return rows[0]?.found === true;
}

export interface TrimRunRow {
  runId: number;
  status: string;
  expected: number;
  done: number;
  error: string | null;
}

/** Reads a `trim_excess` bulk pass scoped to `projectId`, or null. */
export async function readTrimRun(db: Executor, projectId: number, runId: number): Promise<TrimRunRow | null> {
  const { rows } = await db.execute<{
    id: number;
    status: string;
    expected: number | null;
    done: number;
    stopped: string | null;
  }>(sql`
    SELECT r.id, r.status, r.expected, r.done, r.detail ->> 'stopped' AS stopped
    FROM ${syncRuns} AS r
    WHERE r.project_id = ${projectId}
      AND r.id = ${runId}
      AND r.kind = 'bulk'
      AND r.detail ->> 'action' = 'trim_excess'
  `);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    runId: row.id,
    status: row.status,
    expected: row.expected ?? 0,
    done: row.done,
    error: row.stopped,
  };
}

/**
 * Reads up to `limit` ids (ordered by `id ASC`) of processed people in
 * `projectId` outside the `keep` most recent processed people by
 * `(first_starred_at DESC, github_id DESC)` (model §4.2, fiche 25, T25.7).
 */
export async function readExcessProcessedPeopleIds(
  db: Executor,
  projectId: number,
  keep: number = FREE_TIER_LIMIT,
  limit = 1000,
): Promise<number[]> {
  const { rows } = await db.execute<{ id: number }>(sql`
    WITH processed_people AS (
      SELECT p.id, p.first_starred_at, p.github_id
      FROM ${people} AS p
      LEFT JOIN ${personFacts} AS f ON f.person_id = p.id
      WHERE p.project_id = ${projectId}
        AND (p.processed OR coalesce(f.shown, false))
    ),
    kept AS (
      SELECT id FROM processed_people
      ORDER BY first_starred_at DESC, github_id DESC
      LIMIT ${keep}
    )
    SELECT pp.id
    FROM processed_people pp
    WHERE pp.id NOT IN (SELECT id FROM kept)
    ORDER BY pp.id ASC
    LIMIT ${limit}
  `);
  return rows.map((row) => Number(row.id));
}
