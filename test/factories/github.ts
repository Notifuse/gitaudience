import { type Executor, schema } from '@gitaudience/db';
import { asc } from 'drizzle-orm';
import { defineFactory } from './factory.js';
import { ensureDefaultProjectId } from './projects.js';

const at = new Date('2026-11-17T09:00:00.000Z');

type GithubAppInsert = typeof schema.githubApps.$inferInsert;
type GithubAppRow = typeof schema.githubApps.$inferSelect;
type InstallationInsert = typeof schema.githubInstallations.$inferInsert;
type InstallationRow = typeof schema.githubInstallations.$inferSelect;
type CompareRepoInsert = typeof schema.compareRepos.$inferInsert;
type CompareRepoRow = typeof schema.compareRepos.$inferSelect;
type AlertInsert = typeof schema.alerts.$inferInsert;
type AlertRow = typeof schema.alerts.$inferSelect;

/**
 * `github_apps` (v17, model §2.1): a `ready` App by default, with unique
 * `ownerGithubId`, `appId`, `slug` and `ownerLogin` per call.
 */
export const githubAppFactory = defineFactory(schema.githubApps, (n) => ({
  ownerGithubId: 800_000 + n,
  ownerLogin: n === 1 ? 'acme' : `acme-${n}`,
  ownerType: 'organization',
  status: 'ready',
  exchangeStartedAt: null,
  appId: 424_241 + n,
  slug: n === 1 ? 'gitaudience-acme' : `gitaudience-acme-${n}`,
  clientId: `Iv1.fakeclientid-${n}`,
  clientSecret: 'v1.sealed.client.secret',
  privateKey: 'v1.sealed.private.key',
  webhookSecret: null,
  permissions: { metadata: 'read', contents: 'write' },
  createdAt: at,
}));
export const makeGithubApp = githubAppFactory.make;

/** `github_apps` in `exchanging` since `exchangeStartedAt`, without App secrets yet. */
export function makeExchangingApp(
  db: Executor,
  exchangeStartedAt: Date,
  overrides: Partial<GithubAppInsert> = {},
): Promise<GithubAppRow> {
  return githubAppFactory.make(db, {
    ownerGithubId: null,
    status: 'exchanging',
    exchangeStartedAt,
    appId: null,
    slug: null,
    clientId: null,
    clientSecret: null,
    privateKey: null,
    permissions: null,
    ...overrides,
  });
}

async function ensureDefaultGithubAppId(db: Executor): Promise<number> {
  const [existing] = await db
    .select({ id: schema.githubApps.id })
    .from(schema.githubApps)
    .orderBy(asc(schema.githubApps.id))
    .limit(1);
  if (existing !== undefined) return existing.id;
  return (await makeGithubApp(db)).id;
}

const installationFactory = defineFactory(schema.githubInstallations, (n) => ({
  installationId: 5000 + n,
  githubAppId: 0,
  accountGithubId: 810_000 + n,
  accountLogin: 'acme',
  repositorySelection: 'selected',
  suspendedAt: null,
  repositories: [],
}));

/** `github_installations` (v17): linked to a GitHub App (auto-created if `githubAppId` omitted). */
export async function makeInstallation(
  db: Executor,
  overrides: Partial<InstallationInsert> = {},
): Promise<InstallationRow> {
  const githubAppId = overrides.githubAppId ?? (await ensureDefaultGithubAppId(db));
  return installationFactory.make(db, { ...overrides, githubAppId });
}

const compareRepoFactory = defineFactory(schema.compareRepos, (n) => ({
  projectId: 0,
  fullName: `rival/repo-${n}`,
  createdAt: at,
}));

/** `compare_repos` (v17): a comparison repository of a project (defaults to default project). */
export async function makeCompareRepo(
  db: Executor,
  overrides: Partial<CompareRepoInsert> = {},
): Promise<CompareRepoRow> {
  const projectId = overrides.projectId ?? (await ensureDefaultProjectId(db));
  return compareRepoFactory.make(db, { ...overrides, projectId });
}

const alertFactory = defineFactory(schema.alerts, (n) => ({
  kind: 'repo_lookup_failed',
  key: `acme/missing-${n}`,
  detail: {},
  firstAt: at,
  lastAt: at,
}));

/** `alerts` (v17): scoped either to a project (default) or to a GitHub App (XOR). */
export async function makeAlert(db: Executor, overrides: Partial<AlertInsert> = {}): Promise<AlertRow> {
  const hasApp = overrides.githubAppId !== undefined && overrides.githubAppId !== null;
  const hasProject = overrides.projectId !== undefined && overrides.projectId !== null;
  if (!hasApp && !hasProject) {
    const projectId = await ensureDefaultProjectId(db);
    return alertFactory.make(db, { ...overrides, projectId, githubAppId: null });
  }
  return alertFactory.make(db, overrides);
}
