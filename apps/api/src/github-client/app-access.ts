import type { Executor } from '@gitaudience/db';
import {
  type InstallationRow,
  installationOf,
  installationOfAccountId,
  readInstallations,
  readStoredGithubAppById,
  readStoredGithubAppByOwnerGithubId,
  type StoredGithubApp,
} from '@gitaudience/db/github/read';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { SecretBox } from '../crypto/secret-box.js';
import type { Clock } from '../infra/clock/clock.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { appJwt, GithubClient, METADATA_ONLY } from './github-client.js';

/** AAD labels for `github_apps` encrypted columns (fiche 11, model §2.1, T11.1). */
export const SEALED_PRIVATE_KEY = 'github_apps.private_key';
export const SEALED_CLIENT_SECRET = 'github_apps.client_secret';
export const SEALED_WEBHOOK_SECRET = 'github_apps.webhook_secret';

export interface AppCredentials {
  githubAppId: number;
  ownerGithubId: number;
  ownerLogin: string;
  appId: number;
  jwt: string;
}

export interface InstallationAccess {
  githubAppId: number;
  installationId: number;
  accountLogin: string;
  token: string;
  expiresAt: Date | null;
  repositories: string[] | null;
}

export interface ProjectGithubRef {
  repoOwnerGithubId: number;
  repoOwnerLogin: string;
  repoFullName: string;
}

function usable(installation: InstallationRow): boolean {
  return installation.repositorySelection === 'selected' && installation.suspendedAt === null;
}

function grantedRepoName(installation: InstallationRow, repoFullName: string): string | null {
  const lower = repoFullName.toLowerCase();
  const matched = installation.repositories.find((repo) => repo.fullName.toLowerCase() === lower);
  if (matched === undefined) return null;
  const name = matched.fullName.split('/')[1] ?? '';
  return name === '' ? null : name;
}

/**
 * Worker-side GitHub App credentials and installation tokens (fiche 11, #116):
 * resolves each project strictly through its owner account's `github_apps` row
 * (`owner_github_id = repo_owner_github_id`), never falling back to another
 * account's App. Every `sync.own_repo` token is scoped to that single repo.
 */
@Injectable()
export class GithubAppAccess {
  private readonly logger = new Logger('Github');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(SecretBox) private readonly box: SecretBox,
    @Inject(GithubClient) private readonly client: GithubClient,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private credentialsOf(app: StoredGithubApp | null): AppCredentials | null {
    if (
      app === null ||
      app.status !== 'ready' ||
      app.appId === null ||
      app.privateKey === null ||
      app.ownerGithubId === null
    ) {
      return null;
    }
    let privateKey: string;
    try {
      privateKey = this.box.open(app.privateKey, SEALED_PRIVATE_KEY);
    } catch (error) {
      this.logger.error(
        { appId: app.appId, githubAppId: app.id },
        'the secrets of the GitHub App do not open: SECRET_KEY was changed or lost. Disconnect the App in Settings, then create it again',
      );
      throw error;
    }
    return {
      githubAppId: app.id,
      ownerGithubId: app.ownerGithubId,
      ownerLogin: app.ownerLogin,
      appId: app.appId,
      jwt: appJwt(app.appId, privateKey, this.clock.now()),
    };
  }

  /** Credentials of a specific GitHub App by internal id. */
  async appCredentialsById(githubAppId: number): Promise<AppCredentials | null> {
    return this.credentialsOf(await readStoredGithubAppById(this.db, githubAppId));
  }

  /** Credentials of the `ready` GitHub App owning `ownerGithubId`, or null (never falls back to another App). */
  async appCredentialsForOwner(ownerGithubId: number): Promise<AppCredentials | null> {
    return this.credentialsOf(await readStoredGithubAppByOwnerGithubId(this.db, ownerGithubId));
  }

  async metadataToken(jwt: string, installationId: number, signal?: AbortSignal): Promise<string> {
    return this.client.createInstallationToken(jwt, installationId, { permissions: METADATA_ONLY }, signal);
  }

  /**
   * Installation token for `sync.own_repo` (fiche 11, T11.6): scoped strictly
   * to the single repository of the project (never other repos of the account).
   */
  async stargazersToken(
    jwt: string,
    installation: InstallationRow,
    repoFullName: string,
  ): Promise<{ token: string; repositories: string[] } | null> {
    const repoName = grantedRepoName(installation, repoFullName);
    if (repoName === null) return null;
    const token = await this.client.createInstallationToken(jwt, installation.installationId, {
      repositories: [repoName],
    });
    return { token, repositories: [repoName] };
  }

  /**
   * Read-only metadata installation token for a project's owner App (used by
   * `github.repo_lookup`, `sync.starred_lot`, and `people.orgs`). Returns null
   * when that owner's App is absent/not ready or has no usable `selected`
   * installation (never uses another account's App).
   */
  async projectMetadataToken(
    project: ProjectGithubRef,
    options: { scopeToProjectRepo?: boolean; signal?: AbortSignal } = {},
  ): Promise<InstallationAccess | null> {
    const app = await this.appCredentialsForOwner(project.repoOwnerGithubId);
    if (app === null) return null;
    const installations = (await readInstallations(this.db, app.githubAppId)).filter(usable);
    if (installations.length === 0) return null;
    const chosen =
      installationOfAccountId(installations, project.repoOwnerGithubId) ??
      installationOf(installations, project.repoOwnerLogin) ??
      installations[0];
    if (chosen === undefined) return null;
    const repoName = options.scopeToProjectRepo === false ? null : grantedRepoName(chosen, project.repoFullName);
    const minted =
      repoName === null
        ? await this.client.createInstallationTokenWithExpiry(
            app.jwt,
            chosen.installationId,
            { permissions: METADATA_ONLY },
            options.signal,
          )
        : await this.client.createInstallationTokenWithExpiry(
            app.jwt,
            chosen.installationId,
            { repositories: [repoName], permissions: METADATA_ONLY },
            options.signal,
          );
    return {
      githubAppId: app.githubAppId,
      installationId: chosen.installationId,
      accountLogin: chosen.accountLogin,
      token: minted.token,
      expiresAt: minted.expiresAt,
      repositories: repoName === null ? null : [repoName],
    };
  }
}
