import { createSign } from 'node:crypto';
import {
  type GrantedRepo,
  hasNextLink,
  starredRules,
  syncRules,
  userReposOfGraphql,
  type WorkerEnv,
} from '@gitaudience/shared';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { Octokit } from '@octokit/core';
import { z } from 'zod';
import { ENV, GITHUB_REQUEST_TIMEOUT_MS } from '../infra/tokens.js';

/** REST API version pinned for starred-list and user confirmation calls (#114). */
export const GITHUB_REST_API_VERSION = '2022-11-28';

/**
 * A refusal or failure of GitHub. Its message names the HTTP status only:
 * never a URL (the manifest code is in the conversion URL), a header or a
 * body, so that neither the logs nor the job output of pg-boss hold a
 * secret (fiche 04, line 7).
 */
export class GithubError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number | null,
    /** A secondary limit of GitHub (#90 (7)): 403 or 429 with `retry-after` or `x-ratelimit-remaining: 0`. */
    readonly quota: QuotaWait | null = null,
    /** The GraphQL errors GitHub answered, summarized by `graphqlErrorSummary` (types and paths, no data). */
    readonly detail: string | null = null,
    /** Raw HTTP 200 response whose body was empty, non-JSON, or wrong root type before per-element validation (#114). */
    readonly malformedBody: boolean = false,
  ) {
    super(
      `GitHub ${operation} failed${status === null ? '' : ` with status ${status}`}${detail === null ? '' : `: ${detail}`}`,
    );
    this.name = 'GithubError';
  }
}

/**
 * The GraphQL errors of an answer, for the logs: each type with the path of
 * the field it concerns, the list indexes replaced by `*`, without
 * duplicates. Field names only, never a value nor a message of GitHub (a
 * message may quote a login).
 */
export function graphqlErrorSummary(
  errors: readonly { type?: string | undefined; path?: readonly (string | number)[] | undefined }[],
): string {
  const parts = errors.map((error) => {
    const path = (error.path ?? []).map((part) => (typeof part === 'number' ? '*' : part)).join('.');
    return `${error.type ?? 'UNKNOWN'}${path === '' ? '' : ` at ${path}`}`;
  });
  return [...new Set(parts)].join('; ');
}

/**
 * An answer of GitHub that its schema refuses, for the logs: the paths of the
 * fields refused (list indexes as `*`), and the GraphQL errors of the answer
 * when it has some. Field names only, never a value.
 */
export function schemaErrorSummary(error: z.ZodError, data: unknown): string {
  const paths = [
    ...new Set(
      error.issues.map((issue) => issue.path.map((part) => (typeof part === 'number' ? '*' : String(part))).join('.')),
    ),
  ];
  const errors = graphqlErrorsOf(data);
  return `schema refused ${paths.join(', ')}${errors.length === 0 ? '' : `; ${graphqlErrorSummary(errors)}`}`;
}

function graphqlErrorsOf(data: unknown): { type?: string; path?: (string | number)[] }[] {
  if (typeof data !== 'object' || data === null || !('errors' in data) || !Array.isArray(data.errors)) return [];
  return data.errors.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return [];
    const type = 'type' in item && typeof item.type === 'string' ? item.type : undefined;
    const path =
      'path' in item && Array.isArray(item.path)
        ? item.path.filter(
            (part: unknown): part is string | number => typeof part === 'string' || typeof part === 'number',
          )
        : undefined;
    return [{ ...(type === undefined ? {} : { type }), ...(path === undefined ? {} : { path }) }];
  });
}

/** The organisations read for a user (#101): its logins, gone (404), or a refusal (401, 403, 429). */
export type UserOrgsRead =
  | { kind: 'orgs'; logins: string[]; remaining: number | null; limit: number | null; rateLimit: RateLimit | null }
  | { kind: 'not_found'; remaining: number | null; limit: number | null; rateLimit: RateLimit | null }
  | { kind: 'refused'; status: number; remaining: number | null; limit: number | null; rateLimit: RateLimit | null };

/**
 * What the GraphQL query `UserRepos` answers (#148, model §3): the id of the
 * user and its repositories (public, not forks, `userReposOfGraphql`), read
 * by `selectOwnRepos`; the user unknown (`not_found`); or a refusal: the
 * token (401) or the quota (`RATE_LIMITED`, 403, 429). `rateLimit` is the
 * GraphQL rate limit of the answer, or of its `x-ratelimit-*` headers when
 * they are GraphQL's; `exhausted` says a `RATE_LIMITED` error, `resetAt` the
 * reset its headers give.
 */
export type UserReposRead =
  | { kind: 'repos'; userDatabaseId: number; repos: Record<string, unknown>[]; rateLimit: RateLimit | null }
  | { kind: 'not_found'; rateLimit: RateLimit | null }
  | {
      kind: 'refused';
      reason: 'unauthorized' | 'quota';
      exhausted: boolean;
      resetAt: Date | null;
      rateLimit: RateLimit | null;
    };

/** Organisations asked per user (`per_page`), the first page only. */
const syncRulesOrgs = 10;

/** Lower-cased string headers from an Octokit response header map. */
function normalizeHeaders(headers: Record<string, unknown> | undefined): Record<string, string> {
  if (headers === undefined) return {};
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      typeof value === 'string' || typeof value === 'number' ? [[name.toLowerCase(), String(value)]] : [],
    ),
  );
}

/** `x-ratelimit-remaining` of a REST answer, null when absent. */
function remainingOf(headers: Record<string, unknown>): number | null {
  const value = headers['x-ratelimit-remaining'];
  const remaining = typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN;
  return Number.isFinite(remaining) ? remaining : null;
}

/** `x-ratelimit-limit` of a REST answer, null when absent. */
function limitOf(headers: Record<string, unknown>): number | null {
  const value = headers['x-ratelimit-limit'];
  const limit = typeof value === 'string' || typeof value === 'number' ? Number(value) : Number.NaN;
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

/**
 * REST core rate-limit headers parsed into `RateLimit` (#114):
 * adds a `+5 s` clock-skew margin to `x-ratelimit-reset`.
 */
export function parseRestRateLimit(headers: Record<string, string>): RateLimit | null {
  const remaining = remainingOf(headers);
  const reset = Number(headers['x-ratelimit-reset']);
  if (remaining === null || remaining < 0 || !Number.isFinite(reset) || reset <= 0) return null;
  return {
    cost: 1,
    remaining,
    resetAt: new Date(reset * 1000 + starredRules.restResetMarginMs),
    limit: limitOf(headers),
  };
}

/** The rate limit of the `x-ratelimit-*` headers when they are those of GraphQL (`x-ratelimit-resource: graphql`, #148). */
function graphqlHeaderRate(headers: Record<string, string>): RateLimit | null {
  return headers['x-ratelimit-resource'] === 'graphql' ? parseRestRateLimit(headers) : null;
}

/** `x-ratelimit-reset` of the headers (+5 s margin), null when absent. */
function headerResetAt(headers: Record<string, string>): Date | null {
  const reset = Number(headers['x-ratelimit-reset']);
  return Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000 + starredRules.restResetMarginMs) : null;
}

/**
 * REST quota wait (#114): HTTP 429 always counts as rate-limited; HTTP 403
 * counts only when `retry-after` is present or `x-ratelimit-remaining === "0"`.
 * A 403 without either returns null (transient error, not a quota wait).
 */
function restQuotaWaitOf(status: number | null, headers: Record<string, string>): QuotaWait | null {
  if (status !== 403 && status !== 429) return null;
  const retryAfter = headers['retry-after'];
  const remaining = headers['x-ratelimit-remaining'];
  if (status === 403 && retryAfter === undefined && remaining !== '0') return null;
  const seconds = retryAfter === undefined ? Number.NaN : Number(retryAfter);
  const reset = Number(headers['x-ratelimit-reset']);
  return {
    retryAfterSeconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
    resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000 + starredRules.restResetMarginMs) : null,
  };
}

/** When GitHub says to come back: seconds from now (`retry-after`), or a date (`x-ratelimit-reset`), or nothing. */
export interface QuotaWait {
  retryAfterSeconds: number | null;
  resetAt: Date | null;
}

function statusOf(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status;
  }
  return null;
}

/** The headers of a refusal of Octokit, lower-cased names. */
function headersOf(error: unknown): Record<string, string> {
  if (typeof error !== 'object' || error === null || !('response' in error)) return {};
  const response = error.response;
  if (typeof response !== 'object' || response === null || !('headers' in response)) return {};
  const headers = response.headers;
  if (typeof headers !== 'object' || headers === null) return {};
  return Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      typeof value === 'string' || typeof value === 'number' ? [[name.toLowerCase(), String(value)]] : [],
    ),
  );
}

/**
 * A secondary limit (#90 (7)): HTTP 403 or 429 with `retry-after` or
 * `x-ratelimit-remaining: 0`; null for any other refusal (a 403 without
 * them stays an error).
 */
function quotaWaitOf(status: number | null, headers: Record<string, string>): QuotaWait | null {
  if (status !== 403 && status !== 429) return null;
  const retryAfter = headers['retry-after'];
  const remaining = headers['x-ratelimit-remaining'];
  if (retryAfter === undefined && remaining !== '0') return null;
  const seconds = retryAfter === undefined ? Number.NaN : Number(retryAfter);
  const reset = Number(headers['x-ratelimit-reset']);
  return {
    retryAfterSeconds: Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
    resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : null,
  };
}

/** The App returned by `POST /app-manifests/{code}/conversions`, its secrets in clear (worker memory only). */
export const manifestConversionSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  pem: z.string().min(1),
  webhook_secret: z.string().nullable().optional(),
  owner: z.object({
    id: z.number().int().positive(),
    login: z.string().min(1),
    type: z.string().optional(),
  }),
  permissions: z.record(z.string(), z.string()).optional(),
});
export type ManifestConversion = z.infer<typeof manifestConversionSchema>;

const installationSchema = z.object({
  id: z.number().int().positive(),
  account: z
    .object({
      id: z.number().int().positive().optional(),
      login: z.string(),
    })
    .nullable(),
  repository_selection: z.enum(['all', 'selected']),
  suspended_at: z.string().nullable().optional(),
});
export interface GithubInstallation {
  id: number;
  accountGithubId: number;
  accountLogin: string;
  repositorySelection: 'all' | 'selected';
  suspendedAt: Date | null;
}

const repositorySchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string(),
  owner: z
    .object({
      id: z.number().int().positive().optional(),
      login: z.string().optional(),
    })
    .optional(),
  private: z.boolean().optional(),
  description: z.string().nullable().optional(),
  stargazers_count: z.number().int().min(0).optional(),
  topics: z.array(z.string()).optional(),
});
export interface GithubRepository {
  githubId: number;
  ownerId: number;
  ownerLogin: string;
  fullName: string;
  description: string | null;
  stargazerCount: number;
  isPrivate: boolean;
  topics: string[];
}

function repositoryOf(repo: z.infer<typeof repositorySchema>): GithubRepository {
  return {
    githubId: repo.id,
    ownerId: repo.owner?.id ?? 1,
    ownerLogin: repo.owner?.login ?? repo.full_name.split('/')[0] ?? '',
    fullName: repo.full_name,
    description: repo.description ?? null,
    stargazerCount: repo.stargazers_count ?? 0,
    isPrivate: repo.private ?? false,
    topics: repo.topics ?? [],
  };
}

/** What an installation token is asked for (fiche 11, "Jetons"). */
export interface TokenRequest {
  /** Names (without owner) of the repositories the token may reach; absent: those of the installation. */
  repositories?: readonly string[];
  permissions?: Readonly<Record<string, string>>;
}

const PAGE_SIZE = 100;
/** A JWT of the App is valid 10 minutes at most at GitHub; issued 60 s in the past against clock drift. */
const JWT_PAST_SECONDS = 60;
const JWT_LIFETIME_SECONDS = 9 * 60;

/** The JWT of the App (RS256, `iss` = App id), from its private key; kept in memory only. */
export function appJwt(appId: number, privateKeyPem: string, now: Date): string {
  const issuedAt = Math.floor(now.getTime() / 1000) - JWT_PAST_SECONDS;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iat: issuedAt,
    exp: issuedAt + JWT_LIFETIME_SECONDS,
    iss: String(appId),
  })}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKeyPem).toString('base64url');
  return `${unsigned}.${signature}`;
}

const silentLog = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * The REST calls to GitHub of fiche 11, in the worker only (fiche 01,
 * T01.4): Octokit against `GITHUB_API_URL`, the answers parsed by zod
 * (AGENTS.md §8). No token is kept: each call receives the credential it
 * uses, and forgets it. Octokit's own logs are silenced (they could name a
 * URL); the retries are pg-boss's (fiche 03).
 */
@Injectable()
export class GithubClient {
  private readonly octokit: Octokit;

  private readonly timeoutMs: number;

  constructor(
    @Inject(ENV) env: Pick<WorkerEnv, 'GITHUB_API_URL'>,
    @Optional() @Inject(GITHUB_REQUEST_TIMEOUT_MS) timeoutMs?: number,
  ) {
    this.octokit = new Octokit({ baseUrl: env.GITHUB_API_URL, userAgent: 'gitaudience', log: silentLog });
    // #90 (8): every request of the sync has a delay (60 s; shorter in the tests).
    this.timeoutMs = timeoutMs ?? syncRules.requestTimeoutMs;
  }

  private requestSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
  }

  private async call<T>(operation: string, run: () => Promise<{ data: unknown }>, schema: z.ZodType<T>): Promise<T> {
    let data: unknown;
    try {
      ({ data } = await run());
    } catch (error) {
      const status = statusOf(error);
      throw new GithubError(operation, status, quotaWaitOf(status, headersOf(error)));
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new GithubError(operation, null, null, schemaErrorSummary(parsed.error, data));
    return parsed.data;
  }

  /** Reads and parses a raw HTTP 200 body requested with `parseSuccessResponseBody: false` (#114). */
  private async parseRawJsonBody(operation: string, raw: unknown): Promise<unknown> {
    if (!(raw instanceof ReadableStream) && raw !== null && raw !== undefined && typeof raw !== 'string') {
      return raw;
    }
    let text: string;
    if (typeof raw === 'string') {
      text = raw;
    } else if (raw === null || raw === undefined) {
      text = '';
    } else {
      try {
        text = await new Response(raw).text();
      } catch {
        throw new GithubError(operation, null);
      }
    }
    if (text.trim() === '') {
      throw new GithubError(operation, 200, null, 'empty HTTP 200 body', true);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new GithubError(operation, 200, null, 'non-JSON HTTP 200 body', true);
    }
  }

  /** Exchanges the one-time manifest code for the App and its secrets (fiche 11). */
  async convertManifest(code: string): Promise<ManifestConversion> {
    return this.call(
      'manifest conversion',
      () => this.octokit.request('POST /app-manifests/{code}/conversions', { code }),
      manifestConversionSchema,
    );
  }

  /** The installations of the App (JWT of the App). */
  async listInstallations(jwt: string): Promise<GithubInstallation[]> {
    const found: GithubInstallation[] = [];
    for (let page = 1; ; page += 1) {
      const rows = await this.call(
        'installations listing',
        () =>
          this.octokit.request('GET /app/installations', {
            per_page: PAGE_SIZE,
            page,
            headers: { authorization: `Bearer ${jwt}` },
          }),
        z.array(installationSchema),
      );
      for (const row of rows) {
        found.push({
          id: row.id,
          accountGithubId: row.account?.id ?? row.id,
          accountLogin: row.account?.login ?? '',
          repositorySelection: row.repository_selection,
          suspendedAt: row.suspended_at == null ? null : new Date(row.suspended_at),
        });
      }
      if (rows.length < PAGE_SIZE) return found;
    }
  }

  /** An installation token (JWT of the App), limited as asked; the caller uses it and forgets it. */
  async createInstallationToken(
    jwt: string,
    installationId: number,
    request: TokenRequest,
    signal?: AbortSignal,
  ): Promise<string> {
    const { token } = await this.createInstallationTokenWithExpiry(jwt, installationId, request, signal);
    return token;
  }

  /**
   * An installation token with its parsed `expires_at` timestamp (#114),
   * so long-running lots renew 5 minutes before expiry (falling back to 50 min when absent).
   */
  async createInstallationTokenWithExpiry(
    jwt: string,
    installationId: number,
    request: TokenRequest,
    signal?: AbortSignal,
  ): Promise<{ token: string; expiresAt: Date | null }> {
    const body = await this.call(
      'installation token',
      () =>
        this.octokit.request('POST /app/installations/{installation_id}/access_tokens', {
          installation_id: installationId,
          ...(request.repositories === undefined ? {} : { repositories: [...request.repositories] }),
          ...(request.permissions === undefined ? {} : { permissions: { ...request.permissions } }),
          headers: { authorization: `Bearer ${jwt}` },
          request: { signal: this.requestSignal(signal) },
        }),
      z.object({ token: z.string().min(1), expires_at: z.iso.datetime().optional() }),
    );
    return {
      token: body.token,
      expiresAt: body.expires_at === undefined ? null : new Date(body.expires_at),
    };
  }

  /** The repositories an installation token reaches (all those granted, for a token without a list). */
  async listInstallationRepositories(token: string): Promise<GrantedRepo[]> {
    const found: GrantedRepo[] = [];
    for (let page = 1; ; page += 1) {
      const body = await this.call(
        'installation repositories',
        () =>
          this.octokit.request('GET /installation/repositories', {
            per_page: PAGE_SIZE,
            page,
            headers: { authorization: `token ${token}` },
          }),
        z.object({ total_count: z.number().int(), repositories: z.array(repositorySchema) }),
      );
      for (const repo of body.repositories) {
        const { githubId, ownerId, fullName, description, stargazerCount, isPrivate } = repositoryOf(repo);
        found.push({ githubId, ownerId, fullName, description, stargazerCount, isPrivate });
      }
      if (body.repositories.length < PAGE_SIZE || found.length >= body.total_count) return found;
    }
  }

  /** A public repository (id, name, star count…), or null when GitHub does not know it (404). */
  async getRepository(token: string, fullName: string): Promise<GithubRepository | null> {
    const [owner, repo] = fullName.split('/');
    if (owner === undefined || repo === undefined) return null;
    try {
      const body = await this.call(
        'repository lookup',
        () =>
          this.octokit.request('GET /repos/{owner}/{repo}', {
            owner,
            repo,
            headers: { authorization: `token ${token}` },
          }),
        repositorySchema,
      );
      return repositoryOf(body);
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * One page of the stargazers of a repository (GraphQL, installation
   * token with the permissions of the App: listing the stargazers needs
   * Contents: write, fiche 11). `after` is the cursor of the previous page,
   * null for the first one.
   */
  async stargazersPage(token: string, fullName: string, after: string | null): Promise<StargazersPage> {
    const [owner, name] = fullName.split('/');
    if (owner === undefined || name === undefined) return { kind: 'not_found' };
    let body: z.infer<typeof stargazersResponseSchema>;
    try {
      body = await this.call(
        'stargazers listing',
        () =>
          this.octokit.request('POST /graphql', {
            query: STARGAZERS_QUERY,
            variables: { owner, name, first: PAGE_SIZE, after },
            headers: { authorization: `bearer ${token}` },
            request: { signal: AbortSignal.timeout(this.timeoutMs) },
          }),
        stargazersResponseSchema,
      );
    } catch (error) {
      // A secondary limit is a wait for the quota, not a failure (#90 (7)).
      if (error instanceof GithubError && error.quota !== null) return { kind: 'rate_limited', wait: error.quota };
      throw error;
    }
    const types = (body.errors ?? []).map((error) => error.type);
    if (types.includes('RATE_LIMITED')) return { kind: 'rate_limited', wait: null };
    if (types.includes('NOT_FOUND') || body.data?.repository === null) return { kind: 'not_found' };
    const repository = body.data?.repository;
    if (repository === undefined || (body.errors ?? []).length > 0) {
      throw new GithubError('stargazers listing', null, null, graphqlErrorSummary(body.errors ?? []));
    }
    const rate = body.data?.rateLimit ?? null;
    const ownerId = repository.owner.databaseId;
    return {
      kind: 'page',
      databaseId: repository.databaseId,
      isPrivate: repository.isPrivate,
      nameWithOwner: repository.nameWithOwner,
      ownerLogin: repository.owner.login,
      ownerId,
      stargazers: repository.stargazers.edges.flatMap((edge) => {
        const node = edge.node;
        if (node === null) return [];
        return [
          {
            githubId: node.databaseId,
            login: node.login,
            name: blank(node.name),
            bio: blank(node.bio),
            company: blank(node.company),
            blog: blank(node.websiteUrl),
            location: blank(node.location),
            twitter: blank(node.twitterUsername),
            email: blank(node.email),
            followers: node.followers.totalCount,
            publicRepos: node.repositories.totalCount,
            githubCreatedAt: new Date(node.createdAt),
            starredAt: new Date(edge.starredAt),
          },
        ];
      }),
      totalCount: repository.stargazers.totalCount,
      stargazerCount: repository.stargazerCount,
      hasNextPage: repository.stargazers.pageInfo.hasNextPage,
      endCursor: repository.stargazers.pageInfo.endCursor,
      rateLimit:
        rate === null
          ? null
          : { cost: rate.cost, remaining: rate.remaining, resetAt: new Date(rate.resetAt), limit: rate.limit ?? null },
    };
  }

  /**
   * A user by its durable id (#91 (1)): REST `GET /user/{account_id}`, which
   * follows a renamed account; null when GitHub does not know the id (404:
   * the account is gone).
   */
  async userById(
    token: string,
    githubId: number,
    signal?: AbortSignal,
  ): Promise<{ githubId: number; login: string } | null> {
    try {
      const body = await this.call(
        'user by id',
        () =>
          this.octokit.request('GET /user/{account_id}', {
            account_id: githubId,
            headers: { authorization: `token ${token}` },
            request: { signal: this.requestSignal(signal) },
          }),
        z.object({ id: z.number().int().positive(), login: z.string().min(1) }),
      );
      return { githubId: body.id, login: body.login };
    } catch (error) {
      if (error instanceof GithubError && error.status === 404) return null;
      throw error;
    }
  }

  /**
   * The public organisations of a user (#101, model §3): REST
   * `GET /users/{login}/orgs`, first page of 10, in the order of the answer,
   * with the REST quota left (`x-ratelimit-remaining`, separate from
   * GraphQL's). 404: the account is gone or renamed; 401, 403 and 429: a
   * refusal the job stops on; any other failure throws.
   */
  async userOrgs(token: string, login: string): Promise<UserOrgsRead> {
    let response: { data: unknown; headers: Record<string, unknown> };
    try {
      response = await this.octokit.request('GET /users/{username}/orgs', {
        username: login,
        per_page: syncRulesOrgs,
        headers: { authorization: `token ${token}` },
        request: { signal: AbortSignal.timeout(this.timeoutMs) },
      });
    } catch (error) {
      const status = statusOf(error);
      const headers = headersOf(error);
      const remaining = remainingOf(headers);
      const limit = limitOf(headers);
      const rateLimit = parseRestRateLimit(headers);
      if (status === 404) return { kind: 'not_found', remaining, limit, rateLimit };
      if (status === 401 || status === 403 || status === 429) {
        return { kind: 'refused', status, remaining, limit, rateLimit };
      }
      throw new GithubError('user orgs', status);
    }
    const parsed = z.array(z.object({ login: z.string().min(1) })).safeParse(response.data);
    if (!parsed.success)
      throw new GithubError('user orgs', null, null, schemaErrorSummary(parsed.error, response.data));
    const normalizedHeaders = normalizeHeaders(response.headers);
    return {
      kind: 'orgs',
      logins: parsed.data.map((org) => org.login).slice(0, syncRulesOrgs),
      remaining: remainingOf(response.headers),
      limit: limitOf(response.headers),
      rateLimit: parseRestRateLimit(normalizedHeaders),
    };
  }

  /**
   * The public repositories a user owns (#144, #148, model §3): one GraphQL
   * query `UserRepos` with the installation token (GraphQL quota of the
   * installation), the delay of the client and the signal of the job; the
   * repositories that are not forks, the 10 most starred and the 20 most
   * recently pushed, and the one named like the login. Strict reading (R3):
   * `user` null with no error but `NOT_FOUND` at `user` is `not_found`;
   * with `user`, a `NOT_FOUND` at `user.named` reads `named` as null; a
   * `RATE_LIMITED` error, a 403 or a 429 is a refusal for the quota, a 401
   * one for the token; any other error, an answer without `data`, an empty
   * or non-JSON body or a shape refused throws (the job skips the person
   * and counts the error).
   */
  async userRepos(token: string, login: string, signal?: AbortSignal): Promise<UserReposRead> {
    let response: { status: number; data: unknown; headers: Record<string, unknown> };
    try {
      response = await this.octokit.request('POST /graphql', {
        query: USER_REPOS_QUERY,
        variables: { login },
        headers: { authorization: `bearer ${token}` },
        request: { signal: this.requestSignal(signal), parseSuccessResponseBody: false },
      });
    } catch (error) {
      const status = statusOf(error);
      const headers = headersOf(error);
      const refusal = { exhausted: false, resetAt: headerResetAt(headers), rateLimit: graphqlHeaderRate(headers) };
      if (status === 401) return { kind: 'refused', reason: 'unauthorized', ...refusal };
      if (status === 403 || status === 429) return { kind: 'refused', reason: 'quota', ...refusal };
      throw new GithubError('user repos', status);
    }
    if (response.status !== 200) throw new GithubError('user repos', response.status);
    const headers = normalizeHeaders(response.headers);
    const raw = await this.parseRawJsonBody('user repos', response.data);
    const parsed = userReposResponseSchema.safeParse(raw);
    if (!parsed.success) throw new GithubError('user repos', null, null, schemaErrorSummary(parsed.error, raw));
    const { data } = parsed.data;
    const errors = parsed.data.errors ?? [];
    const rate = data?.rateLimit ?? null;
    const rateLimit: RateLimit | null =
      rate === null
        ? graphqlHeaderRate(headers)
        : { cost: rate.cost, remaining: rate.remaining, resetAt: new Date(rate.resetAt), limit: rate.limit ?? null };
    if (errors.some((error) => error.type === 'RATE_LIMITED')) {
      return { kind: 'refused', reason: 'quota', exhausted: true, resetAt: headerResetAt(headers), rateLimit };
    }
    const notFoundAt = (error: (typeof errors)[number], path: readonly string[]): boolean =>
      error.type === 'NOT_FOUND' &&
      (error.path ?? []).length === path.length &&
      path.every((part, index) => error.path?.[index] === part);
    const unreadable = () => new GithubError('user repos', null, null, graphqlErrorSummary(errors));
    if (data === null || data === undefined) throw unreadable();
    const user = data.user;
    if (user === null) {
      if (errors.every((error) => notFoundAt(error, ['user']))) return { kind: 'not_found', rateLimit };
      throw unreadable();
    }
    const namedMissing = errors.filter((error) => notFoundAt(error, ['user', 'named']));
    if (namedMissing.length !== errors.length) throw unreadable();
    return {
      kind: 'repos',
      userDatabaseId: user.databaseId,
      repos: userReposOfGraphql({
        databaseId: user.databaseId,
        starred: user.starred,
        recent: user.recent,
        named: namedMissing.length > 0 ? null : user.named,
      }),
      rateLimit,
    };
  }

  /**
   * One page of a user's starred repositories via REST (#114, fiche 13):
   * `GET /user/{account_id}/starred?per_page=100&sort=created&direction=desc&page={page}`,
   * with `Accept: application/vnd.github.star+json` and `X-GitHub-Api-Version: 2022-11-28`.
   * Validates the root array before per-element zod parsing so isolated invalid items
   * can be skipped cleanly while empty / non-JSON / non-array bodies fail transiently.
   */
  async starredPage(token: string, githubId: number, page: number, signal?: AbortSignal): Promise<StarredPage> {
    let response: { status: number; data: unknown; headers: Record<string, unknown> };
    try {
      response = await this.octokit.request('GET /user/{account_id}/starred', {
        account_id: githubId,
        per_page: starredRules.pageSize,
        sort: 'created',
        direction: 'desc',
        page,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github.star+json',
          'x-github-api-version': GITHUB_REST_API_VERSION,
        },
        request: { signal: this.requestSignal(signal), parseSuccessResponseBody: false },
      });
    } catch (error) {
      return classifyRestError('starred list', error, { notFoundStatuses: [404, 410] });
    }
    if (response.status !== 200) throw new GithubError('starred list', response.status);
    const headers = normalizeHeaders(response.headers);
    const rateLimit = parseRestRateLimit(headers);
    const data = await this.parseRawJsonBody('starred list', response.data);
    if (!Array.isArray(data)) {
      throw new GithubError('starred list', 200, null, 'non-array JSON root', true);
    }
    const stars: StarredRead[] = [];
    const entries: StarredPageEntry[] = [];
    let invalidCount = 0;
    for (const rawItem of data) {
      const parsed = restStarredItemSchema.safeParse(rawItem);
      if (!parsed.success) {
        invalidCount += 1;
        entries.push({ kind: 'invalid' });
        continue;
      }
      const { starred_at, repo } = parsed.data;
      const star: StarredRead = {
        githubId: repo.id,
        fullName: repo.full_name,
        description: blank(repo.description ?? null),
        stargazerCount: repo.stargazers_count,
        topics: (repo.topics ?? []).slice(0, starredRules.topicsPerRepo),
        starredAt: new Date(starred_at),
      };
      stars.push(star);
      entries.push({ kind: 'star', star });
    }
    return {
      kind: 'page',
      stars,
      entries,
      rawCount: data.length,
      invalidCount,
      hasNextLink: hasNextLink(headers.link),
      rateLimit,
    };
  }

  /**
   * Confirmation of a 404/410 starred-list answer by durable id (#114):
   * `GET /user/{account_id}` with unified REST status handling and rate-limit parsing.
   * Only HTTP 404 returns `not_found` (gone); 410 and other 4xx return `durable_error`.
   */
  async userByIdRest(token: string, githubId: number, signal?: AbortSignal): Promise<UserByIdRestRead> {
    let response: { status: number; data: unknown; headers: Record<string, unknown> };
    try {
      response = await this.octokit.request('GET /user/{account_id}', {
        account_id: githubId,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': GITHUB_REST_API_VERSION,
        },
        request: { signal: this.requestSignal(signal), parseSuccessResponseBody: false },
      });
    } catch (error) {
      return classifyRestError('user by id', error, { notFoundStatuses: [404] });
    }
    if (response.status !== 200) throw new GithubError('user by id', response.status);
    const headers = normalizeHeaders(response.headers);
    const rateLimit = parseRestRateLimit(headers);
    const data = await this.parseRawJsonBody('user by id', response.data);
    const parsed = z.object({ id: z.number().int().positive(), login: z.string().min(1) }).safeParse(data);
    if (!parsed.success) throw new GithubError('user by id', null, null, schemaErrorSummary(parsed.error, data));
    return { kind: 'found', githubId: parsed.data.id, login: parsed.data.login, rateLimit };
  }

  /**
   * Diagnostic probe after `GET /user/{id}/starred` returned 404/410 while `GET /user/{id}`
   * returned 200 (#114): `GET /users/{username}/starred?per_page=1`.
   * A non-empty array triggers the instant circuit breaker in `StarredJobs`;
   * an empty array or 404/410 confirms the list is hidden.
   */
  async probeStarredByLogin(token: string, login: string, signal?: AbortSignal): Promise<ProbeStarredRead> {
    let response: { status: number; data: unknown; headers: Record<string, unknown> };
    try {
      response = await this.octokit.request('GET /users/{username}/starred', {
        username: login,
        per_page: 1,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github.star+json',
          'x-github-api-version': GITHUB_REST_API_VERSION,
        },
        request: { signal: this.requestSignal(signal), parseSuccessResponseBody: false },
      });
    } catch (error) {
      return classifyRestError('starred login probe', error, { notFoundStatuses: [404, 410] });
    }
    if (response.status !== 200) throw new GithubError('starred login probe', response.status);
    const headers = normalizeHeaders(response.headers);
    const rateLimit = parseRestRateLimit(headers);
    const data = await this.parseRawJsonBody('starred login probe', response.data);
    if (!Array.isArray(data)) {
      throw new GithubError('starred login probe', 200, null, 'non-array JSON root', true);
    }
    return data.length > 0 ? { kind: 'non_empty', rateLimit } : { kind: 'empty', rateLimit };
  }
}

/**
 * The GraphQL query of the stargazers of an "own" repository (fiche 12,
 * model §3): 100 per page, oldest first, with the public profile and the
 * public organisations of each one (at most 10, #77), and the rate limit.
 */
export const STARGAZERS_QUERY = `query Stargazers($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    databaseId
    isPrivate
    nameWithOwner
    owner {
      login
      ... on User { databaseId }
      ... on Organization { databaseId }
    }
    stargazerCount
    stargazers(first: $first, after: $after, orderBy: {field: STARRED_AT, direction: ASC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      edges {
        starredAt
        node {
          databaseId login name bio company websiteUrl location twitterUsername email createdAt
          followers { totalCount }
          repositories(privacy: PUBLIC, ownerAffiliations: OWNER) { totalCount }
        }
      }
    }
  }
  rateLimit { limit cost remaining resetAt }
}`;

/**
 * The GraphQL query of the repositories of a stargazer (#148, model §3):
 * owned, public and not forks, the 10 most starred and the 20 most recently
 * pushed, the one named like the login whatever the case, and the rate
 * limit (1 point).
 */
export const USER_REPOS_QUERY = `query UserRepos($login: String!) {
  user(login: $login) {
    databaseId
    starred: repositories(first: ${syncRules.reposStarredFirst}, isFork: false, ownerAffiliations: [OWNER], privacy: PUBLIC, orderBy: {field: STARGAZERS, direction: DESC}) { nodes { ...Repo } }
    recent: repositories(first: ${syncRules.reposRecentFirst}, isFork: false, ownerAffiliations: [OWNER], privacy: PUBLIC, orderBy: {field: PUSHED_AT, direction: DESC}) { nodes { ...Repo } }
    named: repository(name: $login, followRenames: false) { ...Repo }
  }
  rateLimit { limit cost remaining resetAt }
}
fragment Repo on Repository {
  name description homepageUrl primaryLanguage { name } stargazerCount
  pushedAt updatedAt createdAt isArchived isFork isPrivate
}`;

const stargazerNodeSchema = z.object({
  databaseId: z.number().int().positive(),
  login: z.string().min(1),
  name: z.string().nullable(),
  bio: z.string().nullable(),
  company: z.string().nullable(),
  websiteUrl: z.string().nullable(),
  location: z.string().nullable(),
  twitterUsername: z.string().nullable(),
  email: z.string().nullable(),
  createdAt: z.iso.datetime(),
  followers: z.object({ totalCount: z.number().int().min(0) }),
  repositories: z.object({ totalCount: z.number().int().min(0) }),
});

const rateLimitSchema = z.object({
  limit: z.number().int().optional(),
  cost: z.number().int().min(0),
  remaining: z.number().int(),
  resetAt: z.iso.datetime(),
});

const stargazersResponseSchema = z.object({
  data: z
    .object({
      repository: z
        .object({
          databaseId: z.number().int().positive(),
          isPrivate: z.boolean(),
          nameWithOwner: z.string().min(1),
          owner: z.object({
            login: z.string().min(1),
            databaseId: z.number().int().positive(),
          }),
          stargazerCount: z.number().int().min(0),
          stargazers: z.object({
            totalCount: z.number().int().min(0),
            pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
            edges: z.array(z.object({ starredAt: z.iso.datetime(), node: stargazerNodeSchema.nullable() })),
          }),
        })
        .nullable(),
      rateLimit: rateLimitSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  errors: z
    .array(
      z.object({
        type: z.string().optional(),
        message: z.string().optional(),
        path: z.array(z.union([z.string(), z.number()])).optional(),
      }),
    )
    .optional(),
});

const graphqlErrorsSchema = z.array(
  z.object({
    type: z.string().optional(),
    message: z.string().optional(),
    path: z.array(z.union([z.string(), z.number()])).optional(),
  }),
);

/** The repositories connection of `UserRepos`: `nodes` and its elements may be null (read as none). */
const userReposConnectionSchema = z.object({ nodes: z.array(z.unknown()).nullable().optional() }).nullable();

/** The answer of `UserRepos` (#148): the nodes themselves are read by `userReposOfGraphql`. */
const userReposResponseSchema = z.object({
  data: z
    .object({
      user: z
        .object({
          databaseId: z.number().int().positive(),
          starred: userReposConnectionSchema,
          recent: userReposConnectionSchema,
          named: z.unknown().optional(),
        })
        .nullable(),
      rateLimit: rateLimitSchema.nullable().optional(),
    })
    .nullable()
    .optional(),
  errors: graphqlErrorsSchema.optional(),
});

/** A stargazer of a page, as the sync writes it (packages/db `Stargazer`): blanks read as null. */
export interface StargazerRead {
  githubId: number;
  login: string;
  name: string | null;
  bio: string | null;
  company: string | null;
  blog: string | null;
  location: string | null;
  twitter: string | null;
  email: string | null;
  followers: number;
  publicRepos: number;
  githubCreatedAt: Date;
  starredAt: Date;
}

export interface RateLimit {
  cost: number;
  remaining: number;
  resetAt: Date;
  /** The points of the hour (`rateLimit.limit`), when asked: the cap `github_points_per_hour` counts the points used. */
  limit?: number | null;
}

/** Shared HTTP error classifier for the three REST starred-list routes (#114). */
type RestErrorResult =
  | { kind: 'not_found'; status: 404 | 410; rateLimit: RateLimit | null }
  | { kind: 'durable_error'; status: number; rateLimit: RateLimit | null }
  | { kind: 'unauthorized'; rateLimit: RateLimit | null }
  | { kind: 'rate_limited'; wait: QuotaWait; rateLimit: RateLimit | null };

function classifyRestError(
  operation: string,
  error: unknown,
  options: { notFoundStatuses: readonly (404 | 410)[] },
): RestErrorResult {
  const status = statusOf(error);
  const headers = headersOf(error);
  const rateLimit = parseRestRateLimit(headers);
  if (status === 401) return { kind: 'unauthorized', rateLimit };
  if (status === 403 || status === 429) {
    const wait = restQuotaWaitOf(status, headers);
    if (wait !== null) return { kind: 'rate_limited', wait, rateLimit };
    throw new GithubError(operation, status, null, 'forbidden without quota headers');
  }
  if ((status === 404 || status === 410) && options.notFoundStatuses.includes(status)) {
    return { kind: 'not_found', status, rateLimit };
  }
  if (status !== null && status >= 400 && status < 500) {
    return { kind: 'durable_error', status, rateLimit };
  }
  throw new GithubError(operation, status);
}

const restStarredItemSchema = z.object({
  starred_at: z.iso.datetime(),
  repo: z.object({
    id: z.number().int().positive(),
    full_name: z.string().min(1),
    description: z.string().nullable().optional(),
    stargazers_count: z.number().int().min(0),
    topics: z.array(z.string()).optional(),
  }),
});

/** A star of a starred list, as the sync writes it (packages/db `ListedStar`). */
export interface StarredRead {
  githubId: number;
  fullName: string;
  description: string | null;
  stargazerCount: number;
  topics: string[];
  starredAt: Date;
}

/** One traversed element on a REST starred page: either a valid star or an omitted invalid item (#114). */
export type StarredPageEntry = { kind: 'star'; star: StarredRead } | { kind: 'invalid' };

/** One REST page of a starred list, a 404/410, a durable 4xx, a 401, or a quota wait (#114). */
export type StarredPage =
  | {
      kind: 'page';
      stars: StarredRead[];
      entries: StarredPageEntry[];
      rawCount: number;
      invalidCount: number;
      hasNextLink: boolean;
      rateLimit: RateLimit | null;
    }
  | RestErrorResult;

/** Confirmation of a user by durable id via REST `GET /user/{account_id}` (#114). */
export type UserByIdRestRead =
  | { kind: 'found'; githubId: number; login: string; rateLimit: RateLimit | null }
  | RestErrorResult;

/** Diagnostic probe via REST `GET /users/{username}/starred?per_page=1` (#114). */
export type ProbeStarredRead =
  | { kind: 'non_empty'; rateLimit: RateLimit | null }
  | { kind: 'empty'; rateLimit: RateLimit | null }
  | RestErrorResult;

/** One page of stargazers, the repository not found (`not_found`), or the quota spent (`rate_limited`). */
export type StargazersPage =
  | {
      kind: 'page';
      databaseId: number;
      isPrivate: boolean;
      nameWithOwner: string;
      ownerLogin: string;
      ownerId: number;
      stargazers: StargazerRead[];
      totalCount: number;
      stargazerCount: number;
      hasNextPage: boolean;
      endCursor: string | null;
      rateLimit: RateLimit | null;
    }
  | { kind: 'not_found' }
  | { kind: 'rate_limited'; wait: QuotaWait | null };

/**
 * A failure of reading GitHub (#90 (4)): a 5xx answer, a network error, the
 * delay of 60 s passed, or a GraphQL answer with `errors` on the request of
 * the list (status null). Not: a wait for the quota, a token error (401), a
 * repository not found, an error of the database.
 */
export function isReadFailure(error: unknown): boolean {
  if (!(error instanceof GithubError) || error.quota !== null) return false;
  return error.status === null || error.status >= 500;
}

/** GitHub writes an absent text as `""` or null: both read as null. */
function blank(value: string | null): string | null {
  return value === null || value.trim() === '' ? null : value;
}

/** Permissions of a token that only reads metadata (listing the granted repositories, fiche 11). */
export const METADATA_ONLY = { metadata: 'read' } as const;
