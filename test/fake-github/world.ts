import type { FakeGithubWorld } from '@gitaudience/fixtures';
import { z } from 'zod';

/**
 * The world of the fictitious data as the state of the fake GitHub (fiche
 * 23, `gitaudience seed --to fake-github`): repositories (stargazers of the
 * "own" ones), users, organisations and starred lists. Validated when it is
 * loaded; the GraphQL queries of the sync (fiches 12 and 13) are answered
 * from it when they arrive (T23.19).
 */
const iso = z.iso.datetime();

export const fakeGithubWorldSchema = z.strictObject({
  version: z.literal(1),
  now: iso,
  repositories: z.array(
    z.strictObject({
      databaseId: z.number().int().positive(),
      nameWithOwner: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      description: z.string().nullable(),
      topics: z.array(z.string()),
      stargazerCount: z.number().int().min(0),
      createdAt: iso,
      primaryLanguage: z.string().nullable(),
      stargazers: z.array(z.strictObject({ login: z.string(), starredAt: iso })).optional(),
    }),
  ),
  users: z.array(
    z.strictObject({
      databaseId: z.number().int().positive(),
      login: z.string().regex(/^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/i),
      name: z.string().nullable(),
      bio: z.string().nullable(),
      company: z.string().nullable(),
      websiteUrl: z.string().nullable(),
      location: z.string().nullable(),
      twitterUsername: z.string().nullable(),
      followers: z.number().int().min(0),
      publicRepos: z.number().int().min(0),
      createdAt: iso,
      email: z.string().nullable(),
      organizations: z.array(z.string()).max(10),
    }),
  ),
  organizations: z.array(
    z.strictObject({ databaseId: z.number().int().positive(), login: z.string(), name: z.string() }),
  ),
  starredLists: z.array(
    z.strictObject({
      login: z.string(),
      hidden: z.boolean(),
      totalCount: z.number().int().min(0),
      edges: z.array(z.strictObject({ starredAt: iso, repo: z.number().int().positive() })),
    }),
  ),
}) satisfies z.ZodType<FakeGithubWorld>;

export type FakeWorld = z.infer<typeof fakeGithubWorldSchema>;

/** What the fake GitHub holds of a loaded world (`GET /__fake/world`). */
export interface FakeWorldSummary {
  repositories: number;
  users: number;
  organizations: number;
  /** Stargazers of each "own" repository, by name. */
  stargazers: Record<string, number>;
  /** Visible starred lists, and the stars they hold. */
  starredLists: number;
  hiddenLists: number;
  listedStars: number;
}

export function summarizeWorld(world: FakeWorld): FakeWorldSummary {
  const stargazers: Record<string, number> = {};
  for (const repo of world.repositories) {
    if (repo.stargazers !== undefined) stargazers[repo.nameWithOwner] = repo.stargazers.length;
  }
  const visible = world.starredLists.filter((list) => !list.hidden);
  return {
    repositories: world.repositories.length,
    users: world.users.length,
    organizations: world.organizations.length,
    stargazers,
    starredLists: visible.length,
    hiddenLists: world.starredLists.length - visible.length,
    listedStars: visible.reduce((sum, list) => sum + list.edges.length, 0),
  };
}

/** `GET /repos/{owner}/{repo}` of the REST API, from the world. */
export function restRepository(world: FakeWorld, fullName: string): Record<string, unknown> | undefined {
  const repo = world.repositories.find((candidate) => candidate.nameWithOwner.toLowerCase() === fullName.toLowerCase());
  if (repo === undefined) return undefined;
  const ownerLogin = repo.nameWithOwner.split('/')[0] ?? '';
  const org = world.organizations.find((o) => o.login.toLowerCase() === ownerLogin.toLowerCase());
  return {
    id: repo.databaseId,
    full_name: repo.nameWithOwner,
    owner: { id: org?.databaseId ?? 900_001, login: ownerLogin },
    private: false,
    description: repo.description,
    topics: repo.topics,
    stargazers_count: repo.stargazerCount,
    created_at: repo.createdAt,
    language: repo.primaryLanguage,
  };
}

/** `GET /user/{account_id}` of the REST API (a user by its durable id, #91 (1)), from the world. */
export function restUserById(world: FakeWorld, id: number): Record<string, unknown> | undefined {
  const user = world.users.find((candidate) => candidate.databaseId === id);
  return user === undefined ? undefined : restUser(world, user.login);
}

/**
 * `GET /users/{login}/orgs` of the REST API (public memberships, #101), from
 * the world: the organisations of the user, first page of `perPage`, in the
 * order of the world; undefined when the world does not know the user.
 */
export function restUserOrgs(world: FakeWorld, login: string, perPage: number): Record<string, unknown>[] | undefined {
  const user = world.users.find((candidate) => candidate.login.toLowerCase() === login.toLowerCase());
  if (user === undefined) return undefined;
  const ids = new Map(world.organizations.map((org) => [org.login.toLowerCase(), org.databaseId]));
  return user.organizations.slice(0, perPage).map((org) => ({ login: org, id: ids.get(org.toLowerCase()) ?? 0 }));
}

/**
 * `GET /user/{account_id}/starred` or `GET /users/{login}/starred` of the REST API (#114),
 * from the world: newest first, `perPage` per page, with `starred_at` and `repo` metadata.
 * Returns `undefined` when the user does not exist or their list is `hidden` (404).
 */
export function restStarredPage(
  world: FakeWorld,
  target: { githubId: number } | { login: string },
  page: number,
  perPage: number,
): { items: Record<string, unknown>[]; hasNext: boolean; lastPage: number } | undefined {
  const user =
    'githubId' in target
      ? world.users.find((candidate) => candidate.databaseId === target.githubId)
      : world.users.find((candidate) => candidate.login.toLowerCase() === target.login.toLowerCase());
  if (user === undefined) return undefined;
  const list = world.starredLists.find((candidate) => candidate.login.toLowerCase() === user.login.toLowerCase());
  if (list === undefined || list.hidden) return undefined;
  const repositories = new Map(world.repositories.map((repo) => [repo.databaseId, repo]));
  const start = (page - 1) * perPage;
  const items = list.edges.slice(start, start + perPage).flatMap((edge) => {
    const repo = repositories.get(edge.repo);
    if (repo === undefined) return [];
    return [
      {
        starred_at: edge.starredAt,
        repo: {
          id: repo.databaseId,
          full_name: repo.nameWithOwner,
          description: repo.description,
          stargazers_count: repo.stargazerCount,
          topics: repo.topics,
        },
      },
    ];
  });
  const total = Math.max(list.edges.length, list.totalCount);
  const lastPage = Math.max(1, Math.ceil(total / perPage));
  return { items, hasNext: page * perPage < total, lastPage };
}

/** `GET /users/{login}` of the REST API, from the world. */
export function restUser(world: FakeWorld, login: string): Record<string, unknown> | undefined {
  const user = world.users.find((candidate) => candidate.login.toLowerCase() === login.toLowerCase());
  if (user === undefined) return undefined;
  return {
    id: user.databaseId,
    login: user.login,
    type: 'User',
    name: user.name,
    bio: user.bio,
    company: user.company,
    blog: user.websiteUrl ?? '',
    location: user.location,
    twitter_username: user.twitterUsername,
    followers: user.followers,
    public_repos: user.publicRepos,
    created_at: user.createdAt,
    email: user.email,
  };
}

/**
 * The GitHub App part of a scenario that only gives a world (`make
 * seed-github`): the account of the "own" repositories owns the App, and
 * GitHub knows these repositories, so that the installation page of the
 * fake (manifest flow of `make dev`) grants them.
 */
export function appOfWorld(world: FakeWorld):
  | {
      owner: string;
      repositories: {
        id: number;
        full_name: string;
        description: string | null;
        stargazers_count: number;
        topics: string[];
      }[];
    }
  | undefined {
  const own = world.repositories.filter((repo) => repo.stargazers !== undefined);
  const owner = own[0]?.nameWithOwner.split('/')[0];
  if (owner === undefined) return undefined;
  return {
    owner,
    repositories: own.map((repo) => ({
      id: repo.databaseId,
      full_name: repo.nameWithOwner,
      description: repo.description,
      stargazers_count: repo.stargazerCount,
      topics: repo.topics,
    })),
  };
}

/** A page of a connection read from the world: its data, whether a page follows, and optional next cursor. */
export interface WorldPage {
  data: Record<string, unknown>;
  hasNextPage: boolean;
  /** Optional cursor for the next page (item-offset cursor when `first` may vary mid-list, #113). */
  nextCursor?: string;
}

/**
 * `StarredRepositories` (fiche 13): slice starting at `offset` (or `index * first`
 * when no item-offset cursor was passed) of the starred list of a user, newest
 * first, `first` per page, each repository with its metadata as GitHub's GraphQL
 * API gives them. Null when the world does not know the user (GraphQL NOT_FOUND:
 * an account gone); `undefined` when the user has no list in the world (nothing
 * recorded); a hidden list has no connection. A capped list says its `totalCount`
 * (above the edges the world holds) and has a next page up to it, as GitHub would.
 */
export function worldStarredPage(
  world: FakeWorld,
  variables: Record<string, unknown> | undefined,
  index: number,
  offset?: number,
): WorldPage | null | undefined {
  const login = String(variables?.login ?? '').toLowerCase();
  const first = typeof variables?.first === 'number' ? variables.first : 100;
  const topics = typeof variables?.topics === 'number' ? variables.topics : 20;
  const start = offset ?? index * first;
  const user = world.users.find((candidate) => candidate.login.toLowerCase() === login);
  if (user === undefined) return null;
  const list = world.starredLists.find((candidate) => candidate.login.toLowerCase() === login);
  if (list === undefined) return undefined;
  const account = { login: user.login, databaseId: user.databaseId };
  if (list.hidden) return { data: { user: { ...account, starredRepositories: null } }, hasNextPage: false };
  const repositories = new Map(world.repositories.map((repo) => [repo.databaseId, repo]));
  const edges = list.edges.slice(start, start + first).flatMap((edge) => {
    const repo = repositories.get(edge.repo);
    if (repo === undefined) return [];
    return [
      {
        starredAt: edge.starredAt,
        node: {
          databaseId: repo.databaseId,
          nameWithOwner: repo.nameWithOwner,
          description: repo.description,
          stargazerCount: repo.stargazerCount,
          repositoryTopics: { nodes: repo.topics.slice(0, topics).map((name) => ({ topic: { name } })) },
        },
      },
    ];
  });
  return {
    data: { user: { ...account, starredRepositories: { totalCount: list.totalCount, edges } } },
    hasNextPage: start + first < Math.max(list.edges.length, list.totalCount),
    nextCursor: `offset:${start + first}:${index + 1}`,
  };
}

/**
 * `Stargazers` (fiche 12): page `index` (0-based) of the stargazers of an
 * "own" repository, oldest first, `first` per page, with the profile and
 * the public organisations of each one, as GitHub's GraphQL API gives them
 * (an absent email is `""`); null when the world does not know the
 * repository (GraphQL NOT_FOUND).
 */
export function worldStargazersPage(
  world: FakeWorld,
  variables: Record<string, unknown> | undefined,
  index: number,
): WorldPage | null {
  const owner = String(variables?.owner ?? '');
  const name = String(variables?.name ?? '');
  const first = typeof variables?.first === 'number' ? variables.first : 100;
  const repo = world.repositories.find(
    (candidate) => candidate.nameWithOwner.toLowerCase() === `${owner}/${name}`.toLowerCase(),
  );
  if (repo === undefined) return null;
  const all = repo.stargazers ?? [];
  const users = new Map(world.users.map((user) => [user.login.toLowerCase(), user]));
  const edges = all.slice(index * first, (index + 1) * first).flatMap((star) => {
    const user = users.get(star.login.toLowerCase());
    if (user === undefined) return [];
    return [
      {
        starredAt: star.starredAt,
        node: {
          databaseId: user.databaseId,
          login: user.login,
          name: user.name,
          bio: user.bio,
          company: user.company,
          websiteUrl: user.websiteUrl,
          location: user.location,
          twitterUsername: user.twitterUsername,
          email: user.email ?? '',
          createdAt: user.createdAt,
          followers: { totalCount: user.followers },
          repositories: { totalCount: user.publicRepos },
          organizations: { nodes: user.organizations.slice(0, 10).map((login) => ({ login })) },
        },
      },
    ];
  });
  const ownerLogin = repo.nameWithOwner.split('/')[0] ?? owner;
  const org = world.organizations.find((o) => o.login.toLowerCase() === ownerLogin.toLowerCase());
  return {
    data: {
      repository: {
        databaseId: repo.databaseId,
        isPrivate: false,
        nameWithOwner: repo.nameWithOwner,
        owner: { login: ownerLogin, databaseId: org?.databaseId ?? 900_001 },
        stargazerCount: repo.stargazerCount,
        stargazers: { totalCount: all.length, edges },
      },
    },
    hasNextPage: (index + 1) * first < all.length,
  };
}
