import type { FakeWorld } from '../fake-github/world.js';
import { type FakeOwnRepo, type FakeUser, fakeApp, fakeWorld } from './stargazers.js';

/**
 * The starred lists of fiche 13 in the fake GitHub: repositories of a small
 * catalog and the list of each user, newest first, added to the world of
 * the stargazers (test/support/stargazers.ts).
 */

const CREATED = '2018-01-01T00:00:00.000Z';

/** Repository `n` of the catalog: `org<n>/repo<n>`, GitHub id 800 000 + n, `100 × n` stars. */
export function catalogRepo(n: number, overrides: Partial<FakeWorld['repositories'][number]> = {}) {
  return {
    databaseId: 800_000 + n,
    nameWithOwner: `org${n}/repo${n}`,
    description: `Repository ${n}`,
    topics: [`topic-${n % 7}`],
    stargazerCount: 100 * n,
    createdAt: CREATED,
    primaryLanguage: null,
    ...overrides,
  };
}

/** The date of a star in a list: `minutes` minutes after 2025-01-01 (the larger, the more recent). */
export function listedAt(minutes: number): string {
  return new Date(Date.UTC(2025, 0, 1) + minutes * 60_000).toISOString();
}

export interface ListEdge {
  /** The catalog repository `n`, or a GitHub id given as `{ id }`. */
  repo: number | { id: number };
  /** Minutes after 2025-01-01. */
  at: number;
}

export interface FakeList {
  login: string;
  edges: ListEdge[];
  hidden?: boolean;
  /** The `totalCount` GitHub says: the number of edges by default; above it for a capped list. */
  totalCount?: number;
}

const githubIdOf = (repo: ListEdge['repo']) => (typeof repo === 'number' ? 800_000 + repo : repo.id);

/** A list of the world: its edges newest first, as GitHub orders them. */
export function worldList(list: FakeList): FakeWorld['starredLists'][number] {
  const edges = [...list.edges]
    .sort((a, b) => b.at - a.at || githubIdOf(a.repo) - githubIdOf(b.repo))
    .map((edge) => ({ starredAt: listedAt(edge.at), repo: githubIdOf(edge.repo) }));
  return {
    login: list.login,
    hidden: list.hidden ?? false,
    totalCount: list.totalCount ?? (list.hidden === true ? 0 : edges.length),
    edges: list.hidden === true ? [] : edges,
  };
}

/** The world of the stargazers with a catalog of `catalogSize` repositories and the starred lists. */
export function starredWorld(
  users: readonly FakeUser[],
  repos: readonly FakeOwnRepo[],
  lists: readonly FakeList[],
  catalogSize: number,
  extraRepos: FakeWorld['repositories'] = [],
): FakeWorld {
  const world = fakeWorld(users, repos);
  const catalog = Array.from({ length: catalogSize }, (_, index) => catalogRepo(index + 1));
  return {
    ...world,
    repositories: [...world.repositories, ...catalog, ...extraRepos],
    starredLists: lists.map(worldList),
  };
}

/** The scenario of the fake GitHub: the App, the world and its lists. */
export function starredScenario(
  users: readonly FakeUser[],
  repos: readonly FakeOwnRepo[],
  lists: readonly FakeList[],
  catalogSize: number,
  extra: { extraRepos?: FakeWorld['repositories'] } = {},
) {
  return { app: fakeApp(repos), world: starredWorld(users, repos, lists, catalogSize, extra.extraRepos ?? []) };
}

/** `count` edges on catalog repositories `from`…, the first one the most recent (at `newest` minutes). */
export function edges(count: number, options: { from?: number; newest?: number } = {}): ListEdge[] {
  const from = options.from ?? 1;
  const newest = options.newest ?? 100_000;
  return Array.from({ length: count }, (_, index) => ({ repo: from + index, at: newest - index }));
}
