import { z } from 'zod';
import { fakeAppSchema } from './app.js';
import { fakeUserReposSchema } from './user-repos.js';
import { fakeGithubWorldSchema } from './world.js';

/**
 * A scenario of the fake GitHub (AGENTS.md §7): recorded GraphQL pages per
 * operation, REST responses per route, and faults (failure at page k, 404,
 * hidden list, low rate limit, 502). The same JSON drives integration tests,
 * e2e and `make dev` (PUT /__fake/scenario). `world` is the state written by
 * `gitaudience seed --to fake-github` (fiche 23, `make seed-github`).
 */
const json = z.json();

export const recordedPagesSchema = z.object({
  /** One recorded `data` object per page, in order; page k is served for cursor `page:k-1`. */
  pages: z.array(z.record(z.string(), json)).min(1),
  /** Dot path of the connection whose pageInfo is rewritten, e.g. `repository.stargazers`. */
  connection: z.string().min(1),
});

export const faultSchema = z.discriminatedUnion('kind', [
  // Page k (1-based) answers with an HTTP error `times` times, then normally.
  z.object({
    kind: z.literal('fail_page'),
    operation: z.string(),
    page: z.number().int().min(1),
    status: z.number().int().min(400).max(599).default(502),
    times: z.number().int().min(1).default(1),
    // Only the requests for this login (a starred list of one person, #92); all when absent.
    login: z.string().optional(),
  }),
  // The object of the operation does not exist (GraphQL NOT_FOUND, REST 404); for one login when given.
  z.object({ kind: z.literal('not_found'), operation: z.string(), login: z.string().optional() }),
  // The user is null, with no `errors` (`error_type` null) or with one `errors` entry of this type (#92).
  z.object({
    kind: z.literal('null_user'),
    operation: z.string(),
    login: z.string().optional(),
    error_type: z.string().nullable().default(null),
  }),
  // The list exists but is not visible (hidden starred list): the connection is null.
  z.object({ kind: z.literal('hidden'), operation: z.string() }),
  // A secondary limit (#90 (7)): page k answers 403 or 429 with these headers, `times` times.
  z.object({
    kind: z.literal('secondary_limit'),
    operation: z.string(),
    page: z.number().int().min(1),
    status: z.union([z.literal(403), z.literal(429)]).default(403),
    headers: z.record(z.string(), z.string()).default({}),
    times: z.number().int().min(1).default(1),
  }),
  // The connection of every page says this totalCount (a list shorter or longer than its total).
  z.object({ kind: z.literal('total_count'), operation: z.string(), value: z.number().int().min(0) }),
  // Page k carries its data and an `errors` array (#90 (1): a failure of reading).
  z.object({ kind: z.literal('errors_with_data'), operation: z.string(), page: z.number().int().min(1) }),
  // Page k answers with a raw string body (empty, HTML, malformed JSON, or raw JSON text) `times` times (#113).
  z.object({
    kind: z.literal('raw_page'),
    operation: z.string(),
    page: z.number().int().min(1),
    status: z.number().int().min(100).max(599).default(200),
    body: z.string(),
    contentType: z.string().optional(),
    times: z.number().int().min(1).default(1),
    login: z.string().optional(),
  }),
  // An error of this type at this path of the answer (#148), the field there set to null unless `nullify` is false;
  // for one login when given (e.g. NOT_FOUND at ['user', 'named'], FORBIDDEN at ['user']).
  z.object({
    kind: z.literal('graphql_error'),
    operation: z.string(),
    login: z.string().optional(),
    type: z.string(),
    path: z.array(z.union([z.string(), z.number().int().min(0)])).default([]),
    nullify: z.boolean().default(true),
  }),
  // Page k replaces `edges[edgeIndex]` with null and adds a per-edge FORBIDDEN GraphQL error (#113).
  z.object({
    kind: z.literal('forbidden_edge'),
    operation: z.string(),
    page: z.number().int().min(1),
    edgeIndex: z.number().int().min(0),
    login: z.string().optional(),
  }),
]);

export const rateLimitSchema = z.object({
  limit: z.number().int().min(1).default(5000),
  remaining: z.number().int().min(0),
  resetAt: z.iso.datetime(),
  /** Points consumed by each GraphQL query. */
  cost: z.number().int().min(0).default(1),
});

export const restRouteSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().startsWith('/'),
  /** Optional query-parameter match (all listed params must match the request). */
  query: z.record(z.string(), z.string()).optional(),
  status: z.number().int().min(100).max(599).default(200),
  body: json.optional(),
  /** Raw string body (e.g. empty body, HTML, malformed JSON) when `raw: true`. */
  rawBody: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** If set, this route matches only `times` times (useful for transient failures or 401 token retry). */
  times: z.number().int().min(1).optional(),
});

export const restRateLimitSchema = z.object({
  limit: z.number().int().min(1).default(5000),
  remaining: z.number().int().min(0),
  resetAt: z.iso.datetime().default('2099-01-01T00:00:00Z'),
});

export const graphqlRepoOverrideSchema = z.object({
  databaseId: z.number().int().positive().optional(),
  isPrivate: z.boolean().optional(),
  nameWithOwner: z.string().optional(),
  ownerLogin: z.string().optional(),
  ownerId: z.number().int().positive().optional(),
});

export const scenarioSchema = z.object({
  graphql: z.record(z.string(), recordedPagesSchema).default({}),
  rest: z.array(restRouteSchema).default([]),
  faults: z.array(faultSchema).default([]),
  rateLimit: rateLimitSchema.optional(),
  /** Per-installation GraphQL rate limit (keyed by installationId string, T03.3, T13.19). */
  rateLimitByInstallation: z.record(z.string(), rateLimitSchema).optional(),
  /** The REST core quota (`x-ratelimit-*` headers, #101/#114), counted down; defaults to 5,000 / 5,000. */
  restLimit: z.number().int().min(1).optional(),
  restRemaining: z.number().int().min(0).optional(),
  restResetAt: z.iso.datetime().optional(),
  /** Per-installation REST core rate limit (keyed by installationId string, T03.3, T13.19). */
  restRateLimitByInstallation: z.record(z.string(), restRateLimitSchema).optional(),
  /** Overrides for GraphQL `Stargazers` repository fields (T12.22 private, T12.23 transfer/mismatch), keyed by lower(owner/name). */
  graphqlRepoOverrides: z.record(z.string(), graphqlRepoOverrideSchema).optional(),
  world: fakeGithubWorldSchema.optional(),
  /** The repositories of users for the GraphQL query `UserRepos` (#148), keyed by login in lower case. */
  userRepos: z.record(z.string(), fakeUserReposSchema).optional(),
  /** Single GitHub App shorthand (backward compatible). */
  app: fakeAppSchema.optional(),
  /** Multiple GitHub Apps for multi-account tests (v17, T11.12, T13.19). */
  apps: z.array(fakeAppSchema).optional(),
});

export type Scenario = z.output<typeof scenarioSchema>;
export type ScenarioInput = z.input<typeof scenarioSchema>;
export type Fault = z.output<typeof faultSchema>;
