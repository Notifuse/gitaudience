import { roleAllows } from '@gitaudience/shared';
import {
  codeOf,
  freshIp,
  logIn,
  sessionCookieOf,
  startTestApi,
  TEST_PUBLIC_URL,
  TEST_ROOT_EMAIL,
  type TestApi,
} from '@test/support/api.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RouteDeclarations } from '../infra/auth/route-declarations.js';

/** The returns of GitHub: `GET` navigations that answer a redirection, never a JSON body (fiche 11, #85). */
const GITHUB_RETURNS = ['/api/github/manifest/callback', '/api/github/installation/callback'];

/** Threats of fiche 04 that the login answers (lines 7 to 11 and 13). */

let db: TestDatabase;
let sql: pg.Pool;
const apis: TestApi[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('migrate');
});
afterEach(async () => {
  await Promise.all(apis.splice(0).map((api) => api.close()));
});
afterAll(async () => {
  await db.drop();
});

async function start(options: Parameters<typeof startTestApi>[1] = {}): Promise<TestApi> {
  const api = await startTestApi(db, options);
  apis.push(api);
  return api;
}

let counter = 0;
function newAddress(): string {
  counter += 1;
  return `security${counter}@example.test`;
}

async function addMember(email: string, role: 'owner' | 'member' = 'member'): Promise<void> {
  await sql.query('INSERT INTO members (email, role) VALUES ($1, $2)', [email, role]);
}

describe('fiche 04: login threats', () => {
  it('T04.7 neither the code, nor the address, nor a token goes into the job queue or the logs', async () => {
    const lines: string[] = [];
    const api = await start({
      env: { LOG_LEVEL: 'trace' },
      logDestination: { write: (line: string) => void lines.push(line) },
    });
    const { rows: jobsBefore } = await sql.query('SELECT id FROM pgboss.job');
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    const invited = newAddress();
    await api.request('POST', '/api/members/invitations', { cookie: owner, body: { email: invited, role: 'member' } });
    await api.mailsSent();
    const invitationLink = api.mailer.to(invited)[0]?.text.match(/http\S+/)?.[0] ?? '';
    const token = new URL(invitationLink).searchParams.get('invitation') ?? '';
    // The login screen opened by the link asks for the address: the browser sends the page as Referer.
    await api.request('GET', `/api/auth/invitation?token=${encodeURIComponent(token)}`, {
      headers: { Referer: invitationLink },
    });
    const cookie = await logIn(api, invited);
    await api.request('POST', '/api/auth/verify', { body: { email: invited, code: '000000' } });
    const codes = api.mailer.sent.flatMap((message) => message.text.match(/\b\d{6}\b/g) ?? []);

    const logs = lines.join('');
    expect(logs).toContain('/api/auth/verify'); // the requests are logged…
    for (const secret of [TEST_ROOT_EMAIL, invited, token, ...codes, owner.split('=')[1], cookie.split('=')[1]]) {
      expect(secret).toBeTruthy();
      expect(logs, 'a secret in the logs').not.toContain(secret);
    }
    const { rows: jobsAfter } = await sql.query('SELECT id FROM pgboss.job');
    expect(jobsAfter).toEqual(jobsBefore);
  });

  it('T04.9 a member and an unknown address get the same answer, and the same refusal beyond the limit', async () => {
    const api = await start();
    const member = newAddress();
    await addMember(member);
    const stranger = newAddress();
    const seen: string[][] = [[], []];
    for (const [k, email] of [member, stranger].entries()) {
      for (let n = 0; n < 4; n += 1) {
        const response = await api.request('POST', '/api/auth/code', { body: { email }, ip: freshIp() });
        seen[k]?.push(`${response.status} ${await response.text()}`);
      }
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]?.at(-1)).toMatch(/^429 /);
  });

  it('T04.10 the code is stored as an HMAC, never in clear; a wrong code costs an attempt, at most 5', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    await api.request('POST', '/api/auth/code', { body: { email }, ip: freshIp() });
    await api.mailsSent();
    const code = codeOf(api.mailer.to(email).at(-1));
    const { rows } = await sql.query<{ secret_hmac: string; attempts: number; expires_at: Date }>(
      'SELECT secret_hmac, attempts, expires_at FROM login_codes WHERE email = $1',
      [email],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.secret_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(code);
    expect(rows[0]?.expires_at.getTime()).toBe(api.clock.now().getTime() + 10 * 60_000);
    for (let n = 0; n < 7; n += 1) {
      await api.request('POST', '/api/auth/verify', { body: { email, code: code === '999999' ? '000000' : '999999' } });
    }
    const { rows: after } = await sql.query<{ attempts: number }>('SELECT attempts FROM login_codes WHERE email = $1', [
      email,
    ]);
    expect(after[0]?.attempts).toBe(5);
  });

  it('T04.11 the session cookie is HttpOnly, Secure and SameSite=Lax; a login request without the Origin of PUBLIC_URL is refused', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    for (const origin of [null, 'https://evil.example.test']) {
      const response = await api.request('POST', '/api/auth/code', { body: { email }, origin, ip: freshIp() });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'forbidden_origin' });
    }
    await api.request('POST', '/api/auth/code', { body: { email }, origin: TEST_PUBLIC_URL, ip: freshIp() });
    await api.mailsSent();
    const code = codeOf(api.mailer.to(email).at(-1));
    const refused = await api.request('POST', '/api/auth/verify', { body: { email, code }, origin: null });
    expect(refused.status).toBe(403);
    const verified = await api.request('POST', '/api/auth/verify', { body: { email, code } });
    expect(verified.status).toBe(200);
    const header = verified.headers.getSetCookie().find((value) => value.startsWith('gitaudience_session=')) ?? '';
    expect(header).toMatch(/; HttpOnly/i);
    expect(header).toMatch(/; Secure/i);
    expect(header).toMatch(/; SameSite=Lax/i);
    expect(header).toMatch(/; Path=\//i);
    expect(header).toMatch(/; Max-Age=2592000/i);
    const cookie = sessionCookieOf(verified);
    const logout = await api.request('POST', '/api/auth/logout', { cookie, origin: null });
    expect(logout.status).toBe(403);
    expect((await api.request('GET', '/api/auth/me', { cookie })).status).toBe(200);
  });

  it('T04.13 every route declares its action; without a session a non-public route answers unauthenticated, and for a member each owner route answers forbidden_role', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    const member = await logIn(api, email);
    const routes = api.app.get(RouteDeclarations).routes;
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes.filter((candidate) => candidate.path.startsWith('/api/'))) {
      const path = route.path.replace(/:[a-z]+/gi, '1');
      if (route.action === 'public') continue;
      const body = route.method === 'GET' ? undefined : {};
      const anonymous = await api.request(route.method, path, { body });
      const refused = roleAllows('member', route.action)
        ? null
        : await api.request(route.method, path, { cookie: member, body });
      if (GITHUB_RETURNS.includes(route.path)) {
        // The returns of GitHub are navigations: the same refusals, as redirections to Réglages (fiche 11, #85).
        expect(anonymous.headers.get('location'), route.path).toBe('/settings/github?error=unauthenticated');
        expect(refused?.headers.get('location'), route.path).toBe('/settings/github?error=forbidden_role');
        continue;
      }
      expect(anonymous.status, `${route.method} ${route.path}`).toBe(401);
      if (refused !== null) expect(refused.status, `${route.method} ${route.path}`).toBe(403);
    }
  });

  it('T04.19 with TRUST_PROXY = 1 the limit by IP reads the last hop of X-Forwarded-For', async () => {
    const api = await start({ env: { TRUST_PROXY: '1' } });
    const chain = (last: string) => `192.0.2.77, ${last}`;
    for (let n = 0; n < 20; n += 1) {
      const response = await api.request('POST', '/api/auth/code', {
        body: { email: newAddress() },
        ip: chain('203.0.113.50'),
      });
      expect(response.status).toBe(202);
    }
    expect(
      (await api.request('POST', '/api/auth/code', { body: { email: newAddress() }, ip: chain('203.0.113.50') }))
        .status,
    ).toBe(429);
    expect(
      (await api.request('POST', '/api/auth/code', { body: { email: newAddress() }, ip: chain('203.0.113.51') }))
        .status,
    ).toBe(202);
  });

  it('T04.19 without TRUST_PROXY the limit by IP ignores X-Forwarded-For', async () => {
    const api = await start({ env: { TRUST_PROXY: undefined } });
    for (let n = 0; n < 20; n += 1) {
      const response = await api.request('POST', '/api/auth/code', { body: { email: newAddress() }, ip: freshIp() });
      expect(response.status).toBe(202);
    }
    const refused = await api.request('POST', '/api/auth/code', { body: { email: newAddress() }, ip: freshIp() });
    expect(refused.status).toBe(429);
  });
});
