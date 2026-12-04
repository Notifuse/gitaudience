import { worldPeople } from '../world/build.js';
import type { CatalogRepo, PublicDay, World, WorldProfile, WorldRepo } from '../world/types.js';

/**
 * The GitHub view of the world (fiche 23): what GitHub shows at `now`, as
 * the state of the fake GitHub (`test/fake-github`, `--to fake-github`).
 * Current profiles (after their change), active stars only, no account that
 * disappeared, hidden lists without content. The real chain (sync of the
 * stargazers, starred lists, fake agent) then reads the same world.
 */
export interface FakeGithubRepository {
  databaseId: number;
  nameWithOwner: string;
  description: string | null;
  topics: string[];
  stargazerCount: number;
  createdAt: string;
  primaryLanguage: string | null;
  /** Stargazers of an "own" repository, oldest first; absent for the other repositories. */
  stargazers?: { login: string; starredAt: string }[];
}

export interface FakeGithubUser {
  databaseId: number;
  login: string;
  name: string | null;
  bio: string | null;
  company: string | null;
  websiteUrl: string | null;
  location: string | null;
  twitterUsername: string | null;
  followers: number;
  publicRepos: number;
  createdAt: string;
  email: string | null;
  /** Logins of the public organisations. */
  organizations: string[];
}

export interface FakeGithubOrganization {
  databaseId: number;
  login: string;
  name: string;
}

export interface FakeGithubStarredList {
  login: string;
  /** The list is hidden by its owner: GitHub returns no connection. */
  hidden: boolean;
  totalCount: number;
  /** Newest first, as far as the cap read by the instance. */
  edges: { starredAt: string; repo: number }[];
}

export interface FakeGithubWorld {
  version: 1;
  /** The `now` of the world. */
  now: string;
  repositories: FakeGithubRepository[];
  users: FakeGithubUser[];
  organizations: FakeGithubOrganization[];
  starredLists: FakeGithubStarredList[];
}

/** The scenario file of the fake GitHub written by `--to fake-github`. */
export interface FakeGithubScenarioFile {
  world: FakeGithubWorld;
}

function iso(date: Date | PublicDay): string {
  return typeof date === 'string' ? `${date}T00:00:00.000Z` : date.toISOString();
}

function user(githubId: number, login: string, profile: WorldProfile): FakeGithubUser {
  return {
    databaseId: githubId,
    login,
    name: profile.name,
    bio: profile.bio,
    company: profile.company,
    websiteUrl: profile.blog,
    location: profile.location,
    twitterUsername: profile.twitter,
    followers: profile.followers,
    publicRepos: profile.publicRepos,
    createdAt: profile.githubCreatedAt.toISOString(),
    email: profile.email,
    organizations: profile.orgs,
  };
}

function fromRepo(repo: WorldRepo): FakeGithubRepository {
  return {
    databaseId: repo.githubId,
    nameWithOwner: repo.fullName,
    description: repo.description,
    topics: repo.topics,
    stargazerCount: repo.stargazerCountApi ?? 0,
    createdAt: iso(repo.createdAt),
    primaryLanguage: repo.language,
  };
}

function fromCatalog(repo: CatalogRepo): FakeGithubRepository {
  return {
    databaseId: repo.githubId,
    nameWithOwner: repo.fullName,
    description: repo.description,
    topics: repo.topics,
    stargazerCount: repo.stargazerCount,
    createdAt: iso(repo.createdAt),
    primaryLanguage: null,
  };
}

export function githubView(world: World): FakeGithubWorld {
  const stargazers = new Map<string, { login: string; starredAt: Date }[]>();
  const users: FakeGithubUser[] = [];
  const starredLists: FakeGithubStarredList[] = [];
  const listed = new Set<number>();
  for (const person of worldPeople(world)) {
    if (person.goneAt !== null) continue;
    users.push(user(person.githubId, person.login, person.profileChange?.after ?? person.profile));
    for (const star of person.ownStars) {
      if (star.removedAt !== null) continue;
      const list = stargazers.get(star.repo) ?? [];
      list.push({ login: person.login, starredAt: star.starredAt });
      stargazers.set(star.repo, list);
    }
    const list = person.starredList;
    const hidden = list.state === 'hidden';
    for (const star of list.stars) listed.add(star.repoGithubId);
    starredLists.push({
      login: person.login,
      hidden,
      totalCount: list.totalCount,
      edges: list.stars.map((star) => ({ starredAt: star.starredAt.toISOString(), repo: star.repoGithubId })),
    });
  }

  const repositories: FakeGithubRepository[] = [];
  const known = new Set<number>();
  for (const repo of world.repos) {
    const view = fromRepo(repo);
    if (repo.mode === 'own') {
      const sorted = (stargazers.get(repo.key) ?? []).sort(
        (a, b) => a.starredAt.getTime() - b.starredAt.getTime() || byCodeUnit(a.login, b.login),
      );
      view.stargazers = sorted.map((entry) => ({ login: entry.login, starredAt: entry.starredAt.toISOString() }));
      // A fictitious repository has as many public stars as active stars; the demo repository keeps its public total.
      if (!repo.real) view.stargazerCount = sorted.length;
    } else {
      view.stargazerCount = world.catalog.byGithubId(repo.githubId)?.stargazerCount ?? 0;
    }
    repositories.push(view);
    known.add(repo.githubId);
  }
  for (const githubId of [...listed].sort((a, b) => a - b)) {
    if (known.has(githubId)) continue;
    const repo = world.catalog.byGithubId(githubId);
    if (repo === undefined) throw new Error(`a starred list holds ${githubId}, absent from the catalog`);
    repositories.push(fromCatalog(repo));
  }

  return {
    version: 1,
    now: world.meta.now.toISOString(),
    repositories,
    users,
    organizations: world.orgs.map((org) => ({ databaseId: org.githubId, login: org.login, name: org.name })),
    starredLists,
  };
}

/** Order by UTF-16 code units: the same on every machine, whatever its locale (fiche 23). */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
