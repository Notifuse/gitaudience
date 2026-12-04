import { type Config, DomainError, ONBOARDING_DONE } from '@gitaudience/shared';
import { makeMember, makeProject } from '@test/factories/index.js';
import { resetConfig, testConfig, testDraftProfiles } from '@test/support/config.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Executor } from '../client.js';
import { createTargetProfile, publishConfigDraft, publishInitialConfig, saveConfigDraft } from './write.js';

/**
 * Fiche 16 (#107, v17): the writes of the configuration and of the target
 * profiles are serialized under the lock of `projects`, on two connections,
 * at the level of the queries.
 */

const NOW = new Date('2026-11-18T09:00:00.000Z');

let db: TestDatabase;
let superuser: pg.Pool;
let api: Executor;
let projectId: number;
let owner: number;

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  api = createDb(db.pool('api'));
  projectId = (await makeProject(createDb(db.pool('worker')))).id;
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await resetConfig(superuser, 6, projectId);
  owner = (await makeMember(api)).id;
  // The version 1 and its two profiles, by the initial publication, then the onboarding finished.
  const draftRevision = await api.transaction((tx) =>
    saveConfigDraft(
      tx,
      projectId,
      { draft: { ...testConfig(), draft_profiles: testDraftProfiles() }, draftRevision: 0 },
      NOW,
    ),
  );
  await api.transaction((tx) =>
    publishInitialConfig(tx, new RecordingJobSink(), projectId, { publishedBy: owner, draftRevision }, NOW),
  );
  await superuser.query('UPDATE projects SET onboarding_step = $1 WHERE id = $2', [ONBOARDING_DONE, projectId]);
});

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Waits until a lock is requested and not granted in this database (pg_locks), without a fixed delay. */
async function someoneWaitsOnALock(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await superuser.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE NOT l.granted AND a.datname = current_database()`,
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('no backend waits on a lock');
}

/** Runs `work` in a transaction kept open until `release` opens; `held` opens once the work is done. */
function holdOpen<T>(work: (tx: Executor) => Promise<T>) {
  const held = gate();
  const release = gate();
  const done = api.transaction(async (tx) => {
    const result = await work(tx);
    held.open();
    await release.promise;
    return result;
  });
  return { held: held.promise, release: release.open, done };
}

/** The code of a refusal, or `ok`. */
async function outcome(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
}

async function settings() {
  const { rows } = await superuser.query<{ config_version: number; profiles_revision: number }>(
    'SELECT config_version, profiles_revision FROM projects WHERE id = $1',
    [projectId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no project');
  return row;
}

function withoutOption(config: Config, key: string, option: string): Config {
  return {
    ...config,
    facts: config.facts.map((fact) =>
      fact.key === key ? { ...fact, options: (fact.options ?? []).filter((item) => item.key !== option) } : fact,
    ),
  };
}

async function draft(config: Config): Promise<number> {
  return api.transaction((tx) => saveConfigDraft(tx, projectId, { draft: config }, NOW));
}

describe('T16.10 two publications at the same revision', () => {
  it('T16.10 the second waits for the lock of the first (pg_locks); after the COMMIT of the first it publishes nothing (draft_outdated); one version', async () => {
    const draftRevision = await draft({ ...testConfig(), instructions: 'v2' });
    const publish = (tx: Executor) =>
      publishConfigDraft(tx, new RecordingJobSink(), projectId, { publishedBy: owner, draftRevision }, NOW);
    const first = holdOpen(publish);
    await first.held;
    const second = outcome(api.transaction(publish));
    await someoneWaitsOnALock();
    first.release();
    expect((await first.done).version).toBe(2);
    expect(await second).toBe('draft_outdated');
    const { rows } = await superuser.query<{ version: number }>(
      'SELECT version FROM config_versions WHERE project_id = $1 ORDER BY version',
      [projectId],
    );
    expect(rows.map((row) => row.version)).toEqual([1, 2]);
  });

  it('T16.10 two distinct projects publish concurrently without waiting for each other', async () => {
    const otherId = (await makeProject(createDb(db.pool('worker')), { slug: 'other-pub', repoFullName: 'beta/pub' }))
      .id;
    try {
      const otherRev0 = await api.transaction((tx) =>
        saveConfigDraft(
          tx,
          otherId,
          { draft: { ...testConfig(), draft_profiles: testDraftProfiles() }, draftRevision: 0 },
          NOW,
        ),
      );
      await api.transaction((tx) =>
        publishInitialConfig(
          tx,
          new RecordingJobSink(),
          otherId,
          { publishedBy: owner, draftRevision: otherRev0 },
          NOW,
        ),
      );
      await superuser.query('UPDATE projects SET onboarding_step = $1 WHERE id = $2', [ONBOARDING_DONE, otherId]);

      const revA = await draft({ ...testConfig(), instructions: 'A v2' });
      const revB = await api.transaction((tx) =>
        saveConfigDraft(tx, otherId, { draft: { ...testConfig(), instructions: 'B v2' } }, NOW),
      );

      const first = holdOpen((tx) =>
        publishConfigDraft(tx, new RecordingJobSink(), projectId, { publishedBy: owner, draftRevision: revA }, NOW),
      );
      await first.held;
      // Project B finishes while project A's transaction is still holding its row lock.
      const resB = await api.transaction((tx) =>
        publishConfigDraft(tx, new RecordingJobSink(), otherId, { publishedBy: owner, draftRevision: revB }, NOW),
      );
      expect(resB.version).toBe(2);
      first.release();
      expect((await first.done).version).toBe(2);
    } finally {
      await superuser.query('DELETE FROM projects WHERE id = $1', [otherId]);
    }
  });
});

describe('T16.9 two writes of the draft under the same revision read, after the onboarding (revue lot 4 point 3)', () => {
  it('T16.9 the second waits for the lock of the first; after its COMMIT it writes nothing (draft_outdated); without a revision the last writer wins', async () => {
    const read = await draft({ ...testConfig(), instructions: 'read' });
    const write = (instructions: string) => (tx: Executor) =>
      saveConfigDraft(tx, projectId, { draft: { ...testConfig(), instructions }, draftRevision: read }, NOW);
    const first = holdOpen(write('first'));
    await first.held;
    const second = outcome(api.transaction(write('second')));
    await someoneWaitsOnALock();
    first.release();
    expect(await first.done).toBe(read + 1);
    expect(await second).toBe('draft_outdated');
    const stored = async () =>
      (
        await superuser.query<{ i: string }>("SELECT config_draft->>'instructions' AS i FROM projects WHERE id = $1", [
          projectId,
        ])
      ).rows[0]?.i;
    expect(await stored()).toBe('first');
    expect(await draft({ ...testConfig(), instructions: 'last writer' })).toBe(read + 2);
    expect(await stored()).toBe('last writer');
  });
});

describe('T16.20 a creation of a profile and a publication that removes its option, on two connections (#107)', () => {
  const create = (focus: { fact_key: string; option_key?: string }[]) => (tx: Executor) =>
    createTargetProfile(
      tx,
      new RecordingJobSink(),
      projectId,
      { profile: { name: 'Data people', description: '', focus }, publishedBy: owner },
      NOW,
    );

  it('T16.20 the publication first: the creation waits for the lock, then is refused (validation); profiles_revision unchanged', async () => {
    const before = await settings();
    const draftRevision = await draft(withoutOption(testConfig(), 'roles', 'data'));
    const publication = holdOpen((tx) =>
      publishConfigDraft(tx, new RecordingJobSink(), projectId, { publishedBy: owner, draftRevision }, NOW),
    );
    await publication.held;
    const creation = outcome(api.transaction(create([{ fact_key: 'roles', option_key: 'data' }])));
    await someoneWaitsOnALock();
    publication.release();
    await publication.done;
    expect(await creation).toBe('validation');
    // No profile was created nor reduced: profiles_revision does not move (model §2.1).
    expect(await settings()).toEqual({ config_version: 2, profiles_revision: before.profiles_revision });
  });

  it('T16.20 the creation first: the publication waits, then reduces the profile; profiles_revision up by 1 per write', async () => {
    const before = await settings();
    const draftRevision = await draft(withoutOption(testConfig(), 'roles', 'data'));
    const creation = holdOpen(create([{ fact_key: 'roles', option_key: 'data' }, { fact_key: 'decision_maker' }]));
    await creation.held;
    const publication = api.transaction((tx) =>
      publishConfigDraft(tx, new RecordingJobSink(), projectId, { publishedBy: owner, draftRevision }, NOW),
    );
    await someoneWaitsOnALock();
    creation.release();
    const id = await creation.done;
    expect((await publication).revisedProfiles).toEqual([{ id, version: 2 }]);
    const { rows } = await superuser.query<{ focus: unknown }>(
      'SELECT focus FROM target_profile_versions WHERE profile_id = $1 AND version = 2',
      [id],
    );
    expect(rows[0]?.focus).toEqual([{ fact_key: 'decision_maker' }]);
    expect(await settings()).toEqual({ config_version: 2, profiles_revision: before.profiles_revision + 2 });
  });

  it('T16.20 the creation first with the option as its only reference: the publication is refused (profile_without_facts)', async () => {
    const before = await settings();
    const draftRevision = await draft(withoutOption(testConfig(), 'roles', 'data'));
    const creation = holdOpen(create([{ fact_key: 'roles', option_key: 'data' }]));
    await creation.held;
    const publication = outcome(
      api.transaction((tx) =>
        publishConfigDraft(tx, new RecordingJobSink(), projectId, { publishedBy: owner, draftRevision }, NOW),
      ),
    );
    await someoneWaitsOnALock();
    creation.release();
    await creation.done;
    expect(await publication).toBe('profile_without_facts');
    expect(await settings()).toEqual({ config_version: 1, profiles_revision: before.profiles_revision + 1 });
  });

  it('T16.20 a publication on project A never blocks profile creation on project B', async () => {
    const otherId = (await makeProject(createDb(db.pool('worker')), { slug: 'other-prof', repoFullName: 'beta/prof' }))
      .id;
    try {
      const otherRev0 = await api.transaction((tx) =>
        saveConfigDraft(
          tx,
          otherId,
          { draft: { ...testConfig(), draft_profiles: testDraftProfiles() }, draftRevision: 0 },
          NOW,
        ),
      );
      await api.transaction((tx) =>
        publishInitialConfig(
          tx,
          new RecordingJobSink(),
          otherId,
          { publishedBy: owner, draftRevision: otherRev0 },
          NOW,
        ),
      );
      await superuser.query('UPDATE projects SET onboarding_step = $1 WHERE id = $2', [ONBOARDING_DONE, otherId]);

      const revA = await draft({ ...testConfig(), instructions: 'A v2' });
      const holdingA = holdOpen((tx) =>
        publishConfigDraft(tx, new RecordingJobSink(), projectId, { publishedBy: owner, draftRevision: revA }, NOW),
      );
      await holdingA.held;
      const createdOnB = await api.transaction((tx) =>
        createTargetProfile(
          tx,
          new RecordingJobSink(),
          otherId,
          { profile: { name: 'Independent', description: '', focus: [{ fact_key: 'roles' }] }, publishedBy: owner },
          NOW,
        ),
      );
      expect(createdOnB).toBeGreaterThan(0);
      holdingA.release();
      await holdingA.done;
    } finally {
      await superuser.query('DELETE FROM projects WHERE id = $1', [otherId]);
    }
  });
});
