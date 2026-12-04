import { z } from 'zod';
import { websiteOf } from './mcp.js';
import { ONE_LINE_PATTERN } from './norm.js';
import { syncRules } from './sync.js';

/**
 * The public repositories a person owns (model §2.2, §3, #144, #148): read by
 * the job `people.repos` (GraphQL query `UserRepos`), cleaned and bounded at
 * the write, stored in `people.repos` and given by `get_person` as data,
 * never instructions. Pure: the worker, the tests and the fake GitHub share it.
 */

/** A name of repository as GitHub writes it (the rule of `parseRepoFullName`): neither `.` nor `..`. */
const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** The longest description kept, in code points (then cut, followed by `…`). */
export const REPO_DESCRIPTION_MAX = 300;
/** The longest homepage kept (beyond: null). */
export const REPO_HOMEPAGE_MAX = 300;
/** The longest language kept (beyond: null). */
export const REPO_LANGUAGE_MAX = 40;

/** The bidirectional controls (U+202A–U+202E, U+2066–U+2069, U+200E, U+200F, U+061C): removed. */
const BIDI = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/gu;
/** The C0 and C1 controls, U+2028 and U+2029: replaced by a space (a text kept on one line). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what this pattern removes.
const CONTROLS = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/gu;
/** One line, without control nor bidirectional character: the rule shared with the queries of the dossier (#145). */
const ONE_LINE = ONE_LINE_PATTERN;

function isRepoName(name: string): boolean {
  return REPO_NAME.test(name) && name !== '.' && name !== '..';
}

/**
 * A text on one line (model §3, #144): no lone surrogate (`toWellFormed`),
 * NFC, the bidirectional controls removed, the other controls and the line
 * separators replaced by a space, the spaces reduced, the edges removed;
 * null when nothing is left. The result is always a text PostgreSQL takes.
 */
function oneLine(text: string): string | null {
  const cleaned = text
    .toWellFormed()
    .normalize('NFC')
    .replace(BIDI, '')
    .replace(CONTROLS, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned === '' ? null : cleaned;
}

/** At most `max` code points (never a surrogate cut in half): beyond, the first `max - 1` followed by `…`. */
function cutCodePoints(text: string, max: number): string {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join('')}…`;
}

/**
 * The homepage of a repository (#144): null with a control or a
 * bidirectional character; otherwise the rule of the declared site
 * (`websiteOf`: `https://` added without a scheme, `http(s)` only, without
 * credentials, null when the filter of the emails would change it), then
 * null beyond 300 characters.
 */
function homepageOf(value: string | null): string | null {
  if (value === null || !ONE_LINE.test(value) || !value.isWellFormed()) return null;
  const url = websiteOf(value);
  return url !== null && url.length <= REPO_HOMEPAGE_MAX ? url : null;
}

const oneLineText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max * 2)
    .regex(ONE_LINE)
    .refine((text) => text.isWellFormed() && Array.from(text).length <= max && text.trim() === text);

/** One repository kept in `people.repos` (model §2.2, #144): read back by this schema (JSON in the base). */
export const githubRepoSummarySchema = z.strictObject({
  name: z.string().refine(isRepoName),
  description: oneLineText(REPO_DESCRIPTION_MAX).nullable(),
  homepage: z.string().max(REPO_HOMEPAGE_MAX).regex(ONE_LINE).nullable(),
  language: oneLineText(REPO_LANGUAGE_MAX).nullable(),
  stars: z.number().int().min(0),
  pushed_at: z.iso.datetime(),
  archived: z.boolean(),
});
export type GithubRepoSummary = z.infer<typeof githubRepoSummarySchema>;

/** `people.repos`: 0 to 20 repositories. */
export const githubRepoSummariesSchema = z.array(githubRepoSummarySchema).max(syncRules.reposPerProfile);

const nullableText = z.string().nullable().optional();
const date = z.string().nullable().optional();

/** What `githubRepoSummaryOf` reads of a repository, in the shape of the REST API of GitHub (the other keys are ignored). */
const rawRepoSchema = z.object({
  name: z.string(),
  fork: z.boolean(),
  description: nullableText,
  homepage: nullableText,
  language: nullableText,
  stargazers_count: z.number().int().min(0),
  pushed_at: date,
  updated_at: date,
  created_at: date,
  archived: z.boolean(),
  owner: z.object({ id: z.number().int() }),
});

function isoOf(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** A repository read and cleaned, with what the selection needs besides the summary. */
interface ReadRepo {
  summary: GithubRepoSummary;
  fork: boolean;
  ownerId: number;
}

function readRepo(raw: unknown): ReadRepo | null {
  const parsed = rawRepoSchema.safeParse(raw);
  if (!parsed.success || !isRepoName(parsed.data.name)) return null;
  const repo = parsed.data;
  const pushedAt = isoOf(repo.pushed_at) ?? isoOf(repo.updated_at) ?? isoOf(repo.created_at);
  if (pushedAt === null) return null;
  const description = oneLine(repo.description ?? '');
  const language = oneLine(repo.language ?? '');
  return {
    summary: {
      name: repo.name,
      description: description === null ? null : cutCodePoints(description, REPO_DESCRIPTION_MAX),
      homepage: homepageOf(repo.homepage ?? null),
      language: language !== null && Array.from(language).length <= REPO_LANGUAGE_MAX ? language : null,
      stars: repo.stargazers_count,
      pushed_at: pushedAt,
      archived: repo.archived,
    },
    fork: repo.fork,
    ownerId: repo.owner.id,
  };
}

/**
 * One repository (the shape of `userReposOfGraphql`), cleaned and bounded (model
 * §3, #144), or null when it is atypical (a key missing or of another type,
 * a name out of the GitHub rule, no date): `pushed_at`, else `updated_at`,
 * else `created_at`.
 */
export function githubRepoSummaryOf(raw: unknown): GithubRepoSummary | null {
  return readRepo(raw)?.summary ?? null;
}

const byStars = (a: GithubRepoSummary, b: GithubRepoSummary): number => b.stars - a.stars || byPushed(a, b);
const byPushed = (a: GithubRepoSummary, b: GithubRepoSummary): number =>
  (a.pushed_at < b.pushed_at ? 1 : a.pushed_at > b.pushed_at ? -1 : 0) ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * The repositories kept for a person (model §3, #144, #148), from those read
 * (`userReposOfGraphql`): forks and atypical repositories left out; the 10
 * most starred, then the most recently pushed of the others, 20 at most; the
 * repository named like the login (whatever the case) always kept when it is
 * read; sorted by stars, then
 * `pushed_at`, then `name`. Null when a repository belongs to another
 * account (`owner.id`, a login taken again by someone else before the sync
 * reads the new one): nothing is written for the person.
 */
export function selectOwnRepos(
  raw: readonly unknown[],
  person: { login: string; githubId: number },
): GithubRepoSummary[] | null {
  const read = raw.map(readRepo).filter((repo): repo is ReadRepo => repo !== null);
  if (read.some((repo) => repo.ownerId !== person.githubId)) return null;
  const own = read.filter((repo) => !repo.fork).map((repo) => repo.summary);
  const starred = [...own].sort(byStars).slice(0, syncRules.reposMostStarred);
  const recent = own.filter((repo) => !starred.includes(repo)).sort(byPushed);
  let picked = [...starred, ...recent].slice(0, syncRules.reposPerProfile);
  const login = person.login.toLowerCase();
  const profile = own.find((repo) => repo.name.toLowerCase() === login);
  if (profile !== undefined && !picked.includes(profile)) {
    picked = [...picked.slice(0, syncRules.reposPerProfile - 1), profile];
  }
  return picked.sort(byStars);
}

/** A node of the GraphQL query `UserRepos` (#148), as GitHub may write it: every key checked by `restRepoOfNode`. */
const graphqlRepoNodeSchema = z.object({
  name: z.string(),
  description: nullableText,
  homepageUrl: nullableText,
  primaryLanguage: z.object({ name: z.string() }).nullable().optional(),
  stargazerCount: z.number().int().min(0),
  pushedAt: date,
  updatedAt: date,
  createdAt: date,
  isArchived: z.boolean(),
  isFork: z.boolean(),
  isPrivate: z.boolean(),
});

/** The user of the query `UserRepos` (#148): its id, its two lists of repositories and the one named like the login. */
export interface UserReposLists {
  databaseId: number;
  starred: { nodes?: readonly unknown[] | null } | null;
  recent: { nodes?: readonly unknown[] | null } | null;
  named: unknown;
}

/**
 * One node of `UserRepos` in the shape `githubRepoSummaryOf` reads (#148),
 * its owner the user; null when it is not public and not a fork for
 * certain (fail-closed: `isPrivate` and `isFork` both `false`), or atypical.
 */
function restRepoOfNode(node: unknown, ownerId: number): Record<string, unknown> | null {
  const parsed = graphqlRepoNodeSchema.safeParse(node);
  if (!parsed.success || parsed.data.isPrivate !== false || parsed.data.isFork !== false) return null;
  const repo = parsed.data;
  return {
    name: repo.name,
    fork: false,
    description: repo.description ?? null,
    homepage: repo.homepageUrl ?? null,
    language: repo.primaryLanguage?.name ?? null,
    stargazers_count: repo.stargazerCount,
    pushed_at: repo.pushedAt ?? null,
    updated_at: repo.updatedAt ?? null,
    created_at: repo.createdAt ?? null,
    archived: repo.isArchived,
    owner: { id: ownerId },
  };
}

/**
 * The repositories of the answer of `UserRepos` (model §3, #148), read by
 * `selectOwnRepos`: the most starred, the most recently pushed and the one
 * named like the login, in this order; `nodes` null and null elements
 * ignored; a node private or fork, or without these booleans, left out
 * (fail-closed, the one named like the login included); deduplicated by
 * name whatever the case, the first one kept.
 */
export function userReposOfGraphql(user: UserReposLists): Record<string, unknown>[] {
  const nodes = [...(user.starred?.nodes ?? []), ...(user.recent?.nodes ?? []), user.named];
  const seen = new Set<string>();
  const repos: Record<string, unknown>[] = [];
  for (const node of nodes) {
    if (node === null || node === undefined) continue;
    const repo = restRepoOfNode(node, user.databaseId);
    if (repo === null) continue;
    const key = String(repo.name).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push(repo);
  }
  return repos;
}
