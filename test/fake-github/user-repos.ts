import { z } from 'zod';
import type { FakeWorld } from './world.js';

/**
 * The GraphQL query `UserRepos` of `people.repos` (#148, model §3) on the
 * fake GitHub: the repositories a user owns, held per login by the scenario
 * (`userRepos`) or, for a user of the world, none. The arguments of the
 * query are read as GitHub would: each aliased `repositories(...)` applies
 * `isFork: false`, `privacy: PUBLIC`, its `orderBy` and `first`; the aliased
 * `repository(name: $login)` finds the repository named like the login
 * whatever the case, without any filter (as GitHub). A scenario may give the
 * raw nodes of a connection (`nodes`), served as they are, to exercise what
 * the server does with a node GitHub should not have answered.
 */
export const fakeUserReposSchema = z.object({
  databaseId: z.number().int().positive(),
  /** The repositories GitHub holds for the user: GraphQL nodes (`name`, `stargazerCount`, `pushedAt`, `isFork`…). */
  repos: z.array(z.record(z.string(), z.unknown())).default([]),
  /** Raw nodes per alias (`starred`, `recent`), served unfiltered and unsorted; `null` for `nodes: null`. */
  nodes: z.record(z.string(), z.array(z.unknown()).nullable()).optional(),
});
export type FakeUserRepos = z.output<typeof fakeUserReposSchema>;

type Node = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number => (typeof value === 'number' ? value : 0);

function order(field: string, direction: string): (a: Node, b: Node) => number {
  const sign = direction === 'ASC' ? 1 : -1;
  const byName = (a: Node, b: Node) => text(a.name).localeCompare(text(b.name));
  if (field === 'STARGAZERS')
    return (a, b) => sign * (count(a.stargazerCount) - count(b.stargazerCount)) || byName(a, b);
  if (field === 'PUSHED_AT') {
    return (a, b) => {
      const left = text(a.pushedAt);
      const right = text(b.pushedAt);
      if (left === right) return byName(a, b);
      if (left === '') return 1;
      if (right === '') return -1;
      return sign * (left < right ? -1 : 1);
    };
  }
  return byName;
}

/** The user of the query, `null` when GitHub does not know the login (undefined: no source for this login). */
export function userReposData(
  query: string,
  variables: Record<string, unknown> | undefined,
  recorded: Record<string, FakeUserRepos> | undefined,
  world: FakeWorld | undefined,
): Node | null | undefined {
  const login = text(variables?.login);
  const key = login.toLowerCase();
  const held =
    recorded?.[key] ??
    (() => {
      const user = world?.users.find((candidate) => candidate.login.toLowerCase() === key);
      return user === undefined ? undefined : { databaseId: user.databaseId, repos: [] };
    })();
  if (held === undefined) return recorded === undefined && world === undefined ? undefined : null;
  const user: Node = { databaseId: held.databaseId };
  for (const match of query.matchAll(/(\w+)\s*:\s*repositories\s*\(([^)]*)\)/g)) {
    const [, alias = '', args = ''] = match;
    const raw = 'nodes' in held ? held.nodes?.[alias] : undefined;
    if (raw !== undefined) {
      user[alias] = { nodes: raw };
      continue;
    }
    const first = Number(args.match(/first:\s*(\d+)/)?.[1] ?? '100');
    const field = args.match(/field:\s*(\w+)/)?.[1] ?? 'CREATED_AT';
    const direction = args.match(/direction:\s*(\w+)/)?.[1] ?? 'ASC';
    const nodes = held.repos
      .filter((repo) => !/isFork:\s*false/.test(args) || repo.isFork !== true)
      .filter((repo) => !/privacy:\s*PUBLIC/.test(args) || repo.isPrivate !== true)
      .sort(order(field, direction))
      .slice(0, first);
    user[alias] = { nodes };
  }
  const named = query.match(/(\w+)\s*:\s*repository\s*\(\s*name:\s*\$login/)?.[1];
  if (named !== undefined) {
    user[named] = held.repos.find((repo) => text(repo.name).toLowerCase() === key) ?? null;
  }
  return user;
}
