import { type GrantedRepo, githubRules, type RepositorySelection } from '@gitaudience/shared';
import { and, asc, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { compareRepos, githubApps, githubInstallations, githubRepos, projects } from '../schema/index.js';
import type { GithubAppOwnerType } from './read.js';

/**
 * Writes of GithubModule (model §2.6): `github_apps`, `github_installations`,
 * `compare_repos`. Never writes `projects` (fiche 01, T01.2, T01.10). Every
 * function takes the executor first and `now` as a parameter when it needs
 * time. Secrets arrive already encrypted by the worker.
 */

const NO_APP_SECRETS = {
  appId: null,
  slug: null,
  clientId: null,
  clientSecret: null,
  privateKey: null,
  webhookSecret: null,
  adminToken: null,
  permissions: null,
} as const;

export type BeginExchangeResult =
  | { kind: 'started'; id: number; exchangeStartedAt: Date }
  /** A `ready` App already exists for this account login (`409 github_app_already_connected`). */
  | { kind: 'refused'; status: 'ready' }
  /** An active `exchanging` attempt (< 1 hour) already exists for this owner login. */
  | { kind: 'refused'; status: 'exchanging' };

/**
 * Starts a manifest exchange for an account (`ownerLogin`, `ownerType`):
 * serializes concurrent callbacks for the same account login via a transaction
 * advisory lock, refuses if a `ready` App or an active `exchanging` (< 1 h)
 * already exists for `lower(owner_login)`, removes stale `exchanging` (≥ 1 h)
 * or `failed` rows for that login, and inserts a new `exchanging` row
 * returning its internal `id` and `exchangeStartedAt`.
 */
export async function beginManifestExchange(
  tx: Executor,
  input: { ownerLogin: string; ownerType: GithubAppOwnerType },
  now: Date,
): Promise<BeginExchangeResult> {
  const loginKey = input.ownerLogin.toLowerCase();
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`github_app_exchange:${loginKey}`}, 0))`);
  const staleBefore = new Date(now.getTime() - githubRules.manifestCodeTtlMs);
  const existing = await tx
    .select({
      id: githubApps.id,
      status: githubApps.status,
      exchangeStartedAt: githubApps.exchangeStartedAt,
    })
    .from(githubApps)
    .where(sql`lower(${githubApps.ownerLogin}) = ${loginKey}`);

  for (const row of existing) {
    if (row.status === 'ready') return { kind: 'refused', status: 'ready' };
    if (row.status === 'exchanging' && row.exchangeStartedAt !== null && row.exchangeStartedAt > staleBefore) {
      return { kind: 'refused', status: 'exchanging' };
    }
  }
  const staleIds = existing.map((row) => row.id);
  if (staleIds.length > 0) {
    await tx.delete(githubApps).where(inArray(githubApps.id, staleIds));
  }
  const [inserted] = await tx
    .insert(githubApps)
    .values({
      ownerGithubId: null,
      ownerLogin: input.ownerLogin,
      ownerType: input.ownerType,
      status: 'exchanging',
      exchangeStartedAt: now,
      ...NO_APP_SECRETS,
      createdAt: now,
    })
    .returning({ id: githubApps.id });
  if (inserted === undefined) throw new Error('beginManifestExchange: insert returned no row');
  return { kind: 'started', id: inserted.id, exchangeStartedAt: now };
}

/** The App returned by GitHub for a manifest code, its secrets encrypted by the worker. */
export interface ExchangedApp {
  ownerGithubId: number;
  ownerLogin: string;
  ownerType: GithubAppOwnerType;
  appId: number;
  slug: string;
  clientId: string;
  /** Encrypted with SECRET_KEY. */
  clientSecret: string;
  /** Encrypted with SECRET_KEY. */
  privateKey: string;
  /** Encrypted with SECRET_KEY; null when the App has no webhook. */
  webhookSecret: string | null;
  permissions: Record<string, string>;
}

const stillExchanging = (githubAppId: number, startedAt: Date) =>
  and(eq(githubApps.id, githubAppId), eq(githubApps.status, 'exchanging'), eq(githubApps.exchangeStartedAt, startedAt));

/**
 * Completes `github.manifest_exchange` if the row is still `exchanging` with
 * the same `exchange_started_at`. Also replaces any prior row with the same
 * `owner_github_id` if absent/failed, returning `conflict` if another `ready`
 * App already owns that `owner_github_id`.
 */
export async function completeManifestExchange(
  tx: Executor,
  githubAppId: number,
  startedAt: Date,
  app: ExchangedApp,
): Promise<'completed' | 'stale' | 'duplicate_owner'> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`github_app_owner:${app.ownerGithubId}`}, 0))`);
  const [alreadyReady] = await tx
    .select({ id: githubApps.id })
    .from(githubApps)
    .where(and(eq(githubApps.ownerGithubId, app.ownerGithubId), ne(githubApps.id, githubAppId)));
  if (alreadyReady !== undefined) {
    const failed = await tx
      .update(githubApps)
      .set({ ...NO_APP_SECRETS, status: 'failed', exchangeStartedAt: null })
      .where(stillExchanging(githubAppId, startedAt))
      .returning({ id: githubApps.id });
    return failed.length > 0 ? 'duplicate_owner' : 'stale';
  }
  const rows = await tx
    .update(githubApps)
    .set({ ...NO_APP_SECRETS, ...app, status: 'ready', exchangeStartedAt: null })
    .where(stillExchanging(githubAppId, startedAt))
    .returning({ id: githubApps.id });
  return rows.length > 0 ? 'completed' : 'stale';
}

/** Marks an exchanging App `failed` after the last attempt; true when the row changed. */
export async function failManifestExchange(tx: Executor, githubAppId: number, startedAt: Date): Promise<boolean> {
  const rows = await tx
    .update(githubApps)
    .set({ ...NO_APP_SECRETS, status: 'failed', exchangeStartedAt: null })
    .where(stillExchanging(githubAppId, startedAt))
    .returning({ id: githubApps.id });
  return rows.length > 0;
}

/** Updates the cached `owner_login` of a GitHub App when an account is renamed on GitHub. */
export async function updateGithubAppOwnerLogin(tx: Executor, githubAppId: number, ownerLogin: string): Promise<void> {
  await tx.update(githubApps).set({ ownerLogin }).where(eq(githubApps.id, githubAppId));
}

/**
 * Disconnects one GitHub App (fiche 11): deletes the `github_apps` row (its
 * installations and App-scoped alerts cascade); projects and all project data
 * stay intact. Returns whether a row was deleted.
 */
export async function deleteGithubApp(tx: Executor, githubAppId: number): Promise<boolean> {
  const rows = await tx.delete(githubApps).where(eq(githubApps.id, githubAppId)).returning({ id: githubApps.id });
  return rows.length > 0;
}

export interface InstallationInput {
  installationId: number;
  accountGithubId: number;
  accountLogin: string;
  repositorySelection: RepositorySelection;
  suspendedAt: Date | null;
  /** The granted repositories as read now; null keeps the stored list (suspended installation). */
  repositories: GrantedRepo[] | null;
}

/**
 * Replaces the installations of one GitHub App as `github.installation_refresh`
 * read them: upserted in the order of their id, the others of this App deleted.
 * Returns the ids of the deleted installations.
 */
export async function replaceInstallations(
  tx: Executor,
  githubAppId: number,
  installations: readonly InstallationInput[],
): Promise<number[]> {
  const sorted = [...new Map(installations.map((item) => [item.installationId, item])).values()].sort(
    (a, b) => a.installationId - b.installationId,
  );
  const ids = sorted.map((item) => item.installationId);
  const deleted = await tx
    .delete(githubInstallations)
    .where(
      ids.length === 0
        ? eq(githubInstallations.githubAppId, githubAppId)
        : and(eq(githubInstallations.githubAppId, githubAppId), notInArray(githubInstallations.installationId, ids)),
    )
    .returning({ installationId: githubInstallations.installationId });
  for (const item of sorted) {
    const repositories =
      item.repositories === null
        ? undefined
        : [...item.repositories].sort((a, b) => a.fullName.toLowerCase().localeCompare(b.fullName.toLowerCase()));
    const values = {
      githubAppId,
      accountGithubId: item.accountGithubId,
      accountLogin: item.accountLogin,
      repositorySelection: item.repositorySelection,
      suspendedAt: item.suspendedAt,
      ...(repositories === undefined ? {} : { repositories }),
    };
    await tx
      .insert(githubInstallations)
      .values({ installationId: item.installationId, ...values, repositories: repositories ?? [] })
      .onConflictDoUpdate({ target: githubInstallations.installationId, set: values });
  }
  return deleted.map((row) => row.installationId).sort((a, b) => a - b);
}

export interface AddCompareRepoResult {
  id: number;
  /** False when already followed in this project (same name case-insensitive or same `github_id`). */
  created: boolean;
}

async function existingCompareRepoId(
  tx: Executor,
  projectId: number,
  fullName: string,
  githubId: number | null,
): Promise<number | null> {
  const [existing] = await tx
    .select({ id: compareRepos.id })
    .from(compareRepos)
    .where(
      and(
        eq(compareRepos.projectId, projectId),
        githubId === null
          ? sql`lower(${compareRepos.fullName}) = lower(${fullName})`
          : or(sql`lower(${compareRepos.fullName}) = lower(${fullName})`, eq(compareRepos.githubId, githubId)),
      ),
    )
    .orderBy(asc(compareRepos.id))
    .limit(1);
  return existing?.id ?? null;
}

/**
 * Adds a comparison repository to a project (fiche 13): links `github_repo_id`
 * immediately when the name is already known in `github_repos`. Idempotent on
 * duplicate `(project_id, lower(full_name))` or `(project_id, github_id)`.
 */
export async function addCompareRepo(
  tx: Executor,
  projectId: number,
  input: { fullName: string; githubId?: number | null; githubRepoId?: number | null },
  now: Date,
): Promise<AddCompareRepoResult> {
  const githubId = input.githubId ?? null;
  const existing = await existingCompareRepoId(tx, projectId, input.fullName, githubId);
  if (existing !== null) return { id: existing, created: false };
  let githubRepoId = input.githubRepoId ?? null;
  if (githubRepoId === null) {
    const [catalog] = await tx
      .select({ id: githubRepos.id })
      .from(githubRepos)
      .where(sql`lower(${githubRepos.fullName}) = lower(${input.fullName})`)
      .orderBy(asc(githubRepos.id))
      .limit(1);
    githubRepoId = catalog?.id ?? null;
  }
  const [row] = await tx
    .insert(compareRepos)
    .values({
      projectId,
      fullName: input.fullName,
      githubId,
      githubRepoId,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: compareRepos.id });
  if (row !== undefined) return { id: row.id, created: true };
  const winner = await existingCompareRepoId(tx, projectId, input.fullName, githubId);
  if (winner === null) throw new Error('compare_repos: insert in conflict, but no row found');
  return { id: winner, created: false };
}

export interface CompareRepoLookup {
  githubId: number;
  githubRepoId: number | null;
  fullName: string;
}

export interface RecordCompareLookupOutcome {
  result: 'recorded' | 'gone' | 'duplicate';
  projectId: number | null;
  relinked: boolean;
}

/**
 * Records the answer of `github.repo_lookup` for a comparison repository:
 * completes/corrects `github_id`, `github_repo_id` and `full_name`, or deletes
 * a duplicate within the same project.
 */
export async function recordCompareRepoLookup(
  tx: Executor,
  compareRepoId: number,
  lookup: CompareRepoLookup,
): Promise<RecordCompareLookupOutcome> {
  const [row] = await tx
    .select({ projectId: compareRepos.projectId, githubRepoId: compareRepos.githubRepoId })
    .from(compareRepos)
    .where(eq(compareRepos.id, compareRepoId))
    .for('update');
  if (row === undefined) return { result: 'gone', projectId: null, relinked: false };
  const [ownProject] = await tx
    .select({ githubRepoId: projects.githubRepoId, repoFullName: projects.repoFullName })
    .from(projects)
    .where(eq(projects.id, row.projectId));
  if (ownProject === undefined) {
    return { result: 'gone', projectId: null, relinked: false };
  }
  const matchesOwnProject =
    (lookup.githubRepoId !== null && ownProject.githubRepoId === lookup.githubRepoId) ||
    ownProject.repoFullName.toLowerCase() === lookup.fullName.toLowerCase();
  const [sameRepo] = await tx
    .select({ id: compareRepos.id })
    .from(compareRepos)
    .where(
      and(
        eq(compareRepos.projectId, row.projectId),
        eq(compareRepos.githubId, lookup.githubId),
        ne(compareRepos.id, compareRepoId),
      ),
    );
  const [sameName] = await tx
    .select({ id: compareRepos.id })
    .from(compareRepos)
    .where(
      and(
        eq(compareRepos.projectId, row.projectId),
        sql`lower(${compareRepos.fullName}) = lower(${lookup.fullName})`,
        ne(compareRepos.id, compareRepoId),
      ),
    );
  if (matchesOwnProject || sameRepo !== undefined || sameName !== undefined) {
    await tx.delete(compareRepos).where(eq(compareRepos.id, compareRepoId));
    return { result: 'duplicate', projectId: row.projectId, relinked: false };
  }
  await tx
    .update(compareRepos)
    .set({
      githubId: lookup.githubId,
      ...(lookup.githubRepoId === null ? {} : { githubRepoId: lookup.githubRepoId }),
      fullName: lookup.fullName,
    })
    .where(eq(compareRepos.id, compareRepoId));
  return {
    result: 'recorded',
    projectId: row.projectId,
    relinked: lookup.githubRepoId !== null && lookup.githubRepoId !== row.githubRepoId,
  };
}

/** Deletes comparison repositories of a project; returns the deleted ids. */
export async function deleteCompareRepos(
  tx: Executor,
  projectId: number,
  compareRepoIds: readonly number[],
): Promise<number[]> {
  if (compareRepoIds.length === 0) return [];
  const sorted = [...new Set(compareRepoIds)].sort((a, b) => a - b);
  const rows = await tx
    .delete(compareRepos)
    .where(and(eq(compareRepos.projectId, projectId), inArray(compareRepos.id, sorted)))
    .returning({ id: compareRepos.id });
  return rows.map((row) => row.id).sort((a, b) => a - b);
}

/** Deletes one comparison repository by id (when `github.repo_lookup` gets 404). */
export async function deleteCompareRepoById(tx: Executor, compareRepoId: number): Promise<boolean> {
  const rows = await tx
    .delete(compareRepos)
    .where(eq(compareRepos.id, compareRepoId))
    .returning({ id: compareRepos.id });
  return rows.length > 0;
}

/**
 * Replaces the comparison repositories of a project (onboarding step 2,
 * `GithubService.replaceCompareRepos`, fiche 01 & 21). Returns the inserted
 * rows (with their ids) and the number of deleted rows so the caller can
 * enqueue `github.repo_lookup` and `sync.compare_star_recompute`.
 */
export async function replaceCompareRepos(
  tx: Executor,
  projectId: number,
  fullNames: readonly string[],
  now: Date,
): Promise<{ added: Array<{ id: number; fullName: string }>; removedCount: number }> {
  const removed = await tx
    .delete(compareRepos)
    .where(eq(compareRepos.projectId, projectId))
    .returning({ id: compareRepos.id });
  const seen = new Set<string>();
  const added: Array<{ id: number; fullName: string }> = [];
  for (const fullName of fullNames) {
    const key = fullName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await addCompareRepo(tx, projectId, { fullName }, now);
    if (result.created) added.push({ id: result.id, fullName });
  }
  return { added, removedCount: removed.length };
}

/**
 * Replaces the comparison repositories of a project by difference
 * (publication of an import in Consignes, `GithubService.syncCompareRepos`,
 * fiche 13 and 16, #146): a repository of the list already followed (same
 * name, case ignored) is kept as it is (same id, `github_id` and
 * `github_repo_id` kept); one absent from the list is deleted; a new one is
 * inserted by `addCompareRepo`. The rows are locked and deleted by id. Returns
 * the rows added and removed, so that the caller sends `github.repo_lookup`
 * and one `sync.compare_star_recompute`.
 */
export async function syncCompareRepos(
  tx: Executor,
  projectId: number,
  fullNames: readonly string[],
  now: Date,
): Promise<{
  added: Array<{ id: number; fullName: string }>;
  removed: Array<{ id: number; fullName: string }>;
}> {
  const current = await tx
    .select({ id: compareRepos.id, fullName: compareRepos.fullName })
    .from(compareRepos)
    .where(eq(compareRepos.projectId, projectId))
    .orderBy(asc(compareRepos.id))
    .for('update');
  const wanted = new Set(fullNames.map((name) => name.toLowerCase()));
  const removed = current.filter((row) => !wanted.has(row.fullName.toLowerCase()));
  await deleteCompareRepos(
    tx,
    projectId,
    removed.map((row) => row.id),
  );
  const followed = new Set(current.map((row) => row.fullName.toLowerCase()));
  const added: Array<{ id: number; fullName: string }> = [];
  for (const fullName of fullNames) {
    const key = fullName.toLowerCase();
    if (followed.has(key)) continue;
    followed.add(key);
    const result = await addCompareRepo(tx, projectId, { fullName }, now);
    if (result.created) added.push({ id: result.id, fullName });
  }
  return { added, removed };
}
