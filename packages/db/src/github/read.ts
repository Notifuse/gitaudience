import { type GrantedRepo, githubRules, grantedRepoSchema, type RepositorySelection } from '@gitaudience/shared';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { compareRepos, githubApps, githubInstallations, githubRepos, projects } from '../schema/index.js';

/**
 * Reads of GithubModule (fiche 11 & 13, model §2.1, §2.2, §3): multi-App
 * GitHub accounts (`github_apps`), their installations (`github_installations`),
 * and per-project comparison repositories (`compare_repos`).
 */

export type GithubAppOwnerType = 'organization' | 'user';

export type GithubAppState =
  | { id: number; ownerLogin: string; ownerType: GithubAppOwnerType; status: 'none' }
  | { id: number; ownerLogin: string; ownerType: GithubAppOwnerType; status: 'exchanging'; exchangeStartedAt: Date }
  | { id: number; ownerLogin: string; ownerType: GithubAppOwnerType; status: 'failed' }
  | {
      id: number;
      ownerGithubId: number;
      ownerLogin: string;
      ownerType: GithubAppOwnerType;
      status: 'ready';
      appId: number;
      slug: string;
      permissions: Record<string, string>;
    };

const permissionsSchema = z.record(z.string(), z.string());

function toGithubAppState(
  row: {
    id: number;
    ownerGithubId: number | null;
    ownerLogin: string;
    ownerType: string;
    status: string;
    exchangeStartedAt: Date | null;
    appId: number | null;
    slug: string | null;
    permissions: unknown;
  },
  now: Date,
): GithubAppState {
  const ownerType: GithubAppOwnerType = row.ownerType === 'organization' ? 'organization' : 'user';
  switch (row.status) {
    case 'exchanging': {
      const startedAt = row.exchangeStartedAt;
      if (startedAt === null || now.getTime() - startedAt.getTime() >= githubRules.manifestCodeTtlMs) {
        return { id: row.id, ownerLogin: row.ownerLogin, ownerType, status: 'none' };
      }
      return { id: row.id, ownerLogin: row.ownerLogin, ownerType, status: 'exchanging', exchangeStartedAt: startedAt };
    }
    case 'ready':
      if (row.appId === null || row.slug === null || row.ownerGithubId === null) {
        throw new Error('github_apps: a ready App without app_id, slug or owner_github_id');
      }
      return {
        id: row.id,
        ownerGithubId: row.ownerGithubId,
        ownerLogin: row.ownerLogin,
        ownerType,
        status: 'ready',
        appId: row.appId,
        slug: row.slug,
        permissions: permissionsSchema.catch({}).parse(row.permissions),
      };
    default:
      return { id: row.id, ownerLogin: row.ownerLogin, ownerType, status: 'failed' };
  }
}

/** Effective state of every configured GitHub App, ordered by id. */
export async function readGithubAppsState(db: Executor, now: Date): Promise<GithubAppState[]> {
  const rows = await db
    .select({
      id: githubApps.id,
      ownerGithubId: githubApps.ownerGithubId,
      ownerLogin: githubApps.ownerLogin,
      ownerType: githubApps.ownerType,
      status: githubApps.status,
      exchangeStartedAt: githubApps.exchangeStartedAt,
      appId: githubApps.appId,
      slug: githubApps.slug,
      permissions: githubApps.permissions,
    })
    .from(githubApps)
    .orderBy(asc(githubApps.id));
  return rows.map((row) => toGithubAppState(row, now));
}

/** Effective state of one GitHub App by internal id, or null. */
export async function readGithubAppStateById(
  db: Executor,
  githubAppId: number,
  now: Date,
): Promise<GithubAppState | null> {
  const [row] = await db
    .select({
      id: githubApps.id,
      ownerGithubId: githubApps.ownerGithubId,
      ownerLogin: githubApps.ownerLogin,
      ownerType: githubApps.ownerType,
      status: githubApps.status,
      exchangeStartedAt: githubApps.exchangeStartedAt,
      appId: githubApps.appId,
      slug: githubApps.slug,
      permissions: githubApps.permissions,
    })
    .from(githubApps)
    .where(eq(githubApps.id, githubAppId));
  return row === undefined ? null : toGithubAppState(row, now);
}

/**
 * The stored row of `github_apps` (worker only: secrets stay encrypted here).
 */
export type StoredGithubApp = typeof githubApps.$inferSelect;

export async function readStoredGithubAppById(db: Executor, githubAppId: number): Promise<StoredGithubApp | null> {
  const [row] = await db.select().from(githubApps).where(eq(githubApps.id, githubAppId));
  return row ?? null;
}

export async function readStoredGithubAppByOwnerGithubId(
  db: Executor,
  ownerGithubId: number,
): Promise<StoredGithubApp | null> {
  const [row] = await db.select().from(githubApps).where(eq(githubApps.ownerGithubId, ownerGithubId));
  return row ?? null;
}

/** Internal id of the `ready` GitHub App for `ownerGithubId`, or null (api-safe: never reads secrets). */
export async function readReadyGithubAppIdByOwnerGithubId(db: Executor, ownerGithubId: number): Promise<number | null> {
  const [row] = await db
    .select({ id: githubApps.id })
    .from(githubApps)
    .where(and(eq(githubApps.ownerGithubId, ownerGithubId), eq(githubApps.status, 'ready')));
  return row?.id ?? null;
}

/** Internal id of the `ready` GitHub App for `ownerLogin` (case-insensitive), or null. */
export async function readReadyGithubAppIdByOwnerLogin(db: Executor, ownerLogin: string): Promise<number | null> {
  const [row] = await db
    .select({ id: githubApps.id })
    .from(githubApps)
    .where(and(sql`lower(${githubApps.ownerLogin}) = lower(${ownerLogin})`, eq(githubApps.status, 'ready')));
  return row?.id ?? null;
}

/** First `ready` GitHub App (or first row if none is ready), for temporary Step 2 single-tenant callers. */
export async function readDefaultStoredGithubApp(db: Executor): Promise<StoredGithubApp | null> {
  const [row] = await db
    .select()
    .from(githubApps)
    .orderBy(sql`${githubApps.status} <> 'ready'`, asc(githubApps.id))
    .limit(1);
  return row ?? null;
}

/** All `ready` GitHub Apps, ordered by id (for periodic installation refresh). */
export async function readReadyGithubApps(db: Executor): Promise<StoredGithubApp[]> {
  return db.select().from(githubApps).where(eq(githubApps.status, 'ready')).orderBy(asc(githubApps.id));
}

/**
 * Whether `github_apps.id = githubAppId` is still `ready` with `app_id = appId`,
 * locked `FOR SHARE` until the end of the caller's transaction.
 */
export async function lockReadyApp(tx: Executor, githubAppId: number, appId: number): Promise<boolean> {
  const rows = await tx
    .select({ id: githubApps.id })
    .from(githubApps)
    .where(and(eq(githubApps.id, githubAppId), eq(githubApps.status, 'ready'), eq(githubApps.appId, appId)))
    .for('share');
  return rows.length > 0;
}

export interface InstallationRow {
  installationId: number;
  githubAppId: number;
  accountGithubId: number;
  accountLogin: string;
  repositorySelection: RepositorySelection;
  suspendedAt: Date | null;
  repositories: GrantedRepo[];
}

const grantedReposSchema = z.array(grantedRepoSchema);

/** Installations of one GitHub App (or all Apps when `githubAppId` is omitted), ordered by installation_id. */
export async function readInstallations(db: Executor, githubAppId?: number): Promise<InstallationRow[]> {
  const query = db.select().from(githubInstallations);
  const rows =
    githubAppId === undefined
      ? await query.orderBy(asc(githubInstallations.installationId))
      : await query
          .where(eq(githubInstallations.githubAppId, githubAppId))
          .orderBy(asc(githubInstallations.installationId));
  return rows.map((row) => ({
    installationId: row.installationId,
    githubAppId: row.githubAppId,
    accountGithubId: row.accountGithubId,
    accountLogin: row.accountLogin,
    repositorySelection: row.repositorySelection === 'selected' ? 'selected' : 'all',
    suspendedAt: row.suspendedAt,
    repositories: grantedReposSchema.catch([]).parse(row.repositories),
  }));
}

/** The installation of an account by login, case ignored as GitHub does; null when none. */
export function installationOf(installations: readonly InstallationRow[], owner: string): InstallationRow | null {
  const login = owner.toLowerCase();
  return installations.find((installation) => installation.accountLogin.toLowerCase() === login) ?? null;
}

/** The installation of an account by numeric GitHub account id; null when none. */
export function installationOfAccountId(
  installations: readonly InstallationRow[],
  accountGithubId: number,
): InstallationRow | null {
  return installations.find((installation) => installation.accountGithubId === accountGithubId) ?? null;
}

/** The owner part of `owner/name`. */
export function repoOwner(fullName: string): string {
  return fullName.split('/')[0] ?? '';
}

export interface CompareRepoRow {
  id: number;
  projectId: number;
  githubId: number | null;
  githubRepoId: number | null;
  fullName: string;
  createdAt: Date;
  /** From `github_repos`, when the repository is known there. */
  catalog: { stargazerCount: number; description: string | null } | null;
}

function compareRepoRowOf(row: {
  repo: typeof compareRepos.$inferSelect;
  catalog: { stargazerCount: number; description: string | null } | null;
}): CompareRepoRow {
  return {
    id: row.repo.id,
    projectId: row.repo.projectId,
    githubId: row.repo.githubId,
    githubRepoId: row.repo.githubRepoId,
    fullName: row.repo.fullName,
    createdAt: row.repo.createdAt,
    catalog: row.catalog,
  };
}

const compareRepoSelection = {
  repo: compareRepos,
  catalog: { stargazerCount: githubRepos.stargazerCount, description: githubRepos.description },
};

/** The comparison repositories of a project, ordered by name. */
export async function readCompareRepos(db: Executor, projectId: number): Promise<CompareRepoRow[]> {
  const rows = await db
    .select(compareRepoSelection)
    .from(compareRepos)
    .leftJoin(githubRepos, eq(githubRepos.id, compareRepos.githubRepoId))
    .where(eq(compareRepos.projectId, projectId))
    .orderBy(sql`lower(${compareRepos.fullName})`, asc(compareRepos.id));
  return rows.map(compareRepoRowOf);
}

/** One comparison repository of a project, or null. */
export async function readCompareRepo(db: Executor, projectId: number, id: number): Promise<CompareRepoRow | null> {
  const [row] = await db
    .select(compareRepoSelection)
    .from(compareRepos)
    .leftJoin(githubRepos, eq(githubRepos.id, compareRepos.githubRepoId))
    .where(and(eq(compareRepos.projectId, projectId), eq(compareRepos.id, id)));
  return row === undefined ? null : compareRepoRowOf(row);
}

/** One comparison repository by its internal id (used by `github.repo_lookup`), or null. */
export async function readCompareRepoById(db: Executor, id: number): Promise<CompareRepoRow | null> {
  const [row] = await db
    .select(compareRepoSelection)
    .from(compareRepos)
    .leftJoin(githubRepos, eq(githubRepos.id, compareRepos.githubRepoId))
    .where(eq(compareRepos.id, id));
  return row === undefined ? null : compareRepoRowOf(row);
}

/** Ids of comparison repositories whose `github_id` is still null (optionally scoped to one project). */
export async function readCompareReposWithoutGithubId(db: Executor, projectId?: number): Promise<number[]> {
  const rows =
    projectId === undefined
      ? await db
          .select({ id: compareRepos.id })
          .from(compareRepos)
          .where(isNull(compareRepos.githubId))
          .orderBy(asc(compareRepos.id))
      : await db
          .select({ id: compareRepos.id })
          .from(compareRepos)
          .where(and(eq(compareRepos.projectId, projectId), isNull(compareRepos.githubId)))
          .orderBy(asc(compareRepos.id));
  return rows.map((row) => row.id);
}

/**
 * Ids of comparison repositories whose `github_id` is still null for projects
 * owned by `ownerGithubId` (fiche 11: `github.installation_refresh` only
 * triggers lookups for projects linked to the refreshed App).
 */
export async function readCompareReposWithoutGithubIdForOwner(db: Executor, ownerGithubId: number): Promise<number[]> {
  const rows = await db
    .select({ id: compareRepos.id })
    .from(compareRepos)
    .innerJoin(projects, eq(projects.id, compareRepos.projectId))
    .where(and(eq(projects.repoOwnerGithubId, ownerGithubId), isNull(compareRepos.githubId)))
    .orderBy(asc(compareRepos.id));
  return rows.map((row) => row.id);
}
