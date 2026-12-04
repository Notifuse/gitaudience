import { describe, expect, it, vi } from 'vitest';
import { GithubClient, GithubError, parseRestRateLimit } from './github-client.js';

function clientReturning(response: {
  status?: number;
  headers?: Record<string, string>;
  data?: unknown;
}): GithubClient {
  const client = new GithubClient({ GITHUB_API_URL: 'http://localhost:4010' }, 5_000);
  // Private Octokit instance intercepted for an offline unit test of REST parsing.
  vi.spyOn(
    (client as unknown as { octokit: { request: () => Promise<unknown> } }).octokit,
    'request',
  ).mockResolvedValue({
    status: response.status ?? 200,
    headers: response.headers ?? {},
    data: response.data,
  });
  return client;
}

function clientRejecting(status: number | null, headers: Record<string, string> = {}): GithubClient {
  const client = new GithubClient({ GITHUB_API_URL: 'http://localhost:4010' }, 5_000);
  const error =
    status === null
      ? new Error('network failure')
      : Object.assign(new Error(`HTTP ${status}`), { status, response: { headers } });
  vi.spyOn(
    (client as unknown as { octokit: { request: () => Promise<unknown> } }).octokit,
    'request',
  ).mockRejectedValue(error);
  return client;
}

const VALID_ITEM = {
  starred_at: '2026-11-20T10:00:00Z',
  repo: {
    id: 42,
    full_name: 'owner/public-repo',
    description: 'Public repository',
    stargazers_count: 123,
    topics: ['typescript', 'nodejs'],
  },
};

const RATE_HEADERS = {
  'x-ratelimit-limit': '5000',
  'x-ratelimit-remaining': '4999',
  'x-ratelimit-reset': '1795700000',
};

describe('T13.18 GithubClient REST starredPage, userByIdRest and probeStarredByLogin (#114)', () => {
  it('T13.18 parses valid starred items, Link rel="next", and REST rate-limit headers with +5 s margin', async () => {
    const client = clientReturning({
      headers: {
        ...RATE_HEADERS,
        link: '<https://api.github.com/user/1001/starred?page=2>; rel="next", <https://api.github.com/user/1001/starred?page=3>; rel="last"',
      },
      data: JSON.stringify([VALID_ITEM]),
    });

    const page = await client.starredPage('token', 1001, 1);
    expect(page.kind).toBe('page');
    if (page.kind !== 'page') return;
    expect(page.rawCount).toBe(1);
    expect(page.invalidCount).toBe(0);
    expect(page.hasNextLink).toBe(true);
    expect(page.stars).toHaveLength(1);
    expect(page.stars[0]).toMatchObject({
      githubId: 42,
      fullName: 'owner/public-repo',
      description: 'Public repository',
      stargazerCount: 123,
      topics: ['typescript', 'nodejs'],
    });
    expect(page.rateLimit).toEqual({
      cost: 1,
      remaining: 4999,
      limit: 5000,
      resetAt: new Date(1_795_700_000 * 1000 + 5_000),
    });
  });

  it('T13.18 omits isolated invalid elements in entries without failing valid elements on the page', async () => {
    const client = clientReturning({
      headers: RATE_HEADERS,
      data: JSON.stringify([
        { starred_at: 'not-a-date', repo: { id: 1, full_name: 'a/b', stargazers_count: 1 } },
        VALID_ITEM,
        { starred_at: '2026-11-19T10:00:00Z', repo: null },
      ]),
    });

    const page = await client.starredPage('token', 1001, 1);
    expect(page.kind).toBe('page');
    if (page.kind !== 'page') return;
    expect(page.rawCount).toBe(3);
    expect(page.invalidCount).toBe(2);
    expect(page.stars).toHaveLength(1);
    expect(page.entries).toHaveLength(3);
    expect(page.entries[0]).toEqual({ kind: 'invalid' });
    expect(page.entries[1]).toMatchObject({ kind: 'star', star: { githubId: 42 } });
    expect(page.entries[2]).toEqual({ kind: 'invalid' });
  });

  it('T13.18 rejects empty (0-byte), non-JSON, and non-array JSON HTTP 200 bodies as transient GithubError', async () => {
    for (const raw of [
      '',
      '   ',
      '<html>502 Bad Gateway</html>',
      '[{"starred_at":',
      '{"message":"oops"}',
      'null',
      '42',
    ]) {
      const client = clientReturning({
        headers: RATE_HEADERS,
        data: new Response(raw).body,
      });
      const thrown = await client.starredPage('token', 1001, 1).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(GithubError);
      expect((thrown as GithubError).malformedBody).toBe(true);
    }
  });

  it('T13.18 classifies unified HTTP statuses across starredPage, userByIdRest and probeStarredByLogin', async () => {
    // 404 & 410 on starredPage -> not_found; on userByIdRest 404 -> not_found, 410 -> durable_error.
    expect(await clientRejecting(404, RATE_HEADERS).starredPage('t', 1, 1)).toMatchObject({
      kind: 'not_found',
      status: 404,
    });
    expect(await clientRejecting(410, RATE_HEADERS).starredPage('t', 1, 1)).toMatchObject({
      kind: 'not_found',
      status: 410,
    });
    expect(await clientRejecting(404, RATE_HEADERS).userByIdRest('t', 1)).toMatchObject({
      kind: 'not_found',
      status: 404,
    });
    expect(await clientRejecting(410, RATE_HEADERS).userByIdRest('t', 1)).toMatchObject({
      kind: 'durable_error',
      status: 410,
    });
    expect(await clientRejecting(410, RATE_HEADERS).probeStarredByLogin('t', 'alice')).toMatchObject({
      kind: 'not_found',
      status: 410,
    });

    // Other 4xx (400, 422, 451) -> durable_error on all 3 routes.
    for (const status of [400, 422, 451]) {
      expect(await clientRejecting(status, RATE_HEADERS).starredPage('t', 1, 1)).toMatchObject({
        kind: 'durable_error',
        status,
      });
      expect(await clientRejecting(status, RATE_HEADERS).userByIdRest('t', 1)).toMatchObject({
        kind: 'durable_error',
        status,
      });
      expect(await clientRejecting(status, RATE_HEADERS).probeStarredByLogin('t', 'alice')).toMatchObject({
        kind: 'durable_error',
        status,
      });
    }

    // 401 -> unauthorized.
    expect(await clientRejecting(401, RATE_HEADERS).starredPage('t', 1, 1)).toMatchObject({ kind: 'unauthorized' });
    expect(await clientRejecting(401, RATE_HEADERS).userByIdRest('t', 1)).toMatchObject({ kind: 'unauthorized' });
    expect(await clientRejecting(401, RATE_HEADERS).probeStarredByLogin('t', 'alice')).toMatchObject({
      kind: 'unauthorized',
    });

    // 403 with quota headers & 429 -> rate_limited; 403 without quota headers -> throws GithubError (transient).
    expect(
      await clientRejecting(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1795700000' }).starredPage(
        't',
        1,
        1,
      ),
    ).toMatchObject({ kind: 'rate_limited' });
    expect(await clientRejecting(429, { 'retry-after': '120' }).starredPage('t', 1, 1)).toMatchObject({
      kind: 'rate_limited',
      wait: { retryAfterSeconds: 120 },
    });
    await expect(clientRejecting(403, RATE_HEADERS).starredPage('t', 1, 1)).rejects.toThrow(GithubError);
    await expect(clientRejecting(403, RATE_HEADERS).userByIdRest('t', 1)).rejects.toThrow(GithubError);
    await expect(clientRejecting(403, RATE_HEADERS).probeStarredByLogin('t', 'alice')).rejects.toThrow(GithubError);

    // 5xx, 3xx, network -> throws GithubError (transient).
    await expect(clientRejecting(502).starredPage('t', 1, 1)).rejects.toThrow(GithubError);
    await expect(clientRejecting(302).starredPage('t', 1, 1)).rejects.toThrow(GithubError);
    await expect(clientRejecting(null).starredPage('t', 1, 1)).rejects.toThrow(GithubError);
    await expect(clientReturning({ status: 304, data: '' }).starredPage('t', 1, 1)).rejects.toThrow(GithubError);
  });

  it('T13.18 probeStarredByLogin distinguishes non-empty array from empty array', async () => {
    expect(
      await clientReturning({ headers: RATE_HEADERS, data: JSON.stringify([VALID_ITEM]) }).probeStarredByLogin(
        't',
        'alice',
      ),
    ).toMatchObject({
      kind: 'non_empty',
    });
    expect(
      await clientReturning({ headers: RATE_HEADERS, data: '[]' }).probeStarredByLogin('t', 'alice'),
    ).toMatchObject({
      kind: 'empty',
    });
    expect(parseRestRateLimit({})).toBeNull();
  });
});
