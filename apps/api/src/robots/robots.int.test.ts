import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@gitaudience/db';
import { runSeed } from '@gitaudience/fixtures';
import {
  CONSOLE_ASSETS_PREFIX,
  DEMO_PROJECT_SLUG,
  demoIndexableApiRules,
  isAllowedByRobotsTxt,
} from '@gitaudience/shared';
import type { INestApplication } from '@nestjs/common';
import { apiSource, demoApiSource } from '@test/support/env.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';

let db: TestDatabase;
let app: INestApplication;

beforeAll(async () => {
  db = await createTestDatabase();
  app = await bootstrapApi({ source: apiSource(db), port: 0 });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('GET /robots.txt (fiche 00, fiche 23)', () => {
  it('T23.21 outside demo mode, GET /robots.txt answers text/plain User-agent: * and Disallow: /, without a session', async () => {
    const response = await fetch(`${(await app.getUrl()).replace('[::1]', 'localhost')}/robots.txt`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/plain\b/);
    expect(await response.text()).toBe('User-agent: *\nDisallow: /\n');
  });

  it('T23.21 in demo mode: X-Robots-Tag by path, on /api/* and /index.html, and RFC 9309 safe robots.txt on /p/n8n', async () => {
    const demoDb = await createTestDatabase();
    const consoleDir = mkdtempSync(join(tmpdir(), 'gitaudience-robots-'));
    let demoApp: INestApplication | null = null;
    try {
      mkdirSync(join(consoleDir, 'assets'), { recursive: true });
      writeFileSync(join(consoleDir, 'index.html'), '<!doctype html><html><head></head><body>demo</body></html>');
      writeFileSync(join(consoleDir, 'assets', 'app.js'), 'console.log("ok");');
      writeFileSync(join(consoleDir, 'favicon.ico'), 'icon');

      await runSeed(createDb(demoDb.pool('worker')), {
        scenario: 'demo',
        seed: 1,
        now: new Date('2026-11-18T00:00:00.000Z'),
        people: 200,
        stage: 'full',
        reset: false,
      });

      demoApp = await bootstrapApi({
        source: demoApiSource(demoDb),
        port: 0,
        consoleDir,
      });
      const origin = (await demoApp.getUrl()).replace('[::1]', 'localhost');

      // 1. GET /robots.txt: text/plain, no X-Robots-Tag, never Allow: /p/*, exact rules on /p/n8n.
      const robotsRes = await fetch(`${origin}/robots.txt`);
      expect(robotsRes.status).toBe(200);
      expect(robotsRes.headers.get('content-type')).toMatch(/^text\/plain\b/);
      expect(robotsRes.headers.get('x-robots-tag')).toBeNull();
      const robotsTxt = await robotsRes.text();
      expect(robotsTxt).toContain('User-agent: *');
      expect(robotsTxt).toContain('Disallow: /');
      expect(robotsTxt).not.toContain('Allow: /p/*');
      expect(robotsTxt).toContain(`Allow: ${CONSOLE_ASSETS_PREFIX}`);
      for (const apiRule of demoIndexableApiRules(DEMO_PROJECT_SLUG)) {
        expect(robotsTxt).toContain(`Allow: ${apiRule}`);
      }

      // 2. Indexable paths return index.html WITHOUT X-Robots-Tag and ARE allowed by robots.txt.
      const indexablePaths = [
        '/',
        `/p/${DEMO_PROJECT_SLUG}`,
        `/p/${DEMO_PROJECT_SLUG}/`,
        `/p/${DEMO_PROJECT_SLUG}/overlap`,
        `/p/${DEMO_PROJECT_SLUG}/companies`,
        `/p/${DEMO_PROJECT_SLUG}/companies/acme.example`,
      ];
      for (const path of indexablePaths) {
        const res = await fetch(`${origin}${path}`);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('content-type'), path).toMatch(/^text\/html\b/);
        expect(res.headers.get('x-robots-tag'), path).toBeNull();
        expect(isAllowedByRobotsTxt(robotsTxt, path), `robots allows ${path}`).toBe(true);
      }

      // 3. Non-indexable paths (and indexable paths + extra segment, and /index.html) return index.html WITH X-Robots-Tag: noindex and are DISALLOWED by robots.txt.
      const nonIndexablePaths = [
        `/p/${DEMO_PROJECT_SLUG}/repos`,
        `/p/${DEMO_PROJECT_SLUG}/repos/42`,
        `/p/${DEMO_PROJECT_SLUG}/geo`,
        `/p/${DEMO_PROJECT_SLUG}/profiles`,
        `/p/${DEMO_PROJECT_SLUG}/profiles/1`,
        `/p/${DEMO_PROJECT_SLUG}/people/42`,
        `/p/${DEMO_PROJECT_SLUG}/stargazers`,
        `/p/${DEMO_PROJECT_SLUG}/settings`,
        `/p/${DEMO_PROJECT_SLUG}/review`,
        `/p/${DEMO_PROJECT_SLUG}/enrichment`,
        `/p/${DEMO_PROJECT_SLUG}/instructions`,
        '/projects/new',
        '/settings/about',
        '/unknown-route',
        '/index.html',
        `/p/${DEMO_PROJECT_SLUG}/geo/extra`,
        `/p/${DEMO_PROJECT_SLUG}/overlap/extra`,
        `/p/${DEMO_PROJECT_SLUG}/repos/42/extra`,
        `/p/${DEMO_PROJECT_SLUG}/companies/acme.example/extra`,
      ];
      for (const path of nonIndexablePaths) {
        const res = await fetch(`${origin}${path}`);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('content-type'), path).toMatch(/^text\/html\b/);
        expect(res.headers.get('x-robots-tag'), path).toBe('noindex');
        expect(isAllowedByRobotsTxt(robotsTxt, path), `robots disallows ${path}`).toBe(false);
      }
      // HEAD on dedicated profile pages also returns X-Robots-Tag: noindex (#150); sidebar reports/profiles stays allowed.
      for (const path of [`/p/${DEMO_PROJECT_SLUG}/profiles`, `/p/${DEMO_PROJECT_SLUG}/profiles/1`]) {
        const head = await fetch(`${origin}${path}`, { method: 'HEAD' });
        expect(head.status, `HEAD ${path}`).toBe(200);
        expect(head.headers.get('x-robots-tag'), `HEAD ${path}`).toBe('noindex');
      }
      expect(isAllowedByRobotsTxt(robotsTxt, `/api/projects/${DEMO_PROJECT_SLUG}/reports/profiles`)).toBe(true);
      expect(isAllowedByRobotsTxt(robotsTxt, `/api/projects/${DEMO_PROJECT_SLUG}/people`)).toBe(false);

      // 4. Static asset under /assets/ has NO X-Robots-Tag and is allowed by robots.txt; non-asset static keeps noindex.
      const assetRes = await fetch(`${origin}/assets/app.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('x-robots-tag')).toBeNull();
      expect(isAllowedByRobotsTxt(robotsTxt, '/assets/app.js')).toBe(true);

      const faviconRes = await fetch(`${origin}/favicon.ico`);
      expect(faviconRes.status).toBe(200);
      expect(faviconRes.headers.get('x-robots-tag')).toBe('noindex');

      // 5. Every /api/* response carries X-Robots-Tag: noindex; robots.txt allows ONLY the declared report API routes.
      for (const path of [
        '/api/projects',
        `/api/projects/${DEMO_PROJECT_SLUG}`,
        `/api/projects/${DEMO_PROJECT_SLUG}/reports/dashboard`,
        `/api/projects/${DEMO_PROJECT_SLUG}/companies`,
        '/api/settings/about',
      ]) {
        const res = await fetch(`${origin}${path}`);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('x-robots-tag'), path).toBe('noindex');
        expect(isAllowedByRobotsTxt(robotsTxt, path), `robots allows API ${path}`).toBe(true);
      }

      for (const path of [
        `/api/projects/${DEMO_PROJECT_SLUG}/people`,
        `/api/projects/${DEMO_PROJECT_SLUG}/export.csv`,
        `/api/projects/${DEMO_PROJECT_SLUG}/review`,
        `/api/projects/${DEMO_PROJECT_SLUG}/tokens`,
        '/api/auth/me',
        '/mcp',
      ]) {
        const res = await fetch(`${origin}${path}`);
        expect(res.headers.get('x-robots-tag'), path).toBe('noindex');
        expect(isAllowedByRobotsTxt(robotsTxt, path), `robots disallows ${path}`).toBe(false);
      }
    } finally {
      if (demoApp !== null) await demoApp.close();
      rmSync(consoleDir, { recursive: true, force: true });
      await demoDb.drop();
    }
  }, 120_000);
});
