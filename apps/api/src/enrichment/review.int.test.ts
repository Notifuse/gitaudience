import { createDb } from '@gitaudience/db';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { runSeed } from '@gitaudience/fixtures';
import {
  DEMO_PROJECT_SLUG,
  type EnrichmentView,
  enrichmentViewSchema,
  type GetInstructionsOutput,
  type ReviewQueueView,
  reviewDecisionViewSchema,
  reviewQueueViewSchema,
  type StoredCrawlDossier,
  type StoredPayload,
} from '@gitaudience/shared';
import {
  type MakeEnrichmentValues,
  makeCrawlDossier,
  makeEnrichment,
  makePayload,
  makePerson,
  makePersonEmail,
  makeProject,
  removePersonEmail,
} from '@test/factories/index.js';
import { type FakeAgent, minimalDossier, minimalPayload } from '@test/fake-agent/agent.js';
import { startFakeCheck } from '@test/fake-check/server.js';
import { logIn, startTestApi, TEST_NOW, TEST_ROOT_EMAIL, TestClock } from '@test/support/api.js';
import { publishV1, putDraft, readState, testConfig, testDraftProfiles } from '@test/support/config.js';
import { diff, snapshot } from '@test/support/db-diff.js';
import { type EnrichmentTest, startEnrichmentTest } from '@test/support/enrichment.js';
import { demoApiSource } from '@test/support/env.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';

/**
 * Fiche 15 (v16 step 5), the screen « À revoir » on the server: the queue
 * (`GET /api/review`), a case read whole (`GET /api/enrichments/{id}`,
 * `EnrichmentView`), the decisions of an owner (Valider E12, Masquer E13,
 * Relancer l'agent E14), their races and the rights (model §2.1, §4.2,
 * §4.3, §4.5). The checks themselves (`reviewPayload`, T15.1 and T15.2) are
 * unit tests of packages/shared.
 */

const MINUTE = 60_000;
const MEMBER_EMAIL = 'colleague@example.test';
const SECOND_OWNER_EMAIL = 'second-owner@example.test';

let t: EnrichmentTest;
let member: string;
let secondOwner: string;
beforeAll(async () => {
  t = await startEnrichmentTest();
  const sql = t.db.pool('superuser');
  await sql.query(`INSERT INTO members (email, role) VALUES ($1, 'member'), ($2, 'owner')`, [
    MEMBER_EMAIL,
    SECOND_OWNER_EMAIL,
  ]);
  member = await logIn(t.api, MEMBER_EMAIL);
  secondOwner = await logIn(t.api, SECOND_OWNER_EMAIL);
});
afterAll(async () => t.close());
beforeEach(async () => t.reset());

const superuser = () => t.db.pool('superuser');

function first<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) throw new Error('empty');
  return item;
}

async function memberId(email: string): Promise<number> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM members WHERE email = $1', [email]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no member ${email}`);
  return id;
}

interface Answer {
  status: number;
  body: unknown;
  text: string;
}

async function call(method: string, path: string, cookie = t.owner): Promise<Answer> {
  const target = path.startsWith('/api/projects/') ? path : path.replace(/^\/api\//, `/api/projects/${t.slug}/`);
  const response = await t.api.request(method, target, { cookie });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text), text };
}

function codeOf(answer: Answer): unknown {
  return (answer.body as { code?: unknown } | null)?.code;
}

const decide = (id: number | string, action: 'validate' | 'hide' | 'relaunch', cookie = t.owner) =>
  call('POST', `/api/enrichments/${id}/${action}`, cookie);

async function queue(query = '', cookie = t.owner): Promise<ReviewQueueView> {
  const answer = await call('GET', `/api/review${query}`, cookie);
  expect(answer.status).toBe(200);
  return reviewQueueViewSchema.parse(answer.body);
}

async function view(id: number, cookie = t.owner): Promise<EnrichmentView> {
  const answer = await call('GET', `/api/enrichments/${id}`, cookie);
  expect(answer.status, answer.text).toBe(200);
  return enrichmentViewSchema.parse(answer.body);
}

async function personRow(id: number) {
  const { rows } = await superuser().query<{
    enrich_state: string;
    pending_reason: string | null;
    skip_reason: string | null;
    current_enrichment_id: number | null;
  }>('SELECT enrich_state, pending_reason, skip_reason, current_enrichment_id::int FROM people WHERE id = $1', [id]);
  return first(rows);
}

async function enrichmentRow(id: number) {
  const { rows } = await superuser().query<{
    review_state: string;
    reviewed_by: number | null;
    reviewed_at: Date | null;
  }>('SELECT review_state, reviewed_by, reviewed_at FROM enrichments WHERE id = $1', [id]);
  return first(rows);
}

async function eventKinds(personId: number): Promise<string[]> {
  const { rows } = await superuser().query<{ kind: string }>(
    'SELECT kind FROM person_events WHERE person_id = $1 ORDER BY id',
    [personId],
  );
  return rows.map((row) => row.kind);
}

async function recomputeJobs(): Promise<number> {
  const { rows } = await superuser().query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pgboss.job WHERE name = 'companies.recompute'`,
  );
  return rows[0]?.n ?? 0;
}

const clearRecomputeJobs = () => superuser().query(`DELETE FROM pgboss.job WHERE name = 'companies.recompute'`);

/** E10 as the sync applies it: `profile_updated_at` written, then the event (a `to_review` stays to review). */
async function profileChanged(personId: number): Promise<void> {
  await superuser().query('UPDATE people SET profile_updated_at = $2 WHERE id = $1', [
    personId,
    new Date(t.api.clock.now().getTime() - 10 * MINUTE),
  ]);
  const { rows: projRows } = await superuser().query<{ project_id: number }>(
    'SELECT project_id FROM people WHERE id = $1',
    [personId],
  );
  await t.writer.transaction((tx) =>
    applyPersonEvent(tx, new RecordingJobSink(), {
      projectId: projRows[0]?.project_id ?? 0,
      personId,
      event: { type: 'profile_changed', fields: ['bio'] },
      now: t.api.clock.now(),
    }),
  );
}

let tick = 0;

/** A person and an enrichment of the factories (E6 or E7), saved at `at` (one second later at each call by default). */
async function enriched(
  values: Partial<Omit<MakeEnrichmentValues, 'personId'>> = {},
  person: Parameters<typeof makePerson>[1] = {},
  at?: Date,
) {
  tick += 1;
  const now = at ?? new Date(t.api.clock.now().getTime() - 60 * MINUTE + tick * 1000);
  const made = await makePerson(t.writer, person, { now });
  const enrichment = await makeEnrichment(
    t.writer,
    { personId: made.id, reviewState: 'to_review', ...values },
    { now },
  );
  return { person: made, enrichment };
}

/** A served lock with the dossier of the crawler deposited and read by the decider. */
async function servedWithDossier(agent: FakeAgent, instructions: GetInstructionsOutput, dossier?: object) {
  const lock = first(await agent.next(1, instructions));
  const person = await agent.person(lock);
  const deposited = await agent.saveDossier(lock, { ...minimalDossier(person), ...dossier });
  expect(deposited.isError, deposited.text).toBe(false);
  const read = await agent.dossier(lock);
  return { lock, person, read };
}

function enrichmentIdOf(answer: { value: Record<string, unknown> }): number {
  const id = answer.value.enrichment_id;
  if (typeof id !== 'number') throw new Error(`no enrichment_id: ${JSON.stringify(answer.value)}`);
  return id;
}

async function waitingOnALock(count: number, attempts = 200): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const { rows } = await superuser().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) >= count) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** The keys of every object of a JSON value, at any depth. */
function keysOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysOf(item, found);
  else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      found.add(key);
      keysOf(item, found);
    }
  }
  return found;
}

describe('T15.3 a « to review » is not current', () => {
  it('T15.3 it changes neither person_facts (save enrich_state), nor person_fact_values, nor person_profile_scores, nor person_emails, nor the companies; its dossier is read by GET /api/enrichments/{id}', async () => {
    const [person] = await t.people(1);
    if (person === undefined) throw new Error('one person');
    const agent = await t.agent(await t.token());
    const instructions = await agent.instructions();
    // A first enrichment, ok: the person is done, its projections written.
    const first1 = await servedWithDossier(agent, instructions, {
      emails: [{ email: 'lena@acme.example', source_url: `https://github.com/${person.login}` }],
    });
    const saved1 = await agent.save(
      first1.lock,
      instructions,
      minimalPayload(first1.read, {
        employer: { name: 'Acme', domain: 'acme.example', source: 's1' },
        facts: {
          ...(minimalPayload(first1.read).facts as object),
          seniority: { value: 'senior', source: 's1' },
        },
      }),
    );
    expect(saved1.value.review_state).toBe('ok');
    // Relaunched by an owner, then enriched again with a payload the agent flags.
    expect((await decide(enrichmentIdOf(saved1), 'relaunch')).status).toBe(200);
    t.api.clock.advance(MINUTE);
    await clearRecomputeJobs();
    const before = await snapshot(superuser());
    const second = await servedWithDossier(agent, instructions, {
      emails: [{ email: 'lena@beta.example', source_url: `https://github.com/${person.login}` }],
    });
    const saved2 = await agent.save(
      second.lock,
      instructions,
      minimalPayload(second.read, {
        employer: { name: 'Beta', domain: 'beta.example', source: 's1' },
        facts: { ...(minimalPayload(second.read).facts as object), seniority: { value: 'lead', source: 's1' } },
        confidence: 'low',
      }),
    );
    expect(saved2.value.review_state).toBe('to_review');
    const changes = diff(before, await snapshot(superuser()));
    expect(changes.filter((change) => change.table === 'person_fact_values')).toEqual([]);
    expect(changes.filter((change) => change.table === 'person_profile_scores')).toEqual([]);
    expect(changes.filter((change) => change.table === 'person_emails')).toEqual([]);
    const facts = changes.filter((change) => change.table === 'person_facts');
    expect(facts).toEqual([
      { table: 'person_facts', key: String(person.id), changed: { enrich_state: ['pending', 'to_review'] } },
    ]);
    expect(await recomputeJobs()).toBe(0);
    expect((await personRow(person.id)).current_enrichment_id).toBe(enrichmentIdOf(saved1));
    // Its dossier is readable by the review.
    const read = await view(enrichmentIdOf(saved2));
    expect(read.reviewState).toBe('to_review');
    expect(read.agentReasons).toEqual(['low_confidence']);
    expect(read.employer).toEqual({ name: 'Beta', domain: 'beta.example', sourceId: 's1' });
    expect(read.dossier?.emails).toEqual([
      { email: 'lena@beta.example', sourceUrl: `https://github.com/${person.login}` },
    ]);
  });
});

describe('T15.4 Valider (E12)', () => {
  it('T15.4 makes it current, writes its projections (person_emails with the page of each address), sets reviewed_by and reviewed_at, sends companies.recompute; an address removed before (E21) is not created again', async () => {
    const owner = await memberId(TEST_ROOT_EMAIL);
    const page = 'https://acme.example/team';
    const { person, enrichment } = await enriched({
      agentReview: 'low_confidence',
      serverReview: null,
      payload: makePayload({ confidence: 'low' }),
      crawlDossier: makeCrawlDossier({
        emails: [
          { email: 'lena@acme.example', source_url: page },
          { email: 'gone@acme.example', source_url: page },
        ],
      }),
    });
    // The owner removed this address before (from GitHub here): it is never written again.
    await makePersonEmail(t.writer, { personId: person.id, emailNorm: 'gone@acme.example', fromGithub: true });
    await removePersonEmail(t.writer, { personId: person.id, emailNorm: 'gone@acme.example', actor: owner });
    expect(await personRow(person.id)).toMatchObject({ enrich_state: 'to_review', current_enrichment_id: null });
    await clearRecomputeJobs();
    t.api.clock.advance(MINUTE);
    const answer = await decide(enrichment.id, 'validate');
    expect(answer.status, answer.text).toBe(200);
    expect(reviewDecisionViewSchema.parse(answer.body)).toEqual({
      enrichmentId: enrichment.id,
      personId: person.id,
      reviewState: 'validated',
      enrichState: 'done',
    });
    expect(await personRow(person.id)).toMatchObject({ enrich_state: 'done', current_enrichment_id: enrichment.id });
    expect(await enrichmentRow(enrichment.id)).toEqual({
      review_state: 'validated',
      reviewed_by: owner,
      reviewed_at: t.api.clock.now(),
    });
    const { rows: values } = await superuser().query<{ fact_key: string; value_norm: string }>(
      'SELECT fact_key, value_norm FROM person_fact_values WHERE person_id = $1 ORDER BY fact_key, value_norm',
      [person.id],
    );
    expect(values).toContainEqual({ fact_key: 'seniority', value_norm: 'senior' });
    expect(values).toContainEqual({ fact_key: 'company_size', value_norm: '51-200' });
    const { rows: emails } = await superuser().query(
      `SELECT email_norm, crawl_source_url, enrichment_id::int, removed_at IS NOT NULL AS removed, from_github
         FROM person_emails WHERE person_id = $1 ORDER BY email_norm`,
      [person.id],
    );
    expect(emails).toEqual([
      {
        email_norm: 'gone@acme.example',
        crawl_source_url: null,
        enrichment_id: null,
        removed: true,
        from_github: true,
      },
      {
        email_norm: 'lena@acme.example',
        crawl_source_url: page,
        enrichment_id: enrichment.id,
        removed: false,
        from_github: false,
      },
    ]);
    expect(await recomputeJobs()).toBe(1);
    expect(await eventKinds(person.id)).toContain('validated');
  });

  it('T15.4 the target profiles of the validated enrichment are written (person_profile_scores)', async () => {
    const { rows: profiles } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY id');
    const [p1, p2] = profiles.map((row) => row.id);
    if (p1 === undefined || p2 === undefined) throw new Error('two profiles');
    const { person, enrichment } = await enriched({
      profileVersions: { [p1]: 1, [p2]: 1 },
      payload: makePayload({
        profile_scores: { [p1]: { level: 'medium', reason: 'Decision maker.' }, [p2]: { level: 'low' } },
      }),
    });
    expect((await decide(enrichment.id, 'validate')).status).toBe(200);
    const { rows } = await superuser().query(
      'SELECT profile_id, level, effective_level, enrichment_id::int FROM person_profile_scores WHERE person_id = $1 ORDER BY profile_id',
      [person.id],
    );
    expect(rows).toEqual([
      { profile_id: p1, level: 'medium', effective_level: 'medium', enrichment_id: enrichment.id },
      { profile_id: p2, level: 'low', effective_level: 'low', enrichment_id: enrichment.id },
    ]);
  });
});

describe('T15.5 Masquer (E13)', () => {
  it('T15.5 the person is done when it has a current enrichment, skipped (review_hidden) otherwise', async () => {
    // Without a current enrichment.
    const alone = await enriched();
    const answer = await decide(alone.enrichment.id, 'hide');
    expect(reviewDecisionViewSchema.parse(answer.body)).toEqual({
      enrichmentId: alone.enrichment.id,
      personId: alone.person.id,
      reviewState: 'hidden',
      enrichState: 'skipped',
    });
    expect(await personRow(alone.person.id)).toMatchObject({ enrich_state: 'skipped', skip_reason: 'review_hidden' });
    // With a current enrichment: ok, relaunched, then a to_review.
    const current = await enriched({ reviewState: 'ok' });
    expect((await decide(current.enrichment.id, 'relaunch')).status).toBe(200);
    const flagged = await makeEnrichment(
      t.writer,
      { personId: current.person.id, reviewState: 'to_review' },
      { now: t.api.clock.now() },
    );
    expect((await personRow(current.person.id)).enrich_state).toBe('to_review');
    const hidden = await decide(flagged.id, 'hide');
    expect(reviewDecisionViewSchema.parse(hidden.body)).toMatchObject({ reviewState: 'hidden', enrichState: 'done' });
    expect(await personRow(current.person.id)).toMatchObject({
      enrich_state: 'done',
      current_enrichment_id: current.enrichment.id,
    });
    expect((await enrichmentRow(flagged.id)).reviewed_by).toBe(await memberId(TEST_ROOT_EMAIL));
  });
});

describe('T15.6 Relancer l’agent (E14)', () => {
  it('T15.6 the enrichment becomes hidden, the person pending (relaunch); it no longer is on the screen', async () => {
    const { person, enrichment } = await enriched();
    expect((await queue()).items.map((item) => item.enrichmentId)).toEqual([enrichment.id]);
    const answer = await decide(enrichment.id, 'relaunch');
    expect(reviewDecisionViewSchema.parse(answer.body)).toEqual({
      enrichmentId: enrichment.id,
      personId: person.id,
      reviewState: 'hidden',
      enrichState: 'pending',
    });
    expect(await personRow(person.id)).toMatchObject({ enrich_state: 'pending', pending_reason: 'relaunch' });
    expect(await enrichmentRow(enrichment.id)).toEqual({
      review_state: 'hidden',
      reviewed_by: await memberId(TEST_ROOT_EMAIL),
      reviewed_at: t.api.clock.now(),
    });
    const after = await queue();
    expect(after.items).toEqual([]);
    expect(after.counts.all).toBe(0);
  });
});

describe('T15.7 a new enrichment sets the old « to review » aside', () => {
  for (const next of ['to_review', 'ok'] as const) {
    it(`T15.7 never two to_review; validating or hiding the old one then gives review_outdated (new one ${next})`, async () => {
      const { person, enrichment: old } = await enriched();
      await profileChanged(person.id);
      expect((await personRow(person.id)).enrich_state).toBe('pending');
      expect((await enrichmentRow(old.id)).review_state).toBe('to_review');
      const fresh = await makeEnrichment(
        t.writer,
        { personId: person.id, reviewState: next },
        { now: t.api.clock.now() },
      );
      const { rows } = await superuser().query<{ n: number }>(
        `SELECT count(*)::int AS n FROM enrichments WHERE person_id = $1 AND review_state = 'to_review'`,
        [person.id],
      );
      expect(rows[0]?.n).toBe(next === 'to_review' ? 1 : 0);
      expect((await enrichmentRow(old.id)).review_state).toBe('hidden');
      expect((await personRow(person.id)).enrich_state).toBe(next === 'to_review' ? 'to_review' : 'done');
      const before = await snapshot(superuser());
      for (const action of ['validate', 'hide'] as const) {
        const answer = await decide(old.id, action);
        expect([answer.status, codeOf(answer)]).toEqual([409, 'review_outdated']);
      }
      expect(diff(before, await snapshot(superuser()))).toEqual([]);
      expect((await enrichmentRow(fresh.id)).review_state).toBe(next);
    });
  }
});

describe('T15.8 Valider while save_enrichment saves the same person', () => {
  for (const order of ['validate first', 'save first'] as const) {
    it(`T15.8 no deadlock, one current, the most recent (${order})`, async () => {
      const [person] = await t.people(1);
      if (person === undefined) throw new Error('one person');
      const agent = await t.agent(await t.token());
      const instructions = await agent.instructions();
      const firstLock = await servedWithDossier(agent, instructions);
      const flagged = await agent.save(
        firstLock.lock,
        instructions,
        minimalPayload(firstLock.read, { flags: ['identity_uncertain'] }),
      );
      const old = enrichmentIdOf(flagged);
      // The profile changes (E10): the person is pending again, its to_review stays to review.
      await profileChanged(person.id);
      t.api.clock.advance(MINUTE);
      const { lock, read } = await servedWithDossier(agent, instructions);
      const holder = await superuser().connect();
      let validating: Promise<Answer> | undefined;
      let saving: ReturnType<FakeAgent['save']> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM people WHERE id = $1 FOR UPDATE', [person.id]);
        if (order === 'validate first') {
          validating = decide(old, 'validate');
          expect(await waitingOnALock(1)).toBe(true);
          saving = agent.save(lock, instructions, minimalPayload(read));
        } else {
          saving = agent.save(lock, instructions, minimalPayload(read));
          expect(await waitingOnALock(1)).toBe(true);
          validating = decide(old, 'validate');
        }
        expect(await waitingOnALock(2)).toBe(true);
      } finally {
        await holder.query('COMMIT');
        holder.release();
      }
      const [validated, saved] = await Promise.all([validating, saving]);
      expect(saved?.isError, saved?.text).toBe(false);
      const fresh = enrichmentIdOf(saved as { value: Record<string, unknown> });
      expect(fresh).toBeGreaterThan(old);
      if (order === 'validate first') {
        // E12 on a pending person: the old one becomes current; then E6 makes the newer one current.
        expect(validated?.status).toBe(200);
        expect(reviewDecisionViewSchema.parse(validated?.body)).toMatchObject({
          reviewState: 'validated',
          enrichState: 'pending',
        });
        expect((await enrichmentRow(old)).review_state).toBe('validated');
      } else {
        // E6 set the old to_review aside: validating it is outdated.
        expect([validated?.status, validated === undefined ? null : codeOf(validated)]).toEqual([
          409,
          'review_outdated',
        ]);
        expect((await enrichmentRow(old)).review_state).toBe('hidden');
      }
      expect(await personRow(person.id)).toMatchObject({ enrich_state: 'done', current_enrichment_id: fresh });
      expect((await enrichmentRow(fresh)).review_state).toBe('ok');
    });
  }
});

describe('T15.9 the rights (model §2.1)', () => {
  it('T15.9 a member can neither validate, nor hide, nor relaunch (forbidden_role), and nothing is written; it reads the queue and a case', async () => {
    const { enrichment } = await enriched();
    const before = await snapshot(superuser());
    for (const action of ['validate', 'hide', 'relaunch'] as const) {
      const answer = await decide(enrichment.id, action, member);
      expect([answer.status, codeOf(answer)]).toEqual([403, 'forbidden_role']);
    }
    expect(diff(before, await snapshot(superuser()))).toEqual([]);
    expect((await queue('', member)).items.map((item) => item.enrichmentId)).toEqual([enrichment.id]);
    expect((await view(enrichment.id, member)).enrichmentId).toBe(enrichment.id);
  });
});

describe('T15.10 the queue of the screen', () => {
  it('T15.10 newest first, id descending at the same date; reasons of the agent and of the server; the count of each chip, chips crossed; a suspect, a gone account and a person out of the audience are in it; no email', async () => {
    const base = t.api.clock.now().getTime() - 60 * MINUTE;
    const at = (minutes: number) => new Date(base + minutes * MINUTE);
    const page = 'https://acme.example/team';
    const withEmail = makeCrawlDossier({ emails: [{ email: 'secret@acme.example', source_url: page }] });
    const c1 = await enriched(
      { agentReview: 'low_confidence', serverReview: null, crawlDossier: withEmail },
      {},
      at(1),
    );
    const c2 = await enriched({ serverReview: 'evidence_not_admissible,sampled' }, {}, at(2));
    const c3 = await enriched({ serverReview: 'sampled' }, {}, at(3));
    const c4 = await enriched(
      { agentReview: 'flag:non_factual', serverReview: 'company_fact_without_employer' },
      {},
      at(4),
    );
    const c5 = await enriched({ serverReview: 'sensitive_text' }, { suspectAuto: true }, at(5));
    // Two cases at the same date: the higher id first.
    const c6 = await enriched({ serverReview: 'sampled' }, { goneAt: at(0) }, at(6));
    const c7 = await enriched({ agentReview: 'low_confidence', serverReview: null }, { inAudience: false }, at(6));
    // Neither an ok nor a decided case is in the queue.
    await enriched({ reviewState: 'ok' }, {}, at(7));
    const decided = await enriched({}, {}, at(8));
    expect((await decide(decided.enrichment.id, 'hide')).status).toBe(200);

    const all = await queue();
    expect(all.items.map((item) => item.enrichmentId)).toEqual(
      [c7, c6, c5, c4, c3, c2, c1].map((made) => made.enrichment.id),
    );
    expect(all.counts).toEqual({ all: 7, agent: 3, server: 3, sampled: 3 });
    expect([all.page, all.pageSize]).toEqual([1, 50]);
    expect(all.items.find((item) => item.enrichmentId === c4.enrichment.id)).toEqual({
      enrichmentId: c4.enrichment.id,
      personId: c4.person.id,
      login: c4.person.login,
      createdAt: at(4).toISOString(),
      modelDeclared: 'test-model',
      summary: 'Backend engineer at Acme.',
      agentReasons: ['flag:non_factual'],
      serverReasons: ['company_fact_without_employer'],
    });
    expect(all.items.find((item) => item.enrichmentId === c2.enrichment.id)?.serverReasons).toEqual([
      'evidence_not_admissible',
      'sampled',
    ]);
    const ids = async (filter: string) => (await queue(`?filter=${filter}`)).items.map((item) => item.enrichmentId);
    expect(await ids('agent')).toEqual([c7, c4, c1].map((made) => made.enrichment.id));
    // evidence_not_admissible,sampled is under « server » and « sampled ».
    expect(await ids('server')).toEqual([c5, c4, c2].map((made) => made.enrichment.id));
    expect(await ids('sampled')).toEqual([c6, c3, c2].map((made) => made.enrichment.id));
    expect((await queue('?filter=server')).counts).toEqual(all.counts);
    // No email in the answer: no key, no address of the dossier.
    const raw = await call('GET', '/api/review');
    expect([...keysOf(raw.body)].filter((key) => key.toLowerCase().includes('email'))).toEqual([]);
    expect(raw.text).not.toContain('secret@acme.example');
  });

  it('T15.10 51 cases: the page 2 has one case; a page beyond the last is empty with the same counts', async () => {
    const made: number[] = [];
    for (let n = 0; n < 51; n += 1) made.push((await enriched({ serverReview: 'sampled' })).enrichment.id);
    const page1 = await queue();
    expect(page1.items).toHaveLength(50);
    const page2 = await queue('?page=2');
    expect(page2.items.map((item) => item.enrichmentId)).toEqual([made[0]]);
    expect(page2.page).toBe(2);
    const page3 = await queue('?filter=all&page=3');
    expect(page3.items).toEqual([]);
    expect(page3.counts).toEqual({ all: 51, agent: 0, server: 0, sampled: 51 });
  });

  it('T15.10 an unknown filter, the page 0 and the page 10,001 → validation; an unknown id → not_found for the three decisions', async () => {
    for (const query of ['?filter=mine', '?page=0', '?page=10001', '?page=x', '?other=1']) {
      const answer = await call('GET', `/api/review${query}`);
      expect([query, answer.status, codeOf(answer)]).toEqual([query, 400, 'validation']);
    }
    expect((await call('GET', '/api/review?page=10000')).status).toBe(200);
    for (const action of ['validate', 'hide', 'relaunch'] as const) {
      const answer = await decide(987654, action);
      expect([action, answer.status, codeOf(answer)]).toEqual([action, 404, 'not_found']);
      const invalid = await decide('abc', action);
      expect([action, invalid.status, codeOf(invalid)]).toEqual([action, 400, 'validation']);
    }
  });

  it('T15.10 the summary of a case shows no address removed from its person (the filter of « Lire un cas »)', async () => {
    const { person, enrichment } = await enriched({
      payload: makePayload({ summary: 'Backend engineer, writes from Lena.K@Acme.example.' }),
    });
    await makePersonEmail(t.writer, { personId: person.id, emailNorm: 'lena.k@acme.example', fromGithub: true });
    await removePersonEmail(t.writer, {
      personId: person.id,
      emailNorm: 'lena.k@acme.example',
      actor: await memberId(TEST_ROOT_EMAIL),
    });
    const raw = await call('GET', '/api/review');
    expect(raw.text.toLowerCase()).not.toContain('lena.k@acme.example');
    const item = reviewQueueViewSchema
      .parse(raw.body)
      .items.find((candidate) => candidate.enrichmentId === enrichment.id);
    expect(item?.summary).toBe('Backend engineer, writes from [email removed].');
  });

  it('T15.10 an id beyond Number.MAX_SAFE_INTEGER is a valid bigint: not_found for the three decisions and the case; 2^63 → validation', async () => {
    for (const id of ['9007199254740993', '9223372036854775807']) {
      for (const action of ['validate', 'hide', 'relaunch'] as const) {
        const answer = await decide(id, action);
        expect([id, action, answer.status, codeOf(answer)]).toEqual([id, action, 404, 'not_found']);
      }
      const read = await call('GET', `/api/enrichments/${id}`);
      expect([id, read.status, codeOf(read)]).toEqual([id, 404, 'not_found']);
    }
    const tooLarge = await call('GET', '/api/enrichments/9223372036854775808');
    expect([tooLarge.status, codeOf(tooLarge)]).toEqual([400, 'validation']);
  });

  it('T15.10 each decision answers 200 with the states after it; Relancer on an enrichment no longer to review relaunches the person (#94)', async () => {
    const a = await enriched();
    expect(reviewDecisionViewSchema.parse((await decide(a.enrichment.id, 'validate')).body)).toEqual({
      enrichmentId: a.enrichment.id,
      personId: a.person.id,
      reviewState: 'validated',
      enrichState: 'done',
    });
    const b = await enriched();
    expect(reviewDecisionViewSchema.parse((await decide(b.enrichment.id, 'hide')).body)).toEqual({
      enrichmentId: b.enrichment.id,
      personId: b.person.id,
      reviewState: 'hidden',
      enrichState: 'skipped',
    });
    // Relancer from a stale screen: the enrichment was validated since; the person is relaunched anyway (E14).
    expect(reviewDecisionViewSchema.parse((await decide(a.enrichment.id, 'relaunch')).body)).toEqual({
      enrichmentId: a.enrichment.id,
      personId: a.person.id,
      reviewState: 'validated',
      enrichState: 'pending',
    });
    expect(await personRow(a.person.id)).toMatchObject({ pending_reason: 'relaunch' });
    const ok = await enriched({ reviewState: 'ok' });
    expect(reviewDecisionViewSchema.parse((await decide(ok.enrichment.id, 'relaunch')).body)).toEqual({
      enrichmentId: ok.enrichment.id,
      personId: ok.person.id,
      reviewState: 'ok',
      enrichState: 'pending',
    });
  });
});

describe('T15.11 Valider and Masquer the same « to review » at the same time', () => {
  for (const order of ['validate first', 'hide first'] as const) {
    it(`T15.11 the first one is accepted, the other gets review_outdated and writes nothing (${order})`, async () => {
      const { person, enrichment } = await enriched();
      const owner = await memberId(TEST_ROOT_EMAIL);
      const other = await memberId(SECOND_OWNER_EMAIL);
      const holder = await superuser().connect();
      const answers: Array<Promise<Answer>> = [];
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM people WHERE id = $1 FOR UPDATE', [person.id]);
        const steps =
          order === 'validate first'
            ? [() => decide(enrichment.id, 'validate'), () => decide(enrichment.id, 'hide', secondOwner)]
            : [() => decide(enrichment.id, 'hide', secondOwner), () => decide(enrichment.id, 'validate')];
        for (const [index, step] of steps.entries()) {
          answers.push(step());
          expect(await waitingOnALock(index + 1)).toBe(true);
        }
      } finally {
        await holder.query('COMMIT');
        holder.release();
      }
      const [accepted, refused] = await Promise.all(answers);
      expect(accepted?.status, accepted?.text).toBe(200);
      expect([refused?.status, refused === undefined ? null : codeOf(refused)]).toEqual([409, 'review_outdated']);
      const decisions = (await eventKinds(person.id)).filter((kind) => kind === 'validated' || kind === 'hidden');
      expect(decisions).toEqual([order === 'validate first' ? 'validated' : 'hidden']);
      expect(await enrichmentRow(enrichment.id)).toEqual({
        review_state: order === 'validate first' ? 'validated' : 'hidden',
        reviewed_by: order === 'validate first' ? owner : other,
        reviewed_at: t.api.clock.now(),
      });
      expect((await personRow(person.id)).enrich_state).toBe(order === 'validate first' ? 'done' : 'skipped');
    });
  }
});

/** The dossier and the payload of « Lire un cas »: three sources (s3 cited by no fact), two emails, a public account. */
function caseFixture(login: string, profiles: { p1: number; p2: number }) {
  const page = 'https://acme.example/team';
  const blog = 'https://blog.example/lena';
  const github = `https://github.com/${login}`;
  const dossier: StoredCrawlDossier = {
    pages_attempted: [page, blog, 'https://down.example/'],
    pages_visited: [page, blog],
    sources: [
      { source_id: 's1', url: page, kind: 'page', notes: 'Lena K, backend lead at Acme.' },
      { source_id: 's2', url: github, kind: 'github_profile', notes: 'Profile: CTO.' },
      {
        source_id: 's3',
        url: blog,
        kind: 'page',
        notes: 'A talk on queues.',
        image_url: 'https://img.example/lena.png',
      },
    ],
    emails: [
      { email: 'lena@acme.example', source_url: page },
      { email: 'old@acme.example', source_url: page },
    ],
    emails_truncated: true,
    public_accounts: [{ type: 'x', url: 'https://x.com/lenak', source_url: github }],
  };
  const payload: StoredPayload = {
    employer: { name: 'Acme', domain: 'acme.example', source: 's1' },
    facts: {
      roles: {
        values: [
          { key: 'backend', source: 's1' },
          { key: 'cto', source: 's2' },
        ],
      },
      seniority: { value: 'senior', source: 's1' },
      employment: { value: 'employee', source: 's1' },
      decision_maker: { value: false, source: 's2' },
      expressed_need: { value: 'unknown' },
      company_size: { value: '51-200', source: 's1' },
      industry: { value: 'unknown' },
      competitor_tool: { values: [{ value: 'Zapier', source: 's1' }] },
    },
    profile_scores: {
      [profiles.p1]: { level: 'high', reason: 'CTO at a company of 51-200.' },
      [profiles.p2]: { level: 'unknown' },
    },
    summary: 'Backend lead at Acme.',
    flags: [],
    confidence: 'high',
  };
  return { dossier, payload, page, github };
}

async function profileIds(): Promise<{ p1: number; p2: number }> {
  const { rows } = await superuser().query<{ id: number }>('SELECT id FROM target_profiles ORDER BY id');
  const [p1, p2] = rows.map((row) => row.id);
  if (p1 === undefined || p2 === undefined) throw new Error('two profiles');
  return { p1, p2 };
}

function optionLabel(key: string, option: string): string {
  const label = testConfig()
    .facts.find((fact) => fact.key === key)
    ?.options?.find((candidate) => candidate.key === option)?.label;
  if (label === undefined) throw new Error(`no option ${key}.${option}`);
  return label;
}

function factLabel(key: string): string {
  const label = testConfig().facts.find((fact) => fact.key === key)?.label;
  if (label === undefined) throw new Error(`no fact ${key}`);
  return label;
}

/** Publishes the next version of the configuration through the api, from `config`. */
async function publish(config: ReturnType<typeof testConfig>): Promise<void> {
  const revision = await putDraft(t.api, t.owner, config);
  const answer = await t.api.request('POST', `/api/projects/${t.slug}/config/publish`, {
    cookie: t.owner,
    body: { draft_revision: revision },
  });
  expect(answer.status, await answer.clone().text()).toBe(201);
  expect((await readState(t.api, t.owner)).draftRevision).toBeGreaterThanOrEqual(revision);
}

describe('T15.13 GET /api/enrichments/{id}', () => {
  it('T15.13 the sources in the order of their source_id; each fact, item and the employer under the sourceId it cites; the unknown facts apart; the labels of the version of the enrichment; the profiles by the name of their snapshot version; the emails with their page, save a removed address; no write', async () => {
    const profiles = await profileIds();
    const made = await makePerson(t.writer, {}, { now: t.api.clock.now() });
    const { dossier, payload, page, github } = caseFixture(made.login, profiles);
    const enrichment = await makeEnrichment(
      t.writer,
      {
        personId: made.id,
        reviewState: 'to_review',
        serverReview: 'sampled',
        payload,
        crawlDossier: dossier,
        profileVersions: { [profiles.p1]: 1, [profiles.p2]: 1 },
      },
      { now: t.api.clock.now() },
    );
    // Removed by the owner since (E21): never shown.
    await makePersonEmail(t.writer, { personId: made.id, emailNorm: 'old@acme.example', fromGithub: true });
    await removePersonEmail(t.writer, {
      personId: made.id,
      emailNorm: 'old@acme.example',
      actor: await memberId(TEST_ROOT_EMAIL),
    });
    // A label and an option renamed since, a profile renamed since: the enrichment keeps the old ones.
    const renamed = testConfig();
    await publish({
      ...renamed,
      facts: renamed.facts.map((fact) =>
        fact.key === 'seniority'
          ? {
              ...fact,
              label: 'Level',
              options: fact.options?.map((option) =>
                option.key === 'senior' ? { ...option, label: 'Senior IC' } : option,
              ),
            }
          : fact,
      ),
    });
    const [draft1] = testDraftProfiles();
    if (draft1 === undefined) throw new Error('a profile');
    const edited = await t.api.request('PUT', `/api/projects/${t.slug}/config/profiles/${profiles.p1}`, {
      cookie: t.owner,
      body: { ...draft1, name: 'Renamed profile' },
    });
    expect(edited.status, await edited.clone().text()).toBe(200);

    const before = await snapshot(superuser());
    const read = await view(enrichment.id, member);
    expect(diff(before, await snapshot(superuser()))).toEqual([]);

    expect(read).toMatchObject({
      enrichmentId: enrichment.id,
      personId: made.id,
      login: made.login,
      configVersion: 1,
      reviewState: 'to_review',
      confidence: 'high',
      summary: 'Backend lead at Acme.',
      agentReasons: [],
      serverReasons: ['sampled'],
      employer: { name: 'Acme', domain: 'acme.example', sourceId: 's1' },
    });
    expect(read.dossier?.sources.map((source) => [source.sourceId, source.kind, source.notes])).toEqual([
      ['s1', 'page', 'Lena K, backend lead at Acme.'],
      ['s2', 'github_profile', 'Profile: CTO.'],
      ['s3', 'page', 'A talk on queues.'],
    ]);
    // The facts in the order of the configuration of the enrichment (version 1).
    expect(read.facts.map((fact) => fact.key)).toEqual(testConfig().facts.map((fact) => fact.key));
    const fact = (key: string) => read.facts.find((candidate) => candidate.key === key);
    expect(fact('roles')).toEqual({
      key: 'roles',
      label: factLabel('roles'),
      type: 'multi',
      scope: 'person',
      state: 'known',
      values: [
        { value: 'backend', display: optionLabel('roles', 'backend'), sourceId: 's1' },
        { value: 'cto', display: optionLabel('roles', 'cto'), sourceId: 's2' },
      ],
    });
    expect(fact('seniority')).toMatchObject({
      label: factLabel('seniority'),
      state: 'known',
      values: [{ value: 'senior', display: optionLabel('seniority', 'senior'), sourceId: 's1' }],
    });
    expect(fact('decision_maker')).toMatchObject({ state: 'known', values: [{ value: false, sourceId: 's2' }] });
    expect(fact('competitor_tool')).toMatchObject({
      scope: 'company',
      state: 'known',
      values: [{ value: 'Zapier', display: 'Zapier', sourceId: 's1' }],
    });
    expect(read.facts.filter((candidate) => candidate.state === 'unknown').map((candidate) => candidate.key)).toEqual([
      'expressed_need',
      'industry',
    ]);
    expect(fact('industry')?.values).toEqual([]);
    // s3 is cited by no fact: still in the dossier.
    const cited = new Set(read.facts.flatMap((candidate) => candidate.values.map((value) => value.sourceId)));
    expect(cited.has('s3')).toBe(false);
    expect(read.profiles).toEqual([
      {
        profileId: profiles.p1,
        name: testDraftProfiles()[0]?.name,
        version: 1,
        level: 'high',
        reason: 'CTO at a company of 51-200.',
      },
      { profileId: profiles.p2, name: testDraftProfiles()[1]?.name, version: 1, level: 'unknown', reason: null },
    ]);
    expect(read.dossier).toMatchObject({
      pagesAttempted: [page, 'https://blog.example/lena', 'https://down.example/'],
      pagesVisited: [page, 'https://blog.example/lena'],
      emailsTruncated: true,
      emails: [{ email: 'lena@acme.example', sourceUrl: page }],
      publicAccounts: [{ type: 'x', url: 'https://x.com/lenak', sourceUrl: github }],
    });
    expect(JSON.stringify(read)).not.toContain('old@acme.example');
    expect(read.dossier?.sources[2]?.imageUrl).toBe('https://img.example/lena.png');
  });

  it('T15.13 an id that is not a positive bigint → validation; an unknown id → not_found; read by a member for a to_review, an ok, a hidden and a suspect', async () => {
    for (const id of ['abc', '0', '-1', '1.5', '99999999999999999999', '9223372036854775808']) {
      const answer = await call('GET', `/api/enrichments/${id}`);
      expect([id, answer.status, codeOf(answer)]).toEqual([id, 400, 'validation']);
    }
    const unknown = await call('GET', '/api/enrichments/987654');
    expect([unknown.status, codeOf(unknown)]).toEqual([404, 'not_found']);
    const toReview = await enriched();
    const ok = await enriched({ reviewState: 'ok' });
    const hidden = await enriched();
    expect((await decide(hidden.enrichment.id, 'hide')).status).toBe(200);
    const suspect = await enriched({}, { suspectAuto: true });
    for (const [made, state] of [
      [toReview, 'to_review'],
      [ok, 'ok'],
      [hidden, 'hidden'],
      [suspect, 'to_review'],
    ] as const) {
      expect((await view(made.enrichment.id, member)).reviewState).toBe(state);
    }
  });
});

describe('T15.14 findings', () => {
  it('T15.14 each code of server_review gets its place, computed again with the configuration of the enrichment; search_snippet_evidence after the calibration too; server_review holds the codes only', async () => {
    // The version 1 has a text fact and a company fact the version 2 removes.
    await t.reset({ publish: false });
    const base = testConfig();
    const extra = [
      { key: 'stack', label: 'Stack', description: 'The stack.', type: 'text' as const, scope: 'person' as const },
      {
        key: 'funding',
        label: 'Funding',
        description: 'The funding.',
        type: 'choice' as const,
        scope: 'company' as const,
        options: [{ key: 'seed', label: 'Seed' }],
      },
    ];
    await publishV1(t.api, t.owner, superuser(), {
      ...base,
      facts: [...base.facts, ...extra],
      draft_profiles: testDraftProfiles(),
    });
    const made = await makePerson(t.writer, {}, { now: t.api.clock.now() });
    const snippet = 'https://www.linkedin.com/in/lenak';
    const crawlDossier: StoredCrawlDossier = {
      pages_attempted: ['https://acme.example/team'],
      pages_visited: ['https://acme.example/team'],
      sources: [
        { source_id: 's1', url: 'https://acme.example/team', kind: 'page', notes: '   ' },
        { source_id: 's2', url: `https://github.com/${made.login}`, kind: 'github_profile', notes: 'Profile.' },
        {
          source_id: 's3',
          url: snippet,
          kind: 'search_snippet',
          notes: 'Lena K, Acme.',
          matched_on: ['name', 'employer'],
        },
      ],
      emails: [],
      emails_truncated: false,
      public_accounts: [],
    };
    const payload = makePayload({
      employer: 'unknown',
      facts: {
        ...makePayload().facts,
        roles: { values: [{ key: 'backend', source: 's3' }] },
        company_size: { value: '51-200', source: 's2' },
        industry: { value: 'unknown' },
        stack: { value: 'Go, diagnosed with burnout', source: 's2' },
        funding: { value: 'seed', source: 's2' },
      },
      summary: 'Backend engineer.',
    });
    const enrichment = await makeEnrichment(
      t.writer,
      {
        personId: made.id,
        reviewState: 'to_review',
        payload,
        crawlDossier,
        serverReview: 'evidence_not_admissible,company_fact_without_employer,sensitive_text,search_snippet_evidence',
      },
      { now: t.api.clock.now() },
    );
    // The version 2 removes both facts; the phase is open (the calibration is over).
    await publish(base);
    expect((await readState(t.api, t.owner)).published?.version).toBe(2);
    const read = await view(enrichment.id);
    expect(read.findings).toEqual([
      { code: 'evidence_not_admissible', sources: ['s1'], fields: [] },
      {
        code: 'company_fact_without_employer',
        sources: [],
        fields: ['facts.company_size', 'facts.funding'],
      },
      { code: 'sensitive_text', sources: [], fields: ['facts.stack'] },
      { code: 'search_snippet_evidence', sources: ['s3'], fields: [] },
    ]);
    expect(read.dossier?.sources[2]).toMatchObject({ kind: 'search_snippet', matchedOn: ['name', 'employer'] });
    const { rows } = await superuser().query<{ server_review: string }>(
      'SELECT server_review FROM enrichments WHERE id = $1',
      [enrichment.id],
    );
    expect(rows[0]?.server_review).toBe(
      'evidence_not_admissible,company_fact_without_employer,sensitive_text,search_snippet_evidence',
    );
  });

  it('T15.14 a term removed from the list since: the reason stays, without a place; a term added since, on an enrichment without sensitive_text, creates no place', async () => {
    // Recorded with sensitive_text, but no text holds a term of the current list (as if the term had been removed).
    const removed = await enriched({ serverReview: 'sensitive_text' });
    const read = await view(removed.enrichment.id);
    expect(read.serverReasons).toEqual(['sensitive_text']);
    expect(read.findings).toEqual([{ code: 'sensitive_text', sources: [], fields: [] }]);
    // Recorded without sensitive_text, but a text now holds a term of the list (as if the term had been added).
    const added = await enriched({
      serverReview: 'sampled',
      crawlDossier: makeCrawlDossier({
        sources: [
          { source_id: 's1', url: 'https://acme.example/team', kind: 'page', notes: 'Works at Acme, diagnosed.' },
        ],
      }),
    });
    expect((await view(added.enrichment.id)).findings).toEqual([]);
  });
});

describe('T15.17 the address of an image with fictitious data', () => {
  it('T15.17 once instance_settings.fixture is set, GET /api/enrichments/{id} has no imageUrl, and no string of the answer holds the address', async () => {
    const profiles = await profileIds();
    const made = await makePerson(t.writer, {}, { now: t.api.clock.now() });
    const { dossier, payload } = caseFixture(made.login, profiles);
    const image = 'https://img.example/lena.png';
    const enrichment = await makeEnrichment(
      t.writer,
      {
        personId: made.id,
        reviewState: 'to_review',
        payload: { ...payload, summary: `Backend lead at Acme, photo ${image}.` },
        crawlDossier: dossier,
        profileVersions: { [profiles.p1]: 1, [profiles.p2]: 1 },
      },
      { now: t.api.clock.now() },
    );
    expect((await view(enrichment.id)).dossier?.sources[2]?.imageUrl).toBe(image);
    await superuser().query(
      `UPDATE instance_settings SET fixture = '{"scenario":"dev","seed":1,"now":"2026-11-17T09:00:00.000Z","stage":"full","generator_version":25}'`,
    );
    try {
      const answer = await call('GET', `/api/enrichments/${enrichment.id}`);
      expect(answer.status).toBe(200);
      expect(keysOf(answer.body).has('imageUrl')).toBe(false);
      expect(answer.text).not.toContain(image);
    } finally {
      await superuser().query('UPDATE instance_settings SET fixture = NULL');
    }
  });

  it('T15.17 the same in demo mode (DEMO_MODE=true, without a session)', async () => {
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
      const image = 'https://img.example/demo-photo.png';
      const { rows } = await demoDb
        .pool('superuser')
        // The first enrichment with a source (the answer built for insufficient_research has none, #144).
        .query<{ id: string }>(
          `SELECT id::text FROM enrichments WHERE jsonb_array_length(crawl_dossier->'sources') > 0 ORDER BY id LIMIT 1`,
        );
      const enrichmentId = rows[0]?.id;
      expect(enrichmentId).toBeDefined();
      await demoDb.pool('superuser').query(
        `UPDATE enrichments
         SET payload = jsonb_set(payload, '{summary}', to_jsonb('Lead engineer, photo ' || $1::text)),
             crawl_dossier = jsonb_set(crawl_dossier, '{sources,0,image_url}', to_jsonb($1::text))
         WHERE id = $2`,
        [image, enrichmentId],
      );
      const demoApi = await bootstrapApi({ source: demoApiSource(demoDb), port: 0 });
      try {
        const origin = (await demoApi.getUrl()).replace('[::1]', 'localhost');
        const res = await fetch(`${origin}/api/projects/${DEMO_PROJECT_SLUG}/enrichments/${enrichmentId}`);
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(keysOf(JSON.parse(text)).has('imageUrl')).toBe(false);
        expect(text).not.toContain(image);
      } finally {
        await demoApi.close();
      }
    } finally {
      await demoDb.drop();
    }
  }, 120_000);
});

describe('T15.16 an image set aside (v16, ratification of the maquettes v2)', () => {
  it('T15.16 a source whose image was set aside (imageRejected) gives the console nothing to show of it: no imageUrl, not even when the stored dossier still holds an address; the other source keeps its image', async () => {
    const made = await makePerson(t.writer, {}, { now: t.api.clock.now() });
    const rejected = 'https://avatars.githubusercontent.com/u/1?v=4';
    const kept = 'https://img.example/lena.png';
    const enrichment = await makeEnrichment(
      t.writer,
      {
        personId: made.id,
        reviewState: 'to_review',
        crawlDossier: makeCrawlDossier({
          sources: [
            {
              source_id: 's1',
              url: 'https://acme.example/team',
              kind: 'page',
              notes: 'Works at Acme.',
              image_url: kept,
            },
            {
              source_id: 's2',
              url: 'https://acme.example/about',
              kind: 'page',
              notes: 'About.',
              image_url: rejected,
              image_rejected: 'github_profile',
            },
          ],
        }),
      },
      { now: t.api.clock.now() },
    );
    const answer = await call('GET', `/api/enrichments/${enrichment.id}`);
    expect(answer.status, answer.text).toBe(200);
    const read = enrichmentViewSchema.parse(answer.body);
    expect(read.dossier?.sources.map((source) => [source.sourceId, source.imageUrl, source.imageRejected])).toEqual([
      ['s1', kept, null],
      ['s2', undefined, 'github_profile'],
    ]);
    expect(answer.text).not.toContain(rejected);
  });
});

describe('T15.19 Review routes blocked when project exceeds free-tier limit', () => {
  it('T15.19 GET /review, GET /enrichments/:id and POST /enrichments/:id/{validate,hide,relaunch} return 403 project_limit_exceeded when blockedByLimit=true', async () => {
    const db = await createTestDatabase();
    const clock = new TestClock(TEST_NOW);
    const fakeCheck = await startFakeCheck({ now: () => clock.now() });
    const api = await startTestApi(db, { clock, checkEndpoint: fakeCheck.endpoint, env: { LOG_LEVEL: 'error' } });
    try {
      const ownerCookie = await logIn(api, TEST_ROOT_EMAIL);
      const sql = db.pool('superuser');
      await sql.query('INSERT INTO instance_settings (id) VALUES (true) ON CONFLICT DO NOTHING');
      const { createDb } = await import('@gitaudience/db');
      const writer = createDb(db.pool('worker'));
      fakeCheck.setRepo('acme/blocked-rev', { repoId: 88_301, ownerId: 88_003, stargazerCount: 506, status: 'free' });
      const project = await makeProject(writer, {
        slug: 'blocked-rev',
        repoFullName: 'acme/blocked-rev',
        repoGithubId: 88_301,
        repoOwnerGithubId: 88_003,
        onboardingStep: 9,
        mcpServerName: 'gitaudience-blocked-rev',
      });
      await publishV1(api, ownerCookie, sql, undefined, true, 'blocked-rev');
      const person = await makePerson(writer, { projectId: project.id, login: 'rev_person' }, { now: clock.now() });
      const enrichment = await makeEnrichment(
        writer,
        { projectId: project.id, personId: person.id, reviewState: 'to_review' },
        { now: clock.now() },
      );
      await sql.query(
        `WITH nums AS (SELECT generate_series(1, 505) AS i),
         ins AS (
           INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, enrich_state, pending_reason, enrichment_counted)
           SELECT $1, 40000 + i, 'r_' || i, true, $2::timestamptz, $2::timestamptz, 'done', NULL, true
           FROM nums RETURNING id, first_starred_at
         )
         INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, enriched_at)
         SELECT id, $1, true, false, false, first_starred_at, 'done', $2::timestamptz FROM ins`,
        [project.id, clock.now().toISOString()],
      );

      const routes: Array<['GET' | 'POST', string]> = [
        ['GET', '/api/projects/blocked-rev/review'],
        ['GET', `/api/projects/blocked-rev/enrichments/${enrichment.id}`],
        ['POST', `/api/projects/blocked-rev/enrichments/${enrichment.id}/validate`],
        ['POST', `/api/projects/blocked-rev/enrichments/${enrichment.id}/hide`],
        ['POST', `/api/projects/blocked-rev/enrichments/${enrichment.id}/relaunch`],
      ];
      for (const [method, path] of routes) {
        const res = await api.request(method, path, { cookie: ownerCookie });
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(((await res.json()) as { code: string }).code, `${method} ${path}`).toBe('project_limit_exceeded');
      }
    } finally {
      await api.close();
      await fakeCheck.close();
      await db.drop();
    }
  });
});
