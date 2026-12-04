import type { Executor } from '@gitaudience/db';
import { makeInstallation, makeProject } from '../factories/index.js';
import type { FakeAppInput } from '../fake-github/app.js';
import type { ScenarioInput } from '../fake-github/scenario.js';
import type { FakeGithub } from '../fake-github/server.js';
import type { FakeWorld } from '../fake-github/world.js';
import { makeReadyApp } from './github.js';

/**
 * The stargazers of fiche 12 in the fake GitHub: a small world of users and
 * "own" repositories of `acme`, the App that grants them, and the rows the
 * sync reads (the ready App, its installation, the followed repositories).
 */

export type FakeUser = FakeWorld['users'][number];

const CREATED = '2020-01-01T00:00:00.000Z';
export const INSTALLATION_ID = 7001;

/** User `n`: an ordinary account (2020, followers and public repositories), overridable field by field. */
export function fakeUser(n: number, overrides: Partial<FakeUser> = {}): FakeUser {
  return {
    databaseId: 100_000 + n,
    login: `user${n}`,
    name: `User ${n}`,
    bio: null,
    company: null,
    websiteUrl: null,
    location: null,
    twitterUsername: null,
    followers: 3,
    publicRepos: 4,
    createdAt: CREATED,
    email: null,
    organizations: [],
    ...overrides,
  };
}

/** The date of the star of user `n`: one hour apart, from 2026-01-01. */
export function starredAt(n: number): string {
  return new Date(Date.UTC(2026, 0, 1) + n * 3_600_000).toISOString();
}

export interface FakeOwnRepo {
  fullName: string;
  databaseId: number;
  /** Users (by `n`) who star it; the date is `starredAt(n)` unless given. */
  stargazers: (number | { n: number; at: string })[];
  /** The public count GitHub shows; the number of stargazers by default. */
  stargazerCount?: number;
}

/** A world of `users` and `repos`: the stargazers of each repository, oldest first. */
export function fakeWorld(users: readonly FakeUser[], repos: readonly FakeOwnRepo[]): FakeWorld {
  const loginOf = new Map(users.map((user) => [user.databaseId - 100_000, user.login]));
  return {
    version: 1,
    now: '2026-11-18T00:00:00.000Z',
    repositories: repos.map((repo) => {
      const stars = repo.stargazers
        .map((entry) => (typeof entry === 'number' ? { n: entry, at: starredAt(entry) } : entry))
        .map(({ n, at }) => ({ login: loginOf.get(n) ?? `user${n}`, starredAt: at }))
        .sort((a, b) => a.starredAt.localeCompare(b.starredAt) || a.login.localeCompare(b.login));
      return {
        databaseId: repo.databaseId,
        nameWithOwner: repo.fullName,
        description: null,
        topics: [],
        stargazerCount: repo.stargazerCount ?? stars.length,
        createdAt: CREATED,
        primaryLanguage: null,
        stargazers: stars,
      };
    }),
    users: [...users],
    organizations: [],
    starredLists: [],
  };
}

/** Users 1 to `count`. */
export function fakeUsers(count: number, overrides: (n: number) => Partial<FakeUser> = () => ({})): FakeUser[] {
  return Array.from({ length: count }, (_, index) => fakeUser(index + 1, overrides(index + 1)));
}

/** The App of the fake GitHub: one installation of `acme` on « Only select repositories » granting `fullNames`. */
export function fakeApp(
  repos: readonly FakeOwnRepo[],
  change: Partial<NonNullable<FakeAppInput['installations']>[number]> = {},
): FakeAppInput {
  return {
    installations: [
      {
        id: INSTALLATION_ID,
        account: 'acme',
        repository_selection: 'selected',
        repositories: repos.map((repo) => repo.fullName),
        ...change,
      },
    ],
    // The public count, as `github.repo_lookup` reads it again after each pass (run by the live worker of the tests).
    repositories: repos.map((repo) => ({
      id: repo.databaseId,
      full_name: repo.fullName,
      stargazers_count: repo.stargazerCount ?? repo.stargazers.length,
    })),
  };
}

/** The scenario of the fake GitHub: the App and the world. */
export function stargazersScenario(
  users: readonly FakeUser[],
  repos: readonly FakeOwnRepo[],
  extra: Partial<ScenarioInput> = {},
): ScenarioInput {
  return { app: fakeApp(repos), world: fakeWorld(users, repos), ...extra };
}

/**
 * The rows the sync reads: the ready App (its key is the fake's), the
 * installation in the database with the granted repositories, and each
 * repository followed as "own" with its `github_id` and its public count.
 * Returns the repository ids, in order.
 */
export async function followOwnRepos(
  db: Executor,
  fake: FakeGithub,
  repos: readonly FakeOwnRepo[],
  installation: { repositorySelection?: 'all' | 'selected'; suspendedAt?: Date | null } = {},
): Promise<number[]> {
  const app = await makeReadyApp(db, fake);
  const ownerGithubId = app.ownerGithubId ?? 900_001;
  await makeInstallation(db, {
    installationId: INSTALLATION_ID,
    githubAppId: app.id,
    accountGithubId: ownerGithubId,
    accountLogin: 'acme',
    repositorySelection: installation.repositorySelection ?? 'selected',
    suspendedAt: installation.suspendedAt ?? null,
    repositories: repos.map((repo) => ({
      githubId: repo.databaseId,
      ownerId: ownerGithubId,
      fullName: repo.fullName,
      description: null,
      stargazerCount: repo.stargazerCount ?? repo.stargazers.length,
      isPrivate: false,
    })),
  });
  const ids: number[] = [];
  for (const repo of repos) {
    const row = await makeProject(db, {
      repoFullName: repo.fullName,
      repoGithubId: repo.databaseId,
      repoOwnerGithubId: ownerGithubId,
      stargazerCountApi: repo.stargazerCount ?? repo.stargazers.length,
    });
    ids.push(row.id);
  }
  return ids;
}
