import {
  compareRepoListViewSchema,
  githubAppsListViewSchema,
  manifestFormViewSchema,
  projectViewSchema,
} from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import {
  logIn,
  startTestApi,
  TEST_NOW,
  TEST_PUBLIC_URL,
  TEST_ROOT_EMAIL,
  type TestApi,
  TestClock,
} from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { logSink, testSecretBox } from '@test/support/github.js';
import { eventually } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { SEALED_CLIENT_SECRET, SEALED_PRIVATE_KEY, SEALED_WEBHOOK_SECRET } from '../github-client/app-access.js';

/**
 * Full v17 flow of fiche 11 through the real pg-boss queue: manifest →
 * exchange → installation → `POST /api/projects` → `POST /api/projects/:slug/compare-repos`
 * → worker resolves both; verifies AAD `github_apps.*`, `owner_github_id`, and
 * zero secret leakage in logs, job rows, or responses (T11.1).
 */

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let api: TestApi;
let worker: INestApplicationContext;
let owner: string;
const apiLogs = logSink();
const workerLogs = logSink();

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub({
    app: {
      owner: 'acme',
      owner_id: 900_001,
      owner_type: 'Organization',
      repositories: [
        { id: 11, owner_id: 900_001, full_name: 'acme/orbit', description: 'Orbit', stargazers_count: 120 },
        { id: 12, owner_id: 900_001, full_name: 'acme/beacon', stargazers_count: 4 },
        { id: 21, owner_id: 900_999, full_name: 'knadh/listmonk', stargazers_count: 24_326 },
      ],
    },
  });
  api = await startTestApi(db, {
    env: { GITHUB_URL: fake.url, LOG_LEVEL: 'debug' },
    logDestination: apiLogs.destination,
  });
  worker = await bootstrapWorker({
    source: workerSource(db, { GITHUB_API_URL: fake.url, LOG_LEVEL: 'debug' }),
    clock: new TestClock(TEST_NOW),
    logDestination: workerLogs.destination,
  });
  owner = await logIn(api, TEST_ROOT_EMAIL);
});
afterAll(async () => {
  await worker.close();
  await api.close();
  await fake.close();
  await db.drop();
});

function onApi(location: string | null): string {
  if (location === null || !location.startsWith(TEST_PUBLIC_URL)) throw new Error(`unexpected redirection ${location}`);
  return location.slice(TEST_PUBLIC_URL.length);
}

async function listApps() {
  return githubAppsListViewSchema.parse(await (await api.request('GET', '/api/github/apps', { cookie: owner })).json())
    .apps;
}

describe('v17 multi-App manifest flow to project and compare repo (fiche 11)', () => {
  it('T11.1 manifest, exchange through the queue (AAD github_apps.*), installation, project creation, compare lookup: no secret in logs nor job data other than code', async () => {
    // 1. Ask for manifest form, submit to fake GitHub, follow redirect back to api.
    const manifestResp = await api.request('POST', '/api/github/apps/manifest', {
      cookie: owner,
      body: { owner_login: 'acme', owner_type: 'organization', return_to: '/projects/new' },
    });
    expect(manifestResp.status).toBe(200);
    const form = manifestFormViewSchema.parse(await manifestResp.json());
    const returnCookie =
      manifestResp.headers
        .getSetCookie()
        .map((header) => header.split(';')[0] ?? '')
        .find((pair) => pair.startsWith('ga_gh_install_return=')) ?? '';
    expect(returnCookie).toContain('ga_gh_install_return=');

    const created = await fetch(form.action, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ manifest: form.manifest }).toString(),
      redirect: 'manual',
    });
    expect(created.status).toBe(302);
    const back = await api.request('GET', onApi(created.headers.get('location')), { cookie: owner });
    expect(back.status).toBe(303);
    expect(back.headers.get('location')).toBe('/projects/new');

    // 2. Worker exchanges the code: App becomes ready with owner_github_id and encrypted secrets.
    await eventually(async () => (await listApps()).some((a) => a.status === 'ready'));
    const [ready] = await listApps();
    if (ready === undefined || ready.status !== 'ready') throw new Error('expected ready app');
    expect(ready).toMatchObject({
      status: 'ready',
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      ownerType: 'organization',
      slug: 'gitaudience-acme',
    });

    // 3. Installation on GitHub, return with short HttpOnly cookie, worker refreshes installations.
    const installed = await fetch(ready.installUrl, { redirect: 'manual' });
    expect(installed.status).toBe(302);
    const setup = await api.request('GET', onApi(installed.headers.get('location')), {
      cookie: `${owner}; ${returnCookie}`,
    });
    expect(setup.status).toBe(303);
    expect(setup.headers.get('location')).toBe('/projects/new?installed=1');
    await eventually(async () => ((await listApps())[0]?.installations.length ?? 0) === 1);
    expect((await listApps())[0]?.installations[0]).toMatchObject({
      accountGithubId: 900_001,
      accountLogin: 'acme',
      repositorySelection: 'selected',
      suspended: false,
      repositories: [
        { githubId: 12, ownerId: 900_001, fullName: 'acme/beacon', isPrivate: false },
        { githubId: 11, ownerId: 900_001, fullName: 'acme/orbit', isPrivate: false },
      ],
    });

    // 4. Create project and add comparison repo; worker resolves compare repo metadata.
    const projResp = await api.request('POST', '/api/projects', {
      cookie: owner,
      body: { full_name: 'acme/orbit' },
    });
    expect(projResp.status).toBe(201);
    const project = projectViewSchema.parse(await projResp.json());
    expect(project.slug).toBe('orbit');

    const compResp = await api.request('POST', `/api/projects/${project.slug}/compare-repos`, {
      cookie: owner,
      body: { full_name: 'knadh/listmonk' },
    });
    expect(compResp.status).toBe(201);
    const listComp = async () =>
      compareRepoListViewSchema.parse(
        await (await api.request('GET', `/api/projects/${project.slug}/compare-repos`, { cookie: owner })).json(),
      ).items;
    await eventually(async () => (await listComp()).every((item) => !item.lookupPending));
    expect((await listComp()).map((item) => [item.fullName, item.stargazerCount])).toEqual([
      ['knadh/listmonk', 24_326],
    ]);

    // 5. Verify AAD `github_apps.*` on encrypted columns and zero secret leakage in logs, jobs, DB.
    const [converted] = fake.conversions;
    if (converted === undefined) throw new Error('no conversion');
    const { rows: storedRows } = await sql.query<{
      owner_github_id: string;
      client_secret: string;
      private_key: string;
      webhook_secret: string | null;
    }>('SELECT owner_github_id::text, client_secret, private_key, webhook_secret FROM github_apps');
    const storedRow = storedRows[0];
    expect(storedRow?.owner_github_id).toBe('900001');
    expect(testSecretBox.open(storedRow?.client_secret ?? '', SEALED_CLIENT_SECRET)).toBe(converted.clientSecret);
    expect(testSecretBox.open(storedRow?.private_key ?? '', SEALED_PRIVATE_KEY)).toBe(converted.pem);
    expect(testSecretBox.open(storedRow?.webhook_secret ?? '', SEALED_WEBHOOK_SECRET)).toBe(converted.webhookSecret);

    const code = converted.code;
    const secrets = [
      converted.clientSecret,
      converted.pem,
      converted.webhookSecret ?? '',
      ...fake.tokens.map((t) => t.token),
    ];
    const logged = [...apiLogs.lines, ...workerLogs.lines].join('\n');
    expect(logged).toContain('manifest exchanged');
    for (const secret of [...secrets, code, 'BEGIN RSA']) expect(logged).not.toContain(secret);
    const { rows: allJobs } = await sql.query<{ name: string; data: unknown; output: unknown }>(
      `SELECT name, data, output FROM pgboss.job WHERE name NOT LIKE '__pgboss%'`,
    );
    const jobsText = JSON.stringify(
      allJobs.map((job) => ({ ...job, data: job.name === 'github.manifest_exchange' ? null : job.data })),
    );
    for (const secret of [...secrets, code]) expect(jobsText).not.toContain(secret);
    const storedText = JSON.stringify(storedRows);
    for (const secret of secrets.filter((secret) => secret !== '')) expect(storedText).not.toContain(secret);
  });
});
