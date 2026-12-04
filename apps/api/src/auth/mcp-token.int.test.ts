import { createDb } from '@gitaudience/db';
import {
  apiTokenCreatedViewSchema,
  apiTokenListViewSchema,
  checkRepoUrl,
  memberListViewSchema,
  PROJECT_ONBOARDING_DONE,
} from '@gitaudience/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Injectable } from '@nestjs/common';
import { makeProject } from '@test/factories/index.js';
import { type FakeCheckServer, startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, type TestApi, TestClock } from '@test/support/api.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { McpTool, McpToolProvider } from '../infra/mcp/mcp-tool.js';
import { EntitlementService } from '../projects/entitlement.service.js';

/** Calls that reached a tool: a refused token must never get here. */
const called: string[] = [];

@Injectable()
class ProbeTools implements McpToolProvider {
  tools(): McpTool[] {
    return [
      {
        name: 'probe',
        description: 'Test tool: records the call.',
        scope: 'agent',
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: async () => {
          called.push('probe');
          return { ok: true };
        },
      },
    ];
  }
}

let db: TestDatabase;
let sql: pg.Pool;
let clock: TestClock;
let fakeCheck: FakeCheckServer;
let api: TestApi;
let owner: string;
let orbitId: number;
const lines: string[] = [];
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  clock = new TestClock(TEST_NOW);
  fakeCheck = await startFakeCheck({
    now: () => clock.now(),
    fallback: async (repoUrl) => {
      const { rows } = await sql.query<{
        repo_github_id: string | number;
        repo_owner_github_id: string | number;
        repo_full_name: string;
      }>(
        `SELECT g.github_id AS repo_github_id, p.repo_owner_github_id, p.repo_full_name
         FROM projects p JOIN github_repos g ON g.id = p.github_repo_id`,
      );
      const match = rows.find((row) => checkRepoUrl(row.repo_full_name) === repoUrl);
      if (match === undefined) return null;
      return {
        repoId: Number(match.repo_github_id),
        ownerId: Number(match.repo_owner_github_id),
        stargazerCount: 0,
        status: 'badge',
      };
    },
  });
  api = await startTestApi(db, {
    clock,
    checkEndpoint: fakeCheck.endpoint,
    mcp: { toolProviders: [ProbeTools] },
    env: { LOG_LEVEL: 'trace' },
    logDestination: { write: (line: string) => void lines.push(line) },
  });
  owner = await logIn(api, TEST_ROOT_EMAIL);
});
afterAll(async () => {
  await api.close();
  await fakeCheck.close();
  await db.drop();
});
beforeEach(async () => {
  called.length = 0;
  fakeCheck.reset();
  api.clock.reset(TEST_NOW);
  api.app.get(EntitlementService).clearCache();
  await sql.query('TRUNCATE api_tokens, people, projects, github_repos RESTART IDENTITY CASCADE');
  const orbit = await makeProject(writer(), {
    slug: 'orbit',
    repoFullName: 'acme/orbit',
    repoGithubId: 61_001,
    repoOwnerGithubId: 600_001,
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
  orbitId = orbit.id;
  await makeProject(writer(), {
    slug: 'beacon',
    repoFullName: 'acme/beacon',
    repoGithubId: 61_002,
    repoOwnerGithubId: 600_001,
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
});

const unauthenticated = { code: 'unauthenticated', message: 'Authentication required.' };

/** A `tools/call` of the probe over raw HTTP, with or without an Authorization header. */
function callProbe(authorization?: string): Promise<Response> {
  return fetch(`${api.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: {} } }),
  });
}

async function newToken(scope: 'agent' | 'read' = 'agent', slug = 'orbit', cookie = owner, name = 'Agent') {
  const response = await api.request('POST', `/api/projects/${slug}/tokens`, { cookie, body: { name, scope } });
  expect(response.status).toBe(201);
  return apiTokenCreatedViewSchema.parse(await response.json());
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

describe('token of /mcp per project (model §4.1, fiche 22)', () => {
  it('T14.23 a /mcp request without a token, or with an unknown token, gets unauthenticated: HTTP 401, the REST body, the same in both cases, before any tool call', async () => {
    const answers = [
      await callProbe(),
      await callProbe('Bearer ga_live_unknown0000000000000000000000000000000000000'),
      await callProbe('Basic b3duZXI6c2VjcmV0'),
    ];
    for (const response of answers) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer realm="gitaudience"');
      expect(await response.json()).toEqual(unauthenticated);
    }
    expect(called).toEqual([]);
  });

  it('T22.3 a revoked token is refused at the next request (HTTP 401, T14.23 body); another project token id gets 404 without revoking; listing and revoking remain allowed when blocked by limit while creation is blocked', async () => {
    const { id, token } = await newToken('agent', 'orbit');
    const beaconToken = await newToken('agent', 'beacon');

    // Revoking beacon's token through orbit returns 404 without revoking it.
    const cross = await api.request('DELETE', `/api/projects/orbit/tokens/${beaconToken.id}`, { cookie: owner });
    expect(cross.status).toBe(404);
    expect(await cross.json()).toMatchObject({ code: 'not_found' });
    expect((await callProbe(`Bearer ${beaconToken.token}`)).status).toBe(200);
    expect(called).toEqual(['probe']);
    called.length = 0;

    const client = await connect(token);
    try {
      const result = await client.callTool({ name: 'probe', arguments: {} });
      expect(result.structuredContent).toEqual({ ok: true });
      expect(called).toEqual(['probe']);

      // Put orbit over 500 in free state (blockedByLimit = true): GET/DELETE tokens stay allowed, POST tokens is 403!
      await sql.query(
        `WITH nums AS (SELECT generate_series(1, 501) AS i),
         ins_people AS (
           INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
           SELECT $1, 8000000 + i, 'b_' || i, true,
                  $2::timestamptz - (i || ' minutes')::interval,
                  $2::timestamptz - (i || ' minutes')::interval,
                  'done', NULL, true
           FROM nums
           RETURNING id, first_starred_at
         )
         INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
         SELECT id, $1, true, false, false, first_starred_at, 'done', $2::timestamptz
         FROM ins_people`,
        [orbitId, TEST_NOW.toISOString()],
      );
      fakeCheck.setRepo('acme/orbit', { repoId: 61_001, ownerId: 600_001, stargazerCount: 501, status: 'free' });
      api.app.get(EntitlementService).clearCache();

      const listedBlocked = await api.request('GET', '/api/projects/orbit/tokens', { cookie: owner });
      expect(listedBlocked.status).toBe(200);
      expect(apiTokenListViewSchema.parse(await listedBlocked.json()).tokens.map((t) => t.id)).toEqual([id]);

      const createBlocked = await api.request('POST', '/api/projects/orbit/tokens', {
        cookie: owner,
        body: { name: 'Blocked', scope: 'agent' },
      });
      expect(createBlocked.status).toBe(403);
      expect(await createBlocked.json()).toMatchObject({ code: 'project_limit_exceeded' });

      const revoked = await api.request('DELETE', `/api/projects/orbit/tokens/${id}`, { cookie: owner });
      expect(revoked.status).toBe(204);

      const next = await callProbe(`Bearer ${token}`);
      expect(next.status).toBe(401);
      expect(next.headers.get('www-authenticate')).toBe('Bearer realm="gitaudience"');
      expect(await next.json()).toEqual(unauthenticated);
      await expect(client.callTool({ name: 'probe', arguments: {} })).rejects.toThrow();
      expect(called).toEqual(['probe']);
    } finally {
      await client.close();
    }
  });

  it('T22.3 revoking one token leaves the others working', async () => {
    const kept = await newToken('agent');
    const gone = await newToken('agent');
    expect((await api.request('DELETE', `/api/projects/orbit/tokens/${gone.id}`, { cookie: owner })).status).toBe(204);
    expect((await callProbe(`Bearer ${gone.token}`)).status).toBe(401);
    const response = await callProbe(`Bearer ${kept.token}`);
    expect(response.status).toBe(200);
    expect(called).toEqual(['probe']);
  });
});

/** `last_used_at` of a token, as `GET /api/projects/:slug/tokens` gives it. */
async function lastUsedAt(id: number, slug = 'orbit'): Promise<string | null | undefined> {
  const response = await api.request('GET', `/api/projects/${slug}/tokens`, { cookie: owner });
  expect(response.status).toBe(200);
  return apiTokenListViewSchema.parse(await response.json()).tokens.find((token) => token.id === id)?.lastUsedAt;
}

function getMcp(authorization?: string): Promise<Response> {
  return fetch(`${api.base}/mcp`, {
    headers: authorization === undefined ? {} : { Authorization: authorization },
  });
}

describe('token guard of /mcp and multi-project member revocation (#88, #89, #117)', () => {
  it('T22.3 a GET /mcp without a token, or with a revoked token, gets 401 (not 405) and writes nothing', async () => {
    const { id, token } = await newToken();
    expect((await api.request('DELETE', `/api/projects/orbit/tokens/${id}`, { cookie: owner })).status).toBe(204);
    for (const authorization of [undefined, `Bearer ${token}`]) {
      const response = await getMcp(authorization);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual(unauthenticated);
    }
    const { rows } = await sql.query('SELECT last_used_at FROM api_tokens WHERE id = $1', [id]);
    expect(rows).toEqual([{ last_used_at: null }]);
  });

  it('T22.3 the token is in no log, for an accepted or a refused request', async () => {
    lines.length = 0;
    const { id, token } = await newToken();
    expect((await callProbe(`Bearer ${token}`)).status).toBe(200);
    expect((await getMcp(`Bearer ${token}`)).status).toBe(405);
    expect((await api.request('DELETE', `/api/projects/orbit/tokens/${id}`, { cookie: owner })).status).toBe(204);
    expect((await callProbe(`Bearer ${token}`)).status).toBe(401);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(token);
  });

  it('T22.8 an accepted request writes last_used_at, returned only for the token project, at most once a minute (405 included); a refused one writes nothing', async () => {
    const { id, token } = await newToken('agent', 'orbit');
    expect(await lastUsedAt(id, 'orbit')).toBeNull();
    expect(await lastUsedAt(id, 'beacon')).toBeUndefined();
    expect((await callProbe('Bearer ga_live_unknown0000000000000000000000000000000000000')).status).toBe(401);
    expect(await lastUsedAt(id, 'orbit')).toBeNull();

    expect((await getMcp(`Bearer ${token}`)).status).toBe(405);
    expect(await lastUsedAt(id, 'orbit')).toBe(TEST_NOW.toISOString());
    expect(await lastUsedAt(id, 'beacon')).toBeUndefined();

    api.clock.set(new Date(TEST_NOW.getTime() + 59_000));
    expect((await callProbe(`Bearer ${token}`)).status).toBe(200);
    expect(await lastUsedAt(id, 'orbit')).toBe(TEST_NOW.toISOString());

    const minuteLater = new Date(TEST_NOW.getTime() + 60_000);
    api.clock.set(minuteLater);
    expect((await callProbe(`Bearer ${token}`)).status).toBe(200);
    expect(await lastUsedAt(id, 'orbit')).toBe(minuteLater.toISOString());
  });

  it('T22.7 removing a member revokes their tokens across all projects; GET /api/members aggregates activeTokens across all projects; root removal revokes nothing', async () => {
    const email = `leaving-${Date.now()}@example.test`;
    await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'owner')`, [email]);
    const leaving = await logIn(api, email);
    const orbitToken = await newToken('agent', 'orbit', leaving, 'Orbit agent');
    const beaconToken = await newToken('agent', 'beacon', leaving, 'Beacon agent');
    const alreadyRevoked = await newToken('agent', 'orbit', leaving, 'Already revoked');
    expect(
      (await api.request('DELETE', `/api/projects/orbit/tokens/${alreadyRevoked.id}`, { cookie: owner })).status,
    ).toBe(204);
    const ownerToken = await newToken('agent', 'orbit', owner, 'Owner');
    const memberId = (await sql.query<{ id: number }>('SELECT id FROM members WHERE email = $1', [email])).rows[0]?.id;

    // Aggregated count across orbit and beacon (2 active; the already revoked one is excluded).
    const list = memberListViewSchema.parse(await (await api.request('GET', '/api/members', { cookie: owner })).json());
    expect(list.members.find((m) => m.email === email)?.activeTokens).toBe(2);
    expect(list.members.find((m) => m.email === TEST_ROOT_EMAIL)?.activeTokens).toBe(1);

    const rootId = (await sql.query<{ id: number }>('SELECT id FROM members WHERE email = $1', [TEST_ROOT_EMAIL]))
      .rows[0]?.id;
    expect((await api.request('DELETE', `/api/members/${rootId}`, { cookie: owner })).status).toBe(409);
    expect((await callProbe(`Bearer ${ownerToken.token}`)).status).toBe(200);

    const before = (await sql.query('SELECT revoked_at FROM api_tokens WHERE id = $1', [alreadyRevoked.id])).rows;
    api.clock.set(new Date(TEST_NOW.getTime() + 3_600_000));
    expect((await api.request('DELETE', `/api/members/${memberId}`, { cookie: owner })).status).toBe(204);

    for (const token of [orbitToken.token, beaconToken.token]) {
      const next = await callProbe(`Bearer ${token}`);
      expect(next.status).toBe(401);
      expect(await next.json()).toEqual(unauthenticated);
    }
    expect((await sql.query('SELECT revoked_at FROM api_tokens WHERE id = $1', [alreadyRevoked.id])).rows).toEqual(
      before,
    );
    expect((await callProbe(`Bearer ${ownerToken.token}`)).status).toBe(200);
    // Their session ends as before (T10.7).
    expect((await api.request('GET', '/api/auth/me', { cookie: leaving })).status).toBe(401);
  });

  it('T22.11 demoting an owner revokes their agent tokens across all projects (activeTokens 3→1, activeAgentTokens 2→0), keeps read token and others working', async () => {
    const email = `demoted-${Date.now()}@example.test`;
    await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'owner')`, [email]);
    const demoted = await logIn(api, email);
    const agentA = await newToken('agent', 'orbit', demoted, 'Agent A');
    const agentB = await newToken('agent', 'beacon', demoted, 'Agent B');
    const read = await newToken('read', 'orbit', demoted, 'Read');
    const alreadyRevoked = await newToken('agent', 'beacon', demoted, 'Already revoked');
    expect(
      (await api.request('DELETE', `/api/projects/beacon/tokens/${alreadyRevoked.id}`, { cookie: owner })).status,
    ).toBe(204);
    const ownerToken = await newToken('agent', 'orbit', owner, 'Owner');
    const memberId = (await sql.query<{ id: number }>('SELECT id FROM members WHERE email = $1', [email])).rows[0]?.id;

    const counts = async () => {
      const list = memberListViewSchema.parse(
        await (await api.request('GET', '/api/members', { cookie: owner })).json(),
      );
      const found = list.members.find((m) => m.email === email);
      return { activeTokens: found?.activeTokens, activeAgentTokens: found?.activeAgentTokens };
    };
    expect(await counts()).toEqual({ activeTokens: 3, activeAgentTokens: 2 });

    // Owner to owner: nothing revoked.
    expect(
      (await api.request('PATCH', `/api/members/${memberId}`, { cookie: owner, body: { role: 'owner' } })).status,
    ).toBe(204);
    expect((await callProbe(`Bearer ${agentA.token}`)).status).toBe(200);
    expect((await callProbe(`Bearer ${agentB.token}`)).status).toBe(200);

    const revokedBefore = (await sql.query('SELECT revoked_at FROM api_tokens WHERE id = $1', [alreadyRevoked.id]))
      .rows;
    api.clock.set(new Date(TEST_NOW.getTime() + 3_600_000));
    expect(
      (await api.request('PATCH', `/api/members/${memberId}`, { cookie: owner, body: { role: 'member' } })).status,
    ).toBe(204);

    for (const token of [agentA.token, agentB.token]) {
      const next = await callProbe(`Bearer ${token}`);
      expect(next.status).toBe(401);
      expect(await next.json()).toEqual(unauthenticated);
    }
    // The read token stays accepted: a tools/list answers.
    const readClient = await connect(read.token);
    try {
      expect((await readClient.listTools()).tools.map((tool) => tool.name)).toEqual([]);
    } finally {
      await readClient.close();
    }
    expect((await sql.query('SELECT revoked_at FROM api_tokens WHERE id = $1', [alreadyRevoked.id])).rows).toEqual(
      revokedBefore,
    );
    expect((await callProbe(`Bearer ${ownerToken.token}`)).status).toBe(200);
    expect(await counts()).toEqual({ activeTokens: 1, activeAgentTokens: 0 });

    // Back to owner: the revoked tokens do not come back.
    expect(
      (await api.request('PATCH', `/api/members/${memberId}`, { cookie: owner, body: { role: 'owner' } })).status,
    ).toBe(204);
    expect((await callProbe(`Bearer ${agentA.token}`)).status).toBe(401);
    expect((await callProbe(`Bearer ${agentB.token}`)).status).toBe(401);
  });

  it('T22.11 the demotion of the root member, who has an agent token, is refused (root_member_protected) and the token stays accepted', async () => {
    const rootToken = await newToken('agent', 'orbit', owner, 'Root');
    const rootId = (await sql.query<{ id: number }>('SELECT id FROM members WHERE email = $1', [TEST_ROOT_EMAIL]))
      .rows[0]?.id;
    const refused = await api.request('PATCH', `/api/members/${rootId}`, { cookie: owner, body: { role: 'member' } });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { code: string }).code).toBe('root_member_protected');
    expect((await callProbe(`Bearer ${rootToken.token}`)).status).toBe(200);
  });
});
