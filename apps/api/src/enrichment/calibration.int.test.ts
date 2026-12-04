import { createHash } from 'node:crypto';
import { createDb } from '@gitaudience/db';
import { takeLocks } from '@gitaudience/db/enrichment/write';
import { calibrationViewSchema, enrichmentRules } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { ensureDefaultProjectId, makeEnrichment, makeSyncRun, type PersonRow } from '@test/factories/index.js';
import { minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { logIn } from '@test/support/api.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, runJobTwice, stopLiveWork } from '@test/support/jobs.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import type { IdGenerator } from '../infra/ids.js';
import { EnrichmentJobs } from './enrichment.jobs.js';

/**
 * Fiche 14 (v16 step 5), the calibration: the draw of `enrichment.calibration_draw`
 * (sent by the close of the first passes of the "own" repositories, its
 * handler in the worker), « Refaire un tirage » and « Lancer sur toute
 * l'audience » (model §4.2, §4.3 E19, #93).
 */

const MEMBER_EMAIL = 'colleague@example.test';
const DAY = 86_400_000;

/** The seeds of the worker, chosen by the test (model §4.2: the seed comes from an injected generator). */
class ChosenSeeds implements IdGenerator {
  seeds: string[] = [];
  lockId(): string {
    throw new Error('the worker takes no lock');
  }
  capability(): string {
    throw new Error('the worker makes no capability');
  }
  labelId(): string {
    throw new Error('the worker sets no label here');
  }
  calibrationSeed(): string {
    const seed = this.seeds.shift();
    if (seed === undefined) throw new Error('no seed left');
    return seed;
  }
}

let t: EnrichmentTest;
let worker: INestApplicationContext;
let jobs: EnrichmentJobs;
let member: string;
const seeds = new ChosenSeeds();

beforeAll(async () => {
  t = await startEnrichmentTest();
  worker = await bootstrapWorker({ source: workerSource(t.db), clock: t.api.clock, ids: seeds });
  jobs = worker.get(EnrichmentJobs);
  await stopLiveWork(worker);
  await t.db.pool('superuser').query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [MEMBER_EMAIL]);
  member = await logIn(t.api, MEMBER_EMAIL);
});
afterAll(async () => {
  await worker.close();
  await t.close();
});
beforeEach(async () => {
  await t.reset({ phase: 'calibration' });
  seeds.seeds = [];
});

const superuser = () => t.db.pool('superuser');
const admin = () => createDb(superuser());

/** Every "own" repository has a closed pass: the condition of the draw (model §3). */
async function ownRepoClosed(): Promise<number> {
  const projectId = await ensureDefaultProjectId(admin());
  await makeSyncRun(admin(), { projectId, kind: 'own_repo', status: 'complete' });
  return projectId;
}

/** `recent` people who starred in the last 6 months, then `old` ones before, each with its first star. */
async function audience(recent: number, old: number): Promise<PersonRow[]> {
  const now = t.api.clock.now().getTime();
  return t.people(recent + old, (n) => ({
    firstStarredAt: n < recent ? new Date(now - (n + 1) * DAY) : new Date(now - 400 * DAY - (n - recent) * DAY),
  }));
}

async function settings(): Promise<{ phase: string; seed: string | null }> {
  const { rows } = await superuser().query<{ phase: string; seed: string | null }>(
    'SELECT enrichment_phase AS phase, calibration_seed AS seed FROM projects WHERE slug = $1',
    [t.slug],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('no project');
  return row;
}

async function drawn(): Promise<number[]> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM people WHERE calibration ORDER BY id');
  return rows.map((row) => row.id);
}

async function pendingDrawn(): Promise<number[]> {
  const { rows } = await superuser().query<{ id: number }>(
    `SELECT id FROM people WHERE calibration AND enrich_state = 'pending' ORDER BY id`,
  );
  return rows.map((row) => row.id);
}

const md5 = (text: string) => createHash('md5').update(text, 'utf8').digest('hex');

/**
 * The draw of model §4.2, computed apart: among the `pending` people of the
 * audience, those of the last 6 months ordered by `md5(seed || github_id)`,
 * completed by the most recent; `size` of them, ids sorted.
 */
function expectedDraw(people: readonly PersonRow[], seed: string, size: number = enrichmentRules.calibrationSize) {
  const since = t.api.clock.now();
  since.setUTCMonth(since.getUTCMonth() - enrichmentRules.calibrationMonths);
  const recent = people
    .filter((person) => person.firstStarredAt.getTime() >= since.getTime())
    .sort((a, b) => {
      const left = md5(`${seed}${a.githubId}`);
      const right = md5(`${seed}${b.githubId}`);
      return left < right ? -1 : left > right ? 1 : 0;
    });
  const older = people
    .filter((person) => person.firstStarredAt.getTime() < since.getTime())
    .sort((a, b) => b.firstStarredAt.getTime() - a.firstStarredAt.getTime() || a.id - b.id);
  return [...recent, ...older]
    .slice(0, size)
    .map((person) => person.id)
    .sort((a, b) => a - b);
}

const draw = async () => {
  const projectId = await ensureDefaultProjectId(admin());
  return jobs.calibrationDraw(makeJob('enrichment.calibration_draw', { project_id: projectId }));
};

async function route(action: 'launch' | 'redraw', cookie = t.owner) {
  const response = await t.api.request('POST', `/api/projects/${t.slug}/enrichment/calibration/${action}`, { cookie });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown), text };
}

describe('T14.14 the calibration draw', () => {
  it('T14.14 the same seed gives the same draw: 50 people of the last 6 months by md5(calibration_seed || github_id)', async () => {
    await ownRepoClosed();
    const people = await audience(60, 10);
    seeds.seeds = ['alpha'];
    await draw();
    expect(await settings()).toEqual({ phase: 'calibration', seed: 'alpha' });
    const first = await drawn();
    expect(first).toEqual(expectedDraw(people, 'alpha'));
    expect(first).toHaveLength(50);
    // Drawn again from nothing with the same seed: the same people; another seed draws others.
    await superuser().query('UPDATE people SET calibration = false');
    await superuser().query('UPDATE projects SET calibration_seed = NULL WHERE slug = $1', [t.slug]);
    seeds.seeds = ['alpha'];
    await draw();
    expect(await drawn()).toEqual(first);
    await superuser().query('UPDATE people SET calibration = false');
    await superuser().query('UPDATE projects SET calibration_seed = NULL WHERE slug = $1', [t.slug]);
    seeds.seeds = ['beta'];
    await draw();
    expect(await drawn()).toEqual(expectedDraw(people, 'beta'));
    expect(await drawn()).not.toEqual(first);
  });

  it('T14.14 fewer than 50 people of the last 6 months: completed with the most recent', async () => {
    await ownRepoClosed();
    const people = await audience(10, 45);
    seeds.seeds = ['alpha'];
    await draw();
    const result = await drawn();
    expect(result).toEqual(expectedDraw(people, 'alpha'));
    expect(result).toHaveLength(50);
    // The 5 oldest are left out.
    const oldest = people.slice(50).map((person) => person.id);
    expect(result.filter((id) => oldest.includes(id))).toEqual([]);
  });

  it('T14.14 « Refaire un tirage » changes the people not treated only', async () => {
    await ownRepoClosed();
    const people = await audience(70, 0);
    seeds.seeds = ['alpha'];
    await draw();
    const before = await drawn();
    // Two of the drawn people are treated (done).
    const treated = before.slice(0, 2);
    for (const personId of treated) await makeEnrichment(t.writer, { personId }, { now: t.api.clock.now() });
    const answer = await route('redraw');
    expect(answer.status, answer.text).toBe(200);
    expect(calibrationViewSchema.parse(answer.body)).toEqual({ phase: 'calibration', drawn: 48 });
    const { seed } = await settings();
    expect(seed).not.toBe('alpha');
    if (seed === null) throw new Error('a seed');
    const after = await drawn();
    for (const personId of treated) expect(after).toContain(personId);
    const pending = people.filter((person) => !treated.includes(person.id));
    expect(await pendingDrawn()).toEqual(expectedDraw(pending, seed, 48));
    expect(after).toHaveLength(50);
  });

  it('T14.14 enrichment.calibration_draw replayed (runJobTwice) or sent twice: one draw', async () => {
    const projectId = await ownRepoClosed();
    const people = await audience(60, 0);
    const send = () =>
      worker
        .get(UnitOfWork)
        .run(({ jobs: queue }) => queue.send('enrichment.calibration_draw', { project_id: projectId }));
    await send();
    await send();
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'enrichment.calibration_draw'`,
    );
    expect(rows[0]?.n).toBe(1);
    seeds.seeds = ['alpha', 'beta'];
    await runJobTwice(
      (job) => jobs.calibrationDraw(job),
      makeJob('enrichment.calibration_draw', { project_id: projectId }),
    );
    expect(await settings()).toEqual({ phase: 'calibration', seed: 'alpha' });
    expect(await drawn()).toEqual(expectedDraw(people, 'alpha'));
  });

  it('T14.14 the handler draws nothing while the project own_repo has no closed pass', async () => {
    await makeSyncRun(admin(), { projectId: t.projectId, kind: 'own_repo', status: 'running', finishedAt: null });
    await audience(5, 0);
    seeds.seeds = ['alpha'];
    await draw();
    expect(await settings()).toEqual({ phase: 'calibration', seed: null });
    expect(await drawn()).toEqual([]);
  });

  it('T14.14 recovery after empty draw: empty pass keeps seed null and blocks step 8; once an eligible stargazer arrives, draw succeeds and processing 1 person unlocks step 8', async () => {
    const projectId = await ownRepoClosed();
    await superuser().query('UPDATE projects SET onboarding_step = 7 WHERE id = $1', [projectId]);

    // 1. Empty draw leaves calibration_seed NULL and onboarding step 7 → 8 refused.
    seeds.seeds = ['alpha'];
    await draw();
    expect(await settings()).toEqual({ phase: 'calibration', seed: null });
    expect(await drawn()).toEqual([]);
    const blockedBeforeDraw = await t.api.request('PUT', `/api/projects/${t.slug}/onboarding-step`, {
      cookie: t.owner,
      body: { step: 8 },
    });
    expect(blockedBeforeDraw.status).toBe(400);
    expect(await blockedBeforeDraw.json()).toMatchObject({
      code: 'validation',
      details: { check: 'calibration_processed' },
    });

    // 2. An eligible stargazer arrives on a subsequent pass → draw succeeds and sets calibration_seed.
    const [person] = await audience(1, 0);
    expect(person).toBeDefined();
    seeds.seeds = ['beta'];
    await draw();
    expect(await settings()).toEqual({ phase: 'calibration', seed: 'beta' });
    expect(await drawn()).toEqual([person?.id]);

    // 3. While the drawn person is still pending, step 7 → 8 remains blocked.
    const blockedPending = await t.api.request('PUT', `/api/projects/${t.slug}/onboarding-step`, {
      cookie: t.owner,
      body: { step: 8 },
    });
    expect(blockedPending.status).toBe(400);

    // 4. Once that calibration person is processed, step 7 → 8 succeeds.
    await makeEnrichment(admin(), {
      projectId,
      personId: person?.id ?? 0,
      reviewState: 'ok',
    });
    const unlocked = await t.api.request('PUT', `/api/projects/${t.slug}/onboarding-step`, {
      cookie: t.owner,
      body: { step: 8 },
    });
    expect(unlocked.status).toBe(200);
    expect(await unlocked.json()).toMatchObject({ onboardingStep: 8 });
  });
});

describe('T14.26 the routes of the calibration', () => {
  it('T14.26 « Refaire un tirage » in phase open → invalid_transition (409), the draw unchanged', async () => {
    await ownRepoClosed();
    await audience(60, 0);
    seeds.seeds = ['alpha'];
    await draw();
    const before = await drawn();
    expect((await route('launch')).status).toBe(200);
    const answer = await route('redraw');
    expect([answer.status, (answer.body as { code?: string }).code]).toEqual([409, 'invalid_transition']);
    expect(await drawn()).toEqual(before);
    expect(await settings()).toEqual({ phase: 'open', seed: 'alpha' });
  });

  it('T14.26 « Lancer » twice → 200 and phase open', async () => {
    for (let n = 0; n < 2; n += 1) {
      const answer = await route('launch');
      expect(answer.status, answer.text).toBe(200);
      expect(calibrationViewSchema.parse(answer.body)).toEqual({ phase: 'open', drawn: 0 });
      expect((await settings()).phase).toBe('open');
    }
  });

  it('T14.26 « Refaire un tirage » before the first draw → 200, drawn > 0; then enrichment.calibration_draw changes neither the seed nor the draw', async () => {
    await ownRepoClosed();
    const people = await audience(30, 0);
    const answer = await route('redraw');
    expect(answer.status, answer.text).toBe(200);
    expect(calibrationViewSchema.parse(answer.body)).toEqual({ phase: 'calibration', drawn: 30 });
    const { seed } = await settings();
    if (seed === null) throw new Error('a seed');
    expect(await drawn()).toEqual(expectedDraw(people, seed));
    seeds.seeds = ['alpha'];
    await draw();
    expect(await settings()).toEqual({ phase: 'calibration', seed });
    expect(await drawn()).toEqual(expectedDraw(people, seed));
  });

  it('T14.26 « Refaire un tirage » on an empty audience → 200, drawn = 0, the seed still null', async () => {
    const answer = await route('redraw');
    expect(answer.status, answer.text).toBe(200);
    expect(calibrationViewSchema.parse(answer.body)).toEqual({ phase: 'calibration', drawn: 0 });
    expect(await settings()).toEqual({ phase: 'calibration', seed: null });
  });

  it('T14.26 « Lancer » before the first draw, then enrichment.calibration_draw → nobody drawn', async () => {
    await ownRepoClosed();
    await audience(20, 0);
    expect((await route('launch')).status).toBe(200);
    seeds.seeds = ['alpha'];
    await draw();
    expect(await drawn()).toEqual([]);
    expect(await settings()).toEqual({ phase: 'open', seed: null });
  });

  it('T14.18 a member can neither launch nor redraw (forbidden_role), and nothing is written (the requalification: step 8)', async () => {
    await audience(5, 0);
    for (const action of ['launch', 'redraw'] as const) {
      const answer = await route(action, member);
      expect([answer.status, (answer.body as { code?: string }).code]).toEqual([403, 'forbidden_role']);
    }
    expect(await settings()).toEqual({ phase: 'calibration', seed: null });
    expect(await drawn()).toEqual([]);
  });
});

async function openedAt(): Promise<Date | null> {
  const { rows } = await superuser().query<{ opened_at: Date | null }>(
    'SELECT enrichment_opened_at AS opened_at FROM projects WHERE slug = $1',
    [t.slug],
  );
  return rows[0]?.opened_at ?? null;
}

async function screenOpenedAt(cookie = t.owner): Promise<unknown> {
  const response = await t.api.request('GET', `/api/projects/${t.slug}/enrichment`, { cookie });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { openedAt?: unknown }).openedAt;
}

describe('T14.39 the date of the launch (v16, ratification of the maquettes v2)', () => {
  it('T14.39 null in phase calibration; « Lancer » sets it to now with the phase open; replayed later, neither the phase nor the date change; « Refaire un tirage » leaves it; GET /api/projects/:slug/enrichment gives it', async () => {
    await ownRepoClosed();
    await audience(60, 0);
    seeds.seeds = ['alpha'];
    await draw();
    expect(await openedAt()).toBeNull();
    expect(await screenOpenedAt()).toBeNull();
    // « Refaire un tirage » in phase calibration: the date stays null.
    expect((await route('redraw')).status).toBe(200);
    expect(await openedAt()).toBeNull();
    const launchedAt = t.api.clock.now();
    expect((await route('launch')).status).toBe(200);
    expect(await settings()).toMatchObject({ phase: 'open' });
    expect(await openedAt()).toEqual(launchedAt);
    // Replayed a day later: nothing changes.
    t.api.clock.set(new Date(launchedAt.getTime() + DAY));
    expect((await route('launch')).status).toBe(200);
    expect(await openedAt()).toEqual(launchedAt);
    expect((await route('redraw')).status).toBe(409);
    expect(await openedAt()).toEqual(launchedAt);
    expect(await screenOpenedAt()).toBe(launchedAt.toISOString());
    expect(await screenOpenedAt(member)).toBe(launchedAt.toISOString());
  });

  it('T14.39 « Lancer » before the first draw sets the date too, in the same write as the phase', async () => {
    const launchedAt = t.api.clock.now();
    expect((await route('launch')).status).toBe(200);
    const { rows } = await superuser().query<{ phase: string; opened_at: Date | null; seed: string | null }>(
      'SELECT enrichment_phase AS phase, enrichment_opened_at AS opened_at, calibration_seed AS seed FROM projects WHERE slug = $1',
      [t.slug],
    );
    expect(rows).toEqual([{ phase: 'open', opened_at: launchedAt, seed: null }]);
  });
});

// T21.23 (v16 GET /api/instance/onboarding/progress) was removed in step 2; v17 onboarding progress is tested in step 5.

/** The people of the calibration with an active lock (`next_people`): their work in progress. */
async function lockedDrawn(): Promise<number[]> {
  const { rows } = await superuser().query<{ id: number }>(
    `SELECT p.id FROM people p JOIN locks l ON l.person_id = p.id
      WHERE p.calibration AND l.status = 'active' AND l.expires_at > $1 ORDER BY p.id`,
    [t.api.clock.now()],
  );
  return rows.map((row) => row.id);
}

async function waitingOnALock(count: number, attempts = 400): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) >= count) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** The draw of `seed` among the people `pending` without an active lock, for the places left (`size`). */
async function expectedAmongFree(people: readonly PersonRow[], seed: string, size: number) {
  const { rows } = await superuser().query<{ id: number }>(
    `SELECT p.id FROM people p WHERE p.enrich_state = 'pending'
       AND NOT EXISTS (SELECT 1 FROM locks l WHERE l.person_id = p.id AND l.status = 'active' AND l.expires_at > $1)`,
    [t.api.clock.now()],
  );
  const free = new Set(rows.map((row) => row.id));
  return expectedDraw(
    people.filter((person) => free.has(person.id)),
    seed,
    size,
  );
}

describe("T14.14 the draw is exact: 50 places, the work in progress kept (revue de l'étape 5)", () => {
  it('T14.14 « Refaire un tirage » keeps the people of the calibration whose lock of next_people is active: their places are reserved', async () => {
    await ownRepoClosed();
    const people = await audience(200, 0);
    seeds.seeds = ['alpha'];
    await draw();
    const agent = await t.agent(await t.token());
    const served = await agent.next(10, await agent.instructions());
    expect(served).toHaveLength(10);
    const locked = await lockedDrawn();
    expect(locked).toHaveLength(10);
    const answer = await route('redraw');
    expect(calibrationViewSchema.parse(answer.body)).toEqual({ phase: 'calibration', drawn: 40 });
    const after = await drawn();
    expect(after).toHaveLength(50);
    for (const id of locked) expect(after).toContain(id);
    const { seed } = await settings();
    if (seed === null) throw new Error('a seed');
    expect(after.filter((id) => !locked.includes(id))).toEqual(await expectedAmongFree(people, seed, 40));
  });

  for (const order of ['save first', 'redraw first'] as const) {
    it(`T14.14 « Refaire un tirage » while save_enrichment saves a person of the calibration: exactly 50, the person kept (${order})`, async () => {
      await ownRepoClosed();
      await audience(200, 0);
      seeds.seeds = ['alpha'];
      await draw();
      const agent = await t.agent(await t.token());
      const instructions = await agent.instructions();
      const [lock] = await agent.next(1, instructions);
      if (lock === undefined) throw new Error('one lock');
      const person = await agent.person(lock);
      expect((await agent.saveDossier(lock, minimalDossier(person))).isError).toBe(false);
      const read = await agent.dossier(lock);
      const { rows } = await superuser().query<{ id: number }>('SELECT id FROM people WHERE login = $1', [lock.login]);
      const personId = rows[0]?.id;
      const holder = await superuser().connect();
      let saving: ReturnType<typeof agent.save> | undefined;
      let redrawing: ReturnType<typeof route> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM people WHERE id = $1 FOR UPDATE', [personId]);
        if (order === 'save first') {
          saving = agent.save(lock, instructions, minimalPayload(read));
          expect(await waitingOnALock(1)).toBe(true);
          redrawing = route('redraw');
        } else {
          redrawing = route('redraw');
          expect(await waitingOnALock(1)).toBe(true);
          saving = agent.save(lock, instructions, minimalPayload(read));
        }
        expect(await waitingOnALock(2)).toBe(true);
      } finally {
        await holder.query('COMMIT');
        holder.release();
      }
      const [saved, redrawn] = await Promise.all([saving, redrawing]);
      expect(saved?.isError, saved?.text).toBe(false);
      expect(redrawn?.status, redrawn?.text).toBe(200);
      const after = await drawn();
      expect(after).toHaveLength(50);
      expect(after).toContain(personId);
    });
  }

  it('T14.14 « Refaire un tirage » while next_people takes locks on the calibration: the people it took keep their places, exactly 50', async () => {
    await ownRepoClosed();
    await audience(200, 0);
    seeds.seeds = ['alpha'];
    await draw();
    await t.token();
    const { rows: tokens } = await superuser().query<{ id: number }>('SELECT max(id)::int AS id FROM api_tokens');
    const tokenId = tokens[0]?.id;
    if (tokenId === undefined) throw new Error('a token');
    const taker = await t.db.pool('api').connect();
    let taken: string[] = [];
    let redrawing: ReturnType<typeof route> | undefined;
    try {
      await taker.query('BEGIN');
      const projectId = await ensureDefaultProjectId(admin());
      const locks = await takeLocks(
        createDb(taker),
        {
          projectId,
          tokenId,
          n: 5,
          locks: Array.from({ length: 5 }, (_, n) => ({
            lockId: `00000000-0000-4000-d000-00000000000${n + 1}`,
            crawlCapabilityHash: Buffer.alloc(32, n + 1),
            decideCapabilityHash: Buffer.alloc(32, n + 11),
          })),
          calibrationOnly: true,
          configVersion: 1,
          profileVersions: {},
          mcpServerNameRevision: 0,
          lockMinutes: 30,
        },
        t.api.clock.now(),
      );
      taken = locks.map((lock) => lock.login);
      expect(taken).toHaveLength(5);
      redrawing = route('redraw');
      expect(await waitingOnALock(1)).toBe(true);
      await taker.query('COMMIT');
    } finally {
      await taker.query('ROLLBACK').catch(() => undefined);
      taker.release();
    }
    const answer = await redrawing;
    expect(calibrationViewSchema.parse(answer?.body)).toEqual({ phase: 'calibration', drawn: 45 });
    const { rows } = await superuser().query<{ login: string; calibration: boolean }>(
      'SELECT login, calibration FROM people WHERE login = ANY($1::text[]) ORDER BY login',
      [taken],
    );
    expect(rows.every((row) => row.calibration)).toBe(true);
    expect(await drawn()).toHaveLength(50);
  });
});
