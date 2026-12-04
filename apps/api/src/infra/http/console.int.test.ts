import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@gitaudience/db';
import { runSeed } from '@gitaudience/fixtures';
import { startTestApi, type TestApi } from '@test/support/api.js';
import { demoApiSource } from '@test/support/env.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../../entrypoints/api.js';

const INDEX = '<!doctype html><html><head><title>GitAudience</title></head><body><div id="root"></div></body></html>';
const SCRIPT = 'console.log("console");';
const PROD_META = '<meta name="gitaudience-check-origin" content="https://check.gitaudience.com">';
const PROD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://check.gitaudience.com https://gravatar.com https://avatars.githubusercontent.com; connect-src 'self' https://check.gitaudience.com; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

/** In demo mode, no avatar of a person is ever shown (#140): neither Gravatar nor GitHub in `img-src`. */
const DEMO_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://check.gitaudience.com; connect-src 'self' https://check.gitaudience.com; frame-ancestors 'none'; object-src 'none'; base-uri 'self'";

let db: TestDatabase;
let dir: string;
let api: TestApi;

beforeAll(async () => {
  db = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), 'gitaudience-console-'));
  await mkdir(join(dir, 'assets'));
  await writeFile(join(dir, 'index.html'), INDEX);
  await writeFile(join(dir, 'assets', 'app.js'), SCRIPT);
  api = await startTestApi(db, { consoleDir: dir });
});
afterAll(async () => {
  await api.close();
  await db.drop();
  await rm(dir, { recursive: true, force: true });
});

describe('the console served by the api (fiche 00)', () => {
  it('T00.12 GET / and a route of the application receive index.html', async () => {
    for (const path of ['/', '/login', '/login?invitation=abc', '/some/screen', '/index.html']) {
      const response = await api.request('GET', path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get('content-type'), path).toContain('text/html');
      const html = await response.text();
      expect(html, path).toContain('<div id="root"></div>');
      expect(html, path).toContain(PROD_META);
    }
  });

  it('T04.29 console HTML responses include the exact Content-Security-Policy and gitaudience-check-origin meta of https://check.gitaudience.com, whatever CHECK_TARGET says', async () => {
    const prodResponse = await api.request('GET', '/p/orbit');
    expect(prodResponse.status).toBe(200);
    expect(prodResponse.headers.get('content-security-policy')).toBe(PROD_CSP);
    expect(await prodResponse.text()).toContain(PROD_META);

    const ignoredApi = await startTestApi(db, { consoleDir: dir, env: { CHECK_TARGET: 'dev' } });
    try {
      const response = await ignoredApi.request('GET', '/p/orbit');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-security-policy')).toBe(PROD_CSP);
      const html = await response.text();
      expect(html).toContain(PROD_META);
      expect(html).not.toContain('checkdev');
    } finally {
      await ignoredApi.close();
    }
  });

  it('T04.29 in demo mode, the Content-Security-Policy allows neither https://gravatar.com nor https://avatars.githubusercontent.com (#140)', async () => {
    const demoDb = await createTestDatabase();
    try {
      await runSeed(createDb(demoDb.pool('worker')), {
        scenario: 'demo',
        seed: 1,
        now: new Date('2026-11-18T00:00:00.000Z'),
        people: 50,
        stage: 'full',
        reset: false,
      });
      const demoApp = await bootstrapApi({ source: demoApiSource(demoDb), port: 0, consoleDir: dir });
      try {
        const origin = (await demoApp.getUrl()).replace('[::1]', 'localhost');
        for (const path of ['/p/n8n', '/p/n8n/stargazers', '/login']) {
          const response = await fetch(`${origin}${path}`);
          expect(response.status, path).toBe(200);
          expect(response.headers.get('content-security-policy'), path).toBe(DEMO_CSP);
          expect(await response.text(), path).toContain(PROD_META);
        }
      } finally {
        await demoApp.close();
      }
    } finally {
      await demoDb.drop();
    }
  }, 120_000);

  it('T00.12 an existing static file is served as itself', async () => {
    const response = await api.request('GET', '/assets/app.js');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('javascript');
    expect(await response.text()).toBe(SCRIPT);
  });

  it('T00.12 an unknown route under /api/* receives not_found (404), never index.html', async () => {
    for (const [method, path] of [
      ['GET', '/api/unknown'],
      ['GET', '/api'],
      ['POST', '/api/unknown/route'],
    ] as const) {
      const response = await api.request(method, path, method === 'POST' ? { body: {} } : {});
      expect(response.status, path).toBe(404);
      expect(await response.json(), path).toEqual({ code: 'not_found', message: 'Not found.' });
    }
  });

  it('T00.12 /.well-known/* receives not_found (404, REST body), never index.html, whatever the method (#88)', async () => {
    for (const [method, path] of [
      ['GET', '/.well-known/oauth-protected-resource'],
      ['GET', '/.well-known/oauth-authorization-server'],
      ['GET', '/.well-known/oauth-protected-resource/mcp'],
      ['POST', '/.well-known/oauth-authorization-server'],
    ] as const) {
      const response = await api.request(method, path, method === 'POST' ? { body: {} } : {});
      expect(response.status, path).toBe(404);
      expect(await response.json(), path).toEqual({ code: 'not_found', message: 'Not found.' });
    }
  });

  it('T00.12 another method outside the api receives 404', async () => {
    const response = await api.request('POST', '/some/screen', { body: {} });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toBe(INDEX);
  });

  it('T00.12 the routes of the api keep their answer', async () => {
    expect(await (await api.request('GET', '/health')).json()).toEqual({ status: 'ok' });
    expect(await (await api.request('GET', '/robots.txt')).text()).toBe('User-agent: *\nDisallow: /\n');
    expect((await api.request('GET', '/api/auth/me')).status).toBe(401);
  });
});
