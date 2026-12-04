import { createDb } from '@gitaudience/db';
import { runSeed } from '@gitaudience/fixtures';
import {
  DEMO_PROJECT_SLUG,
  type EnrichmentScreenView,
  enrichmentScreenViewSchema,
  jobDataSchemas,
  type StoredPayload,
} from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import {
  makeCrawlDossier,
  makeEnrichment,
  makePayload,
  makeTargetProfile,
  makeTargetProfileVersion,
  type PersonRow,
  setOverride,
  skipPerson,
} from '@test/factories/index.js';
import { logIn, TEST_NOW, TEST_ROOT_EMAIL } from '@test/support/api.js';
import { putDraft, testConfig } from '@test/support/config.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { demoApiSource, workerSource } from '@test/support/env.js';
import { makeJob, stopLiveWork } from '@test/support/jobs.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { PeopleBulkJobs } from '../people/bulk.jobs.js';

/**
 * Fiche 14 (v16, ratification of the maquettes v2): the screen
 * Enrichissement is read by one route, `GET /api/enrichment` (`read`,
 * owner and member): the phase and the date of the launch, the published
 * version, the progress (the KPI of the dashboard), the calibration, the
 * 20 latest enrichments, the requalification by cause and its last pass.
 */

const MEMBER_EMAIL = 'colleague@example.test';
const MINUTE = 60_000;

let t: EnrichmentTest;
let worker: INestApplicationContext;
let handler: PeopleBulkJobs;
let member: string;
let owner: number;

const superuser = () => t.db.pool('superuser');
const now = () => t.api.clock.now();

beforeAll(async () => {
  t = await startEnrichmentTest();
  worker = await bootstrapWorker({ source: workerSource(t.db), clock: t.api.clock });
  handler = worker.get(PeopleBulkJobs);
  await stopLiveWork(worker);
  await superuser().query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(t.api, MEMBER_EMAIL);
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  owner = rows[0]?.id ?? 0;
});
afterAll(async () => {
  await worker.close();
  await t.close();
});
beforeEach(async () => {
  await t.reset({ phase: 'calibration' });
  await superuser().query(`DELETE FROM pgboss.job WHERE name = 'people.bulk'`);
  await superuser().query(`DELETE FROM sync_runs WHERE kind = 'bulk'`);
});

async function read(cookie = t.owner, path = `/api/projects/${t.slug}/enrichment`) {
  const response = await t.api.request('GET', path, { cookie });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown), text };
}

async function screen(cookie = t.owner): Promise<EnrichmentScreenView> {
  const answer = await read(cookie);
  expect(answer.status, answer.text).toBe(200);
  return enrichmentScreenViewSchema.parse(answer.body);
}

/** The two profiles of the version 1, in their display order. */
async function profiles(): Promise<[number, number]> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY display_order');
  return [rows[0]?.id ?? 0, rows[1]?.id ?? 0];
}

/** A published version of the configuration (`facts` changed by `change`), without a profile given. */
async function publish(change: (config: ReturnType<typeof testConfig>) => ReturnType<typeof testConfig>) {
  const draftRevision = await putDraft(t.api, t.owner, { ...change(testConfig()), draft_profiles: [] });
  const response = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
    cookie: t.owner,
    body: { draft_revision: draftRevision },
  });
  expect(response.status, await response.clone().text()).toBe(201);
}

/** A statement of this database waits on a lock (another connection holds it). */
async function waitingOnALock(attempts = 400): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) >= 1) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** The one job `people.bulk` sent. */
async function sentJob() {
  const { rows } = await superuser().query<{ data: unknown }>(
    `SELECT data FROM pgboss.job WHERE name = 'people.bulk' ORDER BY created_on`,
  );
  return jobDataSchemas['people.bulk'].parse(rows[0]?.data);
}

/** A new version that changes only the label of `seniority` (no profile reduced). */
const relabelled = (label: string) => (config: ReturnType<typeof testConfig>) => ({
  ...config,
  facts: config.facts.map((fact) => (fact.key === 'seniority' ? { ...fact, label } : fact)),
});

/** An enrichment with these agent scores (`{profile: version}`), roles, confidence and number of sources. */
async function enrich(
  person: PersonRow,
  values: {
    scores?: Record<number, number>;
    roles?: StoredPayload['facts'][string] | null;
    confidence?: StoredPayload['confidence'];
    sources?: number;
    configVersion?: number;
    reviewState?: 'ok' | 'to_review';
  } = {},
) {
  const scores = values.scores ?? {};
  const payload = makePayload({
    profile_scores: Object.fromEntries(Object.keys(scores).map((id) => [id, { level: 'high', reason: 'Founder.' }])),
    confidence: values.confidence ?? 'high',
    summary: 'Write to lena@acme.example.',
  });
  if (values.roles === null) delete payload.facts.roles;
  else if (values.roles !== undefined) payload.facts.roles = values.roles;
  const sources = Array.from({ length: values.sources ?? 1 }, (_, n) => ({
    source_id: `s${n + 1}`,
    url: `https://acme.example/${n + 1}`,
    kind: 'page' as const,
    notes: 'Works at Acme, lena@acme.example.',
  }));
  return makeEnrichment(
    t.writer,
    {
      personId: person.id,
      reviewState: values.reviewState ?? 'ok',
      ...(values.configVersion === undefined ? {} : { configVersion: values.configVersion }),
      payload,
      crawlDossier: makeCrawlDossier({
        sources,
        emails: [{ email: 'lena@acme.example', source_url: 'https://acme.example/1' }],
      }),
      profileVersions: Object.fromEntries(Object.entries(scores)),
    },
    { now: now() },
  );
}

describe('T14.38 GET /api/enrichment: rights, parameters, an empty base', () => {
  it('T14.38 an owner and a member read it (200); a parameter → validation; without a draw: phase calibration, nothing drawn, nothing enriched, no cause, no pass', async () => {
    const empty = await screen();
    expect(empty).toEqual({
      phase: 'calibration',
      openedAt: null,
      configVersion: 1,
      progress: { audience: 0, enriched: 0, pending: 0, toReview: 0, skipped: 0, error: 0 },
      calibration: { drawn: false, count: 0, people: [] },
      recent: [],
      requalify: { configOutdated: 0, profileMissing: 0, profileOutdated: 0, total: 0 },
      lastRequalification: null,
    });
    expect(await screen(member)).toEqual(empty);
    const refused = await read(t.owner, `/api/projects/${t.slug}/enrichment?phase=open`);
    expect([refused.status, (refused.body as { code?: string }).code]).toEqual([400, 'validation']);
  });

  it('T14.38 without a published version: configVersion null and every cause at 0', async () => {
    await t.reset({ phase: 'calibration', publish: false });
    const view = await screen();
    expect(view.configVersion).toBeNull();
    expect(view.requalify).toEqual({ configOutdated: 0, profileMissing: 0, profileOutdated: 0, total: 0 });
  });

  it('T14.38 the same read in demo mode (DEMO_MODE=true, without a session)', async () => {
    const demoDb = await createTestDatabase();
    try {
      await runSeed(createDb(demoDb.pool('worker')), {
        scenario: 'demo',
        seed: 1,
        now: new Date('2026-11-18T00:00:00.000Z'),
        people: 200,
        stage: 'full',
        reset: false,
      });
      const demoApi = await bootstrapApi({ source: demoApiSource(demoDb), port: 0 });
      try {
        const origin = (await demoApi.getUrl()).replace('[::1]', 'localhost');
        const res = await fetch(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/enrichment`);
        expect(res.status).toBe(200);
        const view = enrichmentScreenViewSchema.parse(await res.json());
        expect(view.phase).toBe('open');
        expect(view.calibration.drawn).toBe(true);
        expect(view.progress.audience).toBeGreaterThan(0);
      } finally {
        await demoApi.close();
      }
    } finally {
      await demoDb.drop();
    }
  }, 120_000);
});

describe('T14.38 the calibration of the screen', () => {
  /** 50 people of the calibration, the seed set: one done, one to_review (no current enrichment), one skipped. */
  async function calibration() {
    const [first] = await profiles();
    const people = await t.people(50, () => ({ calibration: true }));
    await superuser().query(`UPDATE projects SET calibration_seed = 'alpha' WHERE slug = $1`, [t.slug]);
    const [done, toReview, skipped] = [people[10], people[20], people[30]];
    if (done === undefined || toReview === undefined || skipped === undefined) throw new Error('50 people');
    await enrich(done, {
      scores: { [first]: 1 },
      roles: { values: [{ key: 'backend', source: 's1' }] },
      confidence: 'medium',
      sources: 3,
    });
    await enrich(toReview, { roles: { value: 'unknown' }, confidence: 'low', sources: 2, reviewState: 'to_review' });
    await skipPerson(t.writer, skipped.id, 'no_public_info', { now: now() });
    return { first, people, done, toReview, skipped };
  }

  it('T14.38 50 people in the order first_starred_at DESC, id DESC, each with its state; done and to_review with the values of their enrichment; pending ones with four nulls', async () => {
    const w = await calibration();
    const view = await screen();
    expect(view.calibration.drawn).toBe(true);
    expect(view.calibration.count).toBe(50);
    const expected = [...w.people].sort(
      (a, b) => b.firstStarredAt.getTime() - a.firstStarredAt.getTime() || b.id - a.id,
    );
    expect(view.calibration.people.map((row) => row.personId)).toEqual(expected.map((person) => person.id));
    const row = (person: PersonRow) => view.calibration.people.find((item) => item.personId === person.id);
    expect(row(w.done)).toEqual({
      personId: w.done.id,
      login: w.done.login,
      enrichState: 'done',
      roles: { state: 'known', value: ['backend'] },
      profile: { profileId: w.first, level: 'high', stale: false },
      confidence: 'medium',
      sources: 3,
    });
    expect(row(w.toReview)).toEqual({
      personId: w.toReview.id,
      login: w.toReview.login,
      enrichState: 'to_review',
      roles: { state: 'unknown' },
      profile: { profileId: w.first, level: null, stale: false },
      confidence: 'low',
      sources: 2,
    });
    expect(row(w.skipped)).toMatchObject({ enrichState: 'skipped', roles: null, profile: null, sources: null });
    const pending = w.people.find((person) => person !== w.done && person !== w.toReview && person !== w.skipped);
    if (pending === undefined) throw new Error('a pending person');
    expect(row(pending)).toEqual({
      personId: pending.id,
      login: pending.login,
      enrichState: 'pending',
      roles: null,
      profile: null,
      confidence: null,
      sources: null,
    });
    // Still readable after the launch.
    expect(
      (await t.api.request('POST', `/api/projects/${t.slug}/enrichment/calibration/launch`, { cookie: t.owner }))
        .status,
    ).toBe(200);
    expect((await screen()).calibration.count).toBe(50);
  });

  it('T14.38 the work of the agent: a correction of the score or of a fact does not change the row; a roles option removed by a publication is rendered removed; a profile changed after the enrichment is stale', async () => {
    const w = await calibration();
    const before = (await screen()).calibration.people.find((item) => item.personId === w.done.id);
    await setOverride(
      t.writer,
      {
        personId: w.done.id,
        field: `profiles.${w.first}`,
        entry: { level: 'low', reason: null, profile_version: 1 },
        actor: owner,
      },
      { now: now() },
    );
    await setOverride(
      t.writer,
      { personId: w.done.id, field: 'facts.roles', entry: { value: ['cto'] }, actor: owner },
      { now: now() },
    );
    expect((await screen()).calibration.people.find((item) => item.personId === w.done.id)).toEqual(before);

    await publish((config) => ({
      ...config,
      facts: config.facts.map((fact) =>
        fact.key === 'roles'
          ? { ...fact, options: (fact.options ?? []).filter((item) => item.key !== 'backend') }
          : fact,
      ),
    }));
    await makeTargetProfileVersion(t.writer, w.first, { publishedBy: owner });
    const after = (await screen()).calibration.people.find((item) => item.personId === w.done.id);
    expect(after?.roles).toEqual({ state: 'known', value: ['backend'], removed: true });
    expect(after?.profile).toEqual({ profileId: w.first, level: 'high', stale: true });
  });

  it('T14.38 without a fact roles multi of scope person published, roles is null; a roles absent from the payload is not_searched; without an active profile, profile is null', async () => {
    const w = await calibration();
    const notSearched = w.people[40];
    if (notSearched === undefined) throw new Error('50 people');
    await enrich(notSearched, { roles: null });
    expect((await screen()).calibration.people.find((item) => item.personId === notSearched.id)?.roles).toEqual({
      state: 'not_searched',
    });
    await superuser().query('UPDATE target_profiles SET archived_at = $1', [now()]);
    expect((await screen()).calibration.people.find((item) => item.personId === w.done.id)?.profile).toBeNull();
    await publish((config) => ({ ...config, facts: config.facts.filter((fact) => fact.key !== 'roles') }));
    const view = await screen();
    for (const row of view.calibration.people) expect(row.roles, String(row.personId)).toBeNull();
  });

  it('T14.38 a draw of 12 people only: count = 12', async () => {
    await t.people(12, () => ({ calibration: true }));
    await t.people(3);
    await superuser().query(`UPDATE projects SET calibration_seed = 'alpha' WHERE slug = $1`, [t.slug]);
    const view = await screen();
    expect([view.calibration.drawn, view.calibration.count, view.calibration.people.length]).toEqual([true, 12, 12]);
  });
});

describe('T14.38 the latest enrichments of the screen', () => {
  it('T14.38 at most 20, the most recent first, without hidden, suspect nor gone; a to_review with its reviewState; no email anywhere', async () => {
    await t.reset({ phase: 'open' });
    const people = await t.people(23);
    const ids: number[] = [];
    for (const [n, person] of people.entries()) {
      t.api.clock.set(new Date(now().getTime() + MINUTE));
      const enrichment = await enrich(person, { reviewState: n >= 21 ? 'to_review' : 'ok' });
      ids.push(enrichment.id);
    }
    // The most recent one, to review, is hidden by an owner: left out.
    const hidden = ids[22];
    const hiding = await t.api.request('POST', `/api/projects/${t.slug}/enrichments/${hidden}/hide`, {
      cookie: t.owner,
    });
    expect(hiding.status, await hiding.clone().text()).toBe(200);
    // A suspect and a gone account, enriched after everybody: left out.
    for (const overrides of [{ suspectAuto: true }, { goneAt: now() }]) {
      const [left] = await t.people(1, () => overrides);
      if (left === undefined) throw new Error('a person');
      t.api.clock.set(new Date(now().getTime() + MINUTE));
      await enrich(left);
    }
    const answer = await read();
    expect(answer.text).not.toMatch(/@/);
    const view = enrichmentScreenViewSchema.parse(answer.body);
    expect(view.recent.map((row) => row.enrichmentId)).toEqual(ids.slice(0, 22).reverse().slice(0, 20));
    expect(view.recent[0]).toMatchObject({
      enrichmentId: ids[21],
      personId: people[21]?.id,
      login: people[21]?.login,
      reviewState: 'to_review',
      confidence: 'high',
      sources: 1,
    });
    expect(view.recent[1]?.reviewState).toBe('ok');
    expect(view.recent[0]?.createdAt).toBe(new Date(TEST_NOW.getTime() + 22 * MINUTE).toISOString());
  });
});

describe('T14.38 the progress, the version and the requalification of the screen', () => {
  it('T14.38 the causes and their total without duplicate, equal to the people POST /api/enrichment/requalify {all: true} aims at; progress equals the KPI of the dashboard; configVersion the published one', async () => {
    await t.reset({ phase: 'open' });
    const [f, a] = await profiles();
    const [configOnly, both, missing, outdated, upToDate] = await t.people(5);
    if (
      configOnly === undefined ||
      both === undefined ||
      missing === undefined ||
      outdated === undefined ||
      upToDate === undefined
    )
      throw new Error('5 people');
    const third = (await makeTargetProfile(t.writer, { name: 'Third', displayOrder: 3, publishedBy: owner })).profile;
    const c = third.id;
    // The third profile moves to its version 2: a score of its version 1 is outdated.
    await makeTargetProfileVersion(t.writer, c, { publishedBy: owner });
    // An earlier configuration version; its scores up to date.
    await enrich(configOnly, { configVersion: 1, scores: { [f]: 1, [a]: 1, [c]: 2 } });
    // An earlier configuration version and no agent score for the third profile: two causes.
    await enrich(both, { configVersion: 1, scores: { [f]: 1, [a]: 1 } });
    await publish(relabelled('Seniority v2'));
    // No agent score for the third profile.
    await enrich(missing, { scores: { [f]: 1, [a]: 1 } });
    // An outdated agent score for the third profile (its version 1).
    await enrich(outdated, { scores: { [f]: 1, [a]: 1, [c]: 1 } });
    await enrich(upToDate, { scores: { [f]: 1, [a]: 1, [c]: 2 } });
    await t.people(2);

    const view = await screen();
    expect(view.configVersion).toBe(2);
    expect(view.requalify).toEqual({ configOutdated: 2, profileMissing: 2, profileOutdated: 1, total: 4 });
    const dashboard = await t.api.request('GET', `/api/projects/${t.slug}/reports/dashboard`, { cookie: t.owner });
    const { kpis } = (await dashboard.json()) as { kpis: Record<string, number> };
    expect(view.progress).toEqual({
      audience: kpis.audience,
      enriched: kpis.enriched,
      pending: kpis.pending,
      toReview: kpis.toReview,
      skipped: kpis.skipped,
      error: kpis.error,
    });
    expect(view.progress).toMatchObject({ audience: 7, enriched: 5, pending: 2 });

    // The pass of POST /api/projects/:slug/enrichment/requalify {all: true}, then E11 by its handler.
    const posted = await t.api.request('POST', `/api/projects/${t.slug}/enrichment/requalify`, {
      cookie: t.owner,
      body: { all: true },
    });
    expect(posted.status).toBe(202);
    const { runId } = (await posted.json()) as { runId: number };
    const running = await screen();
    expect(running.lastRequalification).toEqual({
      runId,
      status: 'running',
      expected: 1,
      done: 0,
      startedAt: now().toISOString(),
      stopped: null,
    });
    await handler.bulk(makeJob('people.bulk', await sentJob()));
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM people WHERE pending_reason = 'requalify'`,
    );
    expect(rows[0]?.n).toBe(view.requalify.total);
    expect((await screen(member)).lastRequalification).toMatchObject({ runId, status: 'complete', done: 1 });
  });

  it('T14.38 one snapshot: a publication committed between two reads of the route changes neither the version nor the causes it gives', async () => {
    await t.reset({ phase: 'open' });
    const [person] = await t.people(1);
    if (person === undefined) throw new Error('a person');
    const [f, a] = await profiles();
    await enrich(person, { configVersion: 1, scores: { [f]: 1, [a]: 1 } });
    const holder = await superuser().connect();
    let reading: ReturnType<typeof read> | undefined;
    try {
      // A publication of the version 2 on another connection; its lock of config_versions makes the route wait
      // after its first read (instance_settings), until the publication is committed.
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE config_versions IN ACCESS EXCLUSIVE MODE');
      await holder.query(
        `INSERT INTO config_versions (project_id, version, config, published_at, published_by)
         SELECT project_id, 2, config, published_at, published_by FROM config_versions WHERE project_id = $1 AND version = 1`,
        [t.projectId],
      );
      await holder.query('UPDATE projects SET config_version = 2 WHERE id = $1', [t.projectId]);
      reading = read();
      expect(await waitingOnALock()).toBe(true);
      await holder.query('COMMIT');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    const answer = await reading;
    expect(answer?.status, answer?.text).toBe(200);
    const view = enrichmentScreenViewSchema.parse(answer?.body);
    // The state before the publication everywhere: version 1, nobody of an earlier version.
    expect([view.configVersion, view.requalify]).toEqual([
      1,
      { configOutdated: 0, profileMissing: 0, profileOutdated: 0, total: 0 },
    ]);
    // Read again: the state after it, everywhere.
    const after = await screen();
    expect([after.configVersion, after.requalify.configOutdated, after.requalify.total]).toEqual([2, 1, 1]);
  });

  it('T14.38 a pass stopped by a publication: status incomplete and stopped outdated', async () => {
    await t.reset({ phase: 'open' });
    const [person] = await t.people(1);
    if (person === undefined) throw new Error('a person');
    await enrich(person, { configVersion: 1 });
    await publish(relabelled('Seniority v2'));
    const posted = await t.api.request('POST', `/api/projects/${t.slug}/enrichment/requalify`, {
      cookie: t.owner,
      body: { all: true },
    });
    const { runId } = (await posted.json()) as { runId: number };
    await superuser().query(`UPDATE sync_runs SET done = 1, detail = detail || '{"cursor": 0}' WHERE id = $1`, [runId]);
    await publish(relabelled('Seniority v3'));
    await handler.bulk(makeJob('people.bulk', await sentJob()));
    expect((await screen()).lastRequalification).toMatchObject({
      runId,
      status: 'incomplete',
      done: 1,
      stopped: 'outdated',
    });
  });
});
