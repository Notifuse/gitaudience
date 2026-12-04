import { authRules, invitationViewSchema, memberLocales, roleAllows } from '@gitaudience/shared';
import { Controller, Get, Module, Post } from '@nestjs/common';
import {
  codeOf,
  freshIp,
  logIn,
  sessionCookieOf,
  startTestApi,
  TEST_ROOT_EMAIL,
  type TestApi,
} from '@test/support/api.js';
import { apiSource, testSessionSecret } from '@test/support/env.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { RouteDeclarationError, RouteDeclarations } from '../infra/auth/route-declarations.js';
import { LoginSecrets } from './secrets.js';

/** The returns of GitHub: `GET` navigations that answer a redirection, never a JSON body (fiche 11, #85). */
const GITHUB_RETURNS = ['/api/github/manifest/callback', '/api/github/installation/callback'];

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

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

async function start(env: Record<string, string | undefined> = {}): Promise<TestApi> {
  const api = await startTestApi(db, { env });
  apis.push(api);
  return api;
}

let addressCounter = 0;
function newAddress(prefix = 'someone'): string {
  addressCounter += 1;
  return `${prefix}${addressCounter}@example.test`;
}

async function addMember(email: string, role: 'owner' | 'member' = 'member'): Promise<number> {
  const { rows } = await sql.query<{ id: number }>(
    'INSERT INTO members (email, role) VALUES ($1, $2) ON CONFLICT (email) DO UPDATE SET role = $2 RETURNING id',
    [email, role],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no member');
  return id;
}

async function memberRow(email: string) {
  const { rows } = await sql.query<{ id: number; role: string; status: string; is_root: boolean }>(
    'SELECT id, role, status, is_root FROM members WHERE email = $1',
    [email],
  );
  return rows[0];
}

async function sessionsCount(email: string): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM sessions s JOIN members m ON m.id = s.member_id WHERE m.email = $1',
    [email],
  );
  return rows[0]?.n ?? 0;
}

async function jobsCount(): Promise<number> {
  const { rows } = await sql.query<{ n: string }>('SELECT count(*) AS n FROM pgboss.job');
  return Number(rows[0]?.n);
}

function requestCode(api: TestApi, email: string, ip = freshIp()) {
  return api.request('POST', '/api/auth/code', { body: { email }, ip });
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

describe('request of a code (fiche 10)', () => {
  it('T10.2 answers with the same status, body and a comparable time, member or not; no code goes into the pg-boss queue', async () => {
    const api = await start();
    const jobsBefore = await jobsCount();
    const members = Array.from({ length: 9 }, () => newAddress('member'));
    for (const email of members) await addMember(email);
    const strangers = Array.from({ length: 9 }, () => newAddress('stranger'));
    const answers: { status: number; body: string }[] = [];
    const times = { member: [] as number[], stranger: [] as number[] };
    for (let k = 0; k < members.length; k += 1) {
      for (const [kind, email] of [
        ['member', members[k]],
        ['stranger', strangers[k]],
      ] as const) {
        const started = performance.now();
        const response = await requestCode(api, email ?? '');
        const body = await response.text();
        times[kind].push(performance.now() - started);
        answers.push({ status: response.status, body });
      }
    }
    expect(new Set(answers.map((answer) => `${answer.status} ${answer.body}`))).toEqual(
      new Set(['202 {"status":"accepted"}']),
    );
    expect(Math.abs(median(times.member) - median(times.stranger))).toBeLessThan(25);
    await api.mailsSent();
    expect(api.mailer.sent.map((message) => message.to).sort()).toEqual([...members].sort());
    expect(await jobsCount()).toBe(jobsBefore);
  });

  it('T10.2 the answer does not wait for the code of a member to be written: it comes while login_codes is locked', async () => {
    const api = await start();
    const member = newAddress('member');
    await addMember(member);
    const blocker = await sql.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE login_codes IN SHARE ROW EXCLUSIVE MODE');
      const answered = await Promise.race([
        requestCode(api, member).then((response) => response.status),
        new Promise((resolve) => setTimeout(() => resolve('waited for the write'), 1000)),
      ]);
      expect(answered).toBe(202);
      expect(api.mailer.to(member)).toEqual([]);
    } finally {
      await blocker.query('COMMIT');
      blocker.release();
    }
    await api.mailsSent();
    expect(api.mailer.to(member)).toHaveLength(1);
  });

  it('T10.3 five wrong codes block the code, even the right one afterwards', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    await requestCode(api, email);
    await api.mailsSent();
    const code = codeOf(api.mailer.to(email).at(-1));
    const wrong = code === '000000' ? '111111' : '000000';
    for (let attempt = 1; attempt <= authRules.codeMaxAttempts; attempt += 1) {
      const response = await api.request('POST', '/api/auth/verify', { body: { email, code: wrong } });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: 'invalid_code', message: 'Invalid or expired code.' });
    }
    const right = await api.request('POST', '/api/auth/verify', { body: { email, code } });
    expect(right.status).toBe(401);
    expect(await right.json()).toMatchObject({ code: 'invalid_code' });
    expect(sessionCookieOf(right)).toBeNull();
  });

  it('T10.3 the 4th request in 15 minutes for an address is refused, for an unknown address as for a member, the same way; 15 minutes later the address is free', async () => {
    const api = await start();
    const member = newAddress('member');
    await addMember(member);
    const stranger = newAddress('stranger');
    const refusals: string[] = [];
    for (const email of [member, stranger]) {
      for (let n = 0; n < 3; n += 1) expect((await requestCode(api, email)).status).toBe(202);
      const refused = await requestCode(api, email);
      refusals.push(`${refused.status} ${await refused.text()}`);
    }
    expect(refusals[0]).toBe('429 {"code":"rate_limited","message":"Too many requests. Try again later."}');
    expect(refusals[1]).toBe(refusals[0]);
    api.clock.advance(15 * MINUTE);
    expect((await requestCode(api, member)).status).toBe(202);
    expect((await requestCode(api, stranger)).status).toBe(202);
  });

  it('T10.3 the 21st request in an hour from an IP is refused, whatever the address', async () => {
    const api = await start();
    const ip = freshIp();
    for (let n = 0; n < 20; n += 1) expect((await requestCode(api, newAddress(), ip)).status).toBe(202);
    const refused = await requestCode(api, newAddress(), ip);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ code: 'rate_limited' });
    expect((await requestCode(api, newAddress(), freshIp())).status).toBe(202);
    api.clock.advance(60 * MINUTE);
    expect((await requestCode(api, newAddress(), ip)).status).toBe(202);
  });

  it('T10.3 a code expires after 10 minutes', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    await requestCode(api, email);
    await api.mailsSent();
    api.clock.advance(authRules.codeTtlMs);
    const response = await api.request('POST', '/api/auth/verify', {
      body: { email, code: codeOf(api.mailer.to(email).at(-1)) },
    });
    expect(response.status).toBe(401);
  });

  it('T10.3 a new code replaces the previous one, and a code works once', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    await requestCode(api, email);
    await api.mailsSent();
    const first = codeOf(api.mailer.to(email).at(-1));
    await requestCode(api, email);
    await api.mailsSent();
    const second = codeOf(api.mailer.to(email).at(-1));
    if (first !== second) {
      expect((await api.request('POST', '/api/auth/verify', { body: { email, code: first } })).status).toBe(401);
    }
    expect((await api.request('POST', '/api/auth/verify', { body: { email, code: second } })).status).toBe(200);
    expect((await api.request('POST', '/api/auth/verify', { body: { email, code: second } })).status).toBe(401);
  });

  it('T10.3 a code request and a login do not cancel a pending rescue link', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    const secrets = new LoginSecrets(testSessionSecret);
    const token = secrets.newToken();
    await sql.query(`INSERT INTO login_codes (email, kind, secret_hmac, expires_at) VALUES ($1, 'link', $2, $3)`, [
      email,
      secrets.linkHmac(token),
      new Date(api.clock.now().getTime() + authRules.linkTtlMs),
    ]);
    await logIn(api, email);
    expect((await requestCode(api, email)).status).toBe(202);
    await api.mailsSent();
    const opened = await api.request('GET', `/api/auth/link?token=${token}`);
    expect(opened.headers.get('location')).toBe('/');
    expect(sessionCookieOf(opened)).not.toBeNull();
  });
});

describe('sessions (fiche 10)', () => {
  it('T10.6 a session is extended at each use and expires after 30 days without use', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    const cookie = await logIn(api, email);
    for (let n = 0; n < 3; n += 1) {
      api.clock.advance(29 * DAY);
      const response = await api.request('GET', '/api/auth/me', { cookie });
      expect(response.status).toBe(200);
      expect(sessionCookieOf(response)).toBe(cookie);
    }
    const { rows } = await sql.query<{ last_seen_at: Date; expires_at: Date }>(
      'SELECT s.last_seen_at, s.expires_at FROM sessions s JOIN members m ON m.id = s.member_id WHERE m.email = $1',
      [email],
    );
    expect(rows[0]?.last_seen_at).toEqual(api.clock.now());
    expect(rows[0]?.expires_at).toEqual(new Date(api.clock.now().getTime() + 30 * DAY));
    api.clock.advance(30 * DAY);
    expect((await api.request('GET', '/api/auth/me', { cookie })).status).toBe(401);
  });

  it('T10.13 logout answers 204, deletes the session and clears the cookie; the old cookie is then unauthenticated', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    const cookie = await logIn(api, email);
    const response = await api.request('POST', '/api/auth/logout', { cookie });
    expect(response.status).toBe(204);
    expect(response.headers.getSetCookie().join()).toContain('gitaudience_session=;');
    expect(await sessionsCount(email)).toBe(0);
    expect((await api.request('GET', '/api/auth/me', { cookie })).status).toBe(401);
  });

  it('T10.13 logout with an expired session answers unauthenticated (401)', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    const cookie = await logIn(api, email);
    api.clock.advance(authRules.sessionTtlMs);
    const response = await api.request('POST', '/api/auth/logout', { cookie });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'unauthenticated', message: 'Authentication required.' });
  });

  it('a member chooses the language of the interface', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    const cookie = await logIn(api, email);
    const response = await api.request('PUT', '/api/auth/me/locale', { cookie, body: { locale: 'fr' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ email, locale: 'fr', role: 'member' });
    expect(await (await api.request('GET', '/api/auth/me', { cookie })).json()).toMatchObject({ locale: 'fr' });
  });

  it('T10.7 a role change applies to the next request; removing a member invalidates its sessions', async () => {
    const api = await start();
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    const email = newAddress();
    const id = await addMember(email, 'member');
    const cookie = await logIn(api, email);
    const invite = () =>
      api.request('POST', '/api/members/invitations', { cookie, body: { email: newAddress(), role: 'member' } });

    expect((await invite()).status).toBe(403);
    expect((await api.request('PATCH', `/api/members/${id}`, { cookie: owner, body: { role: 'owner' } })).status).toBe(
      204,
    );
    expect((await invite()).status).toBe(201);
    expect((await api.request('PATCH', `/api/members/${id}`, { cookie: owner, body: { role: 'member' } })).status).toBe(
      204,
    );
    expect((await invite()).status).toBe(403);

    expect((await api.request('DELETE', `/api/members/${id}`, { cookie: owner })).status).toBe(204);
    expect((await api.request('GET', '/api/auth/me', { cookie })).status).toBe(401);
    const { rows } = await sql.query('SELECT 1 FROM sessions WHERE member_id = $1', [id]);
    expect(rows).toEqual([]);
    expect((await memberRow(email))?.status).toBe('removed');
    await requestCode(api, email);
    await api.mailsSent();
    expect(api.mailer.to(email)).toHaveLength(1); // the code of the first login only
  });

  it('T10.7 a removed member does not come back through an older invitation, nor through one sent while it was a member', async () => {
    const api = await start();
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    const twice = newAddress('twice');
    const already = newAddress('already');
    await addMember(already, 'member');
    for (const [email, role] of [
      [twice, 'owner'],
      [twice, 'member'],
      [already, 'owner'],
    ] as const) {
      const response = await api.request('POST', '/api/members/invitations', { cookie: owner, body: { email, role } });
      expect(response.status).toBe(201);
    }
    await logIn(api, twice);
    expect((await memberRow(twice))?.role).toBe('member');
    for (const email of [twice, already]) {
      const id = (await memberRow(email))?.id;
      expect((await api.request('DELETE', `/api/members/${id}`, { cookie: owner })).status).toBe(204);
    }
    await api.mailsSent();
    const before = api.mailer.sent.length;
    for (const email of [twice, already]) await requestCode(api, email);
    await api.mailsSent();
    expect(api.mailer.sent.length).toBe(before);
    const { rows } = await sql.query(
      'SELECT count(*)::int AS n FROM invitations WHERE email = ANY($1) AND accepted_at IS NULL AND revoked_at IS NULL',
      [[twice, already]],
    );
    expect(rows).toEqual([{ n: 0 }]);
  });

  it('T10.7 a code received, or a rescue link created, before the removal of a member opens no session', async () => {
    const api = await start();
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    const email = newAddress();
    const id = await addMember(email, 'member');
    await requestCode(api, email);
    await api.mailsSent();
    const code = codeOf(api.mailer.to(email).at(-1));
    const secrets = new LoginSecrets(testSessionSecret);
    const token = secrets.newToken();
    await sql.query(`INSERT INTO login_codes (email, kind, secret_hmac, expires_at) VALUES ($1, 'link', $2, $3)`, [
      email,
      secrets.linkHmac(token),
      new Date(api.clock.now().getTime() + authRules.linkTtlMs),
    ]);
    expect((await api.request('DELETE', `/api/members/${id}`, { cookie: owner })).status).toBe(204);

    const verified = await api.request('POST', '/api/auth/verify', { body: { email, code } });
    expect(verified.status).toBe(401);
    expect(await verified.json()).toMatchObject({ code: 'invalid_code' });
    const opened = await api.request('GET', `/api/auth/link?token=${token}`);
    expect(opened.headers.get('location')).toBe('/login?error=invalid_code');
    expect(await sessionsCount(email)).toBe(0);
    expect((await memberRow(email))?.status).toBe('removed');
  });

  it('T10.3 after a successful login, no other code of the address stays valid', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    await requestCode(api, email);
    await api.mailsSent();
    const first = codeOf(api.mailer.to(email).at(-1));
    // A second unconsumed code, as two concurrent requests could leave one.
    const second = first === '123456' ? '654321' : '123456';
    await sql.query(`INSERT INTO login_codes (email, kind, secret_hmac, expires_at) VALUES ($1, 'code', $2, $3)`, [
      email,
      new LoginSecrets(testSessionSecret).codeHmac(email, second),
      new Date(api.clock.now().getTime() + MINUTE),
    ]);
    expect((await api.request('POST', '/api/auth/verify', { body: { email, code: second } })).status).toBe(200);
    expect((await api.request('POST', '/api/auth/verify', { body: { email, code: first } })).status).toBe(401);
  });

  it('T10.11 a non-public route without a cookie, with an unknown cookie or with an expired session answers unauthenticated, the same way; a public route answers without a session', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email);
    const cookie = await logIn(api, email);
    const answers: string[] = [];
    for (const sent of [null, 'gitaudience_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'other=1']) {
      const response = await api.request('GET', '/api/auth/me', { cookie: sent });
      answers.push(`${response.status} ${await response.text()}`);
    }
    api.clock.advance(30 * DAY);
    const expired = await api.request('GET', '/api/auth/me', { cookie });
    answers.push(`${expired.status} ${await expired.text()}`);
    expect(new Set(answers)).toEqual(new Set(['401 {"code":"unauthenticated","message":"Authentication required."}']));
    expect((await api.request('GET', '/health')).status).toBe(200);
    expect((await api.request('GET', '/robots.txt')).status).toBe(200);
    expect((await requestCode(api, newAddress())).status).toBe(202);
  });
});

describe('invitations (fiche 10)', () => {
  let api: TestApi;
  let owner: string;

  beforeEach(async () => {
    api = await start();
    owner = await logIn(api, TEST_ROOT_EMAIL);
  });

  async function invite(email: string, role: 'owner' | 'member' = 'member') {
    const response = await api.request('POST', '/api/members/invitations', { cookie: owner, body: { email, role } });
    expect(response.status).toBe(201);
    const body = invitationViewSchema.parse(await response.json());
    await api.mailsSent();
    const link = api.mailer
      .to(email)
      .at(-1)
      ?.text.match(/http\S+/)?.[0];
    if (link === undefined) throw new Error('no link in the invitation');
    return { ...body, token: new URL(link).searchParams.get('invitation') ?? '' };
  }

  it('T10.4 an accepted invitation: the link fills in the address, the code logs in, the member is created with its role', async () => {
    const email = newAddress('invited');
    const invitation = await invite(email, 'owner');
    expect(invitation).toMatchObject({ email, role: 'owner' });
    expect(new Date(invitation.expiresAt).getTime() - api.clock.now().getTime()).toBe(7 * DAY);
    const preview = await api.request('GET', `/api/auth/invitation?token=${encodeURIComponent(invitation.token)}`);
    expect(await preview.json()).toEqual({ email });

    const cookie = await logIn(api, email);
    expect(await (await api.request('GET', '/api/auth/me', { cookie })).json()).toMatchObject({
      email,
      role: 'owner',
      isRoot: false,
    });
    const { rows } = await sql.query<{ accepted_at: Date | null }>(
      'SELECT accepted_at FROM invitations WHERE id = $1',
      [invitation.id],
    );
    expect(rows[0]?.accepted_at).toEqual(api.clock.now());
    const used = await api.request('GET', `/api/auth/invitation?token=${encodeURIComponent(invitation.token)}`);
    expect(used.status).toBe(404);
  });

  it('T10.4 an expired invitation gives no code and no member', async () => {
    const email = newAddress('late');
    const invitation = await invite(email);
    api.clock.advance(7 * DAY);
    await requestCode(api, email);
    await api.mailsSent();
    expect(api.mailer.to(email)).toHaveLength(1); // the invitation only
    expect(await memberRow(email)).toBeUndefined();
    expect((await api.request('GET', `/api/auth/invitation?token=${invitation.token}`)).status).toBe(404);
  });

  it('T10.4 a revoked invitation gives no code and no member; it is revoked once', async () => {
    const email = newAddress('revoked');
    const invitation = await invite(email);
    expect((await api.request('DELETE', `/api/members/invitations/${invitation.id}`, { cookie: owner })).status).toBe(
      204,
    );
    expect((await api.request('DELETE', `/api/members/invitations/${invitation.id}`, { cookie: owner })).status).toBe(
      404,
    );
    await requestCode(api, email);
    await api.mailsSent();
    expect(api.mailer.to(email)).toHaveLength(1);
    expect(await memberRow(email)).toBeUndefined();
  });

  it('T10.4 a code requested under a valid invitation stops working when the invitation is revoked before the verification', async () => {
    const email = newAddress('revoked-later');
    const invitation = await invite(email);
    await requestCode(api, email);
    await api.mailsSent();
    const code = codeOf(api.mailer.to(email).at(-1));
    await api.request('DELETE', `/api/members/invitations/${invitation.id}`, { cookie: owner });
    const verified = await api.request('POST', '/api/auth/verify', { body: { email, code } });
    expect(verified.status).toBe(401);
    expect(sessionCookieOf(verified)).toBeNull();
    expect(await memberRow(email)).toBeUndefined();
    expect(await sessionsCount(email)).toBe(0);
  });

  it('T10.4 GET /api/auth/invitation answers not_found for an unknown or revoked token; a new invitation of the same address revokes the previous one', async () => {
    const unknown = await api.request('GET', '/api/auth/invitation?token=unknown-token');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: 'not_found' });

    const email = newAddress('again');
    const first = await invite(email, 'owner');
    const second = await invite(email, 'member');
    expect((await api.request('GET', `/api/auth/invitation?token=${first.token}`)).status).toBe(404);
    expect(await (await api.request('GET', `/api/auth/invitation?token=${second.token}`)).json()).toEqual({ email });
    const { rows } = await sql.query<{ id: number; revoked: boolean }>(
      'SELECT id, revoked_at IS NOT NULL AS revoked FROM invitations WHERE email = $1 ORDER BY id',
      [email],
    );
    expect(rows).toEqual([
      { id: first.id, revoked: true },
      { id: second.id, revoked: false },
    ]);
    await logIn(api, email);
    expect((await memberRow(email))?.role).toBe('member');
  });
});

describe('emails of the login (fiche 10, #83)', () => {
  it('T10.14 the code email is in French with locale fr, in English with locale en or without; its subject holds the code', async () => {
    const api = await start();
    const sent: Record<string, { subject: string; text: string }> = {};
    for (const locale of ['fr', 'en', undefined] as const) {
      const email = newAddress(`code-${locale ?? 'none'}-`);
      await addMember(email);
      const body = locale === undefined ? { email } : { email, locale };
      expect((await api.request('POST', '/api/auth/code', { body, ip: freshIp() })).status).toBe(202);
      await api.mailsSent();
      const message = api.mailer.to(email).at(-1);
      if (message === undefined) throw new Error('no code email');
      const code = codeOf(message);
      expect(message.subject).toContain(code);
      sent[locale ?? 'none'] = {
        subject: message.subject.replace(code, '<code>'),
        text: message.text.replace(new RegExp(code, 'g'), '<code>'),
      };
    }
    expect(sent.fr).toEqual({
      subject: 'Votre code de connexion GitAudience : <code>',
      text: [
        'Votre code de connexion GitAudience : <code>',
        '',
        'Il est valable 10 minutes, pour 5 essais au plus.',
        "Si vous n'avez pas demandé ce code, ignorez cet email.",
      ].join('\n'),
    });
    expect(sent.en).toEqual({
      subject: 'Your GitAudience login code: <code>',
      text: [
        'Your GitAudience login code: <code>',
        '',
        'It is valid for 10 minutes, for at most 5 attempts.',
        'If you did not ask for this code, ignore this email.',
      ].join('\n'),
    });
    expect(sent.none).toEqual(sent.en);
  });

  it('T10.14 the invitation email is in French with locale fr, in English with locale en or without', async () => {
    const api = await start();
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    const sent: Record<string, { subject: string; text: string }> = {};
    for (const locale of ['fr', 'en', undefined] as const) {
      const email = newAddress(`invited-${locale ?? 'none'}-`);
      const body = locale === undefined ? { email, role: 'member' } : { email, role: 'member', locale };
      expect((await api.request('POST', '/api/members/invitations', { cookie: owner, body })).status).toBe(201);
      await api.mailsSent();
      const message = api.mailer.to(email).at(-1);
      if (message === undefined) throw new Error('no invitation email');
      sent[locale ?? 'none'] = { subject: message.subject, text: message.text.replace(/http\S+/, '<link>') };
    }
    expect(sent.fr).toEqual({
      subject: 'Invitation à rejoindre GitAudience',
      text: [
        'Vous êtes invité à rejoindre une instance GitAudience.',
        '',
        'Ouvrez ce lien pour vous connecter avec un code reçu par email : <link>',
        '',
        "L'invitation est valable 7 jours.",
      ].join('\n'),
    });
    expect(sent.en).toEqual({
      subject: 'Invitation to join GitAudience',
      text: [
        'You are invited to join a GitAudience instance.',
        '',
        'Open this link to log in with a code sent by email: <link>',
        '',
        'The invitation is valid for 7 days.',
      ].join('\n'),
    });
    expect(sent.none).toEqual(sent.en);
  });

  it('T10.14 all 6 canonical locales work for code, invitation and PUT /me/locale; strict case-sensitive 400 validation rejects null/empty/non-canonical/hostile locales (#152)', async () => {
    const api = await start();
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    for (const locale of memberLocales) {
      const email = newAddress(`all6-${locale.toLowerCase()}-`);
      await addMember(email);
      expect((await api.request('POST', '/api/auth/code', { body: { email, locale }, ip: freshIp() })).status).toBe(
        202,
      );
      await api.mailsSent();
      const codeMsg = api.mailer.to(email).at(-1);
      if (codeMsg === undefined) throw new Error(`missing login code email for ${locale}`);
      expect(codeMsg.html).toContain(`lang="${locale}"`);
      expect(codeMsg.subject).toContain(codeOf(codeMsg));

      const invited = newAddress(`inv6-${locale.toLowerCase()}-`);
      expect(
        (
          await api.request('POST', '/api/members/invitations', {
            cookie: owner,
            body: { email: invited, role: 'member', locale },
          })
        ).status,
      ).toBe(201);
      await api.mailsSent();
      const invMsg = api.mailer.to(invited).at(-1);
      expect(invMsg?.html).toContain(`lang="${locale}"`);

      expect((await api.request('PUT', '/api/auth/me/locale', { cookie: owner, body: { locale } })).status).toBe(200);
    }
    expect((await api.request('PUT', '/api/auth/me/locale', { cookie: owner, body: { locale: null } })).status).toBe(
      200,
    );

    const invalidLocales: unknown[] = [
      '',
      'pt-br',
      'zh-cn',
      'FR',
      'pt_BR',
      'ja',
      'pt',
      'zh',
      'pt-PT',
      'zh-TW',
      '__proto__',
      '../en',
    ];
    for (const bad of invalidLocales) {
      expect(
        (await api.request('PUT', '/api/auth/me/locale', { cookie: owner, body: { locale: bad } })).status,
        `PUT me/locale ${String(bad)}`,
      ).toBe(400);
      expect(
        (
          await api.request('POST', '/api/auth/code', {
            body: { email: 'nobody@example.test', locale: bad },
            ip: freshIp(),
          })
        ).status,
        `POST auth/code ${String(bad)}`,
      ).toBe(400);
      expect(
        (
          await api.request('POST', '/api/members/invitations', {
            cookie: owner,
            body: { email: 'x@example.test', role: 'member', locale: bad },
          })
        ).status,
        `POST invitations ${String(bad)}`,
      ).toBe(400);
    }
    // `null` is accepted only on PUT /api/auth/me/locale, rejected on code/invitations; missing `locale` rejected on PUT /me/locale.
    expect((await api.request('PUT', '/api/auth/me/locale', { cookie: owner, body: {} })).status).toBe(400);
    expect(
      (
        await api.request('POST', '/api/auth/code', {
          body: { email: 'nobody@example.test', locale: null },
          ip: freshIp(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api.request('POST', '/api/members/invitations', {
          cookie: owner,
          body: { email: 'x@example.test', role: 'member', locale: null },
        })
      ).status,
    ).toBe(400);
  });
});

describe('role guard (fiche 10)', () => {
  it('T10.9 every route the matrix reserves to the owner answers forbidden_role (403) to a member', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email, 'member');
    const cookie = await logIn(api, email);
    const routes = api.app.get(RouteDeclarations).routes;
    const ownerOnly = routes.filter((route) => route.action !== 'public' && !roleAllows('member', route.action));
    expect(ownerOnly.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
      expect.arrayContaining([
        'DELETE /api/members/:id',
        'DELETE /api/members/invitations/:id',
        'DELETE /api/projects/:slug',
        'DELETE /api/projects/:slug/compare-repos/:id',
        'DELETE /api/projects/:slug/tokens/:id',
        'PATCH /api/members/:id',
        'POST /api/members/invitations',
        'POST /api/projects',
        'POST /api/projects/:slug/compare-repos',
        'POST /api/projects/:slug/enrichment/trim',
        'POST /api/projects/:slug/sync',
        'POST /api/projects/:slug/tokens',
        'PUT /api/projects/:slug/highlighted-reports',
        'PUT /api/projects/:slug/mcp-server-name',
      ]),
    );
    // POST /api/projects/:slug/entitlement/check (`annotate`) and GET /api/settings/about (`read`) are allowed for both owner and member.
    expect(routes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          method: 'POST',
          path: '/api/projects/:slug/entitlement/check',
          action: 'annotate',
          nature: 'write',
        }),
        expect.objectContaining({
          method: 'GET',
          path: '/api/settings/about',
          action: 'read',
          nature: 'read',
        }),
      ]),
    );
    expect(roleAllows('member', 'annotate')).toBe(true);
    expect(roleAllows('owner', 'annotate')).toBe(true);
    for (const route of ownerOnly) {
      // A GET route that writes (returns of GitHub, fiche 11) takes no body.
      const response = await api.request(route.method, route.path.replace(/:[a-z]+/gi, '1'), {
        cookie,
        ...(route.method === 'GET' ? {} : { body: {} }),
      });
      if (GITHUB_RETURNS.includes(route.path)) {
        // The returns of GitHub are navigations: the same refusal, as a redirection to Réglages (fiche 11, #85).
        expect(response.status, route.path).toBe(303);
        expect(response.headers.get('location'), route.path).toBe('/settings/github?error=forbidden_role');
        continue;
      }
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      expect(await response.json()).toEqual({
        code: 'forbidden_role',
        message: 'Your role does not allow this action.',
      });
    }
  });

  it('T10.9 every self route answers the member as the owner', async () => {
    const api = await start();
    const email = newAddress();
    await addMember(email, 'member');
    const routes = api.app.get(RouteDeclarations).routes.filter((route) => route.action === 'self');
    expect(routes.map((route) => `${route.method} ${route.path}`).sort()).toEqual([
      'GET /api/auth/me',
      'POST /api/auth/logout',
      'PUT /api/auth/me/locale',
    ]);
    for (const address of [email, TEST_ROOT_EMAIL]) {
      const cookie = await logIn(api, address);
      expect((await api.request('GET', '/api/auth/me', { cookie })).status, address).toBe(200);
      expect((await api.request('PUT', '/api/auth/me/locale', { cookie, body: { locale: 'en' } })).status).toBe(200);
      expect((await api.request('POST', '/api/auth/logout', { cookie })).status, address).toBe(204);
    }
  });

  it('T10.9 a route without a declared action, or a POST route of nature read, stops the start-up', async () => {
    @Controller('api/undeclared')
    class Undeclared {
      @Get()
      get(): string {
        return 'never';
      }
    }
    @Module({ controllers: [Undeclared] })
    class UndeclaredModule {}

    @Controller('api/misdeclared')
    class Misdeclared {
      @Post()
      @RouteAction('read', 'read')
      post(): string {
        return 'never';
      }
    }
    @Module({ controllers: [Misdeclared] })
    class MisdeclaredModule {}

    for (const probe of [UndeclaredModule, MisdeclaredModule]) {
      await expect(bootstrapApi({ source: apiSource(db), port: 0, imports: [probe] })).rejects.toBeInstanceOf(
        RouteDeclarationError,
      );
    }
  });

  it('T10.10 removing or demoting the root member answers root_member_protected and changes nothing', async () => {
    const api = await start();
    const owner = await logIn(api, TEST_ROOT_EMAIL);
    const before = await memberRow(TEST_ROOT_EMAIL);
    if (before === undefined) throw new Error('no root member');
    for (const [method, body] of [
      ['DELETE', undefined],
      ['PATCH', { role: 'member' }],
    ] as const) {
      const response = await api.request(method, `/api/members/${before.id}`, { cookie: owner, body });
      expect(response.status, method).toBe(409);
      expect(await response.json()).toEqual({
        code: 'root_member_protected',
        message: 'The root member (ROOT_EMAIL) cannot be removed or demoted.',
      });
    }
    expect(await memberRow(TEST_ROOT_EMAIL)).toEqual(before);
    expect((await api.request('GET', '/api/auth/me', { cookie: owner })).status).toBe(200);
  });

  it('T22.17 an owner who is not the root member can become a member himself (« Devenir membre »); he can remove another owner who is not the root; the root member can be neither demoted nor removed: the server adds no other refusal', async () => {
    const api = await start();
    const self = newAddress('owner');
    const other = newAddress('owner');
    await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'owner'), ($2, 'owner')`, [self, other]);
    const cookie = await logIn(api, self);
    const [me, them, root] = [await memberRow(self), await memberRow(other), await memberRow(TEST_ROOT_EMAIL)];
    if (me === undefined || them === undefined || root === undefined) throw new Error('three members');
    for (const [method, body] of [
      ['PATCH', { role: 'member' }],
      ['DELETE', undefined],
    ] as const) {
      const refused = await api.request(method, `/api/members/${root.id}`, { cookie, body });
      expect([method, refused.status, ((await refused.json()) as { code: string }).code]).toEqual([
        method,
        409,
        'root_member_protected',
      ]);
    }
    expect((await api.request('DELETE', `/api/members/${them.id}`, { cookie })).status).toBe(204);
    expect(await memberRow(other)).toMatchObject({ status: 'removed' });
    const demoted = await api.request('PATCH', `/api/members/${me.id}`, { cookie, body: { role: 'member' } });
    expect(demoted.status, await demoted.clone().text()).toBe(204);
    expect(await memberRow(self)).toMatchObject({ role: 'member', status: 'active' });
    expect(await memberRow(TEST_ROOT_EMAIL)).toEqual(root);
  });
});
