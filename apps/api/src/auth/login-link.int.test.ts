import { RecordingMailer, sessionCookieOf, startTestApi, TEST_NOW, type TestApi } from '@test/support/api.js';
import { apiSource } from '@test/support/env.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loginLinkCommand } from './login-link.js';

const PUBLIC_URL = 'http://localhost:3000';
const EMAIL = 'rescue@example.test';

let db: TestDatabase;
let sql: pg.Pool;
let api: TestApi;
const mailer = new RecordingMailer();
/** The logs of the api, at the most detailed level: opening a link must not leave its token there. */
const apiLogs: string[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('migrate');
  await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [EMAIL]);
  // No SMTP: every sending fails, and the link must not need it.
  mailer.failures = Number.POSITIVE_INFINITY;
  api = await startTestApi(db, {
    mailer,
    env: { LOG_LEVEL: 'trace' },
    logDestination: { write: (line: string) => void apiLogs.push(line) },
  });
});
afterEach(() => {
  api.clock.set(TEST_NOW);
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

interface Run {
  code: number;
  out: string;
  err: string;
  logs: string;
}

async function run(args: string[], now = TEST_NOW): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const logs: string[] = [];
  const code = await loginLinkCommand(args, apiSource(db, { PUBLIC_URL, LOG_LEVEL: 'trace' }), {
    stdout: { write: (text: string) => void out.push(text) },
    stderr: { write: (text: string) => void err.push(text) },
    logDestination: { write: (line: string) => void logs.push(line) },
    now: () => now,
  });
  return { code, out: out.join(''), err: err.join(''), logs: logs.join('') };
}

function linkOf(output: string): string {
  const link = output.match(/http\S+/)?.[0];
  if (link === undefined) throw new Error('no link printed');
  return link;
}

describe('gitaudience login-link (fiche 10, rescue)', () => {
  it('T10.8 prints a link that logs in without SMTP, once; the logs hold neither the link, nor the token, nor the address', async () => {
    const result = await run([' Rescue@Example.test ']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('do not paste it into a messaging app');
    const link = linkOf(result.out);
    expect(link.startsWith(`${PUBLIC_URL}/api/auth/link?token=`)).toBe(true);
    const token = new URL(link).searchParams.get('token') ?? '';
    expect(token.length).toBeGreaterThanOrEqual(40);

    expect(result.logs).toContain('login-link created');
    const { rows } = await sql.query<{ id: number }>('SELECT id FROM members WHERE email = $1', [EMAIL]);
    expect(JSON.parse(result.logs.trim().split('\n').at(-1) ?? '{}')).toMatchObject({ memberId: rows[0]?.id });
    for (const secret of [link, token, EMAIL, 'Rescue@Example.test']) expect(result.logs).not.toContain(secret);
    const { rows: stored } = await sql.query('SELECT * FROM login_codes WHERE kind = $1', ['link']);
    expect(JSON.stringify(stored)).not.toContain(token);

    const path = link.slice(PUBLIC_URL.length);
    const first = await api.request('GET', path);
    expect(first.status).toBe(303);
    expect(first.headers.get('location')).toBe('/');
    const cookie = sessionCookieOf(first);
    expect(await (await api.request('GET', '/api/auth/me', { cookie })).json()).toMatchObject({ email: EMAIL });
    expect(mailer.sent).toEqual([]);
    const opening = apiLogs.join('');
    expect(opening).toContain('/api/auth/link');
    for (const secret of [token, encodeURIComponent(token), 'token=', EMAIL]) expect(opening).not.toContain(secret);

    const second = await api.request('GET', path);
    expect(second.status).toBe(303);
    expect(second.headers.get('location')).toBe('/login?error=invalid_code');
    expect(sessionCookieOf(second)).toBeNull();
  });

  it('T10.8 a link expires after 15 minutes', async () => {
    const link = linkOf((await run([EMAIL])).out);
    api.clock.advance(15 * 60_000);
    const response = await api.request('GET', link.slice(PUBLIC_URL.length));
    expect(response.headers.get('location')).toBe('/login?error=invalid_code');
    expect(sessionCookieOf(response)).toBeNull();
  });

  it('T10.8 refuses an address that is not an active member, without repeating it, and writes nothing', async () => {
    const before = await sql.query('SELECT count(*) FROM login_codes');
    const result = await run(['stranger@example.test']);
    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    expect(`${result.err}${result.logs}`).not.toContain('stranger@example.test');
    expect(result.err).toContain('no active member');
    expect((await sql.query('SELECT count(*) FROM login_codes')).rows).toEqual(before.rows);
  });

  it('T10.8 refuses a missing or malformed address', async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(['not-an-address'])).code).toBe(2);
  });
});
