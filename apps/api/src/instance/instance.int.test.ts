import { readFileSync } from 'node:fs';
import { jobQueues, settingsAboutViewSchema } from '@gitaudience/shared';
import { startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_PUBLIC_URL, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bootstrapApi } from '../entrypoints/api.js';
import { bootstrapWorker } from '../entrypoints/worker.js';

/**
 * Fiche 22 (v17, #122, #124, #131, #153): the version view of the instance
 * (`GET /api/settings/about`: version, `checkForUpdates`, fixture marker,
 * `Cache-Control: private, no-store`), `RELEASE_CHECK_ENABLED` on the api,
 * removal of `instance.release_check`, `latest_release*`, `/api/instance/*`
 * and `PUT /api/settings/source-url` (InstanceModule).
 */

let db: TestDatabase;
let sql: pg.Pool;
let api: TestApi;
let owner: string;
let member: string;
const MEMBER_EMAIL = 'colleague@example.test';

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  api = await startTestApi(db);
  owner = await logIn(api, TEST_ROOT_EMAIL);
  await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(api, MEMBER_EMAIL);
});
afterAll(async () => {
  await api.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(`UPDATE instance_settings SET fixture = NULL`);
});

/** The keys of the About view (#131, #153): nothing else is given. */
const ABOUT_KEYS = ['checkForUpdates', 'fixture', 'version'];

async function about(cookie = owner) {
  const response = await api.request('GET', '/api/settings/about', { cookie });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const raw = await response.text();
  expect(raw.toLowerCase()).not.toContain('agpl');
  const body: unknown = JSON.parse(raw);
  expect(Object.keys(z.record(z.string(), z.unknown()).parse(body)).sort()).toEqual(ABOUT_KEYS);
  return settingsAboutViewSchema.parse(body);
}

const apiVersion = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))).version;

describe('GET /api/settings/about and removal of /api/instance (fiche 22, #122, #124, #153)', () => {
  it('T22.1 gives the owner and the member exactly version, checkForUpdates (owner only) and fixture with Cache-Control: private, no-store; PUT /api/settings/source-url and /api/instance answer 404', async () => {
    expect(await about(owner)).toEqual({ version: apiVersion, checkForUpdates: true, fixture: null });
    expect(await about(member)).toEqual({ version: apiVersion, checkForUpdates: false, fixture: null });

    // The address of the code is no longer set (#131): its route is unknown, for the owner too.
    for (const cookie of [owner, member, undefined]) {
      const removed = await api.request('PUT', '/api/settings/source-url', {
        ...(cookie === undefined ? {} : { cookie }),
        body: { source_url: 'https://git.example.test/fork' },
      });
      expect(removed.status, String(cookie)).toBe(404);
      expect(await removed.json()).toMatchObject({ code: 'not_found' });
    }
    // After migrate, instance_settings has neither source_url nor latest_release* (#131, #137, #153).
    const { rows: removedColumns } = await sql.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'instance_settings'
          AND column_name IN ('source_url', 'latest_release', 'latest_release_checked_at')`,
    );
    expect(removedColumns).toEqual([]);

    // Old /api/instance* routes are gone (404 not_found).
    for (const [method, path, body] of [
      ['GET', '/api/instance', undefined],
      ['PUT', '/api/instance/source-url', { source_url: null }],
      ['PUT', '/api/instance/mcp-server-name', { mcp_server_name: 'ga' }],
      ['PUT', '/api/instance/highlighted-reports', { highlighted_reports: [] }],
    ] as const) {
      const removed = await api.request(method, path, { cookie: owner, ...(body === undefined ? {} : { body }) });
      expect(removed.status, `${method} ${path}`).toBe(404);
      expect(await removed.json()).toMatchObject({ code: 'not_found' });
    }
  });

  it('T22.1 answers unauthenticated without a session', async () => {
    const response = await api.request('GET', '/api/settings/about');
    expect(response.status).toBe(401);
  });

  it('T23.6 gives the marker of fictitious data when instance_settings.fixture is set', async () => {
    const marker = {
      scenario: 'dev',
      seed: 1,
      now: '2026-11-17T00:00:00.000Z',
      stage: 'full',
      generator_version: 7,
    };
    await sql.query('UPDATE instance_settings SET fixture = $1', [JSON.stringify(marker)]);
    expect((await about(member)).fixture).toEqual(marker);
  });

  it('answers with the defaults when the row of instance_settings is missing', async () => {
    const { rows } = await sql.query<{ saved: unknown }>('SELECT row_to_json(s) AS saved FROM instance_settings s');
    await sql.query('DELETE FROM instance_settings');
    try {
      expect(await about(member)).toEqual({ version: apiVersion, checkForUpdates: false, fixture: null });
    } finally {
      await sql.query(
        'INSERT INTO instance_settings SELECT * FROM json_populate_record(NULL::instance_settings, $1::json)',
        [JSON.stringify(rows[0]?.saved)],
      );
    }
  });

  it('T22.6 instance.release_check is removed from the job registry and worker schedules; GET /api/settings/about works without any project', async () => {
    expect('instance.release_check' in jobQueues).toBe(false);
    const fakeCheck = await startFakeCheck();
    const worker = await bootstrapWorker({
      source: workerSource(db),
      checkEndpoint: fakeCheck.endpoint,
    });
    try {
      const { rows } = await sql.query<{ name: string }>(
        `SELECT name FROM pgboss.schedule WHERE name = 'instance.release_check'`,
      );
      expect(rows).toEqual([]);
    } finally {
      await worker.close();
      await fakeCheck.close();
    }
    expect(await about(owner)).toEqual({ version: apiVersion, checkForUpdates: true, fixture: null });
  });

  it('T22.9 RELEASE_CHECK_ENABLED=false disables checkForUpdates even for an owner; DEMO_MODE=true always yields checkForUpdates=false even if RELEASE_CHECK_ENABLED=true is set', async () => {
    // 1. Real api with RELEASE_CHECK_ENABLED=false
    const disabledApi = await startTestApi(db, { env: { RELEASE_CHECK_ENABLED: 'false' } });
    try {
      const disabledOwner = await logIn(disabledApi, TEST_ROOT_EMAIL);
      const res = await disabledApi.request('GET', '/api/settings/about', { cookie: disabledOwner });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(settingsAboutViewSchema.parse(await res.json())).toEqual({
        version: apiVersion,
        checkForUpdates: false,
        fixture: null,
      });
    } finally {
      await disabledApi.close();
    }

    // 2. DEMO_MODE=true with RELEASE_CHECK_ENABLED=true present in env still returns checkForUpdates: false
    const marker = {
      scenario: 'demo',
      seed: 1,
      now: '2026-11-17T00:00:00.000Z',
      stage: 'full',
      generator_version: 7,
    };
    await sql.query('UPDATE instance_settings SET fixture = $1', [JSON.stringify(marker)]);
    const fakeCheck = await startFakeCheck();
    const demoApi = await bootstrapApi({
      source: {
        DATABASE_URL: db.url('api'),
        PUBLIC_URL: TEST_PUBLIC_URL,
        DEMO_MODE: 'true',
        RELEASE_CHECK_ENABLED: 'true',
        LOG_LEVEL: 'silent',
      },
      port: 0,
      consoleDir: null,
      checkEndpoint: fakeCheck.endpoint,
    });
    try {
      const base = (await demoApi.getUrl()).replace('[::1]', 'localhost').replace('127.0.0.1', 'localhost');
      const res = await fetch(`${base}/api/settings/about`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      const body = await res.text();
      expect(body.toLowerCase()).not.toContain('agpl');
      expect(settingsAboutViewSchema.parse(JSON.parse(body))).toEqual({
        version: apiVersion,
        checkForUpdates: false,
        fixture: marker,
      });

      // The demo refuses every write before routing, even on the removed route.
      const writeRes = await fetch(`${base}/api/settings/source-url`, {
        method: 'PUT',
        headers: { Origin: TEST_PUBLIC_URL, 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_url: 'https://git.example.test/fork' }),
      });
      expect(writeRes.status).toBe(403);
      expect(await writeRes.json()).toMatchObject({ code: 'demo_read_only' });
    } finally {
      await demoApi.close();
      await fakeCheck.close();
    }
  });
});
