import { createDb } from '@gitaudience/db';
import { takeLocks } from '@gitaudience/db/enrichment/write';
import { applyPersonEvent, type PersonEventInput } from '@gitaudience/db/lifecycle/write';
import { countProcessedCapped } from '@gitaudience/db/projects/read';
import type { ServedLock } from '@gitaudience/shared';
import type { FakeAgent, LockInstructions } from '@test/fake-agent/agent.js';
import { minimalDossier, minimalPayload, profileVersionsOf } from '@test/fake-agent/agent.js';
import { TEST_ROOT_EMAIL } from '@test/support/api.js';
import { type EnrichmentTest, enrichOne, startEnrichmentTest } from '@test/support/enrichment.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * Fiche 14 (v16 step 4): `save_enrichment` (controls 1 to 7, model §4.2),
 * `skip_person`, the refusals and the life of `lock_dossiers`, through /mcp.
 */

const MINUTE = 60_000;

let t: EnrichmentTest;
beforeAll(async () => {
  t = await startEnrichmentTest();
});
afterAll(async () => t.close());
beforeEach(async () => t.reset());

const superuser = () => t.db.pool('superuser');

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error('empty');
  return item;
}

async function lockOf(lockId: string) {
  const { rows } = await superuser().query<{ status: string; refusals: number; tools_seen: number }>(
    'SELECT status, refusals, tools_seen FROM locks WHERE lock_id = $1',
    [lockId],
  );
  return rows[0];
}

async function personOf(login: string) {
  const { rows } = await superuser().query<{
    id: number;
    enrich_state: string;
    pending_reason: string | null;
    queue_at: Date;
    current_enrichment_id: number | null;
    profile_updated_at: Date | null;
    first_starred_at: Date;
  }>(
    'SELECT id, enrich_state, pending_reason, queue_at, current_enrichment_id, profile_updated_at, first_starred_at FROM people WHERE login = $1',
    [login],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no person ${login}`);
  return row;
}

async function count(table: string, where = 'true', values: unknown[] = []): Promise<number> {
  const { rows } = await superuser().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
    values,
  );
  return rows[0]?.n ?? 0;
}

async function ownerId(): Promise<number> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [
    TEST_ROOT_EMAIL,
  ]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no owner');
  return id;
}

/** An event of the table applied as its caller does (E10 by the sync, E12 or E14 by an owner), at the clock of the api. */
async function event(personId: number, input: PersonEventInput): Promise<void> {
  const { rows } = await superuser().query<{ project_id: number }>('SELECT project_id FROM people WHERE id = $1', [
    personId,
  ]);
  await t.writer.transaction((tx) =>
    applyPersonEvent(tx, new RecordingJobSink(), {
      projectId: rows[0]?.project_id ?? 0,
      personId,
      event: input,
      now: t.api.clock.now(),
    }),
  );
}

/** A served lock whose dossier is deposited by the crawler. */
async function withDossier(agent: FakeAgent, lock: ServedLock, overrides: Record<string, unknown> = {}) {
  const person = await agent.person(lock);
  const dossier = minimalDossier(person, overrides);
  const answer = await agent.saveDossier(lock, dossier);
  expect(answer.isError).toBe(false);
  return dossier;
}

/**
 * People served: the instructions of the main agent, with the
 * `decider_context` of the first lock (the same snapshot for all, #133).
 */
async function served(
  n = 1,
  token?: string,
): Promise<{ agent: FakeAgent; instructions: LockInstructions; locks: ServedLock[] }> {
  const agent = await t.agent(token ?? (await t.token()));
  const plain = await agent.instructions();
  const locks = await agent.next(n, plain);
  return { agent, instructions: await agent.withContext(plain, first(locks)), locks };
}

/** A payload the schema refuses (no summary). */
function invalidPayload(instructions: LockInstructions) {
  const { summary: _summary, ...payload } = minimalPayload(instructions);
  return payload;
}

describe('T14.6 replays of save_enrichment', () => {
  it('T14.6 replayed: one enrichment; after the expiry of the lock, and after the reuse of the lock row: the first result', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const saved = await enrichOne(agent, instructions, lock);
    expect(saved.isError).toBe(false);
    const again = await agent.save(lock, instructions, minimalPayload(instructions));
    expect(again.value).toEqual(saved.value);
    expect(await count('enrichments')).toBe(1);
    t.api.clock.advance(31 * MINUTE);
    expect((await agent.save(lock, instructions, minimalPayload(instructions))).value).toEqual(saved.value);
    // The person is relaunched and taken again: the lock row carries a new lock_id.
    const person = await personOf(lock.login);
    await event(person.id, { type: 'relaunched', actor: await ownerId() });
    const retaken = first(await agent.next(1, instructions));
    expect(retaken.lock_id).not.toBe(lock.lock_id);
    expect((await agent.save(lock, instructions, minimalPayload(instructions))).value).toEqual(saved.value);
    expect(await count('enrichments')).toBe(1);
  });

  it('T14.6 two simultaneous replays of the same lock_id (two connections): one enrichment, both get the first result, no unique error', async () => {
    await t.people(1);
    const token = await t.token();
    const { agent, instructions, locks } = await served(1, token);
    const lock = first(locks);
    await withDossier(agent, lock);
    const other = await t.agent(token);
    const [a, b] = await Promise.all([
      agent.save(lock, instructions, minimalPayload(instructions)),
      other.save(lock, instructions, minimalPayload(instructions)),
    ]);
    expect([a.isError, b.isError]).toEqual([false, false]);
    expect(a.value).toEqual(b.value);
    expect(await count('enrichments')).toBe(1);
  });

  it('T14.6 replayed after a validation of the owner (E12): the same review_state as at the first call', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const saved = await enrichOne(agent, instructions, lock, {
      payload: minimalPayload(instructions, { flags: ['identity_uncertain'] }),
    });
    expect(saved.value.review_state).toBe('to_review');
    const person = await personOf(lock.login);
    await event(person.id, {
      type: 'review_validated',
      enrichmentId: Number(saved.value.enrichment_id),
      actor: await ownerId(),
    });
    const { rows } = await superuser().query('SELECT review_state FROM enrichments');
    expect(rows[0]).toEqual({ review_state: 'validated' });
    expect((await agent.save(lock, instructions, minimalPayload(instructions))).value).toEqual(saved.value);
  });

  it('T14.6 (v16) replayed by another token than enrichments.token_id, even after the reuse of the lock row: lock_not_found, never the first result', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    expect((await enrichOne(agent, instructions, lock)).isError).toBe(false);
    const stranger = await t.agent(await t.token());
    expect((await stranger.save(lock, instructions, minimalPayload(instructions))).value.code).toBe('lock_not_found');
    const person = await personOf(lock.login);
    await event(person.id, { type: 'relaunched', actor: await ownerId() });
    expect(await stranger.next(1, instructions)).toHaveLength(1);
    expect((await stranger.save(lock, instructions, minimalPayload(instructions))).value.code).toBe('lock_not_found');
  });
});

describe('T15.22 a payload that asserts nothing (#136)', () => {
  it('T15.22 everything unknown with a low confidence: saved ok (E6), the person done with it as current, counted in the limit', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const saved = await enrichOne(agent, instructions, lock, {
      payload: minimalPayload(instructions, { confidence: 'low' }),
    });
    expect(saved.isError).toBe(false);
    expect(saved.value.review_state).toBe('ok');
    const person = await personOf(lock.login);
    expect(person.enrich_state).toBe('done');
    expect(String(person.current_enrichment_id)).toBe(String(saved.value.enrichment_id));
    const { rows } = await superuser().query<{
      agent_review: string | null;
      server_review: string | null;
      review_state: string;
      enrichment_counted: boolean;
      processed: boolean;
      project_id: number;
    }>(
      `SELECT e.agent_review, e.server_review, e.review_state, p.enrichment_counted, p.processed, p.project_id
         FROM enrichments e JOIN people p ON p.id = e.person_id WHERE p.id = $1`,
      [person.id],
    );
    expect(rows).toEqual([
      expect.objectContaining({
        agent_review: null,
        server_review: null,
        review_state: 'ok',
        enrichment_counted: true,
        processed: true,
      }),
    ]);
    const shown = await superuser().query<{ shown: boolean; enrich_state: string }>(
      'SELECT shown, enrich_state FROM person_facts WHERE person_id = $1',
      [person.id],
    );
    expect(shown.rows).toEqual([{ shown: true, enrich_state: 'done' }]);
    expect(await countProcessedCapped(t.writer, rows[0]?.project_id ?? 0)).toBe(1);
  });

  it('T15.22 the same payload with a flag stays to review (E7)', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const saved = await enrichOne(agent, instructions, lock, {
      payload: minimalPayload(instructions, { confidence: 'low', flags: ['identity_uncertain'] }),
    });
    expect(saved.value.review_state).toBe('to_review');
    expect((await personOf(lock.login)).enrich_state).toBe('to_review');
    expect(await count('enrichments', "agent_review = 'flag:identity_uncertain' AND server_review IS NULL")).toBe(1);
  });
});

describe('T14.7 the refusals of the lock', () => {
  it('T14.7 the lock of another token: lock_not_found; expired: lock_expired; a person deleted during the lock: lock_not_found', async () => {
    await t.people(2);
    const { agent, instructions, locks } = await served(2);
    const [a, b] = locks;
    if (a === undefined || b === undefined) throw new Error('two locks');
    await withDossier(agent, a);
    const stranger = await t.agent(await t.token());
    expect((await stranger.save(a, instructions, minimalPayload(instructions))).value.code).toBe('lock_not_found');
    const person = await personOf(b.login);
    await superuser().query('DELETE FROM people WHERE id = $1', [person.id]);
    expect((await agent.save(b, instructions, minimalPayload(instructions))).value.code).toBe('lock_not_found');
    t.api.clock.advance(30 * MINUTE);
    expect((await agent.save(a, instructions, minimalPayload(instructions))).value.code).toBe('lock_expired');
  });

  it('T14.7 an outdated version (other than the published one, or than locks.config_version after a publication): config_outdated without refusal; the lock failed, its dossier deleted, the person pending; the same lock_id then gets lock_closed', async () => {
    await t.people(2);
    const { agent, instructions, locks } = await served(2);
    const [a, b] = locks;
    if (a === undefined || b === undefined) throw new Error('two locks');
    await withDossier(agent, a);
    // A version other than the published one.
    const wrong = await agent.save(
      a,
      { ...instructions, config_version: instructions.config_version + 1 },
      minimalPayload(instructions),
    );
    expect(wrong.value.code).toBe('config_outdated');
    expect(await lockOf(a.lock_id)).toMatchObject({ status: 'failed', refusals: 0 });
    expect(await count('lock_dossiers')).toBe(0);
    expect((await personOf(a.login)).enrich_state).toBe('pending');
    expect((await agent.save(a, instructions, minimalPayload(instructions))).value.code).toBe('lock_closed');

    // A publication since the lock was taken: the version of the lock is no longer the published one.
    await withDossier(agent, b);
    const draft = await t.api.request('PUT', `/api/projects/${t.slug}/config/draft`, {
      cookie: t.owner,
      body: { ...draftOf(instructions), draft_revision: await draftRevision() },
    });
    expect(draft.status).toBe(200);
    const published = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
      cookie: t.owner,
      body: { draft_revision: await draftRevision() },
    });
    expect(published.status).toBe(201);
    const outdated = await agent.save(b, instructions, minimalPayload(instructions));
    expect(outdated.value.code).toBe('config_outdated');
    expect(await lockOf(b.lock_id)).toMatchObject({ status: 'failed', refusals: 0 });
  });
});

async function draftRevision(): Promise<number> {
  const { rows } = await superuser().query<{ config_draft_revision: number }>(
    'SELECT config_draft_revision FROM projects WHERE slug = $1',
    [t.slug],
  );
  return rows[0]?.config_draft_revision ?? 0;
}

/** The published configuration as a draft, with another summary: publishable as a new version. */
function draftOf(instructions: LockInstructions) {
  return {
    project: { summary: `${instructions.decider_context.project.summary} New.` },
    alternatives: instructions.decider_context.alternatives,
    facts: storedFacts,
    instructions: instructions.decider_context.instructions,
    subagents: instructions.subagents,
  };
}
let storedFacts: unknown = [];
beforeEach(async () => {
  const { rows } = await superuser().query<{ config: { facts: unknown } }>(
    'SELECT c.config FROM config_versions c JOIN projects s ON s.id = c.project_id AND s.config_version = c.version WHERE s.slug = $1',
    [t.slug],
  );
  storedFacts = rows[0]?.config.facts ?? [];
});

describe('T14.8 the schema refusals', () => {
  it('T14.8 three invalid payloads: error (E5); each validation carries details.issues (20 at most) and details.refusals (1, 2, 3)', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    await withDossier(agent, lock);
    const answers = [];
    for (let n = 0; n < 3; n += 1) answers.push(await agent.save(lock, instructions, invalidPayload(instructions)));
    expect(answers.map((answer) => answer.value.code)).toEqual(['validation', 'validation', 'validation']);
    const details = answers.map((answer) => answer.value.details as { issues: unknown[]; refusals: number });
    expect(details.map((detail) => detail.refusals)).toEqual([1, 2, 3]);
    for (const detail of details) {
      expect(detail.issues.length).toBeGreaterThan(0);
      expect(detail.issues.length).toBeLessThanOrEqual(20);
    }
    expect(await lockOf(lock.lock_id)).toMatchObject({ status: 'failed', refusals: 3 });
    expect((await personOf(lock.login)).enrich_state).toBe('error');
    expect(await count('lock_dossiers')).toBe(0);
    // A payload with many errors gives 20 issues at most (the bound itself: T14.8 of packages/shared).
    await t.people(1);
    const next = first(await agent.next(1, instructions));
    await withDossier(agent, next);
    const many = await agent.save(next, instructions, {
      employer: 1,
      facts: Object.fromEntries(Array.from({ length: 40 }, (_, k) => [`x${k}`, 1])),
      profile_scores: Object.fromEntries(instructions.decider_context.profiles.map((p) => [String(p.id), 1])),
    });
    const issues = (many.value.details as { issues: Array<{ path: string; message: string }> }).issues;
    expect(issues.length).toBeGreaterThan(10);
    expect(issues.length).toBeLessThanOrEqual(20);
    // A path and a message, never the value sent.
    for (const issue of issues) expect(Object.keys(issue).sort()).toEqual(['message', 'path']);
  });

  it('T14.8 profile_versions refused by the schema of the tool (a key that is not an id, __proto__, a value that is not a version): validation before the tool, details.issues without the key sent nor refusals, no refusal counted', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    for (const versions of [{ secret_key_zz: 1 }, JSON.parse('{"__proto__": 1}'), { 987654321: 'not-a-version-zz' }]) {
      const got = await agent.save({ lock_id: lock.lock_id, profile_versions: versions }, instructions, {});
      expect(got.value.code).toBe('validation');
      const details = z
        .strictObject({ issues: z.array(z.object({ path: z.string(), message: z.string() })) })
        .parse(got.value.details);
      expect(details.issues.length).toBeGreaterThan(0);
      for (const issue of details.issues) expect(issue.path).toMatch(/^profile_versions(\.\*)?$/);
      for (const text of [got.text, JSON.stringify(got.value)]) {
        expect(text).not.toMatch(/secret_key_zz|987654321|not-a-version-zz/);
      }
    }
    expect(await lockOf(lock.lock_id)).toMatchObject({ status: 'active', refusals: 0 });
  });

  it('T14.8 (v16) a config_outdated, then get_instructions and next_people, then two invalid payloads on the new lock: not error (refusals start again from 0)', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    await withDossier(agent, lock);
    expect((await agent.save(lock, instructions, invalidPayload(instructions))).value.code).toBe('validation');
    expect((await agent.save(lock, instructions, invalidPayload(instructions))).value.code).toBe('validation');
    const stale = { ...instructions, config_version: instructions.config_version + 1 };
    expect((await agent.save(lock, stale, invalidPayload(instructions))).value.code).toBe('config_outdated');
    const plainAgain = await agent.instructions();
    const retaken = first(await agent.next(1, plainAgain));
    const again = await agent.withContext(plainAgain, retaken);
    await withDossier(agent, retaken);
    for (const expected of [1, 2]) {
      const answer = await agent.save(retaken, again, invalidPayload(again));
      expect((answer.value.details as { refusals: number }).refusals).toBe(expected);
    }
    expect((await personOf(lock.login)).enrich_state).toBe('pending');
    expect((await lockOf(retaken.lock_id))?.status).toBe('active');
  });

  it('T14.8 a dossier_missing counts no refusal; a refusal of save_dossier neither; a refusal of the control 5 bis counts: two invalid payloads then a wrong profile_versions: error (E5), lock failed', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const person = await agent.person(lock);
    expect((await agent.save(lock, instructions, minimalPayload(instructions))).value.code).toBe('dossier_missing');
    const refusedDossier = await agent.saveDossier(lock, minimalDossier(person, { emails_truncated: undefined }));
    expect(refusedDossier.value.code).toBe('validation');
    expect((await lockOf(lock.lock_id))?.refusals).toBe(0);
    await withDossier(agent, lock);
    expect((await agent.save(lock, instructions, invalidPayload(instructions))).value.code).toBe('validation');
    expect((await agent.save(lock, instructions, invalidPayload(instructions))).value.code).toBe('validation');
    const wrongVersions = await agent.call('save_enrichment', {
      lock_id: lock.lock_id,
      config_version: instructions.config_version,
      profile_versions: {},
      payload: minimalPayload(instructions),
    });
    expect(wrongVersions.value).toMatchObject({ code: 'validation', details: { refusals: 3 } });
    expect(await lockOf(lock.lock_id)).toMatchObject({ status: 'failed', refusals: 3 });
    expect((await personOf(lock.login)).enrich_state).toBe('error');
  });
});

describe('T14.9 the lost update', () => {
  it('T14.9 the sync changes the profile during the lock (E10), then the agent saves: the enrichment kept, the person pending, its reason and queue_at as E10 left them', async () => {
    const [changed, fresh] = await t.people(2);
    if (changed === undefined || fresh === undefined) throw new Error('two people');
    // The first one had been enriched and is profile_changed; the second is new.
    const { agent, instructions, locks } = await served(2);
    const byLogin = new Map(locks.map((lock) => [lock.login, lock]));
    t.api.clock.advance(MINUTE);
    for (const person of [changed, fresh]) {
      await superuser().query('UPDATE people SET profile_updated_at = $2 WHERE id = $1', [
        person.id,
        t.api.clock.now(),
      ]);
      await event(person.id, { type: 'profile_changed', fields: ['bio'] });
    }
    const newState = await personOf(fresh.login);
    expect(newState.pending_reason).toBe('new');
    for (const person of [changed, fresh]) {
      const lock = byLogin.get(person.login);
      if (lock === undefined) throw new Error('served');
      const saved = await enrichOne(agent, instructions, lock);
      expect(saved.isError).toBe(false);
    }
    const after = await personOf(fresh.login);
    expect([after.enrich_state, after.pending_reason, after.queue_at]).toEqual(['pending', 'new', newState.queue_at]);
    expect(after.current_enrichment_id).not.toBeNull();
    expect(await count('enrichments')).toBe(2);
  });
});

describe('T14.19 a relaunch during the lock', () => {
  it('T14.19 a relaunch (E14) while an agent holds the lock, then save_enrichment: accepted, the person done, no second pass; a person new relaunched keeps new and its queue_at', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const before = await personOf(lock.login);
    await event(before.id, { type: 'relaunched', actor: await ownerId() });
    const relaunched = await personOf(lock.login);
    expect([relaunched.pending_reason, relaunched.queue_at]).toEqual(['new', before.queue_at]);
    expect((await enrichOne(agent, instructions, lock)).isError).toBe(false);
    expect((await personOf(lock.login)).enrich_state).toBe('done');
    expect(await agent.next(1, instructions)).toEqual([]);
  });
});

describe('T14.20 skip_person', () => {
  it('T14.20 replayed with the same token and lock_id: the first result (the first reason kept); after the reuse of the lock row: lock_not_found; save_enrichment on a skipped lock: lock_closed; (v16) the dossier deleted', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    await withDossier(agent, lock);
    const skipped = await agent.ok('skip_person', { lock_id: lock.lock_id, reason: 'no_public_info' });
    expect(skipped).toEqual({ lock_id: lock.lock_id, reason: 'no_public_info' });
    expect(await count('lock_dossiers')).toBe(0);
    expect(await agent.ok('skip_person', { lock_id: lock.lock_id, reason: 'unreachable' })).toEqual(skipped);
    expect((await agent.save(lock, instructions, minimalPayload(instructions))).value.code).toBe('lock_closed');
    const person = await personOf(lock.login);
    expect(person.enrich_state).toBe('skipped');
    await event(person.id, { type: 'relaunched', actor: await ownerId() });
    expect(await agent.next(1, instructions)).toHaveLength(1);
    const after = await agent.call('skip_person', { lock_id: lock.lock_id, reason: 'no_public_info' });
    expect(after.value.code).toBe('lock_not_found');
  });
});

describe("T14.20 the replay of skip_person by its lock (revue de l'étape 4)", () => {
  it('T14.20 two skip_person of the same person at the same instant: the replay of the second gives its own reason, found by lock_id, never the reason of the earlier lock', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    await agent.ok('skip_person', { lock_id: lock.lock_id, reason: 'no_public_info' });
    const person = await personOf(lock.login);
    await event(person.id, { type: 'relaunched', actor: await ownerId() });
    const second = first(await agent.next(1, instructions));
    expect(await agent.ok('skip_person', { lock_id: second.lock_id, reason: 'unreachable' })).toEqual({
      lock_id: second.lock_id,
      reason: 'unreachable',
    });
    expect(await agent.ok('skip_person', { lock_id: second.lock_id, reason: 'not_a_person' })).toEqual({
      lock_id: second.lock_id,
      reason: 'unreachable',
    });
  });
});

describe('T14.32 save_enrichment v16 (#106 to #108)', () => {
  it('T14.32 without a dossier: dossier_missing, no refusal, the lock still active, even with an invalid payload (5 ter before 6); config_outdated comes before dossier_missing', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const missing = await agent.save(lock, instructions, invalidPayload(instructions));
    expect(missing.value.code).toBe('dossier_missing');
    expect(missing.value.message).toMatch(/MCP server name/);
    expect(await lockOf(lock.lock_id)).toMatchObject({ status: 'active', refusals: 0 });
    const stale = { ...instructions, config_version: instructions.config_version + 1 };
    expect((await agent.save(lock, stale, invalidPayload(instructions))).value.code).toBe('config_outdated');
  });

  it('T14.32 profile_versions other than the snapshot, or keys of payload.profile_scores other than its profiles: validation counted (details.refusals advances; at the third, the lock failed and E5)', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    await withDossier(agent, lock);
    const versions = profileVersionsOf(instructions);
    const [firstId] = Object.keys(versions);
    if (firstId === undefined) throw new Error('profiles');
    const wrongVersion = await agent.call('save_enrichment', {
      lock_id: lock.lock_id,
      config_version: instructions.config_version,
      profile_versions: { ...versions, [firstId]: 2 },
      payload: minimalPayload(instructions),
    });
    expect(wrongVersion.value).toMatchObject({ code: 'validation', details: { refusals: 1 } });
    const { [firstId]: _dropped, ...fewer } = minimalPayload(instructions).profile_scores as Record<string, unknown>;
    const wrongKeys = await agent.save(lock, instructions, minimalPayload(instructions, { profile_scores: fewer }));
    expect(wrongKeys.value).toMatchObject({ code: 'validation', details: { refusals: 2 } });
    const extra = await agent.save(
      lock,
      instructions,
      minimalPayload(instructions, {
        profile_scores: { ...(minimalPayload(instructions).profile_scores as object), 999: { level: 'low' } },
      }),
    );
    expect(extra.value).toMatchObject({ code: 'validation', details: { refusals: 3 } });
    expect((await lockOf(lock.lock_id))?.status).toBe('failed');
    expect((await personOf(lock.login)).enrich_state).toBe('error');
  });

  it('T14.32 a profile changed and published after next_people does not block: the enrichment keeps the versions of the snapshot', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const profile = first(instructions.decider_context.profiles);
    const update = await t.api.request('PUT', `/api/projects/${t.slug}/config/profiles/${profile.id}`, {
      cookie: t.owner,
      body: {
        name: profile.name,
        description: 'Changed after next_people.',
        focus: profile.focus.map((ref) => ({
          fact_key: ref.fact_key,
          ...(ref.option_key === undefined ? {} : { option_key: ref.option_key }),
        })),
      },
    });
    expect(update.status).toBe(200);
    const saved = await enrichOne(agent, instructions, lock);
    expect(saved.isError).toBe(false);
    const { rows } = await superuser().query('SELECT profile_versions FROM enrichments');
    expect(rows[0]?.profile_versions).toEqual(profileVersionsOf(instructions));
  });

  it('T14.32 accepted: enrichments.crawl_dossier equal to the dossier deposited, the lock_dossiers row deleted, token_id the calling token, profile_versions the snapshot, in the transaction of E6', async () => {
    await t.people(1);
    const token = await t.token();
    const { agent, instructions, locks } = await served(1, token);
    const lock = first(locks);
    const person = await agent.person(lock);
    const dossier = minimalDossier(person, {
      emails: [{ email: 'lena@acme.example', source_url: person.person.github_url }],
    });
    expect((await agent.saveDossier(lock, dossier)).isError).toBe(false);
    const saved = await agent.save(lock, instructions, minimalPayload(instructions), { model: 'claude-test' });
    expect(saved.value).toEqual({ enrichment_id: expect.any(Number), review_state: 'ok' });
    const { rows } = await superuser().query(
      `SELECT e.crawl_dossier, e.profile_versions, e.model_declared, e.token_id, t.hash, p.enrich_state, p.current_enrichment_id, e.id
       FROM enrichments e JOIN api_tokens t ON t.id = e.token_id JOIN people p ON p.id = e.person_id`,
    );
    const row = rows[0];
    expect(row?.crawl_dossier).toEqual(dossier);
    expect(row?.profile_versions).toEqual(profileVersionsOf(instructions));
    expect(row?.model_declared).toBe('claude-test');
    expect(row?.hash).toBe((await import('@gitaudience/db/auth/read')).storedTokenHash(token));
    expect([row?.enrich_state, row?.current_enrichment_id]).toEqual(['done', row?.id]);
    expect(await count('lock_dossiers')).toBe(0);
    expect(await count('person_emails', "email_norm = 'lena@acme.example'")).toBe(1);
  });

  it('T14.32 a company fact asserted with employer unknown and a cited source without notes go to review by reviewPayload (fiche 15)', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const person = await agent.person(lock);
    const dossier = minimalDossier(person, {
      sources: [{ source_id: 's1', url: person.person.github_url, kind: 'github_profile', notes: '' }],
    });
    expect((await agent.saveDossier(lock, dossier)).isError).toBe(false);
    const payload = minimalPayload(instructions);
    const facts = { ...(payload.facts as object), company_size: { value: '11-50', source: 's1' } };
    const saved = await agent.save(lock, instructions, { ...payload, facts });
    expect(saved.value.review_state).toBe('to_review');
    const { rows } = await superuser().query<{ server_review: string }>('SELECT server_review FROM enrichments');
    expect(rows[0]?.server_review.split(',')).toEqual(
      expect.arrayContaining(['evidence_not_admissible', 'company_fact_without_employer']),
    );
    expect((await personOf(lock.login)).enrich_state).toBe('to_review');
  });
});

describe('T14.36 the life of lock_dossiers (#108)', () => {
  it('T14.36 the row is deleted by an accepted save_enrichment, skip_person, the third refusal (E5), config_outdated and the exclusion (E20, cascade)', async () => {
    await t.people(5);
    const { agent, instructions, locks } = await served(5);
    const [saved, skipped, refused, outdated, excluded] = locks;
    if (!saved || !skipped || !refused || !outdated || !excluded) throw new Error('five locks');
    for (const lock of locks) await withDossier(agent, lock);
    expect(await count('lock_dossiers')).toBe(5);
    expect((await agent.save(saved, instructions, minimalPayload(instructions))).isError).toBe(false);
    await agent.ok('skip_person', { lock_id: skipped.lock_id, reason: 'not_a_person' });
    for (let n = 0; n < 3; n += 1) await agent.save(refused, instructions, invalidPayload(instructions));
    await agent.save(
      outdated,
      { ...instructions, config_version: instructions.config_version + 1 },
      minimalPayload(instructions),
    );
    await superuser().query('DELETE FROM people WHERE id = $1', [(await personOf(excluded.login)).id]);
    expect(await count('lock_dossiers')).toBe(0);
  });

  it('T14.36 the retake of a lock (a new lock_id) deletes first the row of the old lock_id, in the statement of next_people', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    await withDossier(agent, lock);
    t.api.clock.advance(31 * MINUTE);
    const other = await t.agent(await t.token());
    const retaken = first(await other.next(1, instructions));
    expect(retaken.lock_id).not.toBe(lock.lock_id);
    expect(await count('lock_dossiers')).toBe(0);
    const missing = await other.call('get_dossier', {
      lock_id: retaken.lock_id,
      decide_capability: retaken.decide_capability,
    });
    expect(missing.value.code).toBe('dossier_missing');
  });
});

/** Waits until `count` backends of this database wait on a lock; false after the delay. */
async function waitingOnALock(count: number, attempts = 120): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) >= count) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe("the concurrency of save_enrichment (revue de l'étape 4)", () => {
  it('T14.7 the control 5 is serialized with a publication: a publication sent while save_enrichment runs waits for its commit (instance_settings FOR SHARE)', async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    await withDossier(agent, lock);
    const holder = await superuser().connect();
    try {
      // The lock row is held: save_enrichment stops at its closing UPDATE, after the control 5.
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM locks WHERE lock_id = $1 FOR UPDATE', [lock.lock_id]);
      const saving = agent.save(lock, instructions, minimalPayload(instructions));
      expect(await waitingOnALock(1)).toBe(true);
      let published = false;
      const publishing = (async () => {
        const revision = await draftRevision();
        await t.api.request('PUT', `/api/projects/${t.slug}/config/draft`, {
          cookie: t.owner,
          body: { ...draftOf(instructions), draft_revision: revision },
        });
        const answer = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
          cookie: t.owner,
          body: { draft_revision: await draftRevision() },
        });
        published = true;
        return answer.status;
      })();
      // The publication waits for the transaction of save_enrichment.
      expect(await waitingOnALock(2)).toBe(true);
      expect(published).toBe(false);
      await holder.query('COMMIT');
      expect((await saving).value.review_state).toBe('ok');
      expect(await publishing).toBe(201);
    } finally {
      holder.release();
    }
  });

  it("T14.36 E2 against save_dossier (revue de l'étape 4): a dossier committed between the snapshot of next_people and the lock of the person is deleted all the same, and the retake never fails on the foreign key", async () => {
    await t.people(1);
    const { agent, instructions, locks } = await served();
    const lock = first(locks);
    const person = await agent.person(lock);
    const target = (await personOf(lock.login)).id;
    const later = new Date(t.api.clock.now().getTime() + 31 * MINUTE);
    const input = {
      tokenId: await tokenIdOfLock(lock.lock_id),
      n: 1,
      locks: [
        {
          lockId: '00000000-0000-4000-c000-000000000001',
          crawlCapabilityHash: Buffer.alloc(32, 1),
          decideCapabilityHash: Buffer.alloc(32, 2),
        },
      ],
      calibrationOnly: false,
      configVersion: instructions.config_version,
      profileVersions: profileVersionsOf(instructions),
      mcpServerNameRevision: 0,
      lockMinutes: 30,
    };
    // The controlled point of waiting: a policy of row security on people, evaluated by the scan of next_people
    // (worker role) after the snapshot of its statement and before the lock of the row, waits on an advisory lock.
    await superuser().query(`
      CREATE FUNCTION test_e2_pause(person integer) RETURNS boolean LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('application_name') = 'test-e2-taker' AND person = ${target} THEN PERFORM pg_advisory_xact_lock_shared(4242); END IF;
        RETURN true;
      END $$`);
    await superuser().query('CREATE POLICY test_e2_pause ON people USING (test_e2_pause(id)) WITH CHECK (true)');
    await superuser().query('ALTER TABLE people ENABLE ROW LEVEL SECURITY');
    await superuser().query('ALTER TABLE people FORCE ROW LEVEL SECURITY');
    const gate = await superuser().connect();
    const taker = await t.db.pool('worker').connect();
    await taker.query("SET application_name = 'test-e2-taker'");
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT pg_advisory_xact_lock(4242)');
      await taker.query('BEGIN');
      const { rows: projRows } = await superuser().query<{ project_id: number }>(
        'SELECT project_id FROM people WHERE id = $1',
        [target],
      );
      const retake = takeLocks(createDb(taker), { ...input, projectId: projRows[0]?.project_id ?? 0 }, later).then(
        (taken) => ({ taken, error: null }),
        (error: unknown) => ({ taken: [], error }),
      );
      // next_people has its snapshot and waits before the lock of the person.
      expect(await waitingOnALock(1)).toBe(true);
      const deposited = await agent.saveDossier(lock, minimalDossier(person));
      expect(deposited.isError).toBe(false);
      await gate.query('COMMIT');
      const outcome = await retake;
      expect(outcome.error).toBeNull();
      expect(outcome.taken.map((row) => row.lockId)).toEqual(['00000000-0000-4000-c000-000000000001']);
      await taker.query('COMMIT');
    } finally {
      await taker.query('ROLLBACK').catch(() => undefined);
      await gate.query('ROLLBACK').catch(() => undefined);
      taker.release();
      gate.release();
      await superuser().query('ALTER TABLE people NO FORCE ROW LEVEL SECURITY');
      await superuser().query('ALTER TABLE people DISABLE ROW LEVEL SECURITY');
      await superuser().query('DROP POLICY test_e2_pause ON people');
      await superuser().query('DROP FUNCTION test_e2_pause(integer)');
    }
    expect(await count('lock_dossiers')).toBe(0);
  });
});

async function tokenIdOfLock(lockId: string): Promise<number> {
  const { rows } = await superuser().query<{ token_id: number }>('SELECT token_id FROM locks WHERE lock_id = $1', [
    lockId,
  ]);
  const id = rows[0]?.token_id;
  if (id === undefined) throw new Error('no lock');
  return id;
}
