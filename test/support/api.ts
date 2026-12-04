import { checkRepoUrl } from '@gitaudience/shared';
import { type BootstrapApiOptions, bootstrapApi } from '../../apps/api/src/entrypoints/api.js';
import type { Clock } from '../../apps/api/src/infra/clock/clock.js';
import { type Mailer, type MailMessage, MailOutbox } from '../../apps/api/src/infra/mail/mail.module.js';
import type { CheckEndpoint } from '../../apps/api/src/projects/check-endpoints.js';
import { type FakeCheckServer, startFakeCheck } from '../fake-check/server.js';
import { apiSource } from './env.js';
import type { TestDatabase } from './postgres/database.js';

/** An injected clock that tests move by hand (AGENTS.md §6: no test depends on the time). */
export class TestClock implements Clock {
  private monoMs = 0;

  constructor(private current: Date) {}

  now(): Date {
    return new Date(this.current);
  }

  monotonicMs(): number {
    return this.monoMs;
  }

  /** Moves wall clock by `ms`; advances monotonic clock by `ms` when `ms > 0` (never decreases). */
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
    if (ms > 0) this.monoMs += ms;
  }

  /** Sets wall clock; advances monotonic clock if moving forward, never decreases it. */
  set(date: Date): void {
    const delta = date.getTime() - this.current.getTime();
    this.current = new Date(date);
    if (delta > 0) this.monoMs += delta;
  }

  /** Moves ONLY the wall clock (leaves monotonic clock untouched, e.g. NTP jump/rollback in T26.14). */
  setWall(date: Date): void {
    this.current = new Date(date);
  }

  /** Moves ONLY the monotonic clock forward (leaves wall clock frozen, e.g. T26.14). */
  advanceMonotonic(ms: number): void {
    if (ms < 0) throw new Error('monotonic clock cannot move backward');
    this.monoMs += ms;
  }

  /** Resets both wall and monotonic clocks (test harness reset). */
  reset(date: Date): void {
    this.current = new Date(date);
    this.monoMs = 0;
  }
}

/** A mailer that keeps the emails instead of sending them; it can fail a number of times. */
export class RecordingMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  failures = 0;
  attempts = 0;

  async send(message: MailMessage): Promise<void> {
    this.attempts += 1;
    if (this.failures > 0) {
      this.failures -= 1;
      throw Object.assign(new Error(`550 mailbox unavailable: ${message.to}`), { code: 'EENVELOPE' });
    }
    this.sent.push(message);
  }

  to(address: string): MailMessage[] {
    return this.sent.filter((message) => message.to === address);
  }
}

/** The 6-digit code of a login email. */
export function codeOf(message: MailMessage | undefined): string {
  const match = message?.text.match(/\b(\d{6})\b/);
  if (match?.[1] === undefined) throw new Error('no code in this email');
  return match[1];
}

export const TEST_PUBLIC_URL = 'http://localhost:3000';
export const TEST_ROOT_EMAIL = 'owner@example.test';

export interface RequestOptions {
  body?: unknown;
  cookie?: string | null;
  /** Origin header: PUBLIC_URL by default for a write, none for GET; null to leave it out. */
  origin?: string | null;
  /** X-Forwarded-For (read with TRUST_PROXY = 1). */
  ip?: string;
  /** Other headers, as a browser sends them (Referer…). */
  headers?: Record<string, string>;
}

export interface TestApi {
  app: Awaited<ReturnType<typeof bootstrapApi>>;
  base: string;
  mailer: RecordingMailer;
  clock: TestClock;
  /** Waits until the emails queued after the responses are sent. */
  mailsSent(): Promise<void>;
  request(method: string, path: string, options?: RequestOptions): Promise<Response>;
  close(): Promise<void>;
}

export interface StartOptions {
  env?: Record<string, string | undefined>;
  clock?: TestClock;
  mailer?: RecordingMailer;
  imports?: BootstrapApiOptions['imports'];
  consoleDir?: string | null;
  logDestination?: BootstrapApiOptions['logDestination'];
  mcp?: BootstrapApiOptions['mcp'];
  ids?: BootstrapApiOptions['ids'];
  /**
   * Custom `checkEndpoint` for entitlement tests.
   * - `undefined` (default): starts a local DB-backed `FakeCheck` signing `badge` for every project in `db`
   *   so unrelated integration tests never hit the network;
   * - `null`: uses the single hardcoded production endpoint (never overridden);
   * - `CheckEndpoint`: injects the caller's `FakeCheck` endpoint.
   */
  checkEndpoint?: CheckEndpoint | null;
}

export const TEST_NOW = new Date('2026-11-17T09:00:00.000Z');

async function startDefaultFakeCheck(db: TestDatabase, clock: TestClock): Promise<FakeCheckServer> {
  return startFakeCheck({
    now: () => clock.now(),
    fallback: async (repoUrl) => {
      const pool = db.pool('superuser');
      const { rows } = await pool.query<{
        repo_github_id: string | number;
        repo_owner_github_id: string | number;
        stargazer_count_api: number | null;
        repo_full_name: string;
        local_stars: number;
      }>(
        `SELECT g.github_id AS repo_github_id,
                p.repo_owner_github_id,
                p.stargazer_count_api,
                p.repo_full_name,
                ((SELECT count(*)::int FROM people pe WHERE pe.project_id = p.id AND pe.in_audience AND pe.gone_at IS NULL)
                 + (SELECT count(*)::int FROM excluded_people ep WHERE ep.project_id = p.id))::int AS local_stars
         FROM projects p
         JOIN github_repos g ON g.id = p.github_repo_id`,
      );
      const match = rows.find((row) => checkRepoUrl(row.repo_full_name) === repoUrl);
      if (match === undefined) return null;
      return {
        repoId: Number(match.repo_github_id),
        ownerId: Number(match.repo_owner_github_id),
        stargazerCount: Math.max(match.local_stars, match.stargazer_count_api ?? 0),
        status: 'badge',
      };
    },
  });
}

/** The api of a test database, its clock and mailer injected; TRUST_PROXY = 1 so that tests choose their IP. */
export async function startTestApi(db: TestDatabase, options: StartOptions = {}): Promise<TestApi> {
  const clock = options.clock ?? new TestClock(TEST_NOW);
  const mailer = options.mailer ?? new RecordingMailer();
  const autoFakeCheck = options.checkEndpoint === undefined ? await startDefaultFakeCheck(db, clock) : null;
  const checkEndpoint = options.checkEndpoint === null ? undefined : (options.checkEndpoint ?? autoFakeCheck?.endpoint);
  let app: Awaited<ReturnType<typeof bootstrapApi>>;
  try {
    app = await bootstrapApi({
      source: apiSource(db, {
        PUBLIC_URL: TEST_PUBLIC_URL,
        ROOT_EMAIL: TEST_ROOT_EMAIL,
        TRUST_PROXY: '1',
        ...options.env,
      }),
      port: 0,
      clock,
      mailer,
      consoleDir: options.consoleDir ?? null,
      ...(options.imports === undefined ? {} : { imports: options.imports }),
      ...(options.logDestination === undefined ? {} : { logDestination: options.logDestination }),
      ...(options.mcp === undefined ? {} : { mcp: options.mcp }),
      ...(options.ids === undefined ? {} : { ids: options.ids }),
      ...(checkEndpoint === undefined ? {} : { checkEndpoint }),
    });
  } catch (error) {
    if (autoFakeCheck !== null) await autoFakeCheck.close();
    throw error;
  }
  const base = (await app.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
  const outbox = app.get(MailOutbox);
  return {
    app,
    base,
    mailer,
    clock,
    mailsSent: () => outbox.idle(),
    request(method, path, request = {}) {
      const headers: Record<string, string> = { ...request.headers };
      const write = method !== 'GET' && method !== 'HEAD';
      const origin = request.origin === undefined ? (write ? TEST_PUBLIC_URL : null) : request.origin;
      if (origin !== null) headers.Origin = origin;
      if (request.cookie) headers.Cookie = request.cookie;
      if (request.ip !== undefined) headers['X-Forwarded-For'] = request.ip;
      if (request.body !== undefined) headers['Content-Type'] = 'application/json';
      return fetch(`${base}${path}`, {
        method,
        headers,
        redirect: 'manual',
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      });
    },
    async close() {
      await app.close();
      if (autoFakeCheck !== null) await autoFakeCheck.close();
    },
  };
}

/** `name=value` of the session cookie set by a response, or null. */
export function sessionCookieOf(response: Response): string | null {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(';');
    if (pair?.startsWith('gitaudience_session=') && pair !== 'gitaudience_session=') return pair;
  }
  return null;
}

let ipCounter = 0;

/** A new client address, so that a test stays under the limit by IP (20 per hour). */
export function freshIp(): string {
  ipCounter += 1;
  return `10.${Math.floor(ipCounter / 250) % 250}.${ipCounter % 250}.1`;
}

/** Logs an address in through the real flow (code requested, emailed, verified) and returns its cookie. */
export async function logIn(api: TestApi, email: string): Promise<string> {
  const ip = freshIp();
  const requested = await api.request('POST', '/api/auth/code', { body: { email }, ip });
  if (requested.status !== 202) throw new Error(`code request answered ${requested.status}`);
  await api.mailsSent();
  const code = codeOf(api.mailer.to(email).at(-1));
  const verified = await api.request('POST', '/api/auth/verify', { body: { email, code }, ip });
  const cookie = sessionCookieOf(verified);
  if (verified.status !== 200 || cookie === null) throw new Error(`verify answered ${verified.status}`);
  return cookie;
}
