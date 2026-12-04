import { createDb } from '@gitaudience/db';
import {
  makeCompareRepo,
  makeExchangingApp,
  makeGithubApp,
  makeGithubRepo,
  makeProject,
} from '@test/factories/index.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { raiseAlert, resolveAlert, resolveAlertsExcept } from '../alerts/write.js';
import { upsertRepoMetadata } from '../catalog/write.js';
import {
  lockReadyApp,
  readCompareRepo,
  readCompareReposWithoutGithubId,
  readGithubAppStateById,
  readInstallations,
} from './read.js';
import {
  addCompareRepo,
  beginManifestExchange,
  completeManifestExchange,
  deleteGithubApp,
  failManifestExchange,
  recordCompareRepoLookup,
  replaceInstallations,
} from './write.js';

const MINUTE = 60_000;
const T0 = new Date('2026-11-17T10:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * MINUTE);

let db: TestDatabase;
let sql: pg.Pool;
const tx = () => createDb(db.pool('api'));
const worker = () => createDb(db.pool('worker'));

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    'TRUNCATE github_apps, github_installations, compare_repos, projects, github_repos, alerts RESTART IDENTITY CASCADE',
  );
});

async function storedApps() {
  const { rows } = await sql.query(
    'SELECT id, owner_login, status, exchange_started_at, app_id::int AS app_id, private_key FROM github_apps ORDER BY id',
  );
  return rows;
}

const exchanged = {
  ownerGithubId: 900_001,
  ownerLogin: 'acme',
  ownerType: 'organization' as const,
  appId: 1,
  slug: 'gitaudience-acme',
  clientId: 'Iv1.x',
  clientSecret: 'v1.a.b.c',
  privateKey: 'v1.d.e.f',
  webhookSecret: null,
  permissions: { metadata: 'read', contents: 'write' },
};

describe('the state of a GitHub App, read by the api (fiche 11, model §3, #80, v17)', () => {
  it('T11.7 an exchanging row reads exchanging at exchange_started_at + 59 min and "no App" at + 60 min, without writing', async () => {
    const app = await makeExchangingApp(worker(), T0, { ownerLogin: 'acme' });
    expect(await readGithubAppStateById(tx(), app.id, at(59))).toEqual({
      id: app.id,
      ownerLogin: 'acme',
      ownerType: 'organization',
      status: 'exchanging',
      exchangeStartedAt: T0,
    });
    const before = await sql.query('SELECT xmin::text AS xmin FROM github_apps WHERE id = $1', [app.id]);
    expect(await readGithubAppStateById(tx(), app.id, at(60))).toEqual({
      id: app.id,
      ownerLogin: 'acme',
      ownerType: 'organization',
      status: 'none',
    });
    expect(await readGithubAppStateById(tx(), app.id, at(600))).toEqual({
      id: app.id,
      ownerLogin: 'acme',
      ownerType: 'organization',
      status: 'none',
    });
    // The base keeps exchanging: the read wrote nothing.
    expect(await storedApps()).toEqual([
      {
        id: app.id,
        owner_login: 'acme',
        status: 'exchanging',
        exchange_started_at: T0,
        app_id: null,
        private_key: null,
      },
    ]);
    expect((await sql.query('SELECT xmin::text AS xmin FROM github_apps WHERE id = $1', [app.id])).rows).toEqual(
      before.rows,
    );
  });

  it('no row reads null; ready reads without any secret', async () => {
    expect(await readGithubAppStateById(tx(), 999, T0)).toBeNull();
    const app = await makeGithubApp(worker(), {
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      appId: 424242,
      slug: 'gitaudience-acme',
    });
    const ready = await readGithubAppStateById(tx(), app.id, T0);
    expect(ready).toEqual({
      id: app.id,
      ownerGithubId: 900_001,
      ownerLogin: 'acme',
      ownerType: 'organization',
      status: 'ready',
      appId: 424242,
      slug: 'gitaudience-acme',
      permissions: { metadata: 'read', contents: 'write' },
    });
    expect(JSON.stringify(ready)).not.toContain('sealed');
  });
});

describe('the return of GitHub (fiche 11, v17)', () => {
  it('T11.7 writes exchanging with exchange_started_at = now when there is no row', async () => {
    const started = await beginManifestExchange(tx(), { ownerLogin: 'acme', ownerType: 'organization' }, T0);
    expect(started).toEqual({ kind: 'started', id: expect.any(Number), exchangeStartedAt: T0 });
    expect(await storedApps()).toEqual([
      {
        id: started.kind === 'started' ? started.id : 0,
        owner_login: 'acme',
        status: 'exchanging',
        exchange_started_at: T0,
        app_id: null,
        private_key: null,
      },
    ]);
  });

  it('T11.7 the next return of GitHub replaces a row exchanging for an hour or more, and a failed row, as if there were none', async () => {
    await makeExchangingApp(worker(), T0, { ownerLogin: 'acme' });
    const second = await beginManifestExchange(tx(), { ownerLogin: 'acme', ownerType: 'organization' }, at(60));
    expect(second).toEqual({ kind: 'started', id: expect.any(Number), exchangeStartedAt: at(60) });
    if (second.kind !== 'started') throw new Error('expected started');
    expect(await storedApps()).toEqual([
      {
        id: second.id,
        owner_login: 'acme',
        status: 'exchanging',
        exchange_started_at: at(60),
        app_id: null,
        private_key: null,
      },
    ]);
    await failManifestExchange(worker(), second.id, at(60));
    const third = await beginManifestExchange(tx(), { ownerLogin: 'acme', ownerType: 'organization' }, at(70));
    expect(third).toEqual({ kind: 'started', id: expect.any(Number), exchangeStartedAt: at(70) });
  });

  it('T11.8 two returns at once for the same owner: one writes, the other is refused', async () => {
    const results = await Promise.all(
      [T0, at(0)].map((now) =>
        createDb(db.pool('api')).transaction((t) =>
          beginManifestExchange(t, { ownerLogin: 'acme', ownerType: 'organization' }, now),
        ),
      ),
    );
    expect(results.map((result) => result.kind).sort()).toEqual(['refused', 'started']);
    expect(await storedApps()).toHaveLength(1);
  });

  it('T11.8 a return on a ready App or a row exchanging for less than an hour is refused and changes nothing', async () => {
    const app = await makeExchangingApp(worker(), T0, { ownerLogin: 'acme' });
    expect(await beginManifestExchange(tx(), { ownerLogin: 'acme', ownerType: 'organization' }, at(59))).toEqual({
      kind: 'refused',
      status: 'exchanging',
    });
    expect(await storedApps()).toEqual([
      {
        id: app.id,
        owner_login: 'acme',
        status: 'exchanging',
        exchange_started_at: T0,
        app_id: null,
        private_key: null,
      },
    ]);
    await sql.query('TRUNCATE github_apps CASCADE');
    await makeGithubApp(worker(), { ownerLogin: 'acme', ownerGithubId: 900_001 });
    expect(await beginManifestExchange(tx(), { ownerLogin: 'ACME', ownerType: 'organization' }, T0)).toEqual({
      kind: 'refused',
      status: 'ready',
    });
  });
});

describe('the result of the exchange (fiche 11, #80)', () => {
  it('T11.7 written only while the row is exchanging with the same exchange_started_at, even after the hour; then exchange_started_at is null', async () => {
    const app = await makeExchangingApp(worker(), T0, { ownerLogin: 'acme' });
    expect(await completeManifestExchange(worker(), app.id, at(1), exchanged)).toBe('stale');
    expect(await failManifestExchange(worker(), app.id, at(1))).toBe(false);
    expect(await completeManifestExchange(worker(), app.id, T0, exchanged)).toBe('completed');
    expect(await storedApps()).toEqual([
      {
        id: app.id,
        owner_login: 'acme',
        status: 'ready',
        exchange_started_at: null,
        app_id: 1,
        private_key: 'v1.d.e.f',
      },
    ]);
    expect(await completeManifestExchange(worker(), app.id, T0, exchanged)).toBe('stale');
    expect(await failManifestExchange(worker(), app.id, T0)).toBe(false);
  });

  it('T11.2 failed after the last attempt: exchange_started_at null, no secret', async () => {
    const app = await makeExchangingApp(worker(), T0, { ownerLogin: 'acme' });
    expect(await failManifestExchange(worker(), app.id, T0)).toBe(true);
    expect(await storedApps()).toEqual([
      { id: app.id, owner_login: 'acme', status: 'failed', exchange_started_at: null, app_id: null, private_key: null },
    ]);
  });

  it('T02.3 the CHECKs refuse an exchanging row without exchange_started_at, and a ready row without its key', async () => {
    await expect(
      sql.query(
        `INSERT INTO github_apps (owner_login, owner_type, status) VALUES ('acme', 'organization', 'exchanging')`,
      ),
    ).rejects.toThrow(/github_apps_exchange_started_at/);
    await expect(
      sql.query(
        `INSERT INTO github_apps (owner_login, owner_type, status, app_id, slug) VALUES ('acme', 'organization', 'ready', 1, 'x')`,
      ),
    ).rejects.toThrow(/github_apps_ready_complete/);
    await expect(
      sql.query(`INSERT INTO github_apps (owner_login, owner_type, status) VALUES ('acme', 'organization', 'other')`),
    ).rejects.toThrow(/github_apps_status_check/);
  });
});

describe('installations, comparison repositories and alerts (fiche 11, v17)', () => {
  it('replaces the installations of one App: upserted, the others deleted; a null list keeps the stored one', async () => {
    const app = await makeGithubApp(worker());
    const repo = {
      githubId: 1,
      ownerId: 900_001,
      fullName: 'acme/app',
      description: null,
      stargazerCount: 3,
      isPrivate: false,
    };
    await replaceInstallations(worker(), app.id, [
      {
        installationId: 2,
        accountGithubId: 900_001,
        accountLogin: 'acme',
        repositorySelection: 'selected',
        suspendedAt: null,
        repositories: [repo],
      },
      {
        installationId: 3,
        accountGithubId: 900_002,
        accountLogin: 'other',
        repositorySelection: 'all',
        suspendedAt: null,
        repositories: [],
      },
    ]);
    const deleted = await replaceInstallations(worker(), app.id, [
      {
        installationId: 2,
        accountGithubId: 900_001,
        accountLogin: 'acme',
        repositorySelection: 'selected',
        suspendedAt: T0,
        repositories: null,
      },
    ]);
    expect(deleted).toEqual([3]);
    expect(await readInstallations(tx(), app.id)).toEqual([
      {
        installationId: 2,
        githubAppId: app.id,
        accountGithubId: 900_001,
        accountLogin: 'acme',
        repositorySelection: 'selected',
        suspendedAt: T0,
        repositories: [repo],
      },
    ]);
  });

  it('adds a comparison repository once per project (name case ignored), with github_repo_id when the catalog knows the name', async () => {
    const project = await makeProject(worker());
    const known = await makeGithubRepo(worker(), { fullName: 'Knadh/Listmonk' });
    const added = await addCompareRepo(tx(), project.id, { fullName: 'knadh/listmonk' }, T0);
    expect(added.created).toBe(true);
    expect(await addCompareRepo(tx(), project.id, { fullName: 'KNADH/listmonk' }, T0)).toEqual({
      id: added.id,
      created: false,
    });
    const row = await readCompareRepo(tx(), project.id, added.id);
    expect(row).toMatchObject({ githubId: null, githubRepoId: known.id });
  });

  it('records a comparison lookup: github_id, catalog row, name; a duplicate comparison row in the same project is removed (#85)', async () => {
    const project = await makeProject(worker());
    const compare = await makeCompareRepo(worker(), { projectId: project.id, fullName: 'acme/App' });
    const now = at(1);
    const catalogId = await upsertRepoMetadata(
      worker(),
      { githubId: 99, fullName: 'acme/app', description: 'd', topics: ['b', 'a', 'a'], stargazerCount: 12 },
      now,
    );
    const lookup = { githubId: 99, githubRepoId: catalogId, fullName: 'acme/app' };
    expect(await recordCompareRepoLookup(worker(), compare.id, lookup)).toEqual({
      result: 'recorded',
      projectId: project.id,
      relinked: true,
    });
    expect(await readCompareRepo(tx(), project.id, compare.id)).toMatchObject({
      githubId: 99,
      githubRepoId: catalogId,
      fullName: 'acme/app',
      catalog: { stargazerCount: 12, description: 'd' },
    });
    const { rows } = await sql.query('SELECT topics, meta_updated_at FROM github_repos WHERE id = $1', [catalogId]);
    expect(rows).toEqual([{ topics: ['a', 'b'], meta_updated_at: now }]);
    // The same repository followed under another name in the same project: removed as duplicate.
    const twin = await makeCompareRepo(worker(), { projectId: project.id, fullName: 'acme/older-name' });
    expect(await recordCompareRepoLookup(worker(), twin.id, lookup)).toEqual({
      result: 'duplicate',
      projectId: project.id,
      relinked: false,
    });
    expect(await readCompareRepo(tx(), project.id, twin.id)).toBeNull();
    expect(await recordCompareRepoLookup(worker(), twin.id, lookup)).toEqual({
      result: 'gone',
      projectId: null,
      relinked: false,
    });
  });

  it('T11.11 a name corrected by GitHub to a name already followed in the project removes the duplicate comparison row', async () => {
    const project = await makeProject(worker());
    const followed = await makeCompareRepo(worker(), { projectId: project.id, fullName: 'acme/new' });
    const renamedCompare = await makeCompareRepo(worker(), { projectId: project.id, fullName: 'acme/old' });
    const lookup = { githubId: 51, githubRepoId: null, fullName: 'ACME/New' };
    expect(await recordCompareRepoLookup(worker(), renamedCompare.id, lookup)).toMatchObject({ result: 'duplicate' });
    expect(await readCompareRepo(tx(), project.id, renamedCompare.id)).toBeNull();
    expect(await readCompareRepo(tx(), project.id, followed.id)).toMatchObject({
      fullName: 'acme/new',
      githubId: null,
    });
  });

  it('T11.11 two simultaneous additions of the same name (case differs) make one row; the unique index refuses a second row', async () => {
    const project = await makeProject(worker());
    const [one, two] = await Promise.all([
      worker().transaction((t) => addCompareRepo(t, project.id, { fullName: 'acme/app' }, T0)),
      worker().transaction((t) => addCompareRepo(t, project.id, { fullName: 'ACME/App' }, T0)),
    ]);
    expect([one.created, two.created].sort()).toEqual([false, true]);
    expect(one.id).toBe(two.id);
    await expect(
      sql.query(`INSERT INTO compare_repos (project_id, full_name) VALUES ($1, 'Acme/APP')`, [project.id]),
    ).rejects.toThrow(/unique/);
  });

  it('T11.9 disconnecting an App deletes the App and its installations (cascade), leaving projects and compare_repos intact; lockReadyApp sees only the same ready App', async () => {
    const app = await makeGithubApp(worker(), { appId: 7 });
    await replaceInstallations(worker(), app.id, [
      {
        installationId: 1,
        accountGithubId: 900_001,
        accountLogin: 'acme',
        repositorySelection: 'selected',
        suspendedAt: null,
        repositories: [],
      },
    ]);
    const project = await makeProject(worker());
    const compare = await makeCompareRepo(worker(), { projectId: project.id, fullName: 'other/comp' });
    expect(await worker().transaction((t) => lockReadyApp(t, app.id, 7))).toBe(true);
    expect(await worker().transaction((t) => lockReadyApp(t, app.id, 8))).toBe(false);
    expect(await readCompareReposWithoutGithubId(tx(), project.id)).toEqual([compare.id]);
    await worker().transaction((t) => deleteGithubApp(t, app.id));
    expect(await storedApps()).toEqual([]);
    expect(await readInstallations(tx(), app.id)).toEqual([]);
    expect(await readCompareRepo(tx(), project.id, compare.id)).not.toBeNull();
    expect(await worker().transaction((t) => lockReadyApp(t, app.id, 7))).toBe(false);
    const exchanging = await makeExchangingApp(worker(), T0);
    await worker().transaction((t) => deleteGithubApp(t, exchanging.id));
    expect(await storedApps()).toEqual([]);
  });

  it('T11.10 an alert is created once per scope, kind and key while open, moved forward, resolved, then created again; each creation sends mail.send {alert_id}', async () => {
    const app = await makeGithubApp(worker());
    const scope = { githubAppId: app.id } as const;
    const jobs = new RecordingJobSink();
    const alert = { scope, kind: 'installation_not_selected', key: '7', detail: { account: 'acme' } } as const;
    const first = await raiseAlert(worker(), jobs, alert, T0);
    expect(first).toEqual({ created: true, id: first.id });
    expect(await raiseAlert(worker(), jobs, alert, at(5))).toEqual({ created: false, id: first.id });
    expect(await resolveAlert(worker(), scope, 'installation_not_selected', '7', at(6))).toBe(true);
    expect(await resolveAlert(worker(), scope, 'installation_not_selected', '7', at(7))).toBe(false);
    const again = await raiseAlert(worker(), jobs, alert, at(8));
    expect(again.created).toBe(true);
    const other = await raiseAlert(worker(), jobs, { ...alert, key: '8' }, at(8));
    expect(await resolveAlertsExcept(worker(), scope, 'installation_not_selected', ['8'], at(9))).toEqual(['7']);
    const { rows } = await sql.query('SELECT key, first_at, last_at, resolved_at FROM alerts ORDER BY id');
    expect(rows).toEqual([
      { key: '7', first_at: T0, last_at: at(5), resolved_at: at(6) },
      { key: '7', first_at: at(8), last_at: at(8), resolved_at: at(9) },
      { key: '8', first_at: at(8), last_at: at(8), resolved_at: null },
    ]);
    expect(jobs.sent.map((job) => [job.name, job.data])).toEqual([
      ['mail.send', { alert_id: first.id }],
      ['mail.send', { alert_id: again.id }],
      ['mail.send', { alert_id: other.id }],
    ]);
  });
});

describe('(v16/v17, model §3, §4.6) the change of github_repo_id told by recordCompareRepoLookup, under its lock', () => {
  /** Waits until a backend of the database waits on a lock. */
  async function someoneWaits(): Promise<void> {
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      const { rows } = await sql.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if ((rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('no backend waits on a lock');
  }

  it('T03.10 two answers of github.repo_lookup at the same time: each tells whether it changed github_repo_id, read under the lock of the row; the last one is never missed', async () => {
    const project = await makeProject(worker());
    const former = await makeGithubRepo(worker(), { githubId: 61, fullName: 'acme/former' });
    const current = await makeGithubRepo(worker(), { githubId: 62, fullName: 'acme/current' });
    const compare = await makeCompareRepo(worker(), {
      projectId: project.id,
      fullName: 'acme/current',
      githubRepoId: former.id,
    });
    const answer = (githubRepoId: number) => ({
      githubId: 62,
      githubRepoId,
      fullName: 'acme/current',
    });

    // The first answer links the row to `current` and holds its transaction; the second, an older answer of GitHub,
    // links it back to `former` and waits for the lock of the row.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written: () => void = () => undefined;
    const recorded = new Promise<void>((resolve) => {
      written = resolve;
    });
    let firstOutcome: unknown;
    const first = worker().transaction(async (t) => {
      firstOutcome = await recordCompareRepoLookup(t, compare.id, answer(current.id));
      written();
      await held;
    });
    await recorded;
    const second = worker().transaction((t) => recordCompareRepoLookup(t, compare.id, answer(former.id)));
    await someoneWaits();
    release();
    const [, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toEqual({ result: 'recorded', projectId: project.id, relinked: true });
    expect(secondOutcome).toEqual({ result: 'recorded', projectId: project.id, relinked: true });
    expect((await readCompareRepo(tx(), project.id, compare.id))?.githubRepoId).toBe(former.id);
    // The same answer again: nothing changed.
    expect(await recordCompareRepoLookup(worker(), compare.id, answer(former.id))).toEqual({
      result: 'recorded',
      projectId: project.id,
      relinked: false,
    });
  });
});
