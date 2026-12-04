import {
  DomainError,
  type FactValueRow,
  type ProfileScoreRow,
  projectPerson,
  type StoredCrawlDossier,
  type StoredPayload,
} from '@gitaudience/shared';
import {
  failPerson,
  makeConfigVersion,
  makeCrawlDossier,
  makeEnrichment,
  makeLock,
  makeMember,
  makePayload,
  makePerson,
  makePersonEmail,
  makePersonInState,
  makeProject,
  makeTargetProfile,
  makeTargetProfileVersion,
  removePersonEmail,
  setOverride,
} from '@test/factories/index.js';
import { type Change, diff, snapshot } from '@test/support/db-diff.js';
import { RecordingJobSink } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { sampleCustomersConfig } from '@test/support/sample-config.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Executor } from '../client.js';
import { addLockRefusal, closeLock, insertEnrichment } from '../enrichment/write.js';
import { readPersonProjectionSource } from './read.js';
import { applyPersonCreatedEvents, applyPersonEvent, type PersonEventInput } from './write.js';

const NOW = new Date('2026-11-17T15:00:00.000Z');
const iso = (date: Date) => date.toISOString();

let db: TestDatabase;
let superuser: Pool;
/** The worker role writes, as the sync and the handlers do. */
let exec: Executor;
let projectId: number;
let owner: number;
/** Two active target profiles (model §2.7), version 1. */
let p1: number;
let p2: number;

beforeAll(async () => {
  db = await createTestDatabase();
  superuser = db.pool('superuser');
  exec = createDb(db.pool('worker'));
  projectId = (await makeProject(exec)).id;
  owner = (await makeMember(exec)).id;
  await makeConfigVersion(exec, { projectId, version: 1, config: sampleCustomersConfig() });
  await superuser.query('UPDATE projects SET config_version = 1 WHERE id = $1', [projectId]);
  p1 = (await makeTargetProfile(exec, { projectId, name: 'Buyers', focus: [{ fact_key: 'roles', option_key: 'cto' }] }))
    .profile.id;
  p2 = (await makeTargetProfile(exec, { projectId, name: 'Builders', focus: [{ fact_key: 'roles' }] })).profile.id;
});
afterAll(async () => {
  await db.drop();
});

interface Observed {
  changes: Change[];
  jobs: string[];
}

/** Calls applyPersonEvent in a transaction and returns what it wrote: rows of every table and jobs. */
async function observe(personId: number, event: PersonEventInput, now = NOW): Promise<Observed> {
  const before = await snapshot(superuser);
  const jobs = new RecordingJobSink();
  await exec.transaction((tx) => applyPersonEvent(tx, jobs, { projectId, personId, event, now }));
  return { changes: diff(before, await snapshot(superuser)), jobs: jobs.names() };
}

/** The refusal of an event: the domain error code, and nothing written. */
async function refusal(personId: number, event: PersonEventInput): Promise<{ code: string; changes: Change[] }> {
  const before = await snapshot(superuser);
  const jobs = new RecordingJobSink();
  let code = 'accepted';
  try {
    await exec.transaction((tx) => applyPersonEvent(tx, jobs, { projectId, personId, event, now: NOW }));
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    code = error.code;
  }
  expect(jobs.sent).toEqual([]);
  return { code, changes: diff(before, await snapshot(superuser)) };
}

const people = (id: number, changed: Record<string, [unknown, unknown]>): Change => ({
  table: 'people',
  key: String(id),
  changed,
});
const facts = (id: number, changed: Record<string, [unknown, unknown]>): Change => ({
  table: 'person_facts',
  key: String(id),
  changed,
});
const enrichment = (id: number, changed: Record<string, [unknown, unknown]>): Change => ({
  table: 'enrichments',
  key: String(id),
  changed,
});
function event(personId: number, kind: string, detail: object, actor: number | null = null): Change {
  return {
    table: 'person_events',
    key: expect.any(String),
    inserted: { id: expect.any(String), person_id: personId, at: iso(NOW), kind, actor, detail },
  };
}

/** The changes of one table. */
const of = (observed: Observed, table: string) => observed.changes.filter((change) => change.table === table);
/** The changes of every table but these. */
const outside = (observed: Observed, ...tables: string[]) =>
  observed.changes.filter((change) => !tables.includes(change.table));

/** The rows a projection writes, as `person_fact_values` stores them. */
function factRows(personId: number, rows: readonly FactValueRow[]): Change[] {
  return rows.map((row) => ({
    table: 'person_fact_values',
    key: `${personId}|${row.factKey}|${row.valueNorm}`,
    inserted: {
      person_id: personId,
      project_id: projectId,
      fact_key: row.factKey,
      fact_type: row.factType,
      scope: row.scope,
      value_norm: row.valueNorm,
      value_display: row.valueDisplay,
      position: row.position,
      employer_key: row.employerKey,
    },
  }));
}

/** The rows a projection writes, as `person_profile_scores` stores them. */
function scoreRows(personId: number, rows: readonly ProfileScoreRow[]): Change[] {
  return rows.map((row) => ({
    table: 'person_profile_scores',
    key: `${personId}|${row.profileId}`,
    inserted: {
      person_id: personId,
      project_id: projectId,
      profile_id: row.profileId,
      profile_version: row.profileVersion,
      enrichment_id: row.enrichmentId === null ? null : String(row.enrichmentId),
      level: row.level,
      effective_level: row.effectiveLevel,
      effective_source: row.effectiveSource,
      reason: row.reason,
      scored_at: row.scoredAt === null ? null : iso(row.scoredAt),
    },
  }));
}

/** The projection of a person as `projectPerson` gives it from what is stored (model §2.3). */
async function projected(personId: number) {
  const source = await readPersonProjectionSource(exec, personId);
  if (source === null) throw new Error(`no person ${personId}`);
  return projectPerson(source);
}

/** A payload scored on the two profiles, with the snapshot of their versions. */
function scored(levels: { p1?: 'high' | 'medium' | 'low' | 'unknown'; p2?: 'high' | 'medium' | 'low' | 'unknown' }) {
  const scores: StoredPayload['profile_scores'] = {};
  const versions: Record<string, number> = {};
  if (levels.p1 !== undefined) {
    scores[String(p1)] = { level: levels.p1, reason: 'Backend engineer.' };
    versions[String(p1)] = 1;
  }
  if (levels.p2 !== undefined) {
    scores[String(p2)] = { level: levels.p2 };
    versions[String(p2)] = 1;
  }
  return { payload: makePayload({ profile_scores: scores }), profileVersions: versions };
}

/** What enrichment writes before E6 to E8: lock saved, enrichment inserted (in the same transaction in production). */
async function saveAsCaller(
  personId: number,
  reviewState: 'ok' | 'to_review',
  values: { payload?: StoredPayload; crawlDossier?: StoredCrawlDossier; profileVersions?: Record<string, number> } = {},
) {
  const profileVersions = values.profileVersions ?? {};
  const lock = await makeLock(exec, { personId, configVersion: 1, profileVersions }, { now: NOW });
  await closeLock(exec, lock.lockId, 'saved');
  const { id } = await insertEnrichment(
    exec,
    {
      projectId,
      personId,
      lockId: lock.lockId,
      tokenId: lock.tokenId,
      configVersion: 1,
      profileVersions,
      modelDeclared: 'test-model',
      payload: values.payload ?? makePayload(),
      crawlDossier: values.crawlDossier ?? makeCrawlDossier(),
      agentReview: null,
      serverReview: reviewState === 'to_review' ? 'sampled' : null,
      reviewState,
    },
    NOW,
  );
  return { lock, enrichmentId: id };
}

async function setPeople(id: number, assignments: string, values: unknown[] = []): Promise<void> {
  await superuser.query(`UPDATE people SET ${assignments} WHERE id = $1`, [id, ...values]);
}

/** Applies an event outside `observe`, as a step of the arrangement of a test. */
async function apply(personId: number, event: PersonEventInput, now = NOW): Promise<void> {
  await exec.transaction((tx) => applyPersonEvent(tx, new RecordingJobSink(), { projectId, personId, event, now }));
}

async function toReviewOf(personId: number): Promise<number> {
  const { rows } = await superuser.query(
    "SELECT id FROM enrichments WHERE person_id = $1 AND review_state = 'to_review'",
    [personId],
  );
  return Number(rows[0].id);
}

/** A person `to_review` sent back to `pending` by E10: pending with a `to_review` enrichment. */
async function pendingWithToReview(): Promise<{ personId: number; toReview: number }> {
  const person = await makePersonInState(exec, 'to_review');
  const toReview = await toReviewOf(person.id);
  await setPeople(person.id, 'profile_updated_at = $2', [iso(new Date('2026-11-16T00:00:00.000Z'))]);
  await apply(person.id, { type: 'profile_changed', fields: ['company'] });
  return { personId: person.id, toReview };
}

/** The four columns of the state as the table gives them. */
async function stateOf(personId: number) {
  const { rows } = await superuser.query(
    'SELECT enrich_state, pending_reason, skip_reason, queue_at FROM people WHERE id = $1',
    [personId],
  );
  const [row] = rows;
  return { ...row, queue_at: iso(row.queue_at) };
}

describe('applyPersonEvent (model §4.3, v16): the effects of each row, and only them', () => {
  it('T14.2 E1 person_created: creates the person_facts row from the row inserted by the caller, nothing else', async () => {
    const first = new Date('2026-10-01T08:00:00.000Z');
    const { rows } = await superuser.query(
      `INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, country_code)
       VALUES ($1, 555, 'newcomer', true, $2, $2, 'FR') RETURNING id`,
      [projectId, iso(first)],
    );
    const id = Number(rows[0].id);
    // The caller (the sync) writes the starred_reads row before the call; applyPersonEvent leaves it.
    await superuser.query(`INSERT INTO starred_reads (person_id, project_id, state) VALUES ($1, $2, 'pending')`, [
      id,
      projectId,
    ]);
    expect(await observe(id, { type: 'person_created' })).toEqual({
      changes: [
        {
          table: 'person_facts',
          key: String(id),
          inserted: {
            person_id: id,
            project_id: projectId,
            in_audience: true,
            suspect_effective: false,
            gone: false,
            first_starred_at: iso(first),
            country_code: 'FR',
            employer_key: null,
            employer_name: null,
            facts: {},
            last_compare_starred_at: null,
            company_facts_pending: false,
            enrich_state: 'pending',
            config_version: null,
            enriched_at: null,
          },
        },
      ],
      jobs: [],
    });
  });

  it('T14.2 E5 refused_3: pending → error, enrichment_counted = true, event failed, person_facts; the lock is the caller’s', async () => {
    const person = await makePerson(exec);
    const lock = await makeLock(exec, { personId: person.id }, { now: NOW });
    for (let refusal = 1; refusal <= 3; refusal += 1) await addLockRefusal(exec, lock.lockId);
    await closeLock(exec, lock.lockId, 'failed');
    expect(await observe(person.id, { type: 'refused_3' })).toEqual({
      changes: [
        people(person.id, {
          enrich_state: ['pending', 'error'],
          pending_reason: ['new', null],
          enrichment_counted: [false, true],
        }),
        event(person.id, 'failed', {}),
        facts(person.id, { enrich_state: ['pending', 'error'] }),
      ],
      jobs: [],
    });
  });

  it('T14.2 E6 saved_ok: done, current, the old to_review hidden, event, person_facts and the three projections, recompute', async () => {
    const { personId, toReview } = await pendingWithToReview();
    const dossier = makeCrawlDossier({
      emails: [
        { email: 'Jane@Acme.example', source_url: 'https://acme.example/team' },
        { email: 'jane@acme.example', source_url: 'https://jane.example' },
        { email: 'press@acme.example', source_url: 'https://acme.example/contact' },
      ],
    });
    const { payload, profileVersions } = scored({ p1: 'high', p2: 'low' });
    const { enrichmentId } = await saveAsCaller(personId, 'ok', { payload, crawlDossier: dossier, profileVersions });
    const observed = await observe(personId, { type: 'saved_ok', enrichmentId });
    const projection = await projected(personId);

    expect(outside(observed, 'person_fact_values', 'person_profile_scores', 'person_emails')).toEqual([
      people(personId, {
        enrich_state: ['pending', 'done'],
        pending_reason: ['profile_changed', null],
        current_enrichment_id: [null, String(enrichmentId)],
      }),
      enrichment(toReview, { review_state: ['to_review', 'hidden'] }),
      event(personId, 'enriched', { enrichment_id: enrichmentId, review_state: 'ok' }),
      facts(personId, {
        employer_key: [null, 'acme.example'],
        employer_name: [null, 'Acme'],
        facts: [
          {},
          {
            company_size: '51-200',
            competitor_tool: 'unknown',
            decision_maker: false,
            employment: 'employee',
            expressed_need: 'unknown',
            industry: 'saas',
            roles: ['backend'],
            seniority: 'senior',
          },
        ],
        enrich_state: ['pending', 'done'],
        config_version: [null, 1],
        enriched_at: [null, iso(NOW)],
      }),
    ]);
    // person_fact_values: the rows of the projection; a company value carries the employer of the payload.
    expect(of(observed, 'person_fact_values')).toEqual(factRows(personId, projection.factValues));
    expect(projection.factValues.filter((row) => row.scope === 'company').map((row) => row.employerKey)).toEqual([
      'acme.example',
      'acme.example',
      'acme.example',
    ]);
    // person_profile_scores: the version of the snapshot of the enrichment.
    expect(of(observed, 'person_profile_scores')).toEqual(scoreRows(personId, projection.profileScores));
    expect(projection.profileScores.map((row) => [row.profileId, row.profileVersion, row.effectiveLevel])).toEqual([
      [p1, 1, 'high'],
      [p2, 1, 'low'],
    ]);
    // person_emails: the addresses of the dossier, lowercase, once each, with the page of their first mention.
    expect(of(observed, 'person_emails')).toEqual(
      ['jane@acme.example', 'press@acme.example'].map((email, k) => ({
        table: 'person_emails',
        key: `${personId}|${email}`,
        inserted: {
          person_id: personId,
          project_id: projectId,
          email_norm: email,
          from_github: false,
          crawl_source_url: k === 0 ? 'https://acme.example/team' : 'https://acme.example/contact',
          enrichment_id: String(enrichmentId),
          removed_by: null,
          removed_at: null,
          first_seen_at: iso(NOW),
        },
      })),
    );
    expect(observed.jobs).toEqual(['companies.recompute']);
  });

  it('T14.2 E7 saved_to_review: to_review, enrichment_counted = true, not current, event, person_facts state only; no projection, no company', async () => {
    const person = await makePerson(exec);
    const { payload, profileVersions } = scored({ p1: 'high' });
    const { enrichmentId } = await saveAsCaller(person.id, 'to_review', {
      payload,
      profileVersions,
      crawlDossier: makeCrawlDossier({
        emails: [{ email: 'a@acme.example', source_url: 'https://acme.example/team' }],
      }),
    });
    expect(await observe(person.id, { type: 'saved_to_review', enrichmentId })).toEqual({
      changes: [
        people(person.id, {
          enrich_state: ['pending', 'to_review'],
          pending_reason: ['new', null],
          enrichment_counted: [false, true],
        }),
        event(person.id, 'enriched', { enrichment_id: enrichmentId, review_state: 'to_review' }),
        facts(person.id, { enrich_state: ['pending', 'to_review'] }),
      ],
      jobs: [],
    });
  });

  it('T14.2 E8 saved_ok with the profile changed during the lock: stays pending, enrichment_counted = true, becomes current, projections, recompute', async () => {
    const person = await makePerson(exec);
    await setPeople(person.id, 'profile_updated_at = $2', [iso(NOW)]);
    const { enrichmentId } = await saveAsCaller(person.id, 'ok');
    const observed = await observe(person.id, { type: 'saved_ok', enrichmentId });
    expect(of(observed, 'people')).toEqual([
      people(person.id, {
        enrichment_counted: [false, true],
        current_enrichment_id: [null, String(enrichmentId)],
      }),
    ]);
    expect(of(observed, 'person_facts')).toEqual([
      expect.objectContaining({ changed: expect.objectContaining({ employer_key: [null, 'acme.example'] }) }),
    ]);
    expect(of(observed, 'person_fact_values')).toHaveLength(8);
    expect(observed.jobs).toEqual(['companies.recompute']);
  });

  it('T14.2 E8 saved_to_review with the profile changed: stays pending, enrichment_counted = true, not current, no projection, no job', async () => {
    const person = await makePerson(exec);
    await setPeople(person.id, 'profile_updated_at = $2', [iso(NOW)]);
    const { enrichmentId } = await saveAsCaller(person.id, 'to_review');
    expect(await observe(person.id, { type: 'saved_to_review', enrichmentId })).toEqual({
      changes: [
        people(person.id, { enrichment_counted: [false, true] }),
        event(person.id, 'enriched', { enrichment_id: enrichmentId, review_state: 'to_review' }),
      ],
      jobs: [],
    });
  });

  it('T14.2 E9 skipped: skipped with its reason, enrichment_counted = true, event, person_facts', async () => {
    const person = await makePerson(exec);
    const lock = await makeLock(exec, { personId: person.id }, { now: NOW });
    await closeLock(exec, lock.lockId, 'skipped');
    expect(await observe(person.id, { type: 'skipped', reason: 'not_a_person', lockId: lock.lockId })).toEqual({
      changes: [
        people(person.id, {
          enrich_state: ['pending', 'skipped'],
          pending_reason: ['new', null],
          skip_reason: [null, 'not_a_person'],
          enrichment_counted: [false, true],
        }),
        event(person.id, 'skipped', { skip_reason: 'not_a_person', lock_id: lock.lockId }),
        facts(person.id, { enrich_state: ['pending', 'skipped'] }),
      ],
      jobs: [],
    });
  });

  it('T14.2 E10 profile_changed from done: pending, event with the fields, person_facts, recompute (leaves done with a key)', async () => {
    const person = await makePersonInState(exec, 'done');
    const updated = new Date('2026-11-17T14:00:00.000Z');
    await setPeople(person.id, 'profile_updated_at = $2', [iso(updated)]);
    expect(await observe(person.id, { type: 'profile_changed', fields: ['company', 'email'] })).toEqual({
      changes: [
        people(person.id, {
          enrich_state: ['done', 'pending'],
          pending_reason: [null, 'profile_changed'],
          queue_at: [iso(person.queueAt), iso(updated)],
        }),
        event(person.id, 'profile_changed', { fields: ['company', 'email'] }),
        facts(person.id, { enrich_state: ['done', 'pending'] }),
      ],
      jobs: ['companies.recompute'],
    });
  });

  it('T14.2 E10 from skipped: pending, no recompute (never done)', async () => {
    const person = await makePersonInState(exec, 'skipped');
    await setPeople(person.id, 'profile_updated_at = $2', [iso(NOW)]);
    const observed = await observe(person.id, { type: 'profile_changed', fields: ['bio'] });
    expect(observed.jobs).toEqual([]);
    expect(await stateOf(person.id)).toMatchObject({ enrich_state: 'pending', pending_reason: 'profile_changed' });
  });

  it('T14.2 E11 requalified: an older configuration version is a target; pending (requalify, first star), recompute', async () => {
    const person = await makePerson(exec);
    await makeEnrichment(exec, { personId: person.id, configVersion: 1 });
    await makeConfigVersion(exec, { version: 2, config: sampleCustomersConfig() });
    const observed = await observe(person.id, {
      type: 'requalified',
      publishedVersion: 2,
      activeProfiles: [],
    });
    expect(observed).toEqual({
      changes: [
        people(person.id, { enrich_state: ['done', 'pending'], pending_reason: [null, 'requalify'] }),
        facts(person.id, { enrich_state: ['done', 'pending'] }),
      ],
      jobs: ['companies.recompute'],
    });
  });

  it('T14.2 E11 (v16, #107): no agent score for an active profile, or an outdated one, is a target; otherwise no write', async () => {
    const both = scored({ p1: 'high', p2: 'medium' });
    const active = [
      { id: p1, currentVersion: 1 },
      { id: p2, currentVersion: 1 },
    ];
    // Scored on both, version 1 of both: not a target, no write at all.
    const upToDate = await makePerson(exec);
    await makeEnrichment(exec, { personId: upToDate.id, configVersion: 1, ...both });
    expect(await observe(upToDate.id, { type: 'requalified', publishedVersion: 1, activeProfiles: active })).toEqual({
      changes: [],
      jobs: [],
    });
    // No score for p2: a target.
    const missing = await makePerson(exec);
    await makeEnrichment(exec, { personId: missing.id, configVersion: 1, ...scored({ p1: 'high' }) });
    await apply(missing.id, { type: 'requalified', publishedVersion: 1, activeProfiles: active });
    expect(await stateOf(missing.id)).toMatchObject({ enrich_state: 'pending', pending_reason: 'requalify' });
    // p2 moved to version 2: the score of version 1 is outdated; a target.
    const outdated = await makePerson(exec);
    await makeEnrichment(exec, { personId: outdated.id, configVersion: 1, ...both });
    await apply(outdated.id, {
      type: 'requalified',
      publishedVersion: 1,
      activeProfiles: [active[0] ?? { id: p1, currentVersion: 1 }, { id: p2, currentVersion: 2 }],
    });
    expect(await stateOf(outdated.id)).toMatchObject({ enrich_state: 'pending', pending_reason: 'requalify' });
  });

  it('T14.2 E12 review_validated: done, the enrichment validated (by, at) and current, projections, recompute', async () => {
    const person = await makePersonInState(exec, 'to_review');
    const toReview = await toReviewOf(person.id);
    const observed = await observe(person.id, { type: 'review_validated', enrichmentId: toReview, actor: owner });
    expect(outside(observed, 'person_facts', 'person_fact_values', 'person_profile_scores', 'person_emails')).toEqual([
      people(person.id, {
        enrich_state: ['to_review', 'done'],
        current_enrichment_id: [null, String(toReview)],
      }),
      enrichment(toReview, {
        review_state: ['to_review', 'validated'],
        reviewed_by: [null, owner],
        reviewed_at: [null, iso(NOW)],
      }),
      event(person.id, 'validated', { enrichment_id: toReview }, owner),
    ]);
    expect(of(observed, 'person_fact_values')).toEqual(factRows(person.id, (await projected(person.id)).factValues));
    expect(observed.jobs).toEqual(['companies.recompute']);
  });

  it('T14.2 E12 on an older to_review while a more recent current exists: validated, not current, no projection, recompute', async () => {
    const { personId, toReview } = await pendingWithToReview();
    // A more recent enrichment became current while the person stayed pending (E8), and the older to_review is
    // read again as to_review (a race of T15.8, arranged here outside the lifecycle).
    await setPeople(personId, 'profile_updated_at = $2', [iso(NOW)]);
    const { enrichmentId } = await saveAsCaller(personId, 'ok');
    await apply(personId, { type: 'saved_ok', enrichmentId });
    await superuser.query("UPDATE enrichments SET review_state = 'to_review' WHERE id = $1", [toReview]);
    const observed = await observe(personId, { type: 'review_validated', enrichmentId: toReview, actor: owner });
    expect(observed).toEqual({
      changes: [
        enrichment(toReview, {
          review_state: ['to_review', 'validated'],
          reviewed_by: [null, owner],
          reviewed_at: [null, iso(NOW)],
        }),
        event(personId, 'validated', { enrichment_id: toReview }, owner),
      ],
      jobs: ['companies.recompute'],
    });
  });

  it('T14.2 E13 review_hidden: with a current, to_review → done and recompute; without, skipped (review_hidden)', async () => {
    const lone = await makePersonInState(exec, 'to_review');
    const loneReview = await toReviewOf(lone.id);
    expect(await observe(lone.id, { type: 'review_hidden', enrichmentId: loneReview, actor: owner })).toEqual({
      changes: [
        people(lone.id, { enrich_state: ['to_review', 'skipped'], skip_reason: [null, 'review_hidden'] }),
        enrichment(loneReview, {
          review_state: ['to_review', 'hidden'],
          reviewed_by: [null, owner],
          reviewed_at: [null, iso(NOW)],
        }),
        event(lone.id, 'hidden', { enrichment_id: loneReview }, owner),
        facts(lone.id, { enrich_state: ['to_review', 'skipped'] }),
      ],
      jobs: [],
    });
    const person = await makePersonInState(exec, 'done');
    const { enrichmentId } = await saveAsCallerAfterRelaunch(person.id);
    const observed = await observe(person.id, { type: 'review_hidden', enrichmentId, actor: owner });
    expect(of(observed, 'people')).toEqual([people(person.id, { enrich_state: ['to_review', 'done'] })]);
    expect(of(observed, 'person_fact_values')).toEqual([]);
    expect(observed.jobs).toEqual(['companies.recompute']);
  });

  it('T14.2 E14 relaunched: pending (relaunch, now), the to_review hidden by the owner, event, recompute when leaving done', async () => {
    const person = await makePersonInState(exec, 'to_review');
    const toReview = await toReviewOf(person.id);
    expect(await observe(person.id, { type: 'relaunched', actor: owner })).toEqual({
      changes: [
        people(person.id, {
          enrich_state: ['to_review', 'pending'],
          pending_reason: [null, 'relaunch'],
          queue_at: [iso(person.queueAt), iso(NOW)],
        }),
        enrichment(toReview, {
          review_state: ['to_review', 'hidden'],
          reviewed_by: [null, owner],
          reviewed_at: [null, iso(NOW)],
        }),
        event(person.id, 'relaunched', {}, owner),
        facts(person.id, { enrich_state: ['to_review', 'pending'] }),
      ],
      jobs: [],
    });
    const done = await makePersonInState(exec, 'done');
    expect((await observe(done.id, { type: 'relaunched', actor: owner })).jobs).toEqual(['companies.recompute']);
  });

  it('T14.2 E15 a correction of a person fact: event, person_facts.facts and its value rows; no company change, no job', async () => {
    const person = await makePersonInState(exec, 'done');
    await superuser.query(
      `UPDATE people SET overrides = jsonb_build_object('facts.seniority', jsonb_build_object('value', 'lead', 'by', $2::int, 'at', $3::text)) WHERE id = $1`,
      [person.id, owner, iso(NOW)],
    );
    const observed = await observe(person.id, { type: 'override_set', actor: owner, field: 'facts.seniority' });
    expect(outside(observed, 'person_fact_values')).toEqual([
      event(person.id, 'overridden', { field: 'facts.seniority' }, owner),
      facts(person.id, {
        facts: [expect.objectContaining({ seniority: 'senior' }), expect.objectContaining({ seniority: 'lead' })],
      }),
    ]);
    expect(of(observed, 'person_fact_values')).toEqual([
      {
        table: 'person_fact_values',
        key: `${person.id}|seniority|lead`,
        inserted: expect.objectContaining({ value_display: 'Lead' }),
      },
      { table: 'person_fact_values', key: `${person.id}|seniority|senior`, deleted: true },
    ]);
    expect(observed.jobs).toEqual([]);
  });

  it('T14.2 E15 a correction of a company fact keeps the effective employer_key; recompute', async () => {
    const person = await makePersonInState(exec, 'done');
    await setOverride(exec, {
      personId: person.id,
      field: 'facts.industry',
      entry: { value: 'fintech', employer_key: 'acme.example', employer: { name: 'Acme', domain: 'acme.example' } },
      actor: owner,
    });
    const { rows } = await superuser.query(
      "SELECT value_norm, employer_key FROM person_fact_values WHERE person_id = $1 AND fact_key = 'industry'",
      [person.id],
    );
    expect(rows).toEqual([{ value_norm: 'fintech', employer_key: 'acme.example' }]);
    // The same correction set again changes nothing of the companies: no job.
    await superuser.query(
      `UPDATE people SET overrides = jsonb_set(overrides, '{facts.industry,at}', to_jsonb($2::text)) WHERE id = $1`,
      [person.id, iso(NOW)],
    );
    expect((await observe(person.id, { type: 'override_set', actor: owner, field: 'facts.industry' })).jobs).toEqual(
      [],
    );
  });

  it('T14.2 E15 a profile correction set before any score creates the row (no score, no enrichment); removed, the row goes', async () => {
    const person = await makePerson(exec);
    await setOverride(exec, {
      personId: person.id,
      field: `profiles.${p1}`,
      entry: { level: 'high', reason: null, profile_version: 1 },
      actor: owner,
    });
    const { rows } = await superuser.query('SELECT * FROM person_profile_scores WHERE person_id = $1', [person.id]);
    expect(rows).toEqual([
      expect.objectContaining({
        profile_id: p1,
        profile_version: 1,
        enrichment_id: null,
        level: null,
        effective_level: 'high',
        effective_source: 'override',
        scored_at: null,
      }),
    ]);
    const observed = await observe(person.id, { type: 'override_removed', actor: owner, field: `profiles.${p1}` });
    // Still in overrides (the caller did not remove it here): the row stays as it is.
    expect(of(observed, 'person_profile_scores')).toEqual([]);
    await setOverride(exec, { personId: person.id, field: `profiles.${p1}`, entry: null, actor: owner });
    const after = await superuser.query('SELECT * FROM person_profile_scores WHERE person_id = $1', [person.id]);
    expect(after.rows).toEqual([]);
  });

  it('T14.2 E15 a correction of a profile keeps its version; removed, the score of the agent comes back', async () => {
    const person = await makePerson(exec);
    await makeEnrichment(exec, { personId: person.id, ...scored({ p1: 'low' }) });
    await makeTargetProfileVersion(exec, p1, { name: 'Buyers v2' });
    await setOverride(exec, {
      personId: person.id,
      field: `profiles.${p1}`,
      entry: { level: 'high', reason: 'Met at a fair.', profile_version: 2 },
      actor: owner,
    });
    const read = async () =>
      (
        await superuser.query(
          'SELECT profile_version, level, effective_level, effective_source FROM person_profile_scores WHERE person_id = $1',
          [person.id],
        )
      ).rows;
    expect(await read()).toEqual([
      { profile_version: 2, level: 'low', effective_level: 'high', effective_source: 'override' },
    ]);
    await setOverride(exec, { personId: person.id, field: `profiles.${p1}`, entry: null, actor: owner });
    expect(await read()).toEqual([
      { profile_version: 1, level: 'low', effective_level: 'low', effective_source: 'agent' },
    ]);
  });

  it('T14.2 E15 a correction of the employer: the values of the earlier one wait (company_facts_pending), then confirm or clear', async () => {
    const person = await makePersonInState(exec, 'done');
    const jobs = new RecordingJobSink();
    await setOverride(
      exec,
      {
        personId: person.id,
        field: 'employer',
        entry: { value: { name: 'Globex', domain: 'globex.example' } },
        actor: owner,
      },
      { jobs },
    );
    expect(jobs.names()).toEqual(['companies.recompute']);
    const pending = async () =>
      (
        await superuser.query('SELECT employer_key, company_facts_pending FROM person_facts WHERE person_id = $1', [
          person.id,
        ])
      ).rows[0];
    expect(await pending()).toEqual({ employer_key: 'globex.example', company_facts_pending: true });
    await setOverride(exec, {
      personId: person.id,
      field: 'company_facts',
      entry: [
        {
          decision: 'confirm',
          from_employer_key: 'acme.example',
          from_employers: [{ name: 'Acme', domain: 'acme.example' }],
          to_employer_key: 'globex.example',
          to_employer: { name: 'Globex', domain: 'globex.example' },
          by: owner,
          at: iso(NOW),
        },
      ],
      actor: owner,
    });
    expect(await pending()).toEqual({ employer_key: 'globex.example', company_facts_pending: false });
    const { rows } = await superuser.query(
      "SELECT DISTINCT employer_key FROM person_fact_values WHERE person_id = $1 AND scope = 'company'",
      [person.id],
    );
    expect(rows).toEqual([{ employer_key: 'globex.example' }]);

    const cleared = await makePersonInState(exec, 'done');
    await setOverride(exec, {
      personId: cleared.id,
      field: 'employer',
      entry: { value: { name: 'Globex', domain: 'globex.example' } },
      actor: owner,
    });
    await setOverride(exec, {
      personId: cleared.id,
      field: 'company_facts',
      entry: [
        {
          decision: 'clear',
          from_employer_key: 'acme.example',
          from_employers: [{ name: 'Acme', domain: 'acme.example' }],
          to_employer_key: 'globex.example',
          to_employer: { name: 'Globex', domain: 'globex.example' },
          by: owner,
          at: iso(NOW),
        },
      ],
      actor: owner,
    });
    const clearedRows = await superuser.query(
      "SELECT fact_key, value_norm, employer_key FROM person_fact_values WHERE person_id = $1 AND scope = 'company' ORDER BY fact_key",
      [cleared.id],
    );
    expect(clearedRows.rows).toEqual(
      ['company_size', 'competitor_tool', 'industry'].map((key) => ({
        fact_key: key,
        value_norm: 'unknown',
        employer_key: 'globex.example',
      })),
    );
  });

  it('T14.2 E16 suspect_changed: from the sync, person_facts and recompute; from an owner, also its event', async () => {
    const person = await makePerson(exec);
    await setPeople(person.id, 'suspect_auto = true');
    expect(await observe(person.id, { type: 'suspect_changed', actor: null })).toEqual({
      changes: [facts(person.id, { suspect_effective: [false, true] })],
      jobs: ['companies.recompute'],
    });
    await setPeople(person.id, 'suspect_override = false');
    expect(await observe(person.id, { type: 'suspect_changed', actor: owner })).toEqual({
      changes: [
        event(person.id, 'suspect_marked', { suspect_override: false }, owner),
        facts(person.id, { suspect_effective: [true, false] }),
      ],
      jobs: ['companies.recompute'],
    });
  });

  it('T14.2 E17 audience_changed and E18 gone: person_facts and recompute; no event', async () => {
    const person = await makePerson(exec);
    await setPeople(person.id, 'in_audience = false');
    expect(await observe(person.id, { type: 'audience_changed' })).toEqual({
      changes: [facts(person.id, { in_audience: [true, false] })],
      jobs: ['companies.recompute'],
    });
    await setPeople(person.id, 'gone_at = $2', [iso(NOW)]);
    expect(await observe(person.id, { type: 'gone' })).toEqual({
      changes: [facts(person.id, { gone: [false, true] })],
      jobs: ['companies.recompute'],
    });
  });

  it('T14.2 E19 calibration_drawn: accepted, nothing written by applyPersonEvent (calibration is the caller’s)', async () => {
    const person = await makePerson(exec);
    await setPeople(person.id, 'calibration = true');
    expect(await observe(person.id, { type: 'calibration_drawn' })).toEqual({ changes: [], jobs: [] });
  });

  it('T14.2 E20 excluded: whatever the state, only companies.recompute, the person not read again', async () => {
    for (const state of ['pending', 'done', 'error'] as const) {
      const person = await makePersonInState(exec, state);
      await superuser.query('INSERT INTO excluded_people (project_id, github_id, excluded_at) VALUES ($1, $2, $3)', [
        projectId,
        person.githubId,
        iso(NOW),
      ]);
      await superuser.query('DELETE FROM people WHERE id = $1', [person.id]);
      expect(await observe(person.id, { type: 'excluded' })).toEqual({ changes: [], jobs: ['companies.recompute'] });
    }
  });

  it('T14.2 E22 enrichment_trimmed (v17, #120): resets state, enrichment_counted, current_enrichment_id, overrides, projections and crawl emails; sends recompute', async () => {
    const person = await makePerson(exec);
    await makePersonEmail(exec, { projectId, personId: person.id, emailNorm: 'gh@acme.example' });
    const dossier = makeCrawlDossier({
      emails: [
        { email: 'gh@acme.example', source_url: 'https://acme.example/team' },
        { email: 'crawl@acme.example', source_url: 'https://acme.example/contact' },
      ],
    });
    const { payload, profileVersions } = scored({ p1: 'high' });
    await makeEnrichment(exec, { personId: person.id, payload, profileVersions, crawlDossier: dossier });
    await setOverride(exec, {
      personId: person.id,
      field: 'facts.seniority',
      entry: { value: 'lead' },
      actor: owner,
    });
    const observed = await observe(person.id, { type: 'enrichment_trimmed', actor: owner });
    expect(observed.jobs).toEqual(['companies.recompute']);
    expect(of(observed, 'person_events')).toEqual([event(person.id, 'enrichment_trimmed', {}, owner)]);
    const { rows: pRows } = await superuser.query(
      'SELECT enrich_state, pending_reason, enrichment_counted, processed, current_enrichment_id, overrides FROM people WHERE id = $1',
      [person.id],
    );
    expect(pRows).toEqual([
      {
        enrich_state: 'pending',
        pending_reason: 'new',
        enrichment_counted: false,
        processed: false,
        current_enrichment_id: null,
        overrides: {},
      },
    ]);
    const { rows: fRows } = await superuser.query(
      'SELECT shown, employer_key, facts FROM person_facts WHERE person_id = $1',
      [person.id],
    );
    expect(fRows).toEqual([{ shown: false, employer_key: null, facts: {} }]);
    const { rows: eRows } = await superuser.query(
      'SELECT email_norm, from_github, crawl_source_url, enrichment_id FROM person_emails WHERE person_id = $1',
      [person.id],
    );
    expect(eRows).toEqual([
      { email_norm: 'gh@acme.example', from_github: true, crawl_source_url: null, enrichment_id: null },
    ]);
    // Unprocessed person: E22 is a no-op.
    expect(await observe(person.id, { type: 'enrichment_trimmed', actor: owner })).toEqual({ changes: [], jobs: [] });
  });

  it('T14.2 E21 email_removed (v16, #109): only its event, detail {} and the owner; never re-created by the next enrichment', async () => {
    const person = await makePerson(exec);
    const dossier = makeCrawlDossier({
      emails: [{ email: 'gone@acme.example', source_url: 'https://acme.example/team' }],
    });
    await makeEnrichment(exec, { personId: person.id, crawlDossier: dossier });
    await superuser.query(
      "UPDATE person_emails SET removed_by = $2, removed_at = $3 WHERE person_id = $1 AND email_norm = 'gone@acme.example'",
      [person.id, owner, iso(NOW)],
    );
    expect(await observe(person.id, { type: 'email_removed', actor: owner })).toEqual({
      changes: [event(person.id, 'email_removed', {}, owner)],
      jobs: [],
    });
    // A later enrichment that sees the address again leaves the removed row as it is.
    await apply(person.id, { type: 'relaunched', actor: owner });
    const before = await superuser.query('SELECT * FROM person_emails WHERE person_id = $1', [person.id]);
    await makeEnrichment(exec, { personId: person.id, crawlDossier: dossier });
    const after = await superuser.query('SELECT * FROM person_emails WHERE person_id = $1', [person.id]);
    expect(after.rows).toEqual(before.rows);
  });

  it('T14.2 person_emails: an address already known keeps its row and its provenance; a GitHub one gets the crawl as a second one', async () => {
    const person = await makePerson(exec);
    const github = await makePersonEmail(exec, { personId: person.id, emailNorm: 'me@acme.example' });
    const first = makeCrawlDossier({ emails: [{ email: 'me@acme.example', source_url: 'https://acme.example/team' }] });
    const enrichment1 = await makeEnrichment(exec, { personId: person.id, crawlDossier: first });
    const read = async () =>
      (
        await superuser.query(
          'SELECT email_norm, from_github, crawl_source_url, enrichment_id, first_seen_at FROM person_emails WHERE person_id = $1',
          [person.id],
        )
      ).rows;
    expect(await read()).toEqual([
      {
        email_norm: 'me@acme.example',
        from_github: true,
        crawl_source_url: 'https://acme.example/team',
        enrichment_id: String(enrichment1.id),
        first_seen_at: github.firstSeenAt,
      },
    ]);
    // A new enrichment that sees it on another page: the row keeps its first page and enrichment.
    await apply(person.id, { type: 'relaunched', actor: owner });
    const second = makeCrawlDossier({ emails: [{ email: 'ME@acme.example', source_url: 'https://me.example' }] });
    await makeEnrichment(exec, { personId: person.id, crawlDossier: second });
    expect(await read()).toEqual([expect.objectContaining({ crawl_source_url: 'https://acme.example/team' })]);
  });

  it('T14.2 applyPersonEvent never writes last_compare_starred_at (model §4.6, T01.3)', async () => {
    const person = await makePerson(exec);
    await superuser.query('UPDATE person_facts SET last_compare_starred_at = $2 WHERE person_id = $1', [
      person.id,
      iso(NOW),
    ]);
    await makeEnrichment(exec, { personId: person.id });
    await setPeople(person.id, 'in_audience = false');
    await apply(person.id, { type: 'audience_changed' });
    const { rows } = await superuser.query('SELECT last_compare_starred_at FROM person_facts WHERE person_id = $1', [
      person.id,
    ]);
    expect(rows[0].last_compare_starred_at).toEqual(NOW);
  });
});

/** A done person relaunched, then a to_review saved: `to_review` with a current enrichment (E13 to done). */
async function saveAsCallerAfterRelaunch(personId: number): Promise<{ enrichmentId: number }> {
  await apply(personId, { type: 'relaunched', actor: owner });
  const { enrichmentId } = await saveAsCaller(personId, 'to_review');
  await apply(personId, { type: 'saved_to_review', enrichmentId });
  return { enrichmentId };
}

describe('applyPersonEvent: the cases of #81 (T14.24)', () => {
  it('T14.24 E8 keeps new and relaunch with their queue_at; profile_changed and requalify become profile_changed at profile_updated_at', async () => {
    // After the lock (taken 5 minutes before NOW by the factory): the profile changed during the lock (E8).
    const changedAt = new Date('2026-11-17T14:58:00.000Z');
    const cases: Array<{ arrange: (id: number) => Promise<void>; expected: string }> = [
      { arrange: async () => undefined, expected: 'new' },
      {
        arrange: async (id) => {
          await failPerson(exec, id);
          await apply(id, { type: 'relaunched', actor: owner });
        },
        expected: 'relaunch',
      },
      {
        arrange: async (id) => {
          await setPeople(id, 'profile_updated_at = $2', [iso(new Date('2026-11-10T00:00:00.000Z'))]);
          await failPerson(exec, id);
          await apply(id, { type: 'profile_changed', fields: ['bio'] });
        },
        expected: 'profile_changed',
      },
    ];
    for (const { arrange, expected } of cases) {
      const person = await makePerson(exec);
      await arrange(person.id);
      const before = await stateOf(person.id);
      await setPeople(person.id, 'profile_updated_at = $2', [iso(changedAt)]);
      const { enrichmentId } = await saveAsCaller(person.id, 'ok');
      await apply(person.id, { type: 'saved_ok', enrichmentId });
      const after = await stateOf(person.id);
      expect(after.pending_reason).toBe(expected);
      expect(after.queue_at).toBe(expected === 'profile_changed' ? iso(changedAt) : before.queue_at);
    }
    // requalify (rank 3): becomes profile_changed.
    const person = await makePersonInState(exec, 'done');
    await makeConfigVersion(exec, { version: 3, config: sampleCustomersConfig() });
    await apply(person.id, { type: 'requalified', publishedVersion: 3, activeProfiles: [] });
    await setPeople(person.id, 'profile_updated_at = $2', [iso(changedAt)]);
    const { enrichmentId } = await saveAsCaller(person.id, 'ok');
    await apply(person.id, { type: 'saved_ok', enrichmentId });
    expect(await stateOf(person.id)).toMatchObject({ pending_reason: 'profile_changed', queue_at: iso(changedAt) });
  });

  it('T14.24 E10 on a person already profile_changed moves queue_at forward; detail.fields as passed by the sync', async () => {
    const person = await makePersonInState(exec, 'done');
    const first = new Date('2026-11-15T00:00:00.000Z');
    const second = new Date('2026-11-16T00:00:00.000Z');
    await setPeople(person.id, 'profile_updated_at = $2', [iso(first)]);
    await apply(person.id, { type: 'profile_changed', fields: ['company'] });
    await setPeople(person.id, 'profile_updated_at = $2', [iso(second)]);
    const observed = await observe(person.id, { type: 'profile_changed', fields: ['blog', 'location'] });
    expect(observed.changes).toEqual([
      people(person.id, { queue_at: [iso(first), iso(second)] }),
      event(person.id, 'profile_changed', { fields: ['blog', 'location'] }),
    ]);
  });

  it('T14.24 E12 or E13 on an enrichment no longer to_review → review_outdated whatever the state; another person’s → not_found', async () => {
    for (const state of ['done', 'to_review', 'skipped', 'error', 'pending'] as const) {
      const person = await makePersonInState(exec, state);
      const set = await makeEnrichmentSetAside(person.id);
      for (const type of ['review_validated', 'review_hidden'] as const) {
        expect(await refusal(person.id, { type, enrichmentId: set, actor: owner })).toEqual({
          code: 'review_outdated',
          changes: [],
        });
      }
    }
    const a = await makePersonInState(exec, 'to_review');
    const b = await makePersonInState(exec, 'to_review');
    const ofB = await toReviewOf(b.id);
    expect(await refusal(a.id, { type: 'review_validated', enrichmentId: ofB, actor: owner })).toEqual({
      code: 'not_found',
      changes: [],
    });
  });

  it('T14.24 reviewed_by and reviewed_at: set by E12, E13 and E14, never by E6 to E8 (the old to_review hidden without them)', async () => {
    const { personId, toReview } = await pendingWithToReview();
    const { enrichmentId } = await saveAsCaller(personId, 'ok');
    await apply(personId, { type: 'saved_ok', enrichmentId });
    const { rows } = await superuser.query(
      'SELECT review_state, reviewed_by, reviewed_at FROM enrichments WHERE id = $1',
      [toReview],
    );
    expect(rows[0]).toEqual({ review_state: 'hidden', reviewed_by: null, reviewed_at: null });
  });

  it('T14.24 E11 without a published version: nobody is a target, nothing written', async () => {
    const person = await makePersonInState(exec, 'done');
    expect(await observe(person.id, { type: 'requalified', publishedVersion: null, activeProfiles: [] })).toEqual({
      changes: [],
      jobs: [],
    });
  });

  it('T14.24 a second E1 → invalid_transition, nothing written', async () => {
    const person = await makePerson(exec);
    expect(await refusal(person.id, { type: 'person_created' })).toEqual({ code: 'invalid_transition', changes: [] });
  });

  it('T14.24 an event on an unknown person → not_found; an absent case → invalid_transition, nothing written', async () => {
    expect(await refusal(999_999, { type: 'gone' })).toEqual({ code: 'not_found', changes: [] });
    const person = await makePersonInState(exec, 'done');
    expect(await refusal(person.id, { type: 'refused_3' })).toEqual({ code: 'invalid_transition', changes: [] });
  });
});

describe('applyPersonCreatedEvents (model §4.3, fiche 23): E1 for a group of people at once', () => {
  /** People rows as the sync inserts them (with their starred_reads), not yet through E1. */
  async function inserted(count: number, base: number): Promise<number[]> {
    const ids: number[] = [];
    for (let n = 0; n < count; n += 1) {
      const first = new Date(Date.UTC(2026, 9, 1 + n, 8));
      const { rows } = await superuser.query(
        `INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at, country_code,
           followers, public_repos, gone_at)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $7, $8) RETURNING id`,
        [
          projectId,
          base + n,
          `group${base + n}`,
          n !== 1,
          iso(first),
          n === 2 ? null : 'DE',
          n === 0 ? 0 : 3,
          n === 3 ? iso(NOW) : null,
        ],
      );
      const id = Number(rows[0].id);
      await superuser.query(`INSERT INTO starred_reads (person_id, project_id, state) VALUES ($1, $2, 'pending')`, [
        id,
        projectId,
      ]);
      ids.push(id);
    }
    return ids;
  }

  /** The changes written by E1, with the person ids replaced by their rank. */
  function byRank(changes: Change[], ids: readonly number[]): unknown[] {
    const rank = (value: unknown) => ids.indexOf(Number(value));
    return [...changes]
      .sort((a, b) => rank(a.key) - rank(b.key))
      .map((change) =>
        'inserted' in change
          ? {
              ...change,
              key: rank(change.key),
              inserted: { ...change.inserted, person_id: rank(change.inserted.person_id) },
            }
          : { ...change, key: rank(change.key) },
      );
  }

  it('writes the same rows as applyPersonEvent person_created called person by person, given in any order, and no job', async () => {
    const one = await inserted(4, 700);
    const before = await snapshot(superuser);
    const jobs = new RecordingJobSink();
    await exec.transaction(async (tx) => {
      for (const personId of one) {
        await applyPersonEvent(tx, jobs, { projectId, personId, event: { type: 'person_created' }, now: NOW });
      }
    });
    const expected = byRank(diff(before, await snapshot(superuser)), one);
    expect(jobs.sent).toEqual([]);

    const group = await inserted(4, 800);
    const middle = await snapshot(superuser);
    await exec.transaction((tx) =>
      applyPersonCreatedEvents(tx, { projectId, personIds: [...group].reverse(), now: NOW }),
    );
    const actual = byRank(diff(middle, await snapshot(superuser)), group);
    expect(actual).toEqual(expected);
    expect(expected).toHaveLength(4);
  });

  it('refuses like applyPersonEvent before writing anything: a second E1 → invalid_transition, an unknown person or one of another project → not_found', async () => {
    const [fresh] = await inserted(1, 900);
    if (fresh === undefined) throw new Error('no person');
    const known = await makePerson(exec);
    const other = await makePerson(exec, { projectId: (await makeProject(exec)).id });
    const refused = async (personIds: number[]) => {
      const before = await snapshot(superuser);
      let code = 'accepted';
      try {
        await exec.transaction((tx) => applyPersonCreatedEvents(tx, { projectId, personIds, now: NOW }));
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        code = error.code;
      }
      return { code, changes: diff(before, await snapshot(superuser)) };
    };
    expect(await refused([fresh, known.id])).toEqual({ code: 'invalid_transition', changes: [] });
    expect(await refused([fresh, 999_999])).toEqual({ code: 'not_found', changes: [] });
    expect(await refused([fresh, other.id])).toEqual({ code: 'not_found', changes: [] });
    expect(await refused([])).toEqual({ code: 'accepted', changes: [] });
  });

  it('a person given twice is refused like applyPersonEvent person_created called twice: invalid_transition, nothing written', async () => {
    const [fresh] = await inserted(1, 950);
    if (fresh === undefined) throw new Error('no person');
    const codeOf = async (write: () => Promise<unknown>) => {
      try {
        await write();
      } catch (error) {
        if (error instanceof DomainError) return error.code;
        throw error;
      }
      return 'accepted';
    };
    const before = await snapshot(superuser);
    const oneByOne = await codeOf(() =>
      exec.transaction(async (tx) => {
        for (const personId of [fresh, fresh]) {
          await applyPersonEvent(tx, new RecordingJobSink(), {
            projectId,
            personId,
            event: { type: 'person_created' },
            now: NOW,
          });
        }
      }),
    );
    const atOnce = await codeOf(() =>
      exec.transaction((tx) => applyPersonCreatedEvents(tx, { projectId, personIds: [fresh, fresh], now: NOW })),
    );
    expect({ oneByOne, atOnce }).toEqual({ oneByOne: 'invalid_transition', atOnce: 'invalid_transition' });
    expect(diff(before, await snapshot(superuser))).toEqual([]);
  });

  it('a row inserted with enrichment_counted true: the same rows as applyPersonEvent person_created (E1 sets it back to false)', async () => {
    const counted = async (ids: readonly number[]) => {
      await superuser.query('UPDATE people SET enrichment_counted = true WHERE id = ANY($1::int[])', [ids]);
    };
    const one = await inserted(2, 960);
    await counted(one);
    const before = await snapshot(superuser);
    await exec.transaction(async (tx) => {
      for (const personId of one) {
        await applyPersonEvent(tx, new RecordingJobSink(), {
          projectId,
          personId,
          event: { type: 'person_created' },
          now: NOW,
        });
      }
    });
    const expected = byRank(diff(before, await snapshot(superuser)), one);

    const group = await inserted(2, 970);
    await counted(group);
    const middle = await snapshot(superuser);
    await exec.transaction((tx) => applyPersonCreatedEvents(tx, { projectId, personIds: group, now: NOW }));
    expect(byRank(diff(middle, await snapshot(superuser)), group)).toEqual(expected);
    expect(JSON.stringify(expected)).toContain('enrichment_counted');
  });
});

/** An enrichment of the person that is no longer to_review: one saved `to_review`, then hidden by the owner. */
async function makeEnrichmentSetAside(personId: number): Promise<number> {
  const { rows } = await superuser.query('SELECT enrich_state FROM people WHERE id = $1', [personId]);
  const state = rows[0].enrich_state;
  if (state === 'to_review') {
    const id = await toReviewOf(personId);
    await superuser.query(
      "UPDATE enrichments SET review_state = 'hidden', reviewed_by = $2, reviewed_at = $3 WHERE id = $1",
      [id, owner, iso(NOW)],
    );
    return id;
  }
  const { rows: existing } = await superuser.query('SELECT id FROM enrichments WHERE person_id = $1 LIMIT 1', [
    personId,
  ]);
  if (existing[0] !== undefined) return Number(existing[0].id);
  // pending with no enrichment: a to_review saved, then hidden outside the lifecycle (an arrangement).
  const { enrichmentId } = await saveAsCaller(personId, 'to_review');
  await superuser.query("UPDATE enrichments SET review_state = 'hidden' WHERE id = $1", [enrichmentId]);
  return enrichmentId;
}

describe('removePersonEmail (factory of E21) keeps the address out', () => {
  it('T14.2 E21 by its caller: the removed address stays, removed, with the event of the owner', async () => {
    const person = await makePerson(exec);
    await makePersonEmail(exec, { personId: person.id, emailNorm: 'out@acme.example' });
    await removePersonEmail(exec, { personId: person.id, emailNorm: 'out@acme.example', actor: owner });
    const { rows } = await superuser.query(
      "SELECT removed_by FROM person_emails WHERE person_id = $1 AND email_norm = 'out@acme.example'",
      [person.id],
    );
    expect(rows).toEqual([{ removed_by: owner }]);
    const events = await superuser.query('SELECT kind, actor, detail FROM person_events WHERE person_id = $1', [
      person.id,
    ]);
    expect(events.rows).toEqual([{ kind: 'email_removed', actor: owner, detail: {} }]);
  });
});
