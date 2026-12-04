import { afterEach, describe, expect, it } from 'vitest';
import type { ScenarioInput } from './scenario.js';
import { type FakeGithub, startFakeGithub } from './server.js';

const stargazerPage = (logins: string[]) => ({
  repository: {
    stargazerCount: 3,
    stargazers: {
      edges: logins.map((login) => ({ starredAt: '2026-01-01T00:00:00Z', node: { login } })),
    },
  },
});

const scenario: ScenarioInput = {
  graphql: {
    Stargazers: {
      connection: 'repository.stargazers',
      pages: [stargazerPage(['a', 'b']), stargazerPage(['c'])],
    },
  },
  rest: [{ method: 'GET', path: '/repos/acme/app', body: { id: 1, full_name: 'acme/app' } }],
};

let fake: FakeGithub | undefined;
afterEach(async () => {
  await fake?.close();
  fake = undefined;
});

async function query(url: string, after?: string) {
  const response = await fetch(`${url}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'query Stargazers($after: String) { ... }', variables: { after } }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('fake GitHub', () => {
  it('serves the recorded pages in order with their cursors', async () => {
    fake = await startFakeGithub(scenario);
    const first = await query(fake.url);
    expect(first.body).toMatchObject({
      data: { repository: { stargazers: { pageInfo: { hasNextPage: true, endCursor: 'page:1' } } } },
    });
    const second = await query(fake.url, 'page:1');
    expect(second.body).toMatchObject({
      data: { repository: { stargazers: { edges: [{ node: { login: 'c' } }], pageInfo: { hasNextPage: false } } } },
    });
    expect(fake.requests.map((request) => request.variables?.after)).toEqual([undefined, 'page:1']);
  });

  it('fails at page k with the programmed status, then answers normally', async () => {
    fake = await startFakeGithub({ ...scenario, faults: [{ kind: 'fail_page', operation: 'Stargazers', page: 2 }] });
    expect((await query(fake.url)).status).toBe(200);
    expect((await query(fake.url, 'page:1')).status).toBe(502);
    expect((await query(fake.url, 'page:1')).status).toBe(200);
  });

  it('answers NOT_FOUND for a missing repository and null for a hidden list', async () => {
    fake = await startFakeGithub({ ...scenario, faults: [{ kind: 'not_found', operation: 'Stargazers' }] });
    expect((await query(fake.url)).body).toMatchObject({ data: { repository: null }, errors: [{ type: 'NOT_FOUND' }] });
    fake.load({ ...scenario, faults: [{ kind: 'hidden', operation: 'Stargazers' }] });
    expect((await query(fake.url)).body).toMatchObject({ data: { repository: { stargazers: null } } });
  });

  it('counts the rate limit down and refuses past it', async () => {
    fake = await startFakeGithub({
      ...scenario,
      rateLimit: { remaining: 1, resetAt: '2026-11-17T13:00:00Z', cost: 1 },
    });
    expect((await query(fake.url)).body).toMatchObject({
      data: { rateLimit: { remaining: 0, resetAt: '2026-11-17T13:00:00Z' } },
    });
    expect((await query(fake.url, 'page:1')).body).toMatchObject({ errors: [{ type: 'RATE_LIMITED' }] });
  });

  it('serves REST routes, 404 otherwise, and takes a new scenario over HTTP', async () => {
    fake = await startFakeGithub(scenario);
    expect((await fetch(`${fake.url}/repos/acme/app`)).status).toBe(200);
    expect((await fetch(`${fake.url}/repos/acme/other`)).status).toBe(404);
    const put = await fetch(`${fake.url}/__fake/scenario`, {
      method: 'PUT',
      body: JSON.stringify({ rest: [{ method: 'GET', path: '/repos/acme/other', status: 502, body: {} }] }),
    });
    expect(put.status).toBe(204);
    expect((await fetch(`${fake.url}/repos/acme/other`)).status).toBe(502);
  });
});
