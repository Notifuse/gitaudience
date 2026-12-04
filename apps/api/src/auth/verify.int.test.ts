import { authRules } from '@gitaudience/shared';
import { codeOf, freshIp, sessionCookieOf, startTestApi, type TestApi } from '@test/support/api.js';
import { apiSource } from '@test/support/env.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loginLinkCommand } from './login-link.js';
import { LoginSecrets } from './secrets.js';

/**
 * Verification of a code (fiche 10, #83): the cap of failures by address + IP
 * and by address, the same SQL work for any address, and concurrency.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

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

interface Started {
  api: TestApi;
  logs: string[];
}

/**
 * The logs of the apis of this file. nestjs-pino keeps, for the logs written
 * outside a request, the logger of the first app of the process: every app
 * of the file writes here, and each test starts from an empty list.
 */
const logs: string[] = [];

async function start(): Promise<Started> {
  logs.length = 0;
  const api = await startTestApi(db, {
    env: { LOG_LEVEL: 'trace' },
    logDestination: { write: (line: string) => void logs.push(line) },
  });
  apis.push(api);
  return { api, logs };
}

let addressCounter = 0;
function newAddress(prefix = 'someone'): string {
  addressCounter += 1;
  return `${prefix}${addressCounter}@example.test`;
}

async function addMember(email: string): Promise<void> {
  await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [email]);
}

/** Requests a code for an address from a fresh IP and returns the code emailed. */
async function codeFor(api: TestApi, email: string): Promise<string> {
  const requested = await api.request('POST', '/api/auth/code', { body: { email }, ip: freshIp() });
  expect(requested.status).toBe(202);
  await api.mailsSent();
  return codeOf(api.mailer.to(email).at(-1));
}

function wrongOf(code: string): string {
  return code === '000000' ? '111111' : '000000';
}

function verify(api: TestApi, email: string, code: string, ip: string) {
  return api.request('POST', '/api/auth/verify', { body: { email, code }, ip });
}

async function attemptsOf(email: string): Promise<number[]> {
  const { rows } = await sql.query<{ attempts: number }>(
    `SELECT attempts FROM login_codes WHERE email = $1 AND kind = 'code' ORDER BY id`,
    [email],
  );
  return rows.map((row) => row.attempts);
}

async function sessionsOf(email: string): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM sessions s JOIN members m ON m.id = s.member_id WHERE m.email = $1',
    [email],
  );
  return rows[0]?.n ?? 0;
}

const RATE_LIMITED = '429 {"code":"rate_limited","message":"Too many requests. Try again later."}';

async function statusAndBody(response: Response): Promise<string> {
  return `${response.status} ${await response.text()}`;
}

describe('limits of the verification (fiche 10, #83)', () => {
  it('T10.16 the 11th failure in an hour for an address and an IP is refused, for an unknown address as for a member, even with the right code; another IP is still verified; an hour later the pair is free', async () => {
    const { api } = await start();
    const member = newAddress('member');
    await addMember(member);
    const stranger = newAddress('stranger');
    const ip = freshIp();
    for (const email of [member, stranger]) {
      for (let n = 0; n < authRules.verifyFailuresPerAddressAndIp.limit; n += 1) {
        expect((await verify(api, email, '123456', ip)).status).toBe(401);
      }
    }
    const code = await codeFor(api, member);
    const refusals = [
      await statusAndBody(await verify(api, member, code, ip)),
      await statusAndBody(await verify(api, stranger, '123456', ip)),
    ];
    expect(refusals).toEqual([RATE_LIMITED, RATE_LIMITED]);
    expect(await attemptsOf(member)).toEqual([0]);

    const elsewhere = await verify(api, member, code, freshIp());
    expect(elsewhere.status).toBe(200);

    api.clock.advance(HOUR);
    const next = await codeFor(api, member);
    expect((await verify(api, member, next, ip)).status).toBe(200);
  });

  it('T10.16 after 50 failures in a day for an address, over several IPs, every verification of it is refused, even with the right code from a new IP, without a log line; login-link still works; a day later the address is free', async () => {
    const { api, logs } = await start();
    const member = newAddress('capped');
    await addMember(member);
    const perIp = authRules.verifyFailuresPerAddressAndIp.limit;
    for (let failures = 0; failures < authRules.verifyFailuresPerAddress.limit; failures += perIp) {
      const ip = freshIp();
      for (let n = 0; n < perIp; n += 1) expect((await verify(api, member, '123456', ip)).status).toBe(401);
    }
    const code = await codeFor(api, member);
    expect(await statusAndBody(await verify(api, member, code, freshIp()))).toBe(RATE_LIMITED);
    // A refusal is not a failure: more refusals change nothing, and the log line is written once.
    for (let n = 0; n < 3; n += 1) expect((await verify(api, member, code, freshIp())).status).toBe(429);
    expect(await attemptsOf(member)).toEqual([0]);
    await api.mailsSent();
    expect(logs.filter((line) => line.includes('"level":40'))).toEqual([]);
    expect(logs.join('')).not.toContain(member);

    // The rescue link is outside these limits.
    const out: string[] = [];
    const exit = await loginLinkCommand([member], apiSource(db, { PUBLIC_URL: 'http://localhost:3000' }), {
      stdout: { write: (text: string) => void out.push(text) },
      stderr: { write: () => undefined },
      logDestination: { write: () => undefined },
      now: () => api.clock.now(),
    });
    expect(exit).toBe(0);
    const link = out.join('').match(/http:\/\/localhost:3000(\S+)/)?.[1] ?? '';
    const opened = await api.request('GET', link);
    expect(opened.headers.get('location')).toBe('/');
    expect(sessionCookieOf(opened)).not.toBeNull();

    api.clock.advance(DAY);
    const next = await codeFor(api, member);
    expect((await verify(api, member, next, freshIp())).status).toBe(200);
  });

  it('T10.16 a successful login does not reset the failures of an address', async () => {
    const { api } = await start();
    const member = newAddress('member');
    await addMember(member);
    const ip = freshIp();
    const limit = authRules.verifyFailuresPerAddressAndIp.limit;
    for (let n = 0; n < limit - 1; n += 1) expect((await verify(api, member, '123456', ip)).status).toBe(401);
    const code = await codeFor(api, member);
    expect((await verify(api, member, code, ip)).status).toBe(200);
    expect((await verify(api, member, '123456', ip)).status).toBe(401);
    expect((await verify(api, member, '123456', ip)).status).toBe(429);
  });
});

/** Records the SQL text sent by every pg client of this process while `run` runs (the api shares the process). */
async function recordSql(run: () => Promise<unknown>): Promise<string[]> {
  const texts: string[] = [];
  const original = pg.Client.prototype.query;
  // The query method is overloaded; the wrapper only reads the text of its first argument and forwards every argument.
  const wrapped = function (this: pg.Client, ...args: unknown[]) {
    const first = args[0];
    const text = typeof first === 'string' ? first : (first as { text?: unknown } | null)?.text;
    if (typeof text === 'string' && !text.includes('pgboss')) texts.push(text);
    return Reflect.apply(original, this, args);
  };
  pg.Client.prototype.query = wrapped as typeof original;
  try {
    await run();
  } finally {
    pg.Client.prototype.query = original;
  }
  return texts;
}

describe('the same work for any address (fiche 10, #83)', () => {
  it('T10.15 a wrong code makes the same SQL statements for an unknown address, an address without a code and a member with a valid code', async () => {
    const { api } = await start();
    const withCode = newAddress('member');
    await addMember(withCode);
    const code = await codeFor(api, withCode);
    const withoutCode = newAddress('member');
    await addMember(withoutCode);
    const unknown = newAddress('stranger');

    const hmac = vi.spyOn(api.app.get(LoginSecrets), 'codeHmac');
    const statements: string[][] = [];
    for (const email of [unknown, withoutCode, withCode]) {
      hmac.mockClear();
      statements.push(
        await recordSql(async () => {
          expect((await verify(api, email, wrongOf(code), freshIp())).status).toBe(401);
        }),
      );
      expect(hmac, email).toHaveBeenCalledWith(email, wrongOf(code));
    }
    hmac.mockRestore();
    expect(statements[0]?.length).toBeGreaterThan(0);
    expect(statements[1]).toEqual(statements[0]);
    expect(statements[2]).toEqual(statements[0]);
    expect(await attemptsOf(withCode)).toEqual([1]);
  });
});

describe('concurrency of the verification and of the link (fiche 10, #83)', () => {
  it('T10.17 two simultaneous verifications of the right code: one 200, one session', async () => {
    const { api } = await start();
    const member = newAddress('member');
    await addMember(member);
    const code = await codeFor(api, member);
    const answers = await Promise.all([verify(api, member, code, freshIp()), verify(api, member, code, freshIp())]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401]);
    expect(await sessionsOf(member)).toBe(1);
  });

  it('T10.17 eight wrong codes in parallel leave attempts at 5; the right code is refused afterwards', async () => {
    const { api } = await start();
    const member = newAddress('member');
    await addMember(member);
    const code = await codeFor(api, member);
    const answers = await Promise.all(Array.from({ length: 8 }, () => verify(api, member, wrongOf(code), freshIp())));
    expect(answers.every((answer) => answer.status === 401)).toBe(true);
    expect(await attemptsOf(member)).toEqual([authRules.codeMaxAttempts]);
    expect((await verify(api, member, code, freshIp())).status).toBe(401);
    expect(await sessionsOf(member)).toBe(0);
  });

  it('T10.17 two simultaneous openings of the same rescue link: one session', async () => {
    const { api } = await start();
    const member = newAddress('member');
    await addMember(member);
    const out: string[] = [];
    await loginLinkCommand([member], apiSource(db, { PUBLIC_URL: 'http://localhost:3000' }), {
      stdout: { write: (text: string) => void out.push(text) },
      stderr: { write: () => undefined },
      logDestination: { write: () => undefined },
      now: () => api.clock.now(),
    });
    const link = out.join('').match(/http:\/\/localhost:3000(\S+)/)?.[1] ?? '';
    const answers = await Promise.all([api.request('GET', link), api.request('GET', link)]);
    expect(answers.map((answer) => answer.headers.get('location')).sort()).toEqual(['/', '/login?error=invalid_code']);
    expect(await sessionsOf(member)).toBe(1);
  });
});
