import type { Executor } from '@gitaudience/db';
import { type AlertRow, readOpenAlerts } from '@gitaudience/db/alerts/read';
import type { MemberRow } from '@gitaudience/db/auth/read';
import {
  type CompareRepoRow,
  type GithubAppState,
  type InstallationRow,
  installationOf,
  installationOfAccountId,
  readCompareRepo,
  readCompareRepos,
  readGithubAppsState,
  readInstallations,
  readReadyGithubAppIdByOwnerGithubId,
  readReadyGithubAppIdByOwnerLogin,
} from '@gitaudience/db/github/read';
import {
  addCompareRepo,
  beginManifestExchange,
  deleteCompareRepos,
  deleteGithubApp,
  replaceCompareRepos as writeReplaceCompareRepos,
  syncCompareRepos as writeSyncCompareRepos,
} from '@gitaudience/db/github/write';
import { type ProjectWithRepo, readProjectById, readVisibleProjects } from '@gitaudience/db/projects/read';
import { readAudienceStarCounts, readRunningOwnRepoRun, readStarredCoverage } from '@gitaudience/db/sync/read';
import {
  type ApiEnv,
  alertViewSchema,
  type CompareRepoListView,
  type CompareRepoView,
  compareRepoListViewSchema,
  compareRepoViewSchema,
  DomainError,
  type GithubAppItemView,
  type GithubAppManifestInput,
  type GithubAppsListView,
  githubAppItemViewSchema,
  githubAppsListViewSchema,
  githubRules,
  type JobSink,
  type ManifestFormView,
  manifestFormViewSchema,
  projectOwnRepoSingletonKey,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK, DB, ENV } from '../infra/tokens.js';
import { ManifestState, type VerifiedManifestState } from './manifest-state.js';

const appAlertKinds = ['manifest_failed', 'installation_not_selected', 'installation_suspended'] as const;
const APP_NAME_MAX = 34;

type Overlap = NonNullable<CompareRepoView['overlap']>;

function formatInstallation(installation: InstallationRow) {
  return {
    installationId: installation.installationId,
    accountGithubId: installation.accountGithubId,
    accountLogin: installation.accountLogin,
    repositorySelection: installation.repositorySelection,
    suspended: installation.suspendedAt !== null,
    repositories: installation.repositories,
  };
}

function formatAlert(alert: AlertRow) {
  return alertViewSchema.parse({
    kind: alert.kind,
    key: alert.key,
    detail: alert.detail,
    firstAt: alert.firstAt.toISOString(),
    lastAt: alert.lastAt.toISOString(),
  });
}

function compareRepoView(row: CompareRepoRow, overlap: Overlap | null): CompareRepoView {
  return compareRepoViewSchema.parse({
    id: row.id,
    fullName: row.fullName,
    githubId: row.githubId,
    githubRepoId: row.githubRepoId,
    lookupPending: row.githubId === null,
    stargazerCount: row.catalog?.stargazerCount ?? null,
    description: row.catalog?.description ?? null,
    overlapCount: overlap?.starred ?? null,
    overlap,
  });
}

/**
 * Multi-App GithubModule in the api (fiches 11, 13 & 22): GitHub Apps by
 * owner account, manifest flow with strict `return_to` allowlist, per-project
 * comparison repositories, and manual stargazer sync.
 */
@Injectable()
export class GithubService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV)
    private readonly env: Pick<ApiEnv, 'PUBLIC_URL' | 'GITHUB_URL'>,
    @Inject(ManifestState) private readonly state: ManifestState,
  ) {}

  isSecurePublicUrl(): boolean {
    return this.env.PUBLIC_URL.startsWith('https://');
  }

  private appItemView(
    app: Exclude<GithubAppState, { status: 'none' }>,
    installations: readonly InstallationRow[],
    projects: readonly ProjectWithRepo[],
    alerts: readonly AlertRow[],
  ): GithubAppItemView {
    const projectRefs = projects.map((project) => ({
      id: project.id,
      slug: project.slug,
      repoFullName: project.repoFullName,
      onboardingStep: project.onboardingStep,
    }));
    const base = {
      id: app.id,
      ownerLogin: app.ownerLogin,
      ownerType: app.ownerType,
      installations: installations.map(formatInstallation),
      projects: projectRefs,
      projectCount: projectRefs.length,
      alerts: alerts.map(formatAlert),
    };
    if (app.status !== 'ready') return githubAppItemViewSchema.parse({ ...base, status: app.status });
    const page = `${this.env.GITHUB_URL}/apps/${encodeURIComponent(app.slug)}`;
    return githubAppItemViewSchema.parse({
      ...base,
      status: 'ready',
      ownerGithubId: app.ownerGithubId,
      appId: app.appId,
      slug: app.slug,
      htmlUrl: page,
      installUrl: `${page}/installations/new`,
      permissions: app.permissions,
    });
  }

  async apps(role: 'owner' | 'member'): Promise<GithubAppsListView> {
    const now = this.clock.now();
    const [appStates, allInstallations, visibleProjects, openAlerts] = await Promise.all([
      readGithubAppsState(this.db, now),
      readInstallations(this.db),
      readVisibleProjects(this.db, role),
      readOpenAlerts(this.db, appAlertKinds),
    ]);
    const installationsByApp = new Map<number, InstallationRow[]>();
    for (const installation of allInstallations) {
      const list = installationsByApp.get(installation.githubAppId) ?? [];
      list.push(installation);
      installationsByApp.set(installation.githubAppId, list);
    }
    const projectsByOwner = new Map<number, ProjectWithRepo[]>();
    for (const project of visibleProjects) {
      const list = projectsByOwner.get(project.repoOwnerGithubId) ?? [];
      list.push(project);
      projectsByOwner.set(project.repoOwnerGithubId, list);
    }
    const alertsByApp = new Map<number, AlertRow[]>();
    for (const alert of openAlerts) {
      if (alert.githubAppId === null) continue;
      const list = alertsByApp.get(alert.githubAppId) ?? [];
      list.push(alert);
      alertsByApp.set(alert.githubAppId, list);
    }
    const apps = appStates
      .filter((app): app is Exclude<GithubAppState, { status: 'none' }> => app.status !== 'none')
      .map((app) =>
        this.appItemView(
          app,
          installationsByApp.get(app.id) ?? [],
          app.status === 'ready' ? (projectsByOwner.get(app.ownerGithubId) ?? []) : [],
          alertsByApp.get(app.id) ?? [],
        ),
      );
    return githubAppsListViewSchema.parse({ apps });
  }

  async manifestForm(member: MemberRow, input: GithubAppManifestInput): Promise<ManifestFormView> {
    if ((await readReadyGithubAppIdByOwnerLogin(this.db, input.owner_login)) !== null) {
      throw new DomainError('github_app_already_connected');
    }
    const publicUrl = this.env.PUBLIC_URL.replace(/\/+$/, '');
    const name = `GitAudience ${input.owner_login}`.slice(0, APP_NAME_MAX).trim();
    const manifest = {
      name,
      url: publicUrl,
      redirect_url: `${publicUrl}/api/github/manifest/callback`,
      setup_url: `${publicUrl}/api/github/installation/callback`,
      setup_on_update: true,
      public: false,
      default_permissions: githubRules.permissions,
      default_events: [],
    };
    const action = new URL(
      input.owner_type === 'user'
        ? `${this.env.GITHUB_URL}/settings/apps/new`
        : `${this.env.GITHUB_URL}/organizations/${encodeURIComponent(input.owner_login)}/settings/apps/new`,
    );
    action.searchParams.set(
      'state',
      this.state.issue(
        {
          memberId: member.id,
          ownerLogin: input.owner_login,
          ownerType: input.owner_type,
          returnTo: input.return_to,
        },
        this.clock.now(),
      ),
    );
    return manifestFormViewSchema.parse({ action: action.toString(), manifest: JSON.stringify(manifest) });
  }

  verifyManifestState(member: MemberRow, state: string): VerifiedManifestState {
    const verified = this.state.verify(state, member.id, this.clock.now());
    if (verified === null) throw new DomainError('validation');
    return verified;
  }

  async manifestCallback(verified: VerifiedManifestState, code: string): Promise<void> {
    const now = this.clock.now();
    await this.uow.run(async ({ tx, jobs }) => {
      const begun = await beginManifestExchange(
        tx,
        { ownerLogin: verified.ownerLogin, ownerType: verified.ownerType },
        now,
      );
      if (begun.kind === 'refused') {
        throw new DomainError(
          begun.status === 'ready' ? 'github_app_already_connected' : 'github_app_exchange_in_progress',
        );
      }
      await jobs.send('github.manifest_exchange', {
        github_app_id: begun.id,
        code,
        exchange_started_at: begun.exchangeStartedAt.toISOString(),
      });
    });
  }

  async disconnectApp(githubAppId: number): Promise<void> {
    const deleted = await this.uow.run(({ tx }) => deleteGithubApp(tx, githubAppId));
    if (!deleted) throw new DomainError('not_found');
  }

  async installationCallback(githubAppId?: number): Promise<void> {
    await this.uow.run(({ jobs }) =>
      jobs.send('github.installation_refresh', githubAppId === undefined ? {} : { github_app_id: githubAppId }),
    );
  }

  async refreshInstallations(): Promise<void> {
    await this.uow.run(({ jobs }) => jobs.send('github.installation_refresh', {}));
  }

  async compareRepos(projectId: number): Promise<CompareRepoListView> {
    const compare = await readCompareRepos(this.db, projectId);
    const overlaps = await this.overlaps(projectId, compare);
    return compareRepoListViewSchema.parse({
      items: compare.map((row) => compareRepoView(row, overlaps.get(row.id) ?? null)),
    });
  }

  async addCompareRepo(project: ProjectWithRepo, fullName: string): Promise<CompareRepoView> {
    if (fullName.toLowerCase() === project.repoFullName.toLowerCase()) {
      throw new DomainError('repo_already_project');
    }
    const now = this.clock.now();
    const id = await this.uow.run(async ({ tx, jobs }) => {
      const result = await addCompareRepo(tx, project.id, { fullName }, now);
      if (!result.created) throw new DomainError('compare_repo_already_exists');
      const created = await readCompareRepo(tx, project.id, result.id);
      if (created !== null && created.githubRepoId !== null && created.githubRepoId === project.githubRepoId) {
        throw new DomainError('repo_already_project');
      }
      await jobs.send('github.repo_lookup', { kind: 'compare', compare_repo_id: result.id });
      await jobs.send('sync.compare_star_recompute', { project_id: project.id });
      return result.id;
    });
    const row = await readCompareRepo(this.db, project.id, id);
    if (row === null) throw new DomainError('not_found');
    const overlaps = await this.overlaps(project.id, [row]);
    return compareRepoView(row, overlaps.get(row.id) ?? null);
  }

  async removeCompareRepo(projectId: number, compareRepoId: number): Promise<void> {
    const removed = await this.uow.run(async ({ tx, jobs }) => {
      const deleted = await deleteCompareRepos(tx, projectId, [compareRepoId]);
      if (deleted.length === 0) return false;
      await jobs.send('sync.compare_star_recompute', { project_id: projectId });
      return true;
    });
    if (!removed) throw new DomainError('not_found');
  }

  /**
   * Replaces a project's comparison repositories in a caller's transaction
   * (used by `OnboardingService.importInitial` in Step 5, fiche 01 & 21).
   */
  async replaceCompareRepos(
    tx: Executor,
    jobs: JobSink,
    project: Pick<ProjectWithRepo, 'id' | 'repoFullName'>,
    fullNames: readonly string[],
    now: Date,
  ): Promise<void> {
    const filtered = fullNames.filter((name) => name.toLowerCase() !== project.repoFullName.toLowerCase());
    const { added, removedCount } = await writeReplaceCompareRepos(tx, project.id, filtered, now);
    for (const row of added) {
      await jobs.send('github.repo_lookup', { kind: 'compare', compare_repo_id: row.id });
    }
    if (added.length > 0 || removedCount > 0) {
      await jobs.send('sync.compare_star_recompute', { project_id: project.id });
    }
  }

  /**
   * Replaces a project's comparison repositories by difference in a caller's
   * transaction (publication of an import in Consignes,
   * `ConfigPublicationService`, fiche 13 and 16, #146): the repository of the
   * project, read again in `tx`, is removed from the list (case ignored);
   * `github.repo_lookup` for each repository added, one
   * `sync.compare_star_recompute` when one is added or removed.
   */
  async syncCompareRepos(
    tx: Executor,
    jobs: JobSink,
    projectId: number,
    fullNames: readonly string[],
    now: Date,
  ): Promise<{ added: string[]; removed: string[] }> {
    const project = await readProjectById(tx, projectId);
    if (project === null) throw new DomainError('not_found');
    const own = project.repoFullName.toLowerCase();
    const filtered = fullNames.filter((name) => name.toLowerCase() !== own);
    const { added, removed } = await writeSyncCompareRepos(tx, projectId, filtered, now);
    for (const row of added) {
      await jobs.send('github.repo_lookup', { kind: 'compare', compare_repo_id: row.id });
    }
    if (added.length > 0 || removed.length > 0) {
      await jobs.send('sync.compare_star_recompute', { project_id: projectId });
    }
    return { added: added.map((row) => row.fullName), removed: removed.map((row) => row.fullName) };
  }

  async syncProject(project: ProjectWithRepo): Promise<void> {
    const appId = await readReadyGithubAppIdByOwnerGithubId(this.db, project.repoOwnerGithubId);
    if (appId === null) throw new DomainError('installation_not_selected');
    const installations = await readInstallations(this.db, appId);
    const installation =
      installationOfAccountId(installations, project.repoOwnerGithubId) ??
      installationOf(installations, project.repoOwnerLogin);
    if (installation === null || installation.repositorySelection !== 'selected') {
      throw new DomainError('installation_not_selected');
    }
    if ((await readRunningOwnRepoRun(this.db, project.id)) !== null) throw new DomainError('sync_running');
    await this.uow.run(({ jobs }) =>
      jobs.send('sync.own_repo', { project_id: project.id }, { singletonKey: projectOwnRepoSingletonKey(project.id) }),
    );
  }

  private async overlaps(projectId: number, rows: readonly CompareRepoRow[]): Promise<Map<number, Overlap>> {
    const compared = rows.filter((row) => row.githubRepoId !== null);
    if (compared.length === 0) return new Map();
    const ids = compared.flatMap((row) => (row.githubRepoId === null ? [] : [row.githubRepoId]));
    const [coverage, counts] = await Promise.all([
      readStarredCoverage(this.db, projectId),
      readAudienceStarCounts(this.db, projectId, ids),
    ]);
    return new Map(
      compared.map((row) => [
        row.id,
        {
          starred: row.githubRepoId === null ? 0 : (counts.get(row.githubRepoId) ?? 0),
          listsRead: coverage.listsRead,
          audience: coverage.audience,
        },
      ]),
    );
  }
}
