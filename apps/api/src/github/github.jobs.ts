import type { Executor } from '@gitaudience/db';
import { raiseAlert, resolveAlert, resolveAlertsExcept } from '@gitaudience/db/alerts/write';
import { upsertRepoMetadata } from '@gitaudience/db/catalog/write';
import {
  type GithubAppOwnerType,
  lockReadyApp,
  readCompareRepoById,
  readCompareReposWithoutGithubIdForOwner,
  readReadyGithubApps,
  readStoredGithubAppById,
} from '@gitaudience/db/github/read';
import {
  completeManifestExchange,
  deleteCompareRepoById,
  failManifestExchange,
  type InstallationInput,
  recordCompareRepoLookup,
  replaceInstallations,
  updateGithubAppOwnerLogin,
} from '@gitaudience/db/github/write';
import { readProjectById } from '@gitaudience/db/projects/read';
import { githubRules, type JobData, jobQueueOptions, type QueueName } from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import { SecretBox } from '../crypto/secret-box.js';
import {
  GithubAppAccess,
  SEALED_CLIENT_SECRET,
  SEALED_PRIVATE_KEY,
  SEALED_WEBHOOK_SECRET,
} from '../github-client/app-access.js';
import { GithubClient, type GithubInstallation, type ManifestConversion } from '../github-client/github-client.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { JobWorker } from '../infra/jobs/job-worker.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { ProjectsService } from '../projects/projects.service.js';

function lastAttempt(queue: QueueName, job: Job<object>): boolean {
  return job.retryCount >= jobQueueOptions[queue].attempts - 1;
}

function installationKey(installationId: number): string {
  return String(installationId);
}

function repoKey(fullName: string): string {
  return fullName.toLowerCase();
}

function ownerTypeOf(raw: string | undefined, fallback: string): GithubAppOwnerType {
  if (raw !== undefined) return raw.toLowerCase() === 'organization' ? 'organization' : 'user';
  return fallback === 'organization' ? 'organization' : 'user';
}

/**
 * The jobs of GithubModule (fiche 01: `github.*`), worker only: multi-App
 * manifest exchange, installation refresh, and repository lookups (`project`
 * and `compare`).
 */
@Injectable()
export class GithubJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('Github');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(GithubClient) private readonly client: GithubClient,
    @Inject(GithubAppAccess) private readonly access: GithubAppAccess,
    @Inject(SecretBox) private readonly box: SecretBox,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.worker.work('github.manifest_exchange', (job) => this.manifestExchange(job));
    await this.worker.work('github.installation_refresh', (job) => this.installationRefresh(job));
    await this.worker.work('github.repo_lookup', (job) => this.repoLookup(job), { localConcurrency: 2 });
    await this.worker.schedule('github.installation_refresh', githubRules.installationRefreshCron, {}, { tz: 'UTC' });
  }

  async manifestExchange(job: Job<JobData<'github.manifest_exchange'>>): Promise<void> {
    const githubAppId = job.data.github_app_id;
    const startedAt = new Date(job.data.exchange_started_at);
    const stored = await readStoredGithubAppById(this.db, githubAppId);
    const takenAt = this.clock.now();
    if (
      stored === null ||
      stored.status !== 'exchanging' ||
      stored.exchangeStartedAt?.getTime() !== startedAt.getTime() ||
      takenAt.getTime() - startedAt.getTime() >= githubRules.manifestCodeTtlMs
    ) {
      this.logger.log({ jobId: job.id, githubAppId }, 'manifest exchange skipped: stale or replaced');
      return;
    }
    let conversion: ManifestConversion;
    try {
      conversion = await this.client.convertManifest(job.data.code);
    } catch (error) {
      if (!lastAttempt('github.manifest_exchange', job)) throw error;
      const failed = await this.uow.run(async ({ tx, jobs }) => {
        const changed = await failManifestExchange(tx, githubAppId, startedAt);
        if (changed) {
          await raiseAlert(
            tx,
            jobs,
            { scope: { githubAppId }, kind: 'manifest_failed', key: githubRules.manifestAlertKey },
            this.clock.now(),
          );
        }
        return changed;
      });
      this.logger.warn(
        { jobId: job.id, githubAppId, written: failed },
        'manifest exchange failed after the last attempt',
      );
      throw error;
    }
    if (conversion.owner.login.toLowerCase() !== stored.ownerLogin.toLowerCase()) {
      await this.uow.run(async ({ tx, jobs }) => {
        const changed = await failManifestExchange(tx, githubAppId, startedAt);
        if (changed) {
          await raiseAlert(
            tx,
            jobs,
            {
              scope: { githubAppId },
              kind: 'manifest_failed',
              key: githubRules.manifestAlertKey,
              detail: {
                reason: 'owner_mismatch',
                code: 'manifest_owner_mismatch',
                expected_owner: stored.ownerLogin,
                actual_owner: conversion.owner.login,
              },
            },
            this.clock.now(),
          );
        }
      });
      this.logger.warn({ jobId: job.id, githubAppId }, 'manifest exchange refused: owner mismatch');
      return;
    }
    const app = {
      ownerGithubId: conversion.owner.id,
      ownerLogin: conversion.owner.login,
      ownerType: ownerTypeOf(conversion.owner.type, stored.ownerType),
      appId: conversion.id,
      slug: conversion.slug,
      clientId: conversion.client_id,
      clientSecret: this.box.seal(conversion.client_secret, SEALED_CLIENT_SECRET),
      privateKey: this.box.seal(conversion.pem, SEALED_PRIVATE_KEY),
      webhookSecret:
        conversion.webhook_secret == null ? null : this.box.seal(conversion.webhook_secret, SEALED_WEBHOOK_SECRET),
      permissions: conversion.permissions ?? {},
    };
    const outcome = await this.uow.run(async ({ tx, jobs }) => {
      const result = await completeManifestExchange(tx, githubAppId, startedAt, app);
      const now = this.clock.now();
      if (result === 'completed') {
        await resolveAlert(tx, { githubAppId }, 'manifest_failed', githubRules.manifestAlertKey, now);
      } else if (result === 'duplicate_owner') {
        await raiseAlert(
          tx,
          jobs,
          {
            scope: { githubAppId },
            kind: 'manifest_failed',
            key: githubRules.manifestAlertKey,
            detail: { reason: 'already_connected', code: 'github_app_already_connected', owner_login: app.ownerLogin },
          },
          now,
        );
      }
      return result;
    });
    this.logger.log({ jobId: job.id, githubAppId, appId: app.appId, outcome }, 'manifest exchanged');
  }

  async installationRefresh(job: Job<JobData<'github.installation_refresh'>>): Promise<void> {
    const targetIds =
      job.data.github_app_id !== undefined
        ? [job.data.github_app_id]
        : (await readReadyGithubApps(this.db)).map((app) => app.id);
    if (targetIds.length === 0) {
      this.logger.log('installation refresh skipped: no ready App');
      return;
    }
    for (const githubAppId of targetIds) {
      await this.refreshOneApp(githubAppId);
    }
  }

  private async refreshOneApp(githubAppId: number): Promise<void> {
    const app = await this.access.appCredentialsById(githubAppId);
    if (app === null) {
      this.logger.log({ githubAppId }, 'installation refresh skipped: App not ready');
      return;
    }
    const installations = await this.client.listInstallations(app.jwt);
    const read: InstallationInput[] = [];
    for (const installation of installations) read.push(await this.readInstallation(app.jwt, installation));
    const now = this.clock.now();
    const scope = { githubAppId };
    const written = await this.uow.run(async ({ tx, jobs }) => {
      if (!(await lockReadyApp(tx, githubAppId, app.appId))) return false;
      const renamedOwner = read.find(
        (item) => item.accountGithubId === app.ownerGithubId && item.accountLogin !== app.ownerLogin,
      );
      if (renamedOwner !== undefined) {
        await updateGithubAppOwnerLogin(tx, githubAppId, renamedOwner.accountLogin);
      }
      await replaceInstallations(tx, githubAppId, read);
      const notSelected = read.filter((item) => item.repositorySelection !== 'selected');
      const suspended = read.filter((item) => item.suspendedAt !== null);
      for (const item of [...read].sort((a, b) => a.installationId - b.installationId)) {
        const key = installationKey(item.installationId);
        const detail = { account: item.accountLogin };
        if (item.repositorySelection === 'selected')
          await resolveAlert(tx, scope, 'installation_not_selected', key, now);
        else await raiseAlert(tx, jobs, { scope, kind: 'installation_not_selected', key, detail }, now);
        if (item.suspendedAt === null) await resolveAlert(tx, scope, 'installation_suspended', key, now);
        else await raiseAlert(tx, jobs, { scope, kind: 'installation_suspended', key, detail }, now);
      }
      await resolveAlertsExcept(
        tx,
        scope,
        'installation_not_selected',
        notSelected.map((item) => installationKey(item.installationId)),
        now,
      );
      await resolveAlertsExcept(
        tx,
        scope,
        'installation_suspended',
        suspended.map((item) => installationKey(item.installationId)),
        now,
      );
      for (const compareRepoId of await readCompareReposWithoutGithubIdForOwner(tx, app.ownerGithubId)) {
        await jobs.send('github.repo_lookup', { kind: 'compare', compare_repo_id: compareRepoId });
      }
      return true;
    });
    this.logger.log({ githubAppId, installations: read.length, written }, 'installations refreshed');
  }

  private async readInstallation(jwt: string, installation: GithubInstallation): Promise<InstallationInput> {
    const base = {
      installationId: installation.id,
      accountGithubId: installation.accountGithubId,
      accountLogin: installation.accountLogin,
      repositorySelection: installation.repositorySelection,
      suspendedAt: installation.suspendedAt,
    };
    if (installation.suspendedAt !== null) return { ...base, repositories: null };
    if (installation.repositorySelection !== 'selected') return { ...base, repositories: [] };
    const token = await this.access.metadataToken(jwt, installation.id);
    return { ...base, repositories: await this.client.listInstallationRepositories(token) };
  }

  async repoLookup(job: Job<JobData<'github.repo_lookup'>>): Promise<void> {
    if (job.data.kind === 'project') {
      await this.projectRepoLookup(job, job.data.project_id);
      return;
    }
    await this.compareRepoLookup(job, job.data.compare_repo_id);
  }

  private async projectRepoLookup(job: Job<JobData<'github.repo_lookup'>>, projectId: number): Promise<void> {
    const project = await readProjectById(this.db, projectId);
    if (project === null) return;
    const scope = { projectId };
    const key = repoKey(project.repoFullName);
    const alert = {
      scope,
      kind: 'repo_lookup_failed',
      key,
      detail: { full_name: project.repoFullName },
    } as const;
    let found: Awaited<ReturnType<GithubClient['getRepository']>>;
    try {
      const access = await this.access.projectMetadataToken(project);
      if (access === null) {
        this.logger.log({ projectId }, 'project repository lookup skipped: no ready App or usable installation');
        return;
      }
      found = await this.client.getRepository(access.token, project.repoFullName);
    } catch (error) {
      if (lastAttempt('github.repo_lookup', job)) {
        await this.uow.run(({ tx, jobs }) => raiseAlert(tx, jobs, alert, this.clock.now()));
      }
      throw error;
    }
    const now = this.clock.now();
    if (found === null) {
      await this.uow.run(({ tx, jobs }) =>
        raiseAlert(
          tx,
          jobs,
          { scope, kind: 'repo_lookup_failed', key, detail: { full_name: project.repoFullName, reason: 'not_found' } },
          now,
        ),
      );
      this.logger.log({ projectId }, 'project repository not found');
      return;
    }
    if (found.isPrivate) {
      await this.uow.run(({ tx, jobs }) =>
        raiseAlert(tx, jobs, { scope, kind: 'repo_private', key, detail: { full_name: project.repoFullName } }, now),
      );
      this.logger.warn({ projectId }, 'project repository is private');
      return;
    }
    if (found.githubId !== project.repoGithubId) {
      await this.uow.run(({ tx, jobs }) =>
        raiseAlert(
          tx,
          jobs,
          {
            scope,
            kind: 'repo_lookup_failed',
            key,
            detail: { full_name: project.repoFullName, reason: 'id_mismatch' },
          },
          now,
        ),
      );
      this.logger.warn({ projectId }, 'project repository id mismatch on lookup');
      return;
    }
    const lookup = found;
    await this.uow.run(async ({ tx }) => {
      await upsertRepoMetadata(tx, lookup, now);
      await this.projects.updateRepoMeta(tx, projectId, {
        repoFullName: lookup.fullName,
        repoOwnerLogin: lookup.ownerLogin,
        repoOwnerGithubId: lookup.ownerId,
        stargazerCountApi: lookup.stargazerCount,
      });
      await resolveAlert(tx, scope, 'repo_lookup_failed', key, now);
      await resolveAlert(tx, scope, 'repo_private', key, now);
    });
    this.logger.log({ projectId }, 'project repository looked up');
  }

  private async compareRepoLookup(job: Job<JobData<'github.repo_lookup'>>, compareRepoId: number): Promise<void> {
    const repo = await readCompareRepoById(this.db, compareRepoId);
    if (repo === null) return;
    const project = await readProjectById(this.db, repo.projectId);
    if (project === null) return;
    const scope = { projectId: repo.projectId };
    const key = repoKey(repo.fullName);
    const alert = {
      scope,
      kind: 'repo_lookup_failed',
      key,
      detail: { full_name: repo.fullName },
    } as const;
    let found: Awaited<ReturnType<GithubClient['getRepository']>>;
    try {
      const access = await this.access.projectMetadataToken(project, { scopeToProjectRepo: false });
      if (access === null) {
        this.logger.log({ compareRepoId }, 'compare repository lookup skipped: no ready App or usable installation');
        return;
      }
      found = await this.client.getRepository(access.token, repo.fullName);
    } catch (error) {
      if (lastAttempt('github.repo_lookup', job)) {
        await this.uow.run(({ tx, jobs }) => raiseAlert(tx, jobs, alert, this.clock.now()));
      }
      throw error;
    }
    const now = this.clock.now();
    if (found === null || found.isPrivate) {
      const reason = found === null ? 'not_found' : 'private';
      await this.uow.run(async ({ tx, jobs }) => {
        await deleteCompareRepoById(tx, repo.id);
        await jobs.send('sync.compare_star_recompute', { project_id: repo.projectId });
        await raiseAlert(
          tx,
          jobs,
          { scope, kind: 'repo_lookup_failed', key, detail: { full_name: repo.fullName, reason } },
          now,
        );
      });
      this.logger.log({ compareRepoId, removed: true, reason }, 'compare repository removed on lookup');
      return;
    }
    const lookup = found;
    const result = await this.uow.run(async ({ tx, jobs }) => {
      const githubRepoId = await upsertRepoMetadata(tx, lookup, now);
      const recorded = await recordCompareRepoLookup(tx, repo.id, {
        githubId: lookup.githubId,
        githubRepoId,
        fullName: lookup.fullName,
      });
      if (recorded.projectId !== null && (recorded.relinked || recorded.result === 'duplicate')) {
        await jobs.send('sync.compare_star_recompute', { project_id: recorded.projectId });
      }
      await resolveAlert(tx, scope, 'repo_lookup_failed', key, now);
      return recorded.result;
    });
    this.logger.log({ compareRepoId, result }, 'compare repository looked up');
  }
}
