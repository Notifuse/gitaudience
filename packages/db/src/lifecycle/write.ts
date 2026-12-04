import {
  type AgentSkipReason,
  COMPANY_FACTS_OVERRIDE,
  type CompanyFactsEntry,
  DomainError,
  dossierEmails,
  EMPLOYER_KEY_VERSION,
  type EmployerRef,
  type EnrichEvent,
  employerKey,
  enrichStates,
  FACT_OVERRIDE_PREFIX,
  type FactOverride,
  type FactValueRow,
  type JobSink,
  nextEnrichmentCounted,
  nextEnrichState,
  type Overrides,
  overridesSchema,
  type PersonEventDetail,
  type PersonEventKind,
  type PersonProjection,
  type PersonState,
  pendingReasons,
  personEventDetailSchemas,
  projectPerson,
  requalifyTarget,
  skipReasons,
  storedCrawlDossierSchema,
  storedPayloadSchema,
  type TrackedProfileField,
  type Transition,
  type TransitionRow,
} from '@gitaudience/shared';
import { and, asc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { compareStars } from '../people/audience.js';
import {
  enrichments,
  instanceSettings,
  locks,
  people,
  personEvents,
  personFacts,
  personFactValues,
  personProfileScores,
  projects,
} from '../schema/index.js';
import {
  readProjectionEnrichment,
  readProjectionEnrichments,
  readPublishedFacts,
  readStoredFactValues,
} from './read.js';

/**
 * The only writer of a person's state (model §1.9, §4.3, v17 E1 to E22):
 * `enrich_state`, `pending_reason`, `queue_at` (after insertion),
 * `skip_reason`, `current_enrichment_id`, `enrichment_counted`, and
 * `people.overrides = '{}'` in E22; `review_state`, `reviewed_by` and
 * `reviewed_at` of an existing enrichment; `person_events`; `person_facts`;
 * the current projections `person_fact_values`, `person_profile_scores` and
 * `person_emails`; and the derived `companies.recompute { project_id }`.
 */

/** The events callers pass to `applyPersonEvent` (model §4.3; E2 to E4 do not call it). */
export type PersonEventInput =
  /** E1, by the sync, after inserting the row (with `queue_at`) and its `starred_reads`. */
  | { type: 'person_created' }
  /** E5, by enrichment, after `refusals` + 1 and the lock `failed`. */
  | { type: 'refused_3' }
  /** E6, E7 or E8, by enrichment, after the lock `saved` and the insertion of this enrichment. */
  | { type: 'saved_ok' | 'saved_to_review'; enrichmentId: number }
  /** E9, by enrichment, after the lock `skipped`; `lockId` is written in the detail of the event. */
  | { type: 'skipped'; reason: AgentSkipReason; lockId: string }
  /** E10, by the sync, after writing the profile and `profile_updated_at`. */
  | { type: 'profile_changed'; fields: TrackedProfileField[] }
  /**
   * E11, by the handler of `people.bulk`, with the published version
   * (`projects.config_version`, null before the first publication) and the
   * active target profiles with their `current_version`, read once per slice.
   */
  | {
      type: 'requalified';
      publishedVersion: number | null;
      activeProfiles: readonly { id: number; currentVersion: number }[];
    }
  /** E12 and E13, by an owner, on the person's `to_review` enrichment. */
  | { type: 'review_validated' | 'review_hidden'; enrichmentId: number; actor: number }
  /** E14, by an owner. */
  | { type: 'relaunched'; actor: number }
  /** E15, by an owner, after writing `people.overrides`. */
  | { type: 'override_set' | 'override_removed'; actor: number; field: string }
  /** E16, after `suspect_auto` (sync, no actor) or `suspect_override` (owner). */
  | { type: 'suspect_changed'; actor: number | null }
  /** E21 (#109), by an owner, after `person_emails.removed_by` and `removed_at` (people). */
  | { type: 'email_removed'; actor: number }
  /** E22 (#120), by `enrichment.trim_excess`, after resetting `calibration = false` and deleting locks/dossiers. */
  | { type: 'enrichment_trimmed'; actor: number }
  /** E17 to E19 after the caller's column; E20 after the deletion of the row. */
  | { type: 'audience_changed' | 'gone' | 'calibration_drawn' | 'excluded' };

export interface ApplyPersonEventInput {
  projectId: number;
  personId: number;
  event: PersonEventInput;
  now: Date;
}

const personStateSchema = z.object({
  enrichState: z.enum(enrichStates),
  pendingReason: z.enum(pendingReasons).nullable(),
  skipReason: z.enum(skipReasons).nullable(),
  queueAt: z.date(),
});

type PersonRow = typeof people.$inferSelect;
type EnrichmentRow = typeof enrichments.$inferSelect;

/**
 * Rows of the table that deposit `companies.recompute { project_id }`
 * unconditionally (E8 and E15 depend on the effect; any other row deposits it
 * when the state enters `done` or leaves it for a person with an employer_key).
 */
const recomputeRows: readonly TransitionRow[] = ['E6', 'E12', 'E16', 'E17', 'E18', 'E22'];

/**
 * The person's row lock (`SELECT … FOR UPDATE`), taken first by every write
 * on a person (model §2.3, D6). When `projectId` is given, verifies the person
 * belongs to that project (`not_found` otherwise).
 */
export async function lockPerson(tx: Executor, personId: number, projectId?: number): Promise<PersonRow> {
  const condition =
    projectId === undefined ? eq(people.id, personId) : and(eq(people.id, personId), eq(people.projectId, projectId));
  const [person] = await tx.select().from(people).where(condition).for('update');
  if (person === undefined) throw new DomainError('not_found');
  return person;
}

/** Applies an event of the table of transitions to a person; refuses an absent case with `invalid_transition`. */
export async function applyPersonEvent(tx: Executor, jobs: JobSink, input: ApplyPersonEventInput): Promise<Transition> {
  const { projectId, personId, event, now } = input;
  if (event.type === 'excluded') {
    // E20: the row is already gone; nothing is read, only the recompute is sent for the project.
    await jobs.send('companies.recompute', { project_id: projectId });
    return nextEnrichState(null, { type: 'excluded' });
  }

  const person = await lockPerson(tx, personId, projectId);
  const before = personStateSchema.parse(person);

  // E12, E13 (#81): the enrichment must be the person's (not_found) and still to review (review_outdated).
  let reviewed: EnrichmentRow | undefined;
  if (event.type === 'review_validated' || event.type === 'review_hidden') {
    reviewed = await enrichmentOf(tx, personId, event.enrichmentId);
    if (reviewed.reviewState !== 'to_review') throw new DomainError('review_outdated');
  }

  let start: PersonState | null = before;
  let saved: EnrichmentRow | undefined;
  let enrichEvent: EnrichEvent;
  switch (event.type) {
    case 'person_created': {
      const [existing] = await tx
        .select({ personId: personFacts.personId })
        .from(personFacts)
        .where(eq(personFacts.personId, personId));
      if (existing === undefined) {
        if (!isInsertedRow(person, before)) throw new DomainError('invalid_transition');
        start = null;
      }
      enrichEvent = { type: 'person_created', firstStarredAt: person.firstStarredAt };
      break;
    }
    case 'saved_ok':
    case 'saved_to_review': {
      saved = await enrichmentOf(tx, personId, event.enrichmentId);
      const expected = event.type === 'saved_ok' ? 'ok' : 'to_review';
      if (saved.reviewState !== expected) {
        throw new Error(`applyPersonEvent: ${event.type} needs an enrichment inserted as ${expected}`);
      }
      const [lock] = await tx
        .select({ createdAt: locks.createdAt })
        .from(locks)
        .where(and(eq(locks.personId, personId), eq(locks.lockId, saved.lockId), eq(locks.status, 'saved')));
      if (lock === undefined) {
        throw new Error('applyPersonEvent: the enrichment is not the one just saved (no saved lock with its lock_id)');
      }
      enrichEvent = { type: event.type, profileUpdatedAt: person.profileUpdatedAt, lockCreatedAt: lock.createdAt };
      break;
    }
    case 'profile_changed':
      if (person.profileUpdatedAt === null) {
        throw new Error('applyPersonEvent: profile_changed needs profile_updated_at, written by the sync');
      }
      enrichEvent = { type: 'profile_changed', profileUpdatedAt: person.profileUpdatedAt };
      break;
    case 'requalified':
      enrichEvent = {
        type: 'requalified',
        currentIsTarget: await isRequalifyTarget(tx, person, event.publishedVersion, event.activeProfiles),
        firstStarredAt: person.firstStarredAt,
      };
      break;
    case 'review_hidden':
      enrichEvent = { type: 'review_hidden', hasCurrentEnrichment: person.currentEnrichmentId !== null };
      break;
    case 'relaunched':
      enrichEvent = { type: 'relaunched', at: now };
      break;
    case 'skipped':
      enrichEvent = { type: 'skipped', reason: event.reason };
      break;
    case 'enrichment_trimmed': {
      const [factsRow] = await tx
        .select({ shown: personFacts.shown })
        .from(personFacts)
        .where(eq(personFacts.personId, personId));
      enrichEvent = {
        type: 'enrichment_trimmed',
        processed: person.processed || (factsRow?.shown ?? false),
        firstStarredAt: person.firstStarredAt,
      };
      break;
    }
    case 'review_validated':
    case 'refused_3':
    case 'override_set':
    case 'override_removed':
    case 'suspect_changed':
    case 'email_removed':
    case 'audience_changed':
    case 'gone':
    case 'calibration_drawn':
      enrichEvent = { type: event.type };
      break;
  }

  const transition = nextEnrichState(start, enrichEvent);
  if (transition.outcome === 'invalid_transition') throw new DomainError('invalid_transition');
  if (transition.outcome !== 'accepted' || !transition.writes) return transition;
  const { row, state } = transition;

  // E21 (#109): only its person_events row (detail {}, never the address); neither person_facts,
  // nor the projections, nor the companies (model §4.3).
  if (row === 'E21') {
    const recorded = personEventOf(event, saved, reviewed, person);
    if (recorded !== undefined) await tx.insert(personEvents).values({ personId, at: now, ...recorded });
    return transition;
  }

  // people: the state columns and durable `enrichment_counted` (model §4.3, #118, #120).
  const personSet: Partial<typeof people.$inferInsert> = {};
  if (!sameState(before, state)) {
    personSet.enrichState = state.enrichState;
    personSet.pendingReason = state.pendingReason;
    personSet.skipReason = state.skipReason;
    personSet.queueAt = state.queueAt;
  }
  const nextCounted = nextEnrichmentCounted(person.enrichmentCounted, enrichEvent);
  if (nextCounted !== person.enrichmentCounted) {
    personSet.enrichmentCounted = nextCounted;
  }

  // E6, E8 if ok: the inserted enrichment becomes current.
  let becameCurrent: EnrichmentRow | undefined;
  if (saved !== undefined && saved.reviewState === 'ok') becameCurrent = saved;
  // E12: becomes current unless a more recent current exists.
  if (reviewed !== undefined && event.type === 'review_validated') {
    const currentId = person.currentEnrichmentId;
    if (currentId === null || currentId < reviewed.id) becameCurrent = reviewed;
  }
  if (becameCurrent !== undefined) personSet.currentEnrichmentId = becameCurrent.id;
  if (row === 'E22') {
    personSet.currentEnrichmentId = null;
    personSet.enrichmentCounted = false;
    personSet.overrides = {};
  }
  if (Object.keys(personSet).length > 0) {
    await tx.update(people).set(personSet).where(eq(people.id, personId));
  }

  // enrichments: review_state of existing rows.
  if (saved !== undefined) {
    await tx
      .update(enrichments)
      .set({ reviewState: 'hidden' })
      .where(
        and(eq(enrichments.personId, personId), eq(enrichments.reviewState, 'to_review'), ne(enrichments.id, saved.id)),
      );
  }
  if (reviewed !== undefined && event.type === 'review_validated') {
    await setReviewState(tx, reviewed.id, 'validated', event.actor, now);
  }
  if (reviewed !== undefined && event.type === 'review_hidden') {
    await setReviewState(tx, reviewed.id, 'hidden', event.actor, now);
  }
  if (event.type === 'relaunched') {
    await tx
      .update(enrichments)
      .set({ reviewState: 'hidden', reviewedBy: event.actor, reviewedAt: now })
      .where(and(eq(enrichments.personId, personId), eq(enrichments.reviewState, 'to_review')));
  }

  // person_events.
  const recorded = personEventOf(event, saved, reviewed, person);
  if (recorded !== undefined) {
    await tx.insert(personEvents).values({ personId, at: now, ...recorded });
  }

  // person_facts: the columns of the person and its state, on every event (model §2.3).
  const own = {
    inAudience: person.inAudience,
    suspectEffective: person.suspectEffective,
    gone: person.goneAt !== null,
    firstStarredAt: person.firstStarredAt,
    countryCode: person.countryCode,
    enrichState: state.enrichState,
  };
  let previousEmployerKey: string | null;
  let companyChanged = false;
  if (row === 'E1') {
    await tx.insert(personFacts).values({ personId, projectId, ...own });
    previousEmployerKey = null;
  } else if (row === 'E22') {
    // E22 (#120): reset projections, crawl-only non-removed emails, and person_facts (`shown` → false).
    await tx.delete(personFactValues).where(eq(personFactValues.personId, personId));
    await tx.delete(personProfileScores).where(eq(personProfileScores.personId, personId));
    await tx.execute(sql`
      DELETE FROM person_emails
      WHERE person_id = ${personId} AND NOT from_github AND removed_at IS NULL
    `);
    await tx.execute(sql`
      UPDATE person_emails
      SET crawl_source_url = NULL, enrichment_id = NULL
      WHERE person_id = ${personId}
    `);
    previousEmployerKey = await writeFacts(tx, personId, {
      ...own,
      employerKey: null,
      employerName: null,
      facts: {},
      companyFactsPending: false,
      configVersion: null,
      enrichedAt: null,
    });
  } else if (becameCurrent !== undefined || row === 'E15') {
    const previous = row === 'E15' ? await companyState(tx, personId) : null;
    const currentId = becameCurrent?.id ?? person.currentEnrichmentId;
    const current = currentId === null ? null : await readProjectionEnrichment(tx, currentId);
    const projection = projectPerson({
      current,
      publishedFacts: await readPublishedFacts(tx, projectId),
      overrides: overridesSchema.parse(person.overrides),
    });
    previousEmployerKey = await writeFacts(tx, personId, {
      ...own,
      employerKey: projection.employer?.key ?? null,
      employerName: projection.employer?.name ?? null,
      facts: projection.facts,
      companyFactsPending: projection.companyFactsPending,
      configVersion: becameCurrent?.configVersion ?? (current === null ? null : await configVersionOf(tx, current.id)),
      enrichedAt: current?.createdAt ?? null,
    });
    await writeProjections(tx, projectId, personId, projection);
    if (becameCurrent !== undefined) await writeCrawlEmails(tx, projectId, personId, becameCurrent, now);
    if (previous !== null) companyChanged = !sameJson(previous, await companyState(tx, personId));
  } else {
    previousEmployerKey = await writeFacts(tx, personId, own);
  }

  // Derived job, in the caller's transaction.
  const votesChanged =
    (start?.enrichState === 'done') !== (state.enrichState === 'done') && previousEmployerKey !== null;
  const recompute =
    recomputeRows.includes(row) ||
    (row === 'E8' && becameCurrent !== undefined) ||
    (row === 'E15' && companyChanged) ||
    votesChanged;
  if (recompute) await jobs.send('companies.recompute', { project_id: projectId });

  return transition;
}

/**
 * E1 for a group of people of one project just inserted by the sync (model
 * §4.3, fiche 23: the generator writes its passes by lots): the same rows as
 * `applyPersonEvent(person_created)` called for each person in the order of
 * the ids, in three statements (the rows locked `FOR UPDATE`, ids ascending;
 * the existing `person_facts` read; the `person_facts` rows inserted). E1
 * writes neither the state of `people`, nor `person_events`, nor a job (it
 * only sets `enrichment_counted` back to false, as applyPersonEvent does); a
 * person given twice or that already has its `person_facts` row (a second E1)
 * is refused with `invalid_transition`, an unknown one or one of another
 * project with `not_found`, before anything is written.
 */
export async function applyPersonCreatedEvents(
  tx: Executor,
  input: { projectId: number; personIds: readonly number[]; now: Date },
): Promise<void> {
  const ids = [...input.personIds].sort((a, b) => a - b);
  if (ids.length === 0) return;
  // A person given twice: its second E1 is refused, as applyPersonEvent called twice refuses it.
  if (ids.some((id, index) => index > 0 && id === ids[index - 1])) throw new DomainError('invalid_transition');
  const rows = await tx
    .select()
    .from(people)
    .where(and(inArray(people.id, ids), eq(people.projectId, input.projectId)))
    .orderBy(asc(people.id))
    .for('update');
  if (rows.length !== ids.length) throw new DomainError('not_found');
  const existing = await tx
    .select({ personId: personFacts.personId })
    .from(personFacts)
    .where(inArray(personFacts.personId, ids));
  if (existing.length > 0) throw new DomainError('invalid_transition');
  const inserted = rows.map((person) => {
    const before = personStateSchema.parse(person);
    if (!isInsertedRow(person, before)) throw new DomainError('invalid_transition');
    const event: EnrichEvent = { type: 'person_created', firstStarredAt: person.firstStarredAt };
    const transition = nextEnrichState(null, event);
    if (transition.outcome !== 'accepted' || transition.row !== 'E1' || !transition.writes) {
      throw new DomainError('invalid_transition');
    }
    const { state } = transition;
    // E1 keeps the state of the inserted row (model §1.9): nothing to write on its state, no job.
    if (!sameState(before, state)) {
      throw new Error(`applyPersonCreatedEvents: person ${person.id} is not the row inserted by the sync`);
    }
    return {
      counted: nextEnrichmentCounted(person.enrichmentCounted, event) !== person.enrichmentCounted,
      personId: person.id,
      projectId: input.projectId,
      inAudience: person.inAudience,
      suspectEffective: person.suspectEffective,
      gone: person.goneAt !== null,
      firstStarredAt: person.firstStarredAt,
      countryCode: person.countryCode,
      enrichState: state.enrichState,
    };
  });
  // `enrichment_counted` as applyPersonEvent writes it: E1 sets it back to false (model §4.3), rows locked above.
  const recount = inserted.filter((row) => row.counted).map((row) => row.personId);
  if (recount.length > 0) {
    await tx.update(people).set({ enrichmentCounted: false }).where(inArray(people.id, recount));
  }
  await tx.insert(personFacts).values(inserted.map(({ counted: _counted, ...row }) => row));
}

/** The row as the sync inserts it (model §1.9): defaults `pending` and `new`, `queue_at` = `first_starred_at`, no enrichment. */
function isInsertedRow(person: PersonRow, state: PersonState): boolean {
  return (
    state.enrichState === 'pending' &&
    state.pendingReason === 'new' &&
    state.queueAt.getTime() === person.firstStarredAt.getTime() &&
    person.currentEnrichmentId === null
  );
}

function sameState(a: PersonState, b: PersonState): boolean {
  return (
    a.enrichState === b.enrichState &&
    a.pendingReason === b.pendingReason &&
    a.skipReason === b.skipReason &&
    a.queueAt.getTime() === b.queueAt.getTime()
  );
}

async function enrichmentOf(tx: Executor, personId: number, enrichmentId: number): Promise<EnrichmentRow> {
  const [row] = await tx
    .select()
    .from(enrichments)
    .where(and(eq(enrichments.id, enrichmentId), eq(enrichments.personId, personId)));
  if (row === undefined) throw new DomainError('not_found');
  return row;
}

async function configVersionOf(tx: Executor, enrichmentId: number): Promise<number | null> {
  const [row] = await tx
    .select({ version: enrichments.configVersion })
    .from(enrichments)
    .where(eq(enrichments.id, enrichmentId));
  return row?.version ?? null;
}

async function isRequalifyTarget(
  tx: Executor,
  person: PersonRow,
  publishedVersion: number | null,
  activeProfiles: readonly { id: number; currentVersion: number }[],
): Promise<boolean> {
  if (person.currentEnrichmentId === null || publishedVersion === null) return false;
  const [current] = await tx
    .select({
      configVersion: enrichments.configVersion,
      profileVersions: enrichments.profileVersions,
      payload: enrichments.payload,
    })
    .from(enrichments)
    .where(eq(enrichments.id, person.currentEnrichmentId));
  if (current === undefined) return false;
  const payload = storedPayloadSchema.parse(current.payload);
  return requalifyTarget(
    {
      configVersion: current.configVersion,
      profileVersions: z.record(z.string(), z.number().int()).parse(current.profileVersions),
      scoredProfileIds: Object.keys(payload.profile_scores),
    },
    publishedVersion,
    activeProfiles,
  );
}

async function setReviewState(
  tx: Executor,
  enrichmentId: number,
  reviewState: 'validated' | 'hidden',
  actor: number,
  now: Date,
): Promise<void> {
  await tx
    .update(enrichments)
    .set({ reviewState, reviewedBy: actor, reviewedAt: now })
    .where(and(eq(enrichments.id, enrichmentId), eq(enrichments.reviewState, 'to_review')));
}

interface RecordedEvent {
  kind: PersonEventKind;
  actor: number | null;
  detail: unknown;
}

function detail<K extends PersonEventKind>(kind: K, value: PersonEventDetail<K>, actor: number | null): RecordedEvent {
  return { kind, actor, detail: personEventDetailSchemas[kind].parse(value) };
}

function personEventOf(
  event: PersonEventInput,
  saved: EnrichmentRow | undefined,
  reviewed: EnrichmentRow | undefined,
  person: PersonRow,
): RecordedEvent | undefined {
  switch (event.type) {
    case 'refused_3':
      return detail('failed', {}, null);
    case 'saved_ok':
    case 'saved_to_review':
      if (saved === undefined) return undefined;
      return detail(
        'enriched',
        { enrichment_id: saved.id, review_state: event.type === 'saved_ok' ? 'ok' : 'to_review' },
        null,
      );
    case 'skipped':
      return detail('skipped', { skip_reason: event.reason, lock_id: event.lockId }, null);
    case 'profile_changed':
      return detail('profile_changed', { fields: event.fields }, null);
    case 'review_validated':
      return reviewed === undefined ? undefined : detail('validated', { enrichment_id: reviewed.id }, event.actor);
    case 'review_hidden':
      return reviewed === undefined ? undefined : detail('hidden', { enrichment_id: reviewed.id }, event.actor);
    case 'relaunched':
      return detail('relaunched', {}, event.actor);
    case 'override_set':
      return detail('overridden', { field: event.field }, event.actor);
    case 'override_removed':
      return detail('override_removed', { field: event.field }, event.actor);
    case 'suspect_changed':
      return event.actor === null
        ? undefined
        : detail('suspect_marked', { suspect_override: person.suspectOverride }, event.actor);
    case 'email_removed':
      return detail('email_removed', {}, event.actor);
    case 'enrichment_trimmed':
      return detail('enrichment_trimmed', {}, event.actor);
    case 'person_created':
    case 'requalified':
    case 'audience_changed':
    case 'gone':
    case 'calibration_drawn':
    case 'excluded':
      return undefined;
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item) && !(item instanceof Date)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

async function companyState(tx: Executor, personId: number) {
  const [facts] = await tx
    .select({ employerKey: personFacts.employerKey, employerName: personFacts.employerName })
    .from(personFacts)
    .where(eq(personFacts.personId, personId));
  const values = await tx
    .select({
      factKey: personFactValues.factKey,
      valueNorm: personFactValues.valueNorm,
      valueDisplay: personFactValues.valueDisplay,
      position: personFactValues.position,
      employerKey: personFactValues.employerKey,
    })
    .from(personFactValues)
    .where(and(eq(personFactValues.personId, personId), eq(personFactValues.scope, 'company')))
    .orderBy(asc(personFactValues.factKey), asc(personFactValues.valueNorm));
  const scores = await tx
    .select({
      profileId: personProfileScores.profileId,
      profileVersion: personProfileScores.profileVersion,
      effectiveLevel: personProfileScores.effectiveLevel,
    })
    .from(personProfileScores)
    .where(eq(personProfileScores.personId, personId))
    .orderBy(asc(personProfileScores.profileId));
  return { employer: facts ?? null, values, scores };
}

async function writeFacts(
  tx: Executor,
  personId: number,
  values: Partial<typeof personFacts.$inferInsert>,
): Promise<string | null> {
  const [previous] = await tx
    .update(personFacts)
    .set(values)
    .where(eq(personFacts.personId, personId))
    .returning({ employerKey: sql<string | null>`old.employer_key` });
  if (previous === undefined) throw new Error(`applyPersonEvent: person ${personId} has no person_facts row`);
  return previous.employerKey;
}

async function writeProjections(
  tx: Executor,
  projectId: number,
  personId: number,
  projection: PersonProjection,
): Promise<void> {
  await tx.delete(personFactValues).where(eq(personFactValues.personId, personId));
  if (projection.factValues.length > 0) {
    await tx.insert(personFactValues).values(projection.factValues.map((row) => ({ personId, projectId, ...row })));
  }
  await tx.delete(personProfileScores).where(eq(personProfileScores.personId, personId));
  if (projection.profileScores.length > 0) {
    await tx
      .insert(personProfileScores)
      .values(projection.profileScores.map((row) => ({ personId, projectId, ...row })));
  }
}

async function writeCrawlEmails(
  tx: Executor,
  projectId: number,
  personId: number,
  enrichment: EnrichmentRow,
  now: Date,
): Promise<void> {
  const emails = dossierEmails(storedCrawlDossierSchema.parse(enrichment.crawlDossier)).sort((a, b) =>
    a.emailNorm < b.emailNorm ? -1 : a.emailNorm > b.emailNorm ? 1 : 0,
  );
  if (emails.length === 0) return;
  await tx.execute(sql`
    INSERT INTO person_emails (person_id, project_id, email_norm, from_github, crawl_source_url, enrichment_id, first_seen_at)
    SELECT ${personId}, ${projectId}, e.email_norm, false, e.source_url, ${enrichment.id}, ${now.toISOString()}::timestamptz
    FROM unnest(${sql.param(emails.map((email) => email.emailNorm))}::text[],
      ${sql.param(emails.map((email) => email.sourceUrl))}::text[]) AS e(email_norm, source_url)
    ORDER BY e.email_norm
    ON CONFLICT (person_id, email_norm) DO UPDATE
      SET crawl_source_url = excluded.crawl_source_url, enrichment_id = excluded.enrichment_id
      WHERE person_emails.crawl_source_url IS NULL AND person_emails.removed_at IS NULL
  `);
}

// ---------------------------------------------------------------------------
// Writes of the sync through lifecycle, outside the events (model §1.9, §2.6, §3, §4.6).

export interface GithubEmailChange {
  personId: number;
  before: string | null;
  after: string | null;
}

export async function writeGithubEmails(
  tx: Executor,
  projectId: number,
  changes: readonly GithubEmailChange[],
  now: Date,
): Promise<void> {
  const byPerson = new Map<number, GithubEmailChange>();
  for (const change of changes) {
    if (change.before === change.after) continue;
    byPerson.set(change.personId, change);
  }
  const sorted = [...byPerson.values()].sort((a, b) => a.personId - b.personId);
  const left = sorted.flatMap((change) => (change.before === null ? [] : [[change.personId, change.before] as const]));
  if (left.length > 0) {
    const ids = sql.param(left.map(([id]) => id));
    const emails = sql.param(left.map(([, email]) => email));
    await tx.execute(sql`
      DELETE FROM person_emails e USING unnest(${ids}::int[], ${emails}::text[]) AS v(person_id, email_norm)
      WHERE e.person_id = v.person_id AND e.email_norm = v.email_norm
        AND e.crawl_source_url IS NULL AND e.removed_at IS NULL
    `);
    await tx.execute(sql`
      UPDATE person_emails e SET from_github = false
      FROM unnest(${ids}::int[], ${emails}::text[]) AS v(person_id, email_norm)
      WHERE e.person_id = v.person_id AND e.email_norm = v.email_norm AND e.from_github
    `);
  }
  const arrived = sorted.flatMap((change) => (change.after === null ? [] : [[change.personId, change.after] as const]));
  if (arrived.length > 0) {
    await tx.execute(sql`
      INSERT INTO person_emails (person_id, project_id, email_norm, from_github, first_seen_at)
      SELECT v.person_id, ${projectId}, v.email_norm, true, ${now.toISOString()}::timestamptz
      FROM unnest(${sql.param(arrived.map(([id]) => id))}::int[], ${sql.param(arrived.map(([, email]) => email))}::text[])
        AS v(person_id, email_norm)
      ORDER BY v.person_id, v.email_norm
      ON CONFLICT (person_id, email_norm) DO UPDATE SET from_github = true WHERE NOT person_emails.from_github
    `);
  }
}

export async function writeLastCompareStarredAt(
  tx: Executor,
  projectId: number,
  personIds: readonly number[],
): Promise<number> {
  if (personIds.length === 0) return 0;
  const sorted = [...new Set(personIds)].sort((a, b) => a - b);
  const updated = await tx.execute(sql`
    UPDATE person_facts f SET last_compare_starred_at = v.at
    FROM (
      SELECT p.id, CASE WHEN r.state = 'complete' THEN (
          SELECT max(c.starred_at) FROM (${compareStars(projectId)}) AS c WHERE c.person_id = p.id) END AS at
      FROM people p LEFT JOIN starred_reads r ON r.person_id = p.id
      WHERE p.project_id = ${projectId} AND p.id = ANY(${sql.param(sorted)}::int[])
    ) AS v
    WHERE f.person_id = v.id AND f.last_compare_starred_at IS DISTINCT FROM v.at
  `);
  return updated.rowCount ?? 0;
}

export const COMPARE_STAR_SLICE = 1000;

export async function recomputeCompareStarSlice(
  tx: Executor,
  input: { projectId: number; afterId: number; slice?: number },
): Promise<{ lastId: number | null; changed: number }> {
  const slice = input.slice ?? COMPARE_STAR_SLICE;
  const ids = (
    await tx.execute<{ id: number }>(sql`
      SELECT id FROM people WHERE project_id = ${input.projectId} AND id > ${input.afterId}
      ORDER BY id LIMIT ${slice} FOR UPDATE
    `)
  ).rows.map((row) => row.id);
  const changed = await writeLastCompareStarredAt(tx, input.projectId, ids);
  return { lastId: ids.length < slice ? null : (ids.at(-1) ?? null), changed };
}

// ---------------------------------------------------------------------------
// recomputeEmployerKeys (model §4.6, #81): iterates project by project.

export interface RecomputeEmployerKeysOptions {
  now: Date;
  version?: number;
  keyOf?: (employer: EmployerRef | null) => string | null;
  sliceSize?: number;
}

export interface RecomputeEmployerKeysResult {
  people: number;
  changed: number;
  slices: number;
}

export const EMPLOYER_KEY_SLICE = 1000;

function overridesWithKeys(overrides: Overrides, keyOf: (employer: EmployerRef | null) => string | null): Overrides {
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(overrides)) {
    if (key.startsWith(FACT_OVERRIDE_PREFIX) && entry !== undefined) {
      // Overrides are read through overridesSchema: an entry under a fact key is a FactOverride.
      const fact = entry as FactOverride;
      if (fact.employer !== undefined) {
        const { employer_key: _old, ...rest } = fact;
        const employerKeyNow = keyOf(fact.employer);
        next[key] = employerKeyNow === null ? rest : { ...rest, employer_key: employerKeyNow };
        continue;
      }
    }
    if (key === COMPANY_FACTS_OVERRIDE && Array.isArray(entry)) {
      // Overrides are read through overridesSchema: the array under COMPANY_FACTS_OVERRIDE holds CompanyFactsEntry.
      next[key] = (entry as CompanyFactsEntry[]).map((decision) => ({
        ...decision,
        from_employer_key: keyOf(decision.from_employers[0] ?? null) ?? decision.from_employer_key,
        to_employer_key: decision.to_employer === null ? null : keyOf(decision.to_employer),
      }));
      continue;
    }
    next[key] = entry;
  }
  return overridesSchema.parse(next);
}

function comparableValues(
  rows: readonly (Omit<FactValueRow, 'factType' | 'scope'> & { factType: string; scope: string })[],
): string {
  const order = (row: { factKey: string; valueNorm: string }) => `${row.factKey}\u0000${row.valueNorm}`;
  return JSON.stringify(
    [...rows]
      .sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))
      .map((row) => [
        row.factKey,
        row.factType,
        row.scope,
        row.valueNorm,
        row.valueDisplay,
        row.position,
        row.employerKey,
      ]),
  );
}

/**
 * Recomputes the employer keys of every person across all projects (model
 * §4.6, #81), iterating project by project in slices of 1,000 people sorted by
 * id, sending `companies.recompute { project_id }` for each project with at
 * least one person, and writing `instance_settings.employer_key_version` at
 * the end.
 */
export async function recomputeEmployerKeys(
  db: Executor,
  jobsFor: (tx: Executor) => JobSink,
  options: RecomputeEmployerKeysOptions,
): Promise<RecomputeEmployerKeysResult> {
  const version = options.version ?? EMPLOYER_KEY_VERSION;
  const keyOf = options.keyOf ?? employerKey;
  const sliceSize = options.sliceSize ?? EMPLOYER_KEY_SLICE;
  const result: RecomputeEmployerKeysResult = { people: 0, changed: 0, slices: 0 };

  const projectRows = await db.select({ id: projects.id }).from(projects).orderBy(asc(projects.id));
  const touchedProjects = new Set<number>();

  for (const { id: projectId } of projectRows) {
    let after = 0;
    for (;;) {
      const doneProject = await db.transaction(async (tx) => {
        const rows = await tx
          .select({
            id: people.id,
            overrides: people.overrides,
            currentEnrichmentId: people.currentEnrichmentId,
            key: personFacts.employerKey,
            name: personFacts.employerName,
            facts: personFacts.facts,
            pending: personFacts.companyFactsPending,
          })
          .from(people)
          .innerJoin(personFacts, eq(personFacts.personId, people.id))
          .where(and(eq(people.projectId, projectId), gt(people.id, after)))
          .orderBy(asc(people.id))
          .limit(sliceSize)
          .for('update', { of: people });
        const currents = await readProjectionEnrichments(
          tx,
          rows.flatMap((row) => (row.currentEnrichmentId === null ? [] : [row.currentEnrichmentId])),
        );
        const publishedFacts = await readPublishedFacts(tx, projectId);
        const storedValues = await readStoredFactValues(
          tx,
          rows.map((row) => row.id),
        );
        const overrideIds: number[] = [];
        const overrideValues: string[] = [];
        const factIds: number[] = [];
        const factKeys: (string | null)[] = [];
        const factNames: (string | null)[] = [];
        const factFacts: string[] = [];
        const factPending: boolean[] = [];
        const rebuilt: { personId: number; rows: FactValueRow[] }[] = [];
        for (const row of rows) {
          const before = overridesSchema.parse(row.overrides);
          const overrides = overridesWithKeys(before, keyOf);
          const current = row.currentEnrichmentId === null ? null : (currents.get(row.currentEnrichmentId) ?? null);
          const projection = projectPerson({ current, publishedFacts, overrides, keyOf });
          const key = projection.employer?.key ?? null;
          const name = projection.employer?.name ?? null;
          let changed = false;
          if (canonicalJson(overrides) !== canonicalJson(before)) {
            overrideIds.push(row.id);
            overrideValues.push(JSON.stringify(overrides));
            changed = true;
          }
          if (
            key !== row.key ||
            name !== row.name ||
            projection.companyFactsPending !== row.pending ||
            canonicalJson(projection.facts) !== canonicalJson(row.facts)
          ) {
            factIds.push(row.id);
            factKeys.push(key);
            factNames.push(name);
            factFacts.push(JSON.stringify(projection.facts));
            factPending.push(projection.companyFactsPending);
            changed = true;
          }
          if (comparableValues(projection.factValues) !== comparableValues(storedValues.get(row.id) ?? [])) {
            rebuilt.push({ personId: row.id, rows: projection.factValues });
            changed = true;
          }
          if (changed) result.changed += 1;
        }
        if (overrideIds.length > 0) {
          await tx.execute(sql`UPDATE people AS p SET overrides = v.overrides
            FROM unnest(${sql.param(overrideIds)}::int[], ${sql.param(overrideValues)}::jsonb[]) AS v(id, overrides)
            WHERE p.id = v.id`);
        }
        if (factIds.length > 0) {
          await tx.execute(sql`UPDATE person_facts AS f
            SET employer_key = v.key, employer_name = v.name, facts = v.facts, company_facts_pending = v.pending
            FROM unnest(${sql.param(factIds)}::int[], ${sql.param(factKeys)}::text[], ${sql.param(factNames)}::text[],
              ${sql.param(factFacts)}::jsonb[], ${sql.param(factPending)}::boolean[]) AS v(person_id, key, name, facts, pending)
            WHERE f.person_id = v.person_id`);
        }
        if (rebuilt.length > 0) {
          await tx.delete(personFactValues).where(
            inArray(
              personFactValues.personId,
              rebuilt.map((person) => person.personId),
            ),
          );
          const values = rebuilt.flatMap((person) =>
            person.rows.map((value) => ({ personId: person.personId, ...value })),
          );
          if (values.length > 0) {
            await tx.execute(sql`INSERT INTO person_fact_values
                (person_id, project_id, fact_key, fact_type, scope, value_norm, value_display, position, employer_key)
              SELECT v.person_id, ${projectId}, v.fact_key, v.fact_type, v.scope, v.value_norm, v.value_display,
                     v.position, v.employer_key
              FROM unnest(
                ${sql.param(values.map((value) => value.personId))}::int[],
                ${sql.param(values.map((value) => value.factKey))}::text[],
                ${sql.param(values.map((value) => value.factType))}::text[],
                ${sql.param(values.map((value) => value.scope))}::text[],
                ${sql.param(values.map((value) => value.valueNorm))}::text[],
                ${sql.param(values.map((value) => value.valueDisplay))}::text[],
                ${sql.param(values.map((value) => value.position))}::smallint[],
                ${sql.param(values.map((value) => value.employerKey))}::text[])
                AS v(person_id, fact_key, fact_type, scope, value_norm, value_display, position, employer_key)
              ORDER BY 1, 3, 6`);
          }
        }
        if (rows.length > 0) touchedProjects.add(projectId);
        result.people += rows.length;
        result.slices += 1;
        const lastRow = rows.at(-1);
        if (lastRow !== undefined) after = lastRow.id;
        return rows.length < sliceSize;
      });
      if (doneProject) break;
    }
  }

  await db.transaction(async (tx) => {
    await tx
      .insert(instanceSettings)
      .values({ id: true, employerKeyVersion: version, createdAt: options.now })
      .onConflictDoUpdate({ target: instanceSettings.id, set: { employerKeyVersion: version } });
    for (const projectId of [...touchedProjects].sort((a, b) => a - b)) {
      await jobsFor(tx).send('companies.recompute', { project_id: projectId });
    }
  });
  if (result.slices === 0) result.slices = 1;
  return result;
}
