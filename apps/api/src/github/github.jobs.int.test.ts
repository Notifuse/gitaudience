import { createDb } from '@gitaudience/db';
import { readCompareRepoById } from '@gitaudience/db/github/read';
import { beginManifestExchange, deleteGithubApp, replaceInstallations } from '@gitaudience/db/github/write';
import { readAudienceStarCounts } from '@gitaudience/db/sync/read';
import type { JobData } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import {
  makeAudienceStar,
  makeCompareRepo,
  makeExchangingApp,
  makeGithubRepo,
  makePerson,
  makeProject,
  makeStarredRead,
} from '@test/factories/index.js';
import type { FakeAppInput } from '@test/fake-github/app.js';
import { type FakeGithub, startFakeGithub } from '@test/fake-github/server.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { logSink, makeReadyApp, testSecretBox } from '@test/support/github.js';
import { makeJob, runJobTwice } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SecretBox } from '../crypto/secret-box.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { SEALED_CLIENT_SECRET, SEALED_PRIVATE_KEY, SEALED_WEBHOOK_SECRET } from '../github-client/app-access.js';
import { GithubJobs } from './github.jobs.js';

const MINUTE = 60_000;
const T0 = new Date('2026-11-17T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * MINUTE);

let db: TestDatabase;
let sql: pg.Pool;
let fake: FakeGithub;
let worker: INestApplicationContext;
let jobs: GithubJobs;
const clock = new TestClock(T0);
const logs = logSink();
const writer = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  fake = await startFakeGithub();
  worker = await bootstrapWorker({
    source: workerSource(db, { GITHUB_API_URL: fake.url, LOG_LEVEL: 'debug' }),
    clock,
    logDestination: logs.destination,
  });
  jobs = worker.get(GithubJobs);
});
afterAll(async () => {
  await worker.close();
  await fake.close();
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    'TRUNCATE github_apps, github_installations, projects, compare_repos, github_repos, alerts RESTART IDENTITY CASCADE',
  );
  await sql.query('DELETE FROM pgboss.job');
  fake.reset();
  clock.set(T0);
  logs.lines.length = 0;
});

const exchangeJob = (githubAppId: number, code: string, startedAt: Date, retryCount = 0) =>
  makeJob(
    'github.manifest_exchange',
    { github_app_id: githubAppId, code, exchange_started_at: startedAt.toISOString() },
    { retryCount },
  );

async function appRow(id?: number) {
  const { rows } = await sql.query(
    `SELECT id, status, exchange_started_at, app_id::int AS app_id, owner_github_id::int AS owner_github_id,
            slug, client_id, client_secret, private_key, webhook_secret, owner_login, owner_type, permissions
       FROM github_apps ${id === undefined ? '' : 'WHERE id = $1'} ORDER BY id`,
    id === undefined ? [] : [id],
  );
  return rows[0];
}

async function alertRows() {
  const { rows } = await sql.query(
    'SELECT kind, key, detail, project_id, github_app_id, resolved_at FROM alerts ORDER BY id',
  );
  return rows;
}

async function jobsOf(name: string) {
  const { rows } = await sql.query<{ data: Record<string, unknown> }>(
    'SELECT data FROM pgboss.job WHERE name = $1 ORDER BY created_on, data::text',
    [name],
  );
  return rows.map((row) => row.data);
}

const conversions = () => fake.requests.filter((request) => request.path.startsWith('/app-manifests/'));

describe('github.manifest_exchange (fiche 11, v17)', () => {
  it('T11.1 exchanges the code: secrets encrypted with AAD github_apps.*, owner_github_id set, status ready, no secret in logs', async () => {
    fake.load({ app: { owner: 'acme', owner_id: 900_001, manifest_codes: ['code-1'] } });
    const app = await makeExchangingApp(writer(), T0, { ownerLogin: 'acme' });
    clock.set(at(1));
    await jobs.manifestExchange(exchangeJob(app.id, 'code-1', T0));

    const [converted] = fake.conversions;
    if (converted === undefined) throw new Error('no conversion');
    const row = await appRow(app.id);
    expect(row).toMatchObject({
      status: 'ready',
      exchange_started_at: null,
      app_id: 424242,
      owner_github_id: 900_001,
      slug: 'gitaudience-acme',
      client_id: 'Iv1.fakeclientid',
      owner_login: 'acme',
      owner_type: 'organization',
      permissions: { metadata: 'read', contents: 'write' },
    });
    const secrets = [converted.clientSecret, converted.pem, converted.webhookSecret ?? ''];
    const stored = JSON.stringify(row);
    for (const secret of secrets) expect(stored).not.toContain(secret);
    expect(testSecretBox.open(row.client_secret, SEALED_CLIENT_SECRET)).toBe(converted.clientSecret);
    expect(testSecretBox.open(row.private_key, SEALED_PRIVATE_KEY)).toBe(converted.pem);
    expect(testSecretBox.open(row.webhook_secret, SEALED_WEBHOOK_SECRET)).toBe(converted.webhookSecret);
    expect(SEALED_PRIVATE_KEY).toBe('github_apps.private_key');
    expect(SEALED_CLIENT_SECRET).toBe('github_apps.client_secret');
    expect(SEALED_WEBHOOK_SECRET).toBe('github_apps.webhook_secret');

    const logged = logs.lines.join('\n');
    expect(logged).toContain('manifest exchanged');
    for (const secret of [...secrets, 'code-1', 'BEGIN RSA']) expect(logged).not.toContain(secret);
  });

  it('T11.2 fails after 3 attempts → status failed, alert manifest_failed created once; owner.login mismatch → status failed immediately with reason owner_mismatch & code manifest_owner_mismatch', async () => {
    fake.load({ rest: [{ method: 'POST', path: '/app-manifests/code-2/conversions', status: 502, body: {} }] });
    const app = await makeExchangingApp(writer(), T0, { ownerLogin: 'acme' });
    clock.set(at(1));
    for (const retryCount of [0, 1]) {
      await expect(jobs.manifestExchange(exchangeJob(app.id, 'code-2', T0, retryCount))).rejects.toThrow(
        'GitHub manifest conversion failed with status 502',
      );
      expect(await appRow(app.id)).toMatchObject({ status: 'exchanging', exchange_started_at: T0 });
    }
    const last = jobs.manifestExchange(exchangeJob(app.id, 'code-2', T0, 2));
    await expect(last).rejects.toThrow('GitHub manifest conversion failed with status 502');
    await last.catch((error: unknown) => expect(String(error)).not.toContain('code-2'));
    expect(await appRow(app.id)).toMatchObject({ status: 'failed', exchange_started_at: null, private_key: null });
    expect(await alertRows()).toEqual([
      { kind: 'manifest_failed', key: 'app', detail: {}, project_id: null, github_app_id: app.id, resolved_at: null },
    ]);
    await jobs.manifestExchange(exchangeJob(app.id, 'code-2', T0, 2));
    expect(await alertRows()).toHaveLength(1);
    expect(conversions()).toHaveLength(3);

    // Owner mismatch: expected 'acme', GitHub returns 'other-org' → failed without retry.
    fake.load({ app: { owner: 'other-org', owner_id: 900_999, manifest_codes: ['code-mismatch'] } });
    const mismatchApp = await makeExchangingApp(writer(), at(5), { ownerLogin: 'acme' });
    await jobs.manifestExchange(exchangeJob(mismatchApp.id, 'code-mismatch', at(5)));
    expect(await appRow(mismatchApp.id)).toMatchObject({
      status: 'failed',
      exchange_started_at: null,
      owner_github_id: null,
    });
    const mismatchAlerts = (await alertRows()).filter((a) => a.github_app_id === mismatchApp.id);
    expect(mismatchAlerts).toEqual([
      {
        kind: 'manifest_failed',
        key: 'app',
        detail: {
          reason: 'owner_mismatch',
          code: 'manifest_owner_mismatch',
          expected_owner: 'acme',
          actual_owner: 'other-org',
        },
        project_id: null,
        github_app_id: mismatchApp.id,
        resolved_at: null,
      },
    ]);
  });

  it('T11.13 duplicate owner_github_id on conversion (e.g. account renamed on GitHub) marks the new row failed with manifest_failed', async () => {
    await makeReadyApp(writer(), fake, { ownerGithubId: 900_001, ownerLogin: 'old-acme', appId: 1001 });
    fake.load({
      app: {
        id: 1002,
        slug: 'gitaudience-new-acme',
        owner: 'new-acme',
        owner_id: 900_001,
        manifest_codes: ['code-dup'],
      },
    });
    const second = await makeExchangingApp(writer(), T0, { ownerLogin: 'new-acme' });
    await jobs.manifestExchange(exchangeJob(second.id, 'code-dup', T0));
    expect(await appRow(second.id)).toMatchObject({
      status: 'failed',
      exchange_started_at: null,
      owner_github_id: null,
    });
    expect(await alertRows()).toEqual([
      {
        kind: 'manifest_failed',
        key: 'app',
        detail: { reason: 'already_connected', code: 'github_app_already_connected', owner_login: 'new-acme' },
        project_id: null,
        github_app_id: second.id,
        resolved_at: null,
      },
    ]);
  });

  it('T11.7 stale (+60 min) or replaced exchange ends without calling GitHub; taken at +59 min finishing after +60 writes ready or failed', async () => {
    fake.load({ app: { manifest_codes: ['code-3', 'code-4', 'code-5'] } });
    const app3 = await makeExchangingApp(writer(), T0, { ownerLogin: 'acme' });
    clock.set(at(60));
    await jobs.manifestExchange(exchangeJob(app3.id, 'code-3', T0));
    clock.set(at(30));
    await jobs.manifestExchange(exchangeJob(app3.id, 'code-3', at(-5)));
    expect(conversions()).toEqual([]);

    // Taken at +59 min, finishes at +61 min → writes ready.
    clock.set(at(59));
    const held = fake.hold('POST', '/app-manifests/code-4/conversions');
    const running = jobs.manifestExchange(exchangeJob(app3.id, 'code-4', T0));
    await held.reached;
    clock.set(at(61));
    held.release();
    await running;
    expect(await appRow(app3.id)).toMatchObject({ status: 'ready', exchange_started_at: null, app_id: 424242 });

    // Replaced during call → writes nothing on the new row and raises no alert.
    await sql.query('TRUNCATE github_apps CASCADE');
    const app5 = await makeExchangingApp(writer(), T0, { ownerLogin: 'acme' });
    clock.set(at(59));
    const held2 = fake.hold('POST', '/app-manifests/code-5/conversions');
    const running2 = jobs.manifestExchange(exchangeJob(app5.id, 'code-5', T0));
    await held2.reached;
    const replaced = await beginManifestExchange(
      createDb(db.pool('api')),
      { ownerLogin: 'acme', ownerType: 'organization' },
      at(61),
    );
    expect(replaced).toMatchObject({ kind: 'started' });
    held2.release();
    await running2;
    expect(await appRow()).toMatchObject({ status: 'exchanging', exchange_started_at: at(61), app_id: null });
    expect(await alertRows()).toEqual([]);
  });

  it('T03.1 runJobTwice on manifestExchange gives the same ready state with one GitHub call', async () => {
    fake.load({ app: { manifest_codes: ['code-9'] } });
    const app = await makeExchangingApp(writer(), T0, { ownerLogin: 'acme' });
    clock.set(at(1));
    await runJobTwice((job) => jobs.manifestExchange(job), exchangeJob(app.id, 'code-9', T0));
    expect(await appRow(app.id)).toMatchObject({ status: 'ready', exchange_started_at: null });
    expect(conversions()).toHaveLength(1);
  });
});

const acmeRepos: FakeAppInput = {
  id: 424242,
  owner: 'acme',
  owner_id: 900_001,
  repositories: [
    {
      id: 11,
      owner_id: 900_001,
      full_name: 'acme/app',
      description: 'The app',
      stargazers_count: 120,
      topics: ['email'],
    },
    { id: 12, owner_id: 900_001, full_name: 'acme/lib', description: null, stargazers_count: 4 },
    { id: 13, owner_id: 900_001, full_name: 'acme/private-tool', private: true, stargazers_count: 0 },
    {
      id: 21,
      owner_id: 900_999,
      full_name: 'knadh/listmonk',
      description: 'Newsletter manager',
      stargazers_count: 24_326,
    },
  ],
};

describe('github.installation_refresh (fiche 11, v17 multi-App)', () => {
  it('T11.4 installation on all raises installation_not_selected; back on selected resolves alert and records repositories with ownerId and isPrivate', async () => {
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 77, account: 'acme', account_id: 900_001, repository_selection: 'all' }],
      },
    });
    const app = await makeReadyApp(writer(), fake);
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    expect(await alertRows()).toEqual([
      {
        kind: 'installation_not_selected',
        key: '77',
        detail: { account: 'acme' },
        project_id: null,
        github_app_id: app.id,
        resolved_at: null,
      },
    ]);
    expect(fake.tokens).toEqual([]);

    fake.updateInstallation(77, {
      repository_selection: 'selected',
      repositories: ['acme/lib', 'acme/app', 'acme/private-tool'],
    });
    clock.set(at(10));
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    expect(await alertRows()).toEqual([
      {
        kind: 'installation_not_selected',
        key: '77',
        detail: { account: 'acme' },
        project_id: null,
        github_app_id: app.id,
        resolved_at: at(10),
      },
    ]);
    const { rows: selected } = await sql.query(
      'SELECT account_github_id::int AS account_github_id, repository_selection, repositories FROM github_installations',
    );
    expect(selected).toEqual([
      {
        account_github_id: 900_001,
        repository_selection: 'selected',
        repositories: [
          {
            githubId: 11,
            ownerId: 900_001,
            fullName: 'acme/app',
            description: 'The app',
            stargazerCount: 120,
            isPrivate: false,
          },
          {
            githubId: 12,
            ownerId: 900_001,
            fullName: 'acme/lib',
            description: null,
            stargazerCount: 4,
            isPrivate: false,
          },
          {
            githubId: 13,
            ownerId: 900_001,
            fullName: 'acme/private-tool',
            description: null,
            stargazerCount: 0,
            isPrivate: true,
          },
        ],
      },
    ]);
    expect(fake.tokens.map((token) => [token.installationId, token.repositories, token.permissions])).toEqual([
      [77, null, { metadata: 'read' }],
    ]);
  });

  it('T11.5 suspended installation raises installation_suspended, asks no token, keeps stored repos, resolves on unsuspend', async () => {
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 78, account: 'acme', account_id: 900_001, repositories: ['acme/app'] }],
      },
    });
    const app = await makeReadyApp(writer(), fake);
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    fake.updateInstallation(78, { suspended_at: '2026-11-17T09:30:00Z' });
    fake.tokens.length = 0;
    clock.set(at(5));
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    expect(await alertRows()).toEqual([
      {
        kind: 'installation_suspended',
        key: '78',
        detail: { account: 'acme' },
        project_id: null,
        github_app_id: app.id,
        resolved_at: null,
      },
    ]);
    expect(fake.tokens).toEqual([]);
    fake.updateInstallation(78, { suspended_at: null });
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    expect((await alertRows()).map((a) => a.resolved_at)).toEqual([at(5)]);
  });

  it('T11.12 two Apps (org + user): targeted { github_app_id } vs global {} refresh, independent JWTs/tokens, updates owner_login on rename, only enqueues compare lookups for own projects', async () => {
    fake.load({
      apps: [
        {
          id: 1001,
          slug: 'gitaudience-acme',
          owner: 'acme-new',
          owner_id: 900_001,
          owner_type: 'Organization',
          installations: [{ id: 71, account: 'acme-new', account_id: 900_001, repositories: ['acme-new/app'] }],
          repositories: [{ id: 11, owner_id: 900_001, full_name: 'acme-new/app', stargazers_count: 10 }],
        },
        {
          id: 1002,
          slug: 'gitaudience-octocat',
          owner: 'octocat',
          owner_id: 900_002,
          owner_type: 'User',
          installations: [{ id: 72, account: 'octocat', account_id: 900_002, repositories: ['octocat/hello'] }],
          repositories: [{ id: 21, owner_id: 900_002, full_name: 'octocat/hello', stargazers_count: 5 }],
        },
      ],
    });
    const app1 = await makeReadyApp(writer(), fake, {
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      ownerType: 'organization',
      appId: 1001,
      slug: 'gitaudience-acme',
    });
    await makeReadyApp(writer(), fake, {
      ownerGithubId: 900_002,
      ownerLogin: 'octocat',
      ownerType: 'user',
      appId: 1002,
      slug: 'gitaudience-octocat',
    });
    const p1 = await makeProject(writer(), {
      slug: 'app',
      repoFullName: 'acme/app',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
    });
    const p2 = await makeProject(writer(), {
      slug: 'hello',
      repoFullName: 'octocat/hello',
      repoGithubId: 21,
      repoOwnerGithubId: 900_002,
    });
    const c1 = await makeCompareRepo(writer(), { projectId: p1.id, fullName: 'knadh/listmonk' });
    const c2 = await makeCompareRepo(writer(), { projectId: p2.id, fullName: 'mautic/mautic' });

    // Targeted refresh of app1 only.
    await jobs.installationRefresh(makeJob('github.installation_refresh', { github_app_id: app1.id }));
    expect((await sql.query('SELECT installation_id::int AS id FROM github_installations')).rows).toEqual([{ id: 71 }]);
    expect((await appRow(app1.id)).owner_login).toBe('acme-new');
    expect(await jobsOf('github.repo_lookup')).toEqual([{ kind: 'compare', compare_repo_id: c1.id }]);

    // Global refresh refreshes both Apps with independent tokens.
    await sql.query('DELETE FROM pgboss.job');
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    expect((await sql.query('SELECT installation_id::int AS id FROM github_installations ORDER BY id')).rows).toEqual([
      { id: 71 },
      { id: 72 },
    ]);
    expect(fake.tokens.map((t) => [t.appId, t.installationId])).toEqual([
      [1001, 71],
      [1001, 71],
      [1002, 72],
    ]);
    expect(await jobsOf('github.repo_lookup')).toEqual([
      { kind: 'compare', compare_repo_id: c1.id },
      { kind: 'compare', compare_repo_id: c2.id },
    ]);
  });

  it('T11.10 an alert created by refresh sends mail.send { alert_id } once while open; T11.9 disconnecting during refresh writes nothing; A9 SECRET_KEY changed logs actionable error', async () => {
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 88, account: 'acme', account_id: 900_001, repository_selection: 'all' }],
      },
    });
    const app = await makeReadyApp(writer(), fake);
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    clock.set(at(10));
    await jobs.installationRefresh(makeJob('github.installation_refresh', {}));
    const { rows: alerts } = await sql.query<{ id: number }>('SELECT id FROM alerts');
    expect(await jobsOf('mail.send')).toEqual([{ alert_id: alerts[0]?.id }]);

    // Disconnecting during refresh writes nothing.
    await sql.query('TRUNCATE github_apps, github_installations, alerts RESTART IDENTITY CASCADE');
    await sql.query('DELETE FROM pgboss.job');
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 89, account: 'acme', account_id: 900_001, repositories: ['acme/app'] }],
      },
    });
    const app2 = await makeReadyApp(writer(), fake);
    const held = fake.hold('GET', '/app/installations');
    const running = jobs.installationRefresh(makeJob('github.installation_refresh', { github_app_id: app2.id }));
    await held.reached;
    await writer().transaction((tx) => deleteGithubApp(tx, app2.id));
    held.release();
    await running;
    expect((await sql.query('SELECT count(*)::int AS n FROM github_installations')).rows).toEqual([{ n: 0 }]);

    // SECRET_KEY changed: actionable error log without leaking the key.
    const otherBox = new SecretBox(Buffer.alloc(32, 9).toString('base64'));
    const app3 = await makeReadyApp(writer(), fake);
    await sql.query('UPDATE github_apps SET private_key = $1 WHERE id = $2', [
      otherBox.seal(fake.appPem, SEALED_PRIVATE_KEY),
      app3.id,
    ]);
    await expect(jobs.installationRefresh(makeJob('github.installation_refresh', {}))).rejects.toThrow();
    const errors = logs.lines.filter((line) => line.includes('"level":50')).join('\n');
    expect(errors).toContain('SECRET_KEY');
    expect(errors).toContain('Disconnect');
    expect(logs.lines.join('\n')).not.toContain('PRIVATE KEY');
    expect(app.id).toBeGreaterThan(0);
  });
});

async function grantInstallation(
  githubAppId: number,
  installationId: number,
  names: string[],
  ownerId = 900_001,
  accountLogin = 'acme',
) {
  const repositories = (acmeRepos.repositories ?? [])
    .filter((repo) => names.includes(repo.full_name))
    .map((repo) => ({
      githubId: repo.id,
      ownerId: repo.owner_id ?? ownerId,
      fullName: repo.full_name,
      description: repo.description ?? null,
      stargazerCount: repo.stargazers_count ?? 0,
      isPrivate: repo.private ?? false,
    }));
  await replaceInstallations(writer(), githubAppId, [
    {
      installationId,
      accountGithubId: ownerId,
      accountLogin,
      repositorySelection: 'selected',
      suspendedAt: null,
      repositories,
    },
  ]);
}

describe('github.repo_lookup (fiche 11 & 13, v17)', () => {
  it('T11.6 project lookup uses a metadata token scoped to that single project repo; compare lookup uses the parent project App without cross-App fallback', async () => {
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 81, account: 'acme', account_id: 900_001, repositories: ['acme/app', 'acme/lib'] }],
      },
    });
    const ready = await makeReadyApp(writer(), fake);
    await grantInstallation(ready.id, 81, ['acme/app', 'acme/lib']);
    const p1 = await makeProject(writer(), {
      slug: 'app',
      repoFullName: 'acme/app',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
    });
    await makeProject(writer(), {
      slug: 'lib',
      repoFullName: 'acme/lib',
      repoGithubId: 12,
      repoOwnerGithubId: 900_001,
    });
    const compare = await makeCompareRepo(writer(), { projectId: p1.id, fullName: 'knadh/listmonk' });

    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'project', project_id: p1.id }));
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: compare.id }));
    expect(fake.tokens.map((t) => [t.installationId, t.repositories, t.permissions])).toEqual([
      [81, ['app'], { metadata: 'read' }],
      [81, null, { metadata: 'read' }],
    ]);

    // Project of another owner without an App: lookup skips cleanly (never uses acme's App).
    const otherProj = await makeProject(writer(), {
      slug: 'other',
      repoFullName: 'beta/tool',
      repoGithubId: 99,
      repoOwnerGithubId: 900_999,
    });
    const otherCompare = await makeCompareRepo(writer(), { projectId: otherProj.id, fullName: 'knadh/listmonk' });
    const reqsBefore = fake.requests.length;
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'project', project_id: otherProj.id }));
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: otherCompare.id }));
    expect(fake.requests.length).toBe(reqsBefore);
  });

  it('T13.9, T03.10 compare lookup: catalog match yields immediate counts; 404 or private removes compare_repo with repo_lookup_failed and enqueues compare_star_recompute; duplicate of own repo removed without alert', async () => {
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 85, account: 'acme', account_id: 900_001, repositories: ['acme/app'] }],
      },
    });
    const ready = await makeReadyApp(writer(), fake);
    await grantInstallation(ready.id, 85, ['acme/app']);
    const project = await makeProject(writer(), {
      slug: 'app',
      repoFullName: 'acme/app',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
    });
    const former = await makeGithubRepo(writer(), { githubId: 21, fullName: 'oldname/listmonk' });
    for (const state of ['complete', 'capped'] as const) {
      const person = await makePerson(writer(), { projectId: project.id });
      await makeStarredRead(writer(), { projectId: project.id, personId: person.id, state });
      await makeAudienceStar(writer(), { projectId: project.id, personId: person.id, repoId: former.id });
    }
    const compare = await makeCompareRepo(writer(), { projectId: project.id, fullName: 'knadh/listmonk' });
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: compare.id }));
    expect((await readCompareRepoById(writer(), compare.id))?.githubRepoId).toBe(former.id);
    expect(await readAudienceStarCounts(writer(), project.id, [former.id])).toEqual(new Map([[former.id, 2]]));
    expect(await jobsOf('sync.compare_star_recompute')).toEqual([{ project_id: project.id }]);

    // Re-running lookup when already linked sends no compare_star_recompute.
    await sql.query('DELETE FROM pgboss.job');
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: compare.id }));
    expect(await jobsOf('sync.compare_star_recompute')).toEqual([]);

    // 404 compare repo → deleted + alert { reason: 'not_found' } + compare_star_recompute.
    const missing = await makeCompareRepo(writer(), { projectId: project.id, fullName: 'nobody/nothing' });
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: missing.id }));
    expect(await readCompareRepoById(writer(), missing.id)).toBeNull();
    expect(await jobsOf('sync.compare_star_recompute')).toEqual([{ project_id: project.id }]);

    // Private compare repo → deleted + alert { reason: 'private' } + compare_star_recompute.
    await sql.query('DELETE FROM pgboss.job');
    const priv = await makeCompareRepo(writer(), { projectId: project.id, fullName: 'acme/private-tool' });
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: priv.id }));
    expect(await readCompareRepoById(writer(), priv.id)).toBeNull();
    expect(await jobsOf('sync.compare_star_recompute')).toEqual([{ project_id: project.id }]);
    expect(await alertRows()).toEqual([
      {
        kind: 'repo_lookup_failed',
        key: 'nobody/nothing',
        detail: { full_name: 'nobody/nothing', reason: 'not_found' },
        project_id: project.id,
        github_app_id: null,
        resolved_at: null,
      },
      {
        kind: 'repo_lookup_failed',
        key: 'acme/private-tool',
        detail: { full_name: 'acme/private-tool', reason: 'private' },
        project_id: project.id,
        github_app_id: null,
        resolved_at: null,
      },
    ]);

    // Compare repo resolving to the parent project's own repo → deleted WITHOUT alert.
    await sql.query('DELETE FROM alerts; DELETE FROM pgboss.job');
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 85, account: 'acme', account_id: 900_001, repositories: ['acme/app'] }],
        repositories: [
          ...(acmeRepos.repositories ?? []),
          { id: 11, owner_id: 900_001, full_name: 'acme/old-alias', stargazers_count: 120 },
        ],
      },
    });
    const alias = await makeCompareRepo(writer(), { projectId: project.id, fullName: 'acme/old-alias' });
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'compare', compare_repo_id: alias.id }));
    expect(await readCompareRepoById(writer(), alias.id)).toBeNull();
    expect(await alertRows()).toEqual([]);
    expect(await jobsOf('sync.compare_star_recompute')).toEqual([{ project_id: project.id }]);
  });

  it('T11.11 project lookup never deletes the project on 404 or private (raises repo_lookup_failed or repo_private); T03.1 runJobTwice is idempotent', async () => {
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 91, account: 'acme', account_id: 900_001, repositories: ['acme/app'] }],
      },
      rest: [{ method: 'GET', path: '/repos/acme/app', status: 404, body: {} }],
    });
    const ready = await makeReadyApp(writer(), fake);
    await grantInstallation(ready.id, 91, ['acme/app']);
    const own = await makeProject(writer(), {
      slug: 'app',
      repoFullName: 'acme/app',
      repoGithubId: 11,
      repoOwnerGithubId: 900_001,
    });
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'project', project_id: own.id }));
    expect((await sql.query('SELECT id FROM projects')).rows).toEqual([{ id: own.id }]);
    expect(await alertRows()).toEqual([
      {
        kind: 'repo_lookup_failed',
        key: 'acme/app',
        detail: { full_name: 'acme/app', reason: 'not_found' },
        project_id: own.id,
        github_app_id: null,
        resolved_at: null,
      },
    ]);

    // Private project repo raises repo_private without deleting project.
    await sql.query('DELETE FROM alerts');
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 91, account: 'acme', account_id: 900_001, repositories: ['acme/app'] }],
        repositories: [{ id: 11, owner_id: 900_001, full_name: 'acme/app', private: true, stargazers_count: 120 }],
      },
    });
    await jobs.repoLookup(makeJob('github.repo_lookup', { kind: 'project', project_id: own.id }));
    expect((await sql.query('SELECT id FROM projects')).rows).toEqual([{ id: own.id }]);
    expect(await alertRows()).toEqual([
      {
        kind: 'repo_private',
        key: 'acme/app',
        detail: { full_name: 'acme/app' },
        project_id: own.id,
        github_app_id: null,
        resolved_at: null,
      },
    ]);

    // Public again + runJobTwice: resolves repo_private and updates metadata cleanly.
    fake.load({
      app: {
        ...acmeRepos,
        installations: [{ id: 91, account: 'acme', account_id: 900_001, repositories: ['acme/app'] }],
      },
    });
    const data: JobData<'github.repo_lookup'> = { kind: 'project', project_id: own.id };
    await runJobTwice((job) => jobs.repoLookup(job), makeJob('github.repo_lookup', data));
    expect((await alertRows()).every((a) => a.resolved_at !== null)).toBe(true);
  });
});
