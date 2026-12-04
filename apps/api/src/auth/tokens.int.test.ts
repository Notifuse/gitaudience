import { createHash } from 'node:crypto';
import { createDb } from '@gitaudience/db';
import {
  apiTokenCreatedViewSchema,
  apiTokenListViewSchema,
  memberListViewSchema,
  PROJECT_ONBOARDING_DONE,
} from '@gitaudience/shared';
import { makeProject } from '@test/factories/index.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** Fiche 22: Réglages › Accès MCP (tokens) and Réglages › Membres (list), AuthModule. */

let db: TestDatabase;
let sql: pg.Pool;
let api: TestApi;
let owner: string;
let member: string;
const lines: string[] = [];
const MEMBER_EMAIL = 'colleague@example.test';

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('migrate');
  api = await startTestApi(db, {
    env: { LOG_LEVEL: 'trace' },
    logDestination: { write: (line: string) => void lines.push(line) },
  });
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(api, MEMBER_EMAIL);
});
afterAll(async () => {
  await api.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query('TRUNCATE api_tokens, projects, github_repos RESTART IDENTITY CASCADE');
  await makeProject(createDb(db.pool('worker')), {
    slug: 'orbit',
    repoFullName: 'acme/orbit',
    onboardingStep: PROJECT_ONBOARDING_DONE,
  });
  api.clock.set(TEST_NOW);
});

async function create(body: unknown, cookie = owner, slug = 'orbit'): Promise<Response> {
  return api.request('POST', `/api/projects/${slug}/tokens`, { cookie, body });
}

async function list(cookie = owner, slug = 'orbit') {
  const response = await api.request('GET', `/api/projects/${slug}/tokens`, { cookie });
  expect(response.status).toBe(200);
  return apiTokenListViewSchema.parse(await response.json()).tokens;
}

describe('MCP tokens (fiche 22)', () => {
  it('T04.12 a token is shown once, stored as a hash with its visible prefix, and never logged', async () => {
    const response = await create({ name: 'Laptop agent', scope: 'agent' });
    expect(response.status).toBe(201);
    const created = apiTokenCreatedViewSchema.parse(await response.json());
    expect(created.token).toMatch(/^ga_live_[A-Za-z0-9_-]{43}$/);
    expect(created).toMatchObject({
      name: 'Laptop agent',
      scope: 'agent',
      prefix: created.token.slice(0, 12),
      createdAt: TEST_NOW.toISOString(),
      lastUsedAt: null,
    });

    const { rows } = await sql.query('SELECT * FROM api_tokens');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Laptop agent',
      prefix: created.token.slice(0, 12),
      hash: createHash('sha256').update(created.token).digest('hex'),
      scope: 'agent',
      revoked_at: null,
      created_at: TEST_NOW,
    });
    expect(JSON.stringify(rows)).not.toContain(created.token);

    // The list never gives the token again, nor its hash.
    const listed = await list(member);
    expect(listed).toEqual([
      {
        id: created.id,
        name: 'Laptop agent',
        prefix: created.prefix,
        scope: 'agent',
        createdAt: created.createdAt,
        lastUsedAt: null,
      },
    ]);
    const raw = await (await api.request('GET', '/api/projects/orbit/tokens', { cookie: owner })).text();
    expect(raw).not.toContain(created.token);
    expect(raw).not.toContain(rows[0].hash);
    expect(lines.join('\n')).not.toContain(created.token);
  });

  it('creates a read token; each token is different', async () => {
    const first = apiTokenCreatedViewSchema.parse(await (await create({ name: 'Questions', scope: 'read' })).json());
    const second = apiTokenCreatedViewSchema.parse(await (await create({ name: 'Questions', scope: 'read' })).json());
    expect(first.token).not.toBe(second.token);
    expect((await list()).map((token) => [token.id, token.scope])).toEqual([
      [second.id, 'read'],
      [first.id, 'read'],
    ]);
  });

  it('refuses a name of more than one line, an empty name and another scope', async () => {
    for (const body of [
      { name: 'a\nb', scope: 'agent' },
      { name: '  ', scope: 'agent' },
      { name: 'x', scope: 'admin' },
      { name: 'x' },
    ]) {
      const response = await create(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(await response.json()).toMatchObject({ code: 'validation' });
    }
    expect(await list()).toEqual([]);
  });

  it('a member lists the tokens but neither creates nor revokes one (administer, model §2.1)', async () => {
    const created = apiTokenCreatedViewSchema.parse(await (await create({ name: 'Agent', scope: 'agent' })).json());
    const refused = await create({ name: 'Mine', scope: 'agent' }, member);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'forbidden_role' });
    const revoke = await api.request('DELETE', `/api/projects/orbit/tokens/${created.id}`, { cookie: member });
    expect(revoke.status).toBe(403);
    expect(await list(member)).toHaveLength(1);
  });

  it('revokes a token: it leaves the list, the row stays with revoked_at; a second revocation changes nothing; an unknown id or another project token is not_found', async () => {
    const created = apiTokenCreatedViewSchema.parse(await (await create({ name: 'Agent', scope: 'agent' })).json());
    await makeProject(createDb(db.pool('worker')), {
      slug: 'beacon',
      repoFullName: 'acme/beacon',
      onboardingStep: PROJECT_ONBOARDING_DONE,
    });
    const wrongProject = await api.request('DELETE', `/api/projects/beacon/tokens/${created.id}`, { cookie: owner });
    expect(wrongProject.status).toBe(404);
    const revokedAt = new Date(TEST_NOW.getTime() + 60_000);
    api.clock.set(revokedAt);
    expect((await api.request('DELETE', `/api/projects/orbit/tokens/${created.id}`, { cookie: owner })).status).toBe(
      204,
    );
    expect(await list()).toEqual([]);
    api.clock.set(new Date(revokedAt.getTime() + 60_000));
    expect((await api.request('DELETE', `/api/projects/orbit/tokens/${created.id}`, { cookie: owner })).status).toBe(
      204,
    );
    const { rows } = await sql.query('SELECT revoked_at FROM api_tokens WHERE id = $1', [created.id]);
    expect(rows).toEqual([{ revoked_at: revokedAt }]);

    const unknown = await api.request('DELETE', `/api/projects/orbit/tokens/${created.id + 100}`, { cookie: owner });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: 'not_found' });
  });
});

describe('members (fiche 22, Réglages › Membres)', () => {
  it('lists the active members, the root first, and the pending invitations, to every member', async () => {
    await sql.query(`INSERT INTO members (email, role, status) VALUES ('gone@example.test', 'member', 'removed')`);
    const invited = await api.request('POST', '/api/members/invitations', {
      cookie: owner,
      body: { email: 'new@example.test', role: 'owner' },
    });
    expect(invited.status).toBe(201);

    const response = await api.request('GET', '/api/members', { cookie: member });
    expect(response.status).toBe(200);
    const text = await response.text();
    // `activeTokens` (#88) and `activeAgentTokens` (#89) are counts; nothing else of a token or a hash leaves.
    expect(text.replaceAll('"activeTokens"', '').replaceAll('"activeAgentTokens"', '')).not.toMatch(/token|hash/i);
    const view = memberListViewSchema.parse(JSON.parse(text));
    expect(view.members.map(({ email, role, isRoot }) => ({ email, role, isRoot }))).toEqual([
      { email: TEST_ROOT_EMAIL, role: 'owner', isRoot: true },
      { email: MEMBER_EMAIL, role: 'member', isRoot: false },
    ]);
    expect(view.invitations.map(({ email, role }) => ({ email, role }))).toEqual([
      { email: 'new@example.test', role: 'owner' },
    ]);
  });
});
