import { createDb } from '@gitaudience/db';
import { readFixtureMarker } from '@gitaudience/db/fixtures/read';
import { runSeed } from '@gitaudience/fixtures';
import { DEMO_PROJECT_SLUG, dashboardViewSchema, overlapViewSchema, repoAudienceViewSchema } from '@gitaudience/shared';
import { Controller, Get, type INestApplication, type INestApplicationContext, Module, Post } from '@nestjs/common';
import { startFakeCheck } from '@test/fake-check/server.js';
import { comparableDump } from '@test/support/db-dump.js';
import { demoApiSource, demoWorkerSource, testSecretKey } from '@test/support/env.js';
import { stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, describe, expect, it } from 'vitest';
import { SecretBox } from '../crypto/secret-box.js';
import { bootstrapApi } from '../entrypoints/api.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { GithubClient } from '../github-client/github-client.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { RouteDeclarationError, RouteDeclarations } from '../infra/auth/route-declarations.js';
import { MailOutbox } from '../infra/mail/mail.module.js';
import { DB_POOL, JOB_BOSS } from '../infra/tokens.js';
import { EntitlementService } from '../projects/entitlement.service.js';
import { SyncModule } from '../sync/sync.module.js';
import { DemoJobs } from './demo.jobs.js';

const NOW = new Date('2026-11-18T00:00:00.000Z');
const NEXT_DAY = new Date('2026-11-19T00:00:00.000Z');
const SMALL_DEMO_PEOPLE = 200;

const baseUrl = async (app: INestApplication) => (await app.getUrl()).replace('[::1]', 'localhost');

async function http(
  url: string,
  method: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; body: unknown; headers: Headers }> {
  const response = await fetch(url, { method, headers });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Non-JSON response (e.g. CSV or text/plain).
  }
  return { status: response.status, text, body, headers: response.headers };
}

function codeOf(body: unknown): string | undefined {
  return typeof body === 'object' && body !== null && 'code' in body
    ? String((body as { code: unknown }).code)
    : undefined;
}

describe('DemoModule and DEMO_MODE=true (fiche 23)', () => {
  const databases: TestDatabase[] = [];
  const track = async () => {
    const db = await createTestDatabase();
    databases.push(db);
    return db;
  };

  afterAll(async () => {
    await Promise.all(databases.map((db) => db.drop()));
  });

  it('T23.12 start-up in demo mode: API omits Mail/Crypto/GithubClient/Sync, opens read-only connections, disables pg-boss, fixes unlimited(demo) with zero fake-check calls; worker refuses SECRET_KEY and registers only demo.reset; both refuse unmarked, dev, or github_apps databases', async () => {
    const fakeCheck = await startFakeCheck();
    try {
      // 1. Empty database: both API and worker start without ROOT_EMAIL / SECRET_KEY / SMTP.
      const db = await track();
      const api = await bootstrapApi({
        source: demoApiSource(db),
        port: 0,
        checkEndpoint: fakeCheck.endpoint,
      });
      try {
        // Zero members created (no ROOT_EMAIL upsert).
        const { rows: members } = await db
          .pool('superuser')
          .query<{ n: number }>('SELECT count(*)::int AS n FROM members');
        expect(members[0]?.n).toBe(0);

        // MailOutbox, SecretBox (CryptoModule), GithubClient, SyncModule are NOT loaded in demo API.
        expect(() => api.get(MailOutbox)).toThrow();
        expect(() => api.get(SecretBox)).toThrow();
        expect(() => api.get(GithubClient)).toThrow();
        expect(() => api.get(SyncModule)).toThrow();

        // Postgres connections opened by demo API have default_transaction_read_only = on.
        const pool = api.get(DB_POOL) as {
          query: (sql: string) => Promise<{ rows: Array<{ default_transaction_read_only: string }> }>;
        };
        const { rows: ro } = await pool.query('SHOW default_transaction_read_only');
        expect(ro[0]?.default_transaction_read_only).toBe('on');

        // pg-boss is disabled in demo API: sending throws demo_read_only.
        const boss = api.get(JOB_BOSS) as { send: (name: string, data: object) => Promise<unknown> };
        await expect(boss.send('demo.reset', {})).rejects.toThrow();

        // EntitlementService evaluates unlimited (reason: demo) with ZERO HTTP requests to fake-check.
        const apiEnt = await api.get(EntitlementService).evaluate(1, 'live');
        expect(apiEnt).toEqual({ state: 'unlimited', reason: 'demo' });
        expect(fakeCheck.checkRequests()).toEqual([]);
      } finally {
        await api.close();
      }

      // 2. Worker refuses SECRET_KEY.
      await expect(
        bootstrapWorker({
          source: demoWorkerSource(db, { SECRET_KEY: testSecretKey }),
          checkEndpoint: fakeCheck.endpoint,
        }),
      ).rejects.toThrow(/SECRET_KEY/);

      // 3. Worker starts on empty DB, registers ONLY demo.reset schedule, fixes unlimited(demo) with 0 fake-check calls.
      const worker = await bootstrapWorker({
        source: demoWorkerSource(db),
        checkEndpoint: fakeCheck.endpoint,
      });
      try {
        await stopLiveWork(worker);
        expect(() => worker.get(SecretBox)).toThrow();
        expect(() => worker.get(GithubClient)).toThrow();
        expect(() => worker.get(SyncModule)).toThrow();
        expect(() => worker.get(MailOutbox)).toThrow();

        const { rows: schedules } = await db
          .pool('superuser')
          .query<{ name: string }>('SELECT name FROM pgboss.schedule ORDER BY name');
        expect(schedules.map((row) => row.name)).toEqual(['demo.reset']);

        const workerEnt = await worker.get(EntitlementService).evaluate(1, 'live');
        expect(workerEnt).toEqual({ state: 'unlimited', reason: 'demo' });
        expect(fakeCheck.checkRequests()).toEqual([]);
      } finally {
        await worker.close();
      }

      // 4. API and worker refuse a non-empty unmarked database.
      const unmarked = await track();
      await unmarked.pool('superuser').query(`INSERT INTO members (email, role) VALUES ('real@example.com', 'owner')`);
      await expect(bootstrapApi({ source: demoApiSource(unmarked), port: 0 })).rejects.toThrow(
        /not empty|not marked demo/i,
      );
      await expect(bootstrapWorker({ source: demoWorkerSource(unmarked) })).rejects.toThrow(
        /not empty|not marked demo/i,
      );

      // 5. API and worker refuse a database marked `dev`.
      const devDb = await track();
      await devDb
        .pool('superuser')
        .query(
          `UPDATE instance_settings SET fixture = '{"scenario":"dev","seed":1,"now":"2026-11-18T00:00:00.000Z","stage":"full","generator_version":26}'`,
        );
      await expect(bootstrapApi({ source: demoApiSource(devDb), port: 0 })).rejects.toThrow(/dev|demo/i);
      await expect(bootstrapWorker({ source: demoWorkerSource(devDb) })).rejects.toThrow(/dev|demo/i);

      // 6. API and worker refuse a database marked `demo` that contains a `github_apps` row.
      const appDb = await track();
      await appDb
        .pool('superuser')
        .query(
          `UPDATE instance_settings SET fixture = '{"scenario":"demo","seed":1,"now":"2026-11-18T00:00:00.000Z","stage":"full","generator_version":26}'`,
        );
      await appDb.pool('superuser').query(
        `INSERT INTO github_apps (owner_github_id, owner_login, owner_type, status, app_id, slug, private_key, created_at)
         VALUES (12345, 'real-org', 'organization', 'ready', 9999, 'real-app', 'enc', now())`,
      );
      await expect(bootstrapApi({ source: demoApiSource(appDb), port: 0 })).rejects.toThrow(/github_apps/i);
      await expect(bootstrapWorker({ source: demoWorkerSource(appDb) })).rejects.toThrow(/github_apps/i);
    } finally {
      await fakeCheck.close();
    }
  }, 120_000);

  it('T23.16 demo.reset on an empty base: API returns 503 demo_preparing until ready; worker enqueues demo.reset on boot; direct reset and runJobTwice produce the exact same database as runSeed', async () => {
    const emptyDb = await track();
    const freshDb = await track();
    const api = await bootstrapApi({ source: demoApiSource(emptyDb), port: 0 });
    let worker: INestApplicationContext | null = null;
    try {
      const origin = await baseUrl(api);

      // Before first generation: /health and /robots.txt answer 200; /api/* and /mcp answer 503 demo_preparing.
      expect((await http(`${origin}/health`, 'GET')).status).toBe(200);
      expect((await http(`${origin}/robots.txt`, 'GET')).status).toBe(200);
      for (const [method, path] of [
        ['GET', '/api/projects'],
        ['GET', '/api/settings/about'],
        ['POST', '/mcp'],
      ] as const) {
        const res = await http(`${origin}${path}`, method);
        expect([path, res.status, codeOf(res.body)]).toEqual([path, 503, 'demo_preparing']);
      }

      // Starting demo worker on empty DB enqueues `demo.reset` immediately.
      worker = await bootstrapWorker({ source: demoWorkerSource(emptyDb) });
      await stopLiveWork(worker);
      const { rows: queued } = await emptyDb
        .pool('superuser')
        .query<{ name: string; state: string }>(`SELECT name, state FROM pgboss.job WHERE name = 'demo.reset'`);
      expect(queued.length).toBeGreaterThanOrEqual(1);

      // Direct reset on emptyDb and runSeed on freshDb give the exact same logical database.
      const demoJobs = worker.get(DemoJobs);
      await demoJobs.reset({ seed: 1, now: NOW, people: SMALL_DEMO_PEOPLE });
      await runSeed(createDb(freshDb.pool('worker')), {
        scenario: 'demo',
        seed: 1,
        now: NOW,
        people: SMALL_DEMO_PEOPLE,
        stage: 'full',
        reset: false,
      });

      const fromFresh = await comparableDump(freshDb.pool('superuser'));
      const afterFirstReset = await comparableDump(emptyDb.pool('superuser'));
      expect(afterFirstReset).toEqual(fromFresh);

      // Replaying demo.reset a second time (runJobTwice) produces the exact same logical database.
      await demoJobs.reset({ seed: 1, now: NOW, people: SMALL_DEMO_PEOPLE });
      const afterSecondReset = await comparableDump(emptyDb.pool('superuser'));
      expect(afterSecondReset).toEqual(fromFresh);

      // Once demo.reset has committed, API immediately serves reads (200) without restart.
      const ready = await http(`${origin}/api/projects`, 'GET');
      expect(ready.status).toBe(200);
    } finally {
      if (worker !== null) await worker.close();
      await api.close();
    }
  }, 180_000);

  it('T23.11 atomic regeneration of the demo: a second connection sees the old demo whole during the transaction, then the new one after COMMIT; an error before COMMIT leaves the old demo intact', async () => {
    const db = await track();
    await runSeed(createDb(db.pool('worker')), {
      scenario: 'demo',
      seed: 1,
      now: NOW,
      people: SMALL_DEMO_PEOPLE,
      stage: 'full',
      reset: false,
    });
    const worker = await bootstrapWorker({ source: demoWorkerSource(db) });
    try {
      await stopLiveWork(worker);
      const demoJobs = worker.get(DemoJobs);
      const reader = createDb(db.pool('api'));

      const beforeCount = (await db.pool('api').query<{ n: number }>('SELECT count(*)::int AS n FROM people')).rows[0]
        ?.n;
      expect(beforeCount).toBeGreaterThan(0);

      let reachedBarrier!: () => void;
      const barrierReady = new Promise<void>((resolve) => {
        reachedBarrier = resolve;
      });
      let releaseCommit!: () => void;
      const allowCommit = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });

      const resetting = demoJobs.reset({
        seed: 2,
        now: NEXT_DAY,
        people: SMALL_DEMO_PEOPLE,
        beforeCommit: async () => {
          reachedBarrier();
          await allowCommit;
        },
      });

      await barrierReady;
      // Mid-transaction (all old rows deleted & new rows written, uncommitted): second connection sees complete seed 1!
      const midMarker = await readFixtureMarker(reader);
      const midCount = (await db.pool('api').query<{ n: number }>('SELECT count(*)::int AS n FROM people')).rows[0]?.n;
      expect(midMarker?.seed).toBe(1);
      expect(midMarker?.now).toBe(NOW.toISOString());
      expect(midCount).toBe(beforeCount);

      releaseCommit();
      await resetting;

      // After COMMIT: second connection sees seed 2 at NEXT_DAY.
      const afterMarker = await readFixtureMarker(reader);
      expect(afterMarker?.seed).toBe(2);
      expect(afterMarker?.now).toBe(NEXT_DAY.toISOString());

      const snapshotBeforeFailure = await comparableDump(db.pool('superuser'));

      // Error right before COMMIT rolls back everything: old demo (seed 2) remains completely intact.
      await expect(
        demoJobs.reset({
          seed: 3,
          now: new Date('2026-11-20T00:00:00.000Z'),
          people: SMALL_DEMO_PEOPLE,
          beforeCommit: async () => {
            throw new Error('simulated failure before commit');
          },
        }),
      ).rejects.toThrow(/simulated failure before commit/);

      const afterFailureMarker = await readFixtureMarker(reader);
      expect(afterFailureMarker?.seed).toBe(2);
      expect(await comparableDump(db.pool('superuser'))).toEqual(snapshotBeforeFailure);
    } finally {
      await worker.close();
    }
  }, 180_000);

  it('T23.13 read-only without session across every declared route and forced write fails in Postgres', async () => {
    const db = await track();
    await runSeed(createDb(db.pool('worker')), {
      scenario: 'demo',
      seed: 1,
      now: NOW,
      people: SMALL_DEMO_PEOPLE,
      stage: 'full',
      reset: false,
    });

    const superuser = db.pool('superuser');
    const personId =
      (await superuser.query<{ id: number }>('SELECT id FROM people ORDER BY id LIMIT 1')).rows[0]?.id ?? 1;
    const enrichmentId =
      (await superuser.query<{ id: string }>('SELECT id::text FROM enrichments ORDER BY id LIMIT 1')).rows[0]?.id ??
      '1';
    const companyKey =
      (await superuser.query<{ key: string }>('SELECT key FROM companies ORDER BY person_count DESC, key LIMIT 1'))
        .rows[0]?.key ?? 'missing';
    const compareId =
      (await superuser.query<{ id: number }>('SELECT id FROM compare_repos ORDER BY id LIMIT 1')).rows[0]?.id ?? 1;
    const profileId =
      (
        await superuser.query<{ id: number }>(
          'SELECT id FROM target_profiles WHERE archived_at IS NULL ORDER BY display_order ASC, id ASC LIMIT 1',
        )
      ).rows[0]?.id ?? 1;

    const api = await bootstrapApi({ source: demoApiSource(db), port: 0 });
    try {
      const origin = await baseUrl(api);
      const declared = api.get(RouteDeclarations).routes;
      expect(declared.length).toBeGreaterThan(20);

      const substitute = (routePath: string): string => {
        const concrete = routePath
          .replace(':slug', DEMO_PROJECT_SLUG)
          .replace(':version', '1')
          .replace(':key', encodeURIComponent(companyKey))
          .replace(':runId', '999999')
          .replace(':profileId', String(profileId))
          .replace(':id', routePath.includes('enrichments') ? enrichmentId : String(personId));
        if (concrete.endsWith('/reports/fact')) return `${concrete}?fact=roles`;
        if (concrete.endsWith('/reports/overlap')) return `${concrete}?repos=${compareId}`;
        if (concrete.endsWith('/auth/invitation') || concrete.endsWith('/auth/link')) return `${concrete}?token=dummy`;
        return concrete;
      };

      // Walk every declared route: read routes succeed (no 401/500/read-only error), write & /api/auth/* & /mcp return 403 demo_read_only.
      const beforeDump = await comparableDump(superuser);
      for (const route of declared) {
        const path = substitute(route.path);
        const isAuth = route.path === '/api/auth' || route.path.startsWith('/api/auth/');
        const isMcp = route.path === '/mcp' || route.path.startsWith('/mcp/');

        if (route.nature === 'write' || isAuth || isMcp) {
          const method = route.method === 'ALL' ? 'POST' : route.method;
          const res = await http(`${origin}${path}`, method);
          expect([route.method, route.path, res.status, codeOf(res.body)]).toEqual([
            route.method,
            route.path,
            403,
            'demo_read_only',
          ]);
          if (route.method === 'ALL') {
            const getRes = await http(`${origin}${path}`, 'GET');
            expect([getRes.status, codeOf(getRes.body)]).toEqual([403, 'demo_read_only']);
          }
        } else {
          const res = await http(`${origin}${path}`, route.method);
          // Every valid read route returns 200 (except non-existent `:runId` lookup which returns 404).
          const allowed = route.path.includes(':runId') ? [200, 404] : [200];
          expect(allowed, `${route.method} ${path} -> ${res.status} ${res.text}`).toContain(res.status);
        }
      }

      // Any arbitrary POST / PUT / PATCH / DELETE under /api/* also returns 403 demo_read_only.
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        const res = await http(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/anything`, method);
        expect([method, res.status, codeOf(res.body)]).toEqual([method, 403, 'demo_read_only']);
      }

      // Nothing was written by walking every route.
      expect(await comparableDump(superuser)).toEqual(beforeDump);

      // Forced write through the API's Postgres pool fails in Postgres (read-only transaction, SQLSTATE 25006).
      const apiPool = api.get(DB_POOL) as { query: (sql: string) => Promise<unknown> };
      await expect(
        apiPool.query(`INSERT INTO labels (id, project_id, label) VALUES ('ro-test', 1, 'ro-test')`),
      ).rejects.toMatchObject({ code: '25006' });
    } finally {
      await api.close();
    }
  }, 180_000);

  it('T23.20 sample mode scaling on n8n: dashboard curve and compare repo scaled by total/size, own repo and other reports unscaled, scale=1 without sample', async () => {
    const db = await track();
    const seeded = await runSeed(createDb(db.pool('worker')), {
      scenario: 'demo',
      seed: 1,
      now: NOW,
      people: SMALL_DEMO_PEOPLE,
      stage: 'full',
      reset: false,
    });
    const sample = seeded.world.meta.sample;
    expect(sample).not.toBeNull();
    if (sample === null) throw new Error('expected sample on demo scenario');

    const superuser = db.pool('superuser');
    const compareId =
      (await superuser.query<{ id: number }>('SELECT id FROM compare_repos ORDER BY id LIMIT 1')).rows[0]?.id ?? 1;

    const api = await bootstrapApi({ source: demoApiSource(db), port: 0 });
    try {
      const origin = await baseUrl(api);
      const expectedScale = sample.total / sample.size;

      // own_repo pass closed with sample.size as expected is complete while projects.stargazer_count_api === sample.total.
      const { rows: proj } = await superuser.query<{ stargazer_count_api: number }>(
        'SELECT stargazer_count_api FROM projects WHERE slug = $1',
        [DEMO_PROJECT_SLUG],
      );
      expect(proj[0]?.stargazer_count_api).toBe(sample.total);
      const { rows: runs } = await superuser.query<{ status: string; expected: string }>(
        `SELECT status, detail->>'expected' AS expected FROM sync_runs WHERE kind = 'own_repo' ORDER BY id DESC LIMIT 1`,
      );
      expect(runs[0]).toEqual({ status: 'complete', expected: String(sample.size) });

      // Dashboard curve is scaled by total / size.
      const dashRes = await http(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/reports/dashboard?period=all`, 'GET');
      expect(dashRes.status).toBe(200);
      const dash = dashboardViewSchema.parse(dashRes.body);
      expect(dash.curve?.scale).toBeCloseTo(expectedScale, 6);
      const lastPoint = dash.curve?.points.at(-1)?.value ?? 0;
      expect(Math.abs(lastPoint - sample.total) / sample.total).toBeLessThan(0.02);

      // Repo audience: compare repo carries scale = total / size; own repo carries scale = 1.
      const compareRes = await http(
        `${origin}/api/projects/${DEMO_PROJECT_SLUG}/reports/repo?repo=${compareId}&period=all`,
        'GET',
      );
      expect(compareRes.status).toBe(200);
      expect(repoAudienceViewSchema.parse(compareRes.body).scale).toBeCloseTo(expectedScale, 6);

      const ownRes = await http(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/reports/repo?period=all`, 'GET');
      expect(ownRes.status).toBe(200);
      expect(repoAudienceViewSchema.parse(ownRes.body).scale).toBe(1);

      // Overlap carries scale = total / size.
      const overlapRes = await http(
        `${origin}/api/projects/${DEMO_PROJECT_SLUG}/reports/overlap?repos=${compareId}`,
        'GET',
      );
      expect(overlapRes.status).toBe(200);
      expect(overlapViewSchema.parse(overlapRes.body).scale).toBeCloseTo(expectedScale, 6);

      // Other reports (fact, geo, top-repos) have no scale field (values are sample counts).
      for (const path of [
        `/api/projects/${DEMO_PROJECT_SLUG}/reports/fact?fact=roles`,
        `/api/projects/${DEMO_PROJECT_SLUG}/reports/geo`,
        `/api/projects/${DEMO_PROJECT_SLUG}/reports/top-repos`,
      ]) {
        const res = await http(`${origin}${path}`, 'GET');
        expect(res.status).toBe(200);
        expect((res.body as Record<string, unknown>).scale).toBeUndefined();
      }

      // Removing `sample` from instance_settings.fixture brings scale back to 1 everywhere.
      await superuser.query(`UPDATE instance_settings SET fixture = fixture - 'sample'`);
      const dashUnscaled = dashboardViewSchema.parse(
        (await http(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/reports/dashboard?period=all`, 'GET')).body,
      );
      const compareUnscaled = repoAudienceViewSchema.parse(
        (await http(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/reports/repo?repo=${compareId}&period=all`, 'GET'))
          .body,
      );
      const overlapUnscaled = overlapViewSchema.parse(
        (await http(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/reports/overlap?repos=${compareId}`, 'GET')).body,
      );
      expect([dashUnscaled.curve?.scale, compareUnscaled.scale, overlapUnscaled.scale]).toEqual([1, 1, 1]);
    } finally {
      await api.close();
    }
  }, 180_000);

  it('T23.14 start-up fails with RouteDeclarationError when a route has no @RouteAction or a non-GET/HEAD route declares read', async () => {
    @Controller('api/probe-undeclared')
    class UndeclaredController {
      @Get()
      ping() {
        return { ok: true };
      }
    }
    @Module({ controllers: [UndeclaredController] })
    class UndeclaredModule {}

    @Controller('api/probe-post-read')
    class PostReadController {
      @Post()
      @RouteAction('read', 'read')
      ping() {
        return { ok: true };
      }
    }
    @Module({ controllers: [PostReadController] })
    class PostReadModule {}

    const db = await track();
    await expect(bootstrapApi({ source: demoApiSource(db), port: 0, imports: [UndeclaredModule] })).rejects.toThrow(
      RouteDeclarationError,
    );
    await expect(bootstrapApi({ source: demoApiSource(db), port: 0, imports: [PostReadModule] })).rejects.toThrow(
      RouteDeclarationError,
    );
  }, 60_000);
});
