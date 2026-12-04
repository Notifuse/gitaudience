import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { type ConvertedApp, type FakeAppInput, FakeAppState, type MintedToken } from './app.js';
import { type Fault, type Scenario, type ScenarioInput, scenarioSchema } from './scenario.js';
import { userReposData } from './user-repos.js';
import {
  appOfWorld,
  restRepository,
  restStarredPage,
  restUser,
  restUserById,
  restUserOrgs,
  summarizeWorld,
  type WorldPage,
  worldStargazersPage,
  worldStarredPage,
} from './world.js';

export interface FakeRequest {
  method: string;
  path: string;
  query?: Record<string, string>;
  operation?: string;
  /** The text of a GraphQL query (its arguments, for assertions, #148). */
  document?: string;
  variables?: Record<string, unknown>;
  /** The JSON body of a REST request (e.g. the repositories of an installation token). */
  body?: unknown;
  status: number;
}

/** A request held until the test releases it (a call in flight while the test changes the database). */
export interface HeldRequest {
  /** Resolves when the request has arrived and is waiting. */
  reached: Promise<void>;
  release(): void;
}

export interface FakeGithub {
  url: string;
  /** Requests received, for assertions (cost, pages read, retries). */
  requests: FakeRequest[];
  load(scenario: ScenarioInput): void;
  reset(): void;
  close(): Promise<void>;
  /** The private key of the App (PEM), as the manifest conversion returns it. */
  appPem: string;
  /** Installation tokens minted for the App, in order (fiche 11, T11.6). */
  tokens: MintedToken[];
  /** Secrets returned by the manifest conversions (tests check they never leave the worker in clear). */
  conversions: ConvertedApp[];
  /** Holds the next request with this method and path until `release()`. */
  hold(method: string, path: string): HeldRequest;
  /** Changes an installation of the App, as its owner would on GitHub. */
  updateInstallation(id: number, change: Partial<NonNullable<FakeAppInput['installations']>[number]>): void;
}

const graphqlBodySchema = z.object({
  query: z.string(),
  operationName: z.string().optional(),
  variables: z.record(z.string(), z.unknown()).optional(),
});

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function operationName(body: z.infer<typeof graphqlBodySchema>): string | undefined {
  return body.operationName ?? body.query.match(/\b(?:query|mutation)\s+(\w+)/)?.[1];
}

/**
 * Cursor of the fake: `page:k` means "k pages already read"; `offset:n:k` means
 * "item offset n after k pages" (so a mid-list page-size fallback keeps its
 * exact position without overlapping items, #113).
 */
function parseCursor(after: unknown): { index: number; offset?: number } {
  if (typeof after !== 'string') return { index: 0 };
  const offsetMatch = after.match(/^offset:(\d+):(\d+)$/);
  if (offsetMatch) return { offset: Number(offsetMatch[1]), index: Number(offsetMatch[2]) };
  const pageMatch = after.match(/^page:(\d+)$/);
  return pageMatch ? { index: Number(pageMatch[1]) } : { index: 0 };
}

function setAtPath(data: JsonObject, path: string, update: (value: unknown) => unknown): JsonObject {
  const [head, ...rest] = path.split('.');
  if (head === undefined) return data;
  const current = data[head];
  if (rest.length === 0) return { ...data, [head]: update(current) };
  return { ...data, [head]: isObject(current) ? setAtPath(current, rest.join('.'), update) : current };
}

function send(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  raw = false,
): void {
  if (status === 204 || status === 302 || status === 303) {
    response.writeHead(status, headers);
    response.end();
    return;
  }
  if (raw) {
    response.writeHead(status, headers);
    response.end(typeof body === 'string' ? body : '');
    return;
  }
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

/** A JSON body, or the fields of a form body (the manifest form of GitHub); undefined when empty or unreadable. */
function parseBody(request: IncomingMessage, text: string): unknown {
  if (text === '') return undefined;
  if (String(request.headers['content-type']).includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The single fake GitHub (AGENTS.md §7): a programmable HTTP server serving
 * GraphQL (`POST /graphql`) and REST routes from a scenario.
 */
export async function startFakeGithub(
  initial: ScenarioInput = {},
  { port = 0, host = '127.0.0.1' }: { port?: number; host?: string } = {},
): Promise<FakeGithub> {
  let scenario: Scenario = scenarioSchema.parse(initial);
  let remainingFailures = new Map<Fault, number>();
  let remainingRestRouteUses = new Map<Scenario['rest'][number], number>();
  let remaining = scenario.rateLimit?.remaining;
  let graphqlRemainingByInst = new Map<string, number>();
  let restLimit = scenario.restLimit ?? 5000;
  let restRemaining = scenario.restRemaining ?? restLimit;
  let restResetEpoch = Math.floor(Date.parse(scenario.restResetAt ?? '2099-01-01T00:00:00Z') / 1000);
  let restRemainingByInst = new Map<string, { limit: number; remaining: number; resetEpoch: number }>();
  const requests: FakeRequest[] = [];
  const appState = new FakeAppState();
  const holds: { method: string; path: string; arrived: () => void; gate: Promise<void> }[] = [];

  const load = (input: ScenarioInput): void => {
    scenario = scenarioSchema.parse(input);
    // A world without an App (`make seed-github`): the App of the account of its "own" repositories.
    const appInputs =
      input.apps ??
      (input.app !== undefined ? [input.app] : scenario.world === undefined ? undefined : appOfWorld(scenario.world));
    appState.load(appInputs);
    remainingFailures = new Map(
      scenario.faults.flatMap((fault) =>
        fault.kind === 'fail_page' || fault.kind === 'secondary_limit' || fault.kind === 'raw_page'
          ? [[fault, fault.times] as const]
          : [],
      ),
    );
    remainingRestRouteUses = new Map(
      scenario.rest.flatMap((route) => (route.times === undefined ? [] : [[route, route.times] as const])),
    );
    remaining = scenario.rateLimit?.remaining;
    graphqlRemainingByInst = new Map(
      Object.entries(scenario.rateLimitByInstallation ?? {}).map(([instId, rate]) => [instId, rate.remaining]),
    );
    restLimit = scenario.restLimit ?? 5000;
    restRemaining = scenario.restRemaining ?? restLimit;
    restResetEpoch = Math.floor(Date.parse(scenario.restResetAt ?? '2099-01-01T00:00:00Z') / 1000);
    restRemainingByInst = new Map(
      Object.entries(scenario.restRateLimitByInstallation ?? {}).map(([instId, rate]) => [
        instId,
        { limit: rate.limit, remaining: rate.remaining, resetEpoch: Math.floor(Date.parse(rate.resetAt) / 1000) },
      ]),
    );
  };
  load(initial);

  const consumeRestHeaders = (headers: IncomingMessage['headers']): Record<string, string> => {
    const instId = appState.installationIdOfToken(headers);
    const instKey = instId === undefined ? undefined : String(instId);
    const instBucket = instKey === undefined ? undefined : restRemainingByInst.get(instKey);
    if (instBucket !== undefined) {
      instBucket.remaining = Math.max(0, instBucket.remaining - 1);
      return {
        'x-ratelimit-limit': String(instBucket.limit),
        'x-ratelimit-remaining': String(instBucket.remaining),
        'x-ratelimit-reset': String(instBucket.resetEpoch),
        'x-ratelimit-resource': 'core',
      };
    }
    restRemaining = Math.max(0, restRemaining - 1);
    return {
      'x-ratelimit-limit': String(restLimit),
      'x-ratelimit-remaining': String(restRemaining),
      'x-ratelimit-reset': String(restResetEpoch),
      'x-ratelimit-resource': 'core',
    };
  };

  const graphql = (
    body: z.infer<typeof graphqlBodySchema>,
    log: FakeRequest,
    headers: IncomingMessage['headers'],
  ): { status: number; body: unknown; headers?: Record<string, string>; raw?: boolean } => {
    const operation = operationName(body);
    log.operation = operation;
    log.variables = body.variables;
    log.document = body.query;
    if (operation === undefined) return { status: 400, body: { message: 'Fake GitHub: operation name required' } };

    const instId = appState.installationIdOfToken(headers);
    const instKey = instId === undefined ? undefined : String(instId);
    const instRate = instKey === undefined ? undefined : scenario.rateLimitByInstallation?.[instKey];
    let currentRatePayload: { limit: number; cost: number; remaining: number; resetAt: string } | null = null;
    if (instRate !== undefined && instKey !== undefined) {
      const left = graphqlRemainingByInst.get(instKey) ?? instRate.remaining;
      if (left < instRate.cost) {
        return {
          status: 200,
          body: { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] },
        };
      }
      const next = left - instRate.cost;
      graphqlRemainingByInst.set(instKey, next);
      currentRatePayload = { limit: instRate.limit, cost: instRate.cost, remaining: next, resetAt: instRate.resetAt };
    } else {
      const rate = scenario.rateLimit;
      if (rate !== undefined && remaining !== undefined) {
        if (remaining < rate.cost) {
          return {
            status: 200,
            body: { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] },
          };
        }
        remaining -= rate.cost;
        currentRatePayload = { limit: rate.limit, cost: rate.cost, remaining, resetAt: rate.resetAt };
      }
    }
    const attachRate = (payload: JsonObject): JsonObject =>
      currentRatePayload === null ? payload : { ...payload, rateLimit: currentRatePayload };

    const recorded = scenario.graphql[operation];
    const world = scenario.world;
    // A loaded world answers the stargazers of its repositories (fiche 12) and the starred lists of its
    // users (fiche 13, T23.19) when nothing is recorded; a user without a list in the world has no recording.
    const worldPage = (idx: number, offset?: number): WorldPage | null | undefined => {
      // `UserRepos` (#148): the repositories held by the scenario for the login, or none for a user of the world.
      if (operation === 'UserRepos') {
        const user = userReposData(body.query, body.variables, scenario.userRepos, world);
        return user === undefined || user === null ? user : { data: { user }, hasNextPage: false };
      }
      if (world === undefined) return undefined;
      if (operation === 'Stargazers') return worldStargazersPage(world, body.variables, idx);
      if (operation === 'StarredRepositories') return worldStarredPage(world, body.variables, idx, offset);
      return undefined;
    };
    const fromWorld = recorded === undefined && worldPage(0) !== undefined;
    if (recorded === undefined && !fromWorld) {
      return { status: 400, body: { message: `Fake GitHub: no recording for ${operation}` } };
    }
    const connection =
      recorded?.connection ??
      (operation === 'StarredRepositories'
        ? 'user.starredRepositories'
        : operation === 'UserRepos'
          ? 'user'
          : 'repository.stargazers');
    const { index, offset } = parseCursor(body.variables?.after);
    const page = index + 1;
    const root = connection.split('.')[0] ?? operation;
    const notFound = {
      status: 200,
      body: {
        data: { [root]: null },
        errors: [{ type: 'NOT_FOUND', path: [root], message: `Could not resolve to a ${root}.` }],
      },
    };

    for (const fault of scenario.faults) {
      if (fault.operation !== operation) continue;
      if ('login' in fault && fault.login !== undefined && fault.login !== body.variables?.login) continue;
      if (fault.kind === 'fail_page' && fault.page === page) {
        const left = remainingFailures.get(fault) ?? 0;
        if (left > 0) {
          remainingFailures.set(fault, left - 1);
          return { status: fault.status, body: { message: 'Fake GitHub: programmed failure' } };
        }
      }
      if (fault.kind === 'raw_page' && fault.page === page) {
        const left = remainingFailures.get(fault) ?? 0;
        if (left > 0) {
          remainingFailures.set(fault, left - 1);
          return {
            status: fault.status,
            body: fault.body,
            headers: fault.contentType === undefined ? {} : { 'content-type': fault.contentType },
            raw: true,
          };
        }
      }
      if (fault.kind === 'secondary_limit' && fault.page === page) {
        const left = remainingFailures.get(fault) ?? 0;
        if (left > 0) {
          remainingFailures.set(fault, left - 1);
          return {
            status: fault.status,
            body: { message: 'You have exceeded a secondary rate limit.' },
            headers: fault.headers,
          };
        }
      }
      if (fault.kind === 'not_found') return notFound;
      if (fault.kind === 'null_user') {
        const errors =
          fault.error_type === null ? {} : { errors: [{ type: fault.error_type, message: 'Fake GitHub' }] };
        return { status: 200, body: { data: attachRate({ [root]: null }), ...errors } };
      }
      if (fault.kind === 'hidden') {
        const first = recorded?.pages[0] ?? worldPage(0)?.data;
        const data = setAtPath(first ?? {}, connection, () => null);
        return { status: 200, body: { data: attachRate(data) } };
      }
    }

    let data: JsonObject | undefined;
    let hasNextPage = false;
    let endCursor = `page:${index + 1}`;
    if (fromWorld) {
      const read = worldPage(index, offset);
      if (read === null || read === undefined) return notFound;
      data = read.data;
      hasNextPage = read.hasNextPage;
      if (read.nextCursor !== undefined) endCursor = read.nextCursor;
    } else if (recorded !== undefined) {
      data = recorded.pages[index];
      hasNextPage = index + 1 < recorded.pages.length;
    }
    if (data === undefined)
      return { status: 200, body: { data: null, errors: [{ message: 'Fake GitHub: no such page' }] } };
    if (operation === 'Stargazers' && isObject(data.repository)) {
      const queriedOwner = String(body.variables?.owner ?? '');
      const queriedName = String(body.variables?.name ?? '');
      const queriedFullName = `${queriedOwner}/${queriedName}`;
      const appMeta = appState.repoMetadata(queriedFullName);
      const override = scenario.graphqlRepoOverrides?.[queriedFullName.toLowerCase()];
      const currentRepo = data.repository;
      const existingOwner = isObject(currentRepo.owner) ? currentRepo.owner : undefined;
      const ownerLogin =
        override?.ownerLogin ?? (typeof existingOwner?.login === 'string' ? existingOwner.login : queriedOwner);
      const ownerId =
        override?.ownerId ??
        appMeta?.ownerId ??
        (typeof existingOwner?.databaseId === 'number' ? existingOwner.databaseId : 900_001);
      data = {
        ...data,
        repository: {
          ...currentRepo,
          databaseId:
            override?.databaseId ??
            (typeof currentRepo.databaseId === 'number' ? currentRepo.databaseId : (appMeta?.repo.id ?? 1)),
          isPrivate:
            override?.isPrivate ??
            appMeta?.repo.private ??
            (typeof currentRepo.isPrivate === 'boolean' ? currentRepo.isPrivate : false),
          nameWithOwner:
            override?.nameWithOwner ??
            (typeof currentRepo.nameWithOwner === 'string' ? currentRepo.nameWithOwner : queriedFullName),
          owner: { login: ownerLogin, databaseId: ownerId },
        },
      };
    }
    const total = scenario.faults.find((fault) => fault.kind === 'total_count' && fault.operation === operation);
    const paged = setAtPath(data, connection, (value) =>
      isObject(value) && operation !== 'UserRepos'
        ? {
            ...value,
            ...(total?.kind === 'total_count' ? { totalCount: total.value } : {}),
            pageInfo: { hasNextPage, endCursor },
          }
        : value,
    );
    // GitHub refuses the organizations of a user to a GitHub App (measured on 2026-11-21, #101): each stargazer
    // asked with `organizations` comes back null, with a FORBIDDEN error.
    if (operation === 'Stargazers' && /\borganizations\s*\(/.test(body.query)) {
      const errors: JsonObject[] = [];
      const refused = setAtPath(paged, `${connection}.edges`, (value) =>
        Array.isArray(value)
          ? value.map((_edge, position) => {
              errors.push({
                type: 'FORBIDDEN',
                path: [...connection.split('.'), 'edges', position, 'node', 'organizations'],
                message: 'Resource not accessible by integration',
              });
              return null;
            })
          : value,
      );
      return { status: 200, body: { data: attachRate(refused), errors } };
    }
    const forbiddenFaults = scenario.faults.filter(
      (fault): fault is Extract<Fault, { kind: 'forbidden_edge' }> =>
        fault.kind === 'forbidden_edge' &&
        fault.operation === operation &&
        fault.page === page &&
        (fault.login === undefined || fault.login === body.variables?.login),
    );
    if (forbiddenFaults.length > 0) {
      const forbiddenSet = new Set(forbiddenFaults.map((fault) => fault.edgeIndex));
      const errors: JsonObject[] = [];
      const masked = setAtPath(paged, `${connection}.edges`, (value) =>
        Array.isArray(value)
          ? value.map((edge, position) => {
              if (!forbiddenSet.has(position)) return edge;
              errors.push({
                type: 'FORBIDDEN',
                path: [...connection.split('.'), 'edges', position],
                message: 'Resource protected by organization SAML enforcement.',
              });
              return null;
            })
          : value,
      );
      return { status: 200, body: { data: attachRate(masked), ...(errors.length > 0 ? { errors } : {}) } };
    }
    // An error of GitHub at a path of the answer (#148): the field at that path set to null, the error listed.
    const pathErrors = scenario.faults.filter(
      (fault): fault is Extract<Fault, { kind: 'graphql_error' }> =>
        fault.kind === 'graphql_error' &&
        fault.operation === operation &&
        (fault.login === undefined || fault.login === body.variables?.login),
    );
    if (pathErrors.length > 0) {
      let answered: JsonObject = paged;
      for (const fault of pathErrors) {
        if (fault.nullify && fault.path.length > 0) answered = setAtPath(answered, fault.path.join('.'), () => null);
      }
      const errors = pathErrors.map((fault) => ({
        type: fault.type,
        ...(fault.path.length > 0 ? { path: fault.path } : {}),
        message: 'Fake GitHub',
      }));
      return { status: 200, body: { data: attachRate(answered), errors } };
    }
    const withErrors = scenario.faults.some(
      (fault) => fault.kind === 'errors_with_data' && fault.operation === operation && fault.page === page,
    );
    if (withErrors) {
      return { status: 200, body: { data: attachRate(paged), errors: [{ message: 'Something went wrong.' }] } };
    }
    return { status: 200, body: { data: attachRate(paged) } };
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const method = request.method ?? 'GET';
    const url = new URL(request.url ?? '/', 'http://fake');
    const path = url.pathname;
    const queryEntries = Object.fromEntries(url.searchParams.entries());
    const log: FakeRequest = {
      method,
      path,
      ...(Object.keys(queryEntries).length > 0 ? { query: queryEntries } : {}),
      status: 200,
    };
    const reply = (status: number, body: unknown, headers: Record<string, string> = {}, raw = false): void => {
      log.status = status;
      send(response, status, body, headers, raw);
    };
    const heldIndex = holds.findIndex((held) => held.method === method && held.path === path);
    const held = heldIndex === -1 ? undefined : holds.splice(heldIndex, 1)[0];
    if (held !== undefined) {
      held.arrived();
      await held.gate;
    }

    if (path === '/__fake/scenario' && method === 'PUT') {
      load(JSON.parse(await readBody(request)));
      return reply(204, null);
    }
    if (path === '/__fake/requests' && method === 'GET') return reply(200, requests);
    if (path === '/__fake/world' && method === 'GET') {
      return scenario.world === undefined
        ? reply(404, { message: 'no world loaded' })
        : reply(200, summarizeWorld(scenario.world));
    }

    requests.push(log);
    if (path === '/graphql' && method === 'POST') {
      const parsed = graphqlBodySchema.safeParse(JSON.parse(await readBody(request)));
      if (!parsed.success) return reply(400, { message: 'Problems parsing JSON' });
      const result = graphql(parsed.data, log, request.headers);
      return reply(result.status, result.body, result.headers ?? {}, result.raw === true);
    }
    const body = method === 'GET' || method === 'HEAD' ? undefined : parseBody(request, await readBody(request));
    if (body !== undefined && !String(request.headers['content-type']).includes('form')) log.body = body;
    const route = scenario.rest.find((candidate) => {
      if (candidate.method !== method || candidate.path !== path) return false;
      if (candidate.query !== undefined) {
        for (const [key, value] of Object.entries(candidate.query)) {
          if (url.searchParams.get(key) !== value) return false;
        }
      }
      if (candidate.times !== undefined) {
        const left = remainingRestRouteUses.get(candidate) ?? 0;
        if (left <= 0) return false;
      }
      return true;
    });
    if (route !== undefined) {
      if (route.times !== undefined) {
        remainingRestRouteUses.set(route, (remainingRestRouteUses.get(route) ?? 1) - 1);
      }
      const rateHeaders =
        path.startsWith('/user/') || path.startsWith('/users/') ? consumeRestHeaders(request.headers) : {};
      const mergedHeaders = { ...rateHeaders, ...(route.headers ?? {}) };
      if (route.rawBody !== undefined) {
        return reply(route.status, route.rawBody, mergedHeaders, true);
      }
      return reply(route.status, route.body ?? null, mergedHeaders);
    }
    const app = appState.handle({ method, path, query: url.searchParams, headers: request.headers, body });
    if (app !== undefined) return reply(app.status, app.body, app.headers);
    // A loaded world answers the public REST reads of a repository and of a user.
    const world = scenario.world;
    if (world !== undefined && method === 'GET') {
      const repoPath = path.match(/^\/repos\/([^/]+\/[^/]+)$/);
      const repo = repoPath?.[1] === undefined ? undefined : restRepository(world, decodeURIComponent(repoPath[1]));
      if (repo !== undefined) return reply(200, repo);
      const starredById = path.match(/^\/user\/(\d+)\/starred$/);
      if (starredById?.[1] !== undefined) {
        const headers = consumeRestHeaders(request.headers);
        const perPage = Math.min(100, Math.max(1, Number(url.searchParams.get('per_page') ?? '30') || 30));
        const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1);
        const result = restStarredPage(world, { githubId: Number(starredById[1]) }, page, perPage);
        if (result === undefined) return reply(404, { message: 'Not Found' }, headers);
        if (result.hasNext) {
          headers.link = `<http://fake/user/${starredById[1]}/starred?per_page=${perPage}&page=${page + 1}>; rel="next", <http://fake/user/${starredById[1]}/starred?per_page=${perPage}&page=${result.lastPage}>; rel="last"`;
        }
        return reply(200, result.items, headers);
      }
      const starredByLogin = path.match(/^\/users\/([^/]+)\/starred$/);
      if (starredByLogin?.[1] !== undefined) {
        const headers = consumeRestHeaders(request.headers);
        const perPage = Math.min(100, Math.max(1, Number(url.searchParams.get('per_page') ?? '30') || 30));
        const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1);
        const result = restStarredPage(world, { login: decodeURIComponent(starredByLogin[1]) }, page, perPage);
        if (result === undefined) return reply(404, { message: 'Not Found' }, headers);
        if (result.hasNext) {
          headers.link = `<http://fake/users/${starredByLogin[1]}/starred?per_page=${perPage}&page=${page + 1}>; rel="next", <http://fake/users/${starredByLogin[1]}/starred?per_page=${perPage}&page=${result.lastPage}>; rel="last"`;
        }
        return reply(200, result.items, headers);
      }
      const byId = path.match(/^\/user\/(\d+)$/);
      if (byId?.[1] !== undefined) {
        const headers = consumeRestHeaders(request.headers);
        const known = restUserById(world, Number(byId[1]));
        if (known !== undefined) return reply(200, known, headers);
        return reply(404, { message: 'Not Found' }, headers);
      }
      const orgsPath = path.match(/^\/users\/([^/]+)\/orgs$/);
      if (orgsPath?.[1] !== undefined) {
        const headers = consumeRestHeaders(request.headers);
        const perPage = Number(url.searchParams.get('per_page') ?? '30');
        const orgs = restUserOrgs(world, decodeURIComponent(orgsPath[1]), perPage);
        if (orgs === undefined) return reply(404, { message: 'Not Found' }, headers);
        return reply(200, orgs, headers);
      }
      const userPath = path.match(/^\/users\/([^/]+)$/);
      const user = userPath?.[1] === undefined ? undefined : restUser(world, decodeURIComponent(userPath[1]));
      if (user !== undefined) return reply(200, user);
    }
    return reply(404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' });
  };

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      send(response, 500, { message: error instanceof Error ? error.message : 'fake error' });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, host, resolve));
  const address = server.address() as AddressInfo; // listen() on a TCP port always yields an AddressInfo

  return {
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`,
    requests,
    appPem: appState.pem,
    tokens: appState.tokens,
    conversions: appState.conversions,
    hold(holdMethod, holdPath) {
      let arrived: () => void = () => undefined;
      let release: () => void = () => undefined;
      const reached = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      holds.push({ method: holdMethod, path: holdPath, arrived, gate });
      return { reached, release };
    },
    updateInstallation: (id, change) => appState.updateInstallation(id, change),
    load,
    reset: () => {
      load({});
      requests.length = 0;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
