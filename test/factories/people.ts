import { createHash } from 'node:crypto';
import { type Executor, schema } from '@gitaudience/db';
import { addLockRefusal, closeLock, insertEnrichment } from '@gitaudience/db/enrichment/write';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import type {
  AgentSkipReason,
  EnrichState,
  InitialReviewState,
  JobSink,
  StoredCrawlDossier,
  StoredPayload,
} from '@gitaudience/shared';
import { and, desc, eq } from 'drizzle-orm';
import { RecordingJobSink } from '../support/jobs.js';
import { makeApiToken, makeConfigVersion } from './access.js';
import { ensureDefaultProjectId } from './projects.js';

export const FACTORY_NOW = new Date('2026-11-17T12:00:00.000Z');
const FIRST_STAR_BASE = Date.parse('2026-06-01T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;

export interface FactoryOptions {
  now?: Date;
  jobs?: JobSink;
}

type PersonInsert = typeof schema.people.$inferInsert;
export type PersonRow = typeof schema.people.$inferSelect;
type LockInsert = typeof schema.locks.$inferInsert;
export type LockRow = typeof schema.locks.$inferSelect;
export type EnrichmentRow = typeof schema.enrichments.$inferSelect;

const stateColumns = [
  'enrichState',
  'pendingReason',
  'skipReason',
  'currentEnrichmentId',
  'enrichmentCounted',
] as const;

let personSequence = 0;
let lockSequence = 0;
let emailSequence = 0;

export function resetPeopleFactories(): void {
  personSequence = 0;
  lockSequence = 0;
  emailSequence = 0;
}

export function nextLockId(): string {
  lockSequence += 1;
  return `00000000-0000-4000-8000-${lockSequence.toString(16).padStart(12, '0')}`;
}

async function personById(db: Executor, id: number): Promise<PersonRow> {
  const [row] = await db.select().from(schema.people).where(eq(schema.people.id, id));
  if (row === undefined) throw new Error(`no person ${id}`);
  return row;
}

export async function makePerson(
  db: Executor,
  overrides: Partial<PersonInsert> = {},
  options: FactoryOptions = {},
): Promise<PersonRow> {
  for (const column of stateColumns) {
    if (column in overrides) throw new Error(`makePerson: ${column} is written by applyPersonEvent, not by a factory`);
  }
  const projectId = overrides.projectId ?? (await ensureDefaultProjectId(db));
  personSequence += 1;
  const firstStarredAt = overrides.firstStarredAt ?? new Date(FIRST_STAR_BASE + personSequence * HOUR);
  const values: PersonInsert = {
    projectId,
    githubId: 1000 + personSequence,
    login: `stargazer${personSequence}`,
    inAudience: true,
    ...overrides,
    firstStarredAt,
    queueAt: overrides.queueAt ?? firstStarredAt,
  };
  const jobs = options.jobs ?? new RecordingJobSink();
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(schema.people).values(values).returning({ id: schema.people.id });
    if (row === undefined) throw new Error('insert into people returned no row');
    await applyPersonEvent(tx, jobs, {
      projectId,
      personId: row.id,
      event: { type: 'person_created' },
      now: options.now ?? FACTORY_NOW,
    });
    return personById(tx, row.id);
  });
}

export function capabilityHash(lockId: string, role: 'crawl' | 'decide'): Buffer {
  return createHash('sha256').update(`${role}:${lockId}`).digest();
}

export async function makeLock(
  db: Executor,
  values: Pick<LockInsert, 'personId'> & Partial<LockInsert>,
  options: FactoryOptions = {},
): Promise<LockRow> {
  const now = options.now ?? FACTORY_NOW;
  const projectId = values.projectId ?? (await personById(db, values.personId)).projectId;
  const createdAt = values.createdAt ?? new Date(now.getTime() - 5 * MINUTE);
  const lockId = values.lockId ?? nextLockId();
  const lock: LockInsert = {
    projectId,
    status: 'active',
    refusals: 0,
    profileVersions: {},
    crawlCapabilityHash: capabilityHash(lockId, 'crawl'),
    decideCapabilityHash: capabilityHash(lockId, 'decide'),
    toolsSeen: 0,
    mcpServerNameRevision: 0,
    ...values,
    lockId,
    tokenId: values.tokenId ?? (await makeApiToken(db, { projectId })).id,
    createdAt,
    expiresAt: values.expiresAt ?? new Date(createdAt.getTime() + 30 * MINUTE),
  };
  const [row] = await db
    .insert(schema.locks)
    .values(lock)
    .onConflictDoUpdate({
      target: schema.locks.personId,
      set: {
        projectId: lock.projectId,
        lockId: lock.lockId,
        tokenId: lock.tokenId,
        createdAt: lock.createdAt,
        expiresAt: lock.expiresAt,
        refusals: lock.refusals ?? 0,
        status: lock.status,
        configVersion: lock.configVersion ?? null,
        profileVersions: lock.profileVersions,
        crawlCapabilityHash: lock.crawlCapabilityHash,
        decideCapabilityHash: lock.decideCapabilityHash,
        toolsSeen: lock.toolsSeen ?? 0,
        mcpServerNameRevision: lock.mcpServerNameRevision,
      },
    })
    .returning();
  if (row === undefined) throw new Error('insert into locks returned no row');
  return row;
}

type LockDossierInsert = typeof schema.lockDossiers.$inferInsert;
export type LockDossierRow = typeof schema.lockDossiers.$inferSelect;

export async function makeLockDossier(
  db: Executor,
  values: Pick<LockDossierInsert, 'personId'> & Partial<LockDossierInsert>,
  options: FactoryOptions = {},
): Promise<LockDossierRow> {
  const now = options.now ?? FACTORY_NOW;
  const lockId = values.lockId ?? (await makeLock(db, { personId: values.personId }, options)).lockId;
  const [row] = await db
    .insert(schema.lockDossiers)
    .values({ crawlDossier: {}, savedAt: new Date(now.getTime() - MINUTE), ...values, lockId })
    .returning();
  if (row === undefined) throw new Error('insert into lock_dossiers returned no row');
  return row;
}

type PersonEmailInsert = typeof schema.personEmails.$inferInsert;
export type PersonEmailRow = typeof schema.personEmails.$inferSelect;

export async function makePersonEmail(
  db: Executor,
  values: Pick<PersonEmailInsert, 'personId'> & Partial<PersonEmailInsert>,
  options: FactoryOptions = {},
): Promise<PersonEmailRow> {
  emailSequence += 1;
  const now = options.now ?? FACTORY_NOW;
  const projectId = values.projectId ?? (await personById(db, values.personId)).projectId;
  const [row] = await db
    .insert(schema.personEmails)
    .values({
      projectId,
      emailNorm: `stargazer${emailSequence}@example.com`,
      fromGithub: true,
      firstSeenAt: new Date(now.getTime() - HOUR),
      ...values,
    })
    .returning();
  if (row === undefined) throw new Error('insert into person_emails returned no row');
  return row;
}

export function makePayload(overrides: Partial<StoredPayload> = {}): StoredPayload {
  return {
    employer: { name: 'Acme', domain: 'acme.example', source: 's1' },
    facts: {
      roles: { values: [{ key: 'backend', source: 's1' }] },
      seniority: { value: 'senior', source: 's1' },
      employment: { value: 'employee', source: 's1' },
      decision_maker: { value: false, source: 's1' },
      expressed_need: { value: 'unknown' },
      company_size: { value: '51-200', source: 's1' },
      industry: { value: 'saas', source: 's1' },
      competitor_tool: { value: 'unknown' },
    },
    profile_scores: {},
    summary: 'Backend engineer at Acme.',
    flags: [],
    confidence: 'high',
    ...overrides,
  };
}

export function makeCrawlDossier(overrides: Partial<StoredCrawlDossier> = {}): StoredCrawlDossier {
  return {
    pages_attempted: ['https://acme.example/team'],
    pages_visited: ['https://acme.example/team'],
    sources: [{ source_id: 's1', url: 'https://acme.example/team', kind: 'page', notes: 'Works at Acme.' }],
    emails: [],
    emails_truncated: false,
    public_accounts: [],
    ...overrides,
  };
}

export interface MakeEnrichmentValues {
  personId: number;
  projectId?: number;
  reviewState?: InitialReviewState;
  payload?: StoredPayload;
  crawlDossier?: StoredCrawlDossier;
  configVersion?: number;
  profileVersions?: Record<string, number>;
  lockId?: string;
  modelDeclared?: string | null;
  agentReview?: string | null;
  serverReview?: string | null;
}

export async function makeEnrichment(
  db: Executor,
  values: MakeEnrichmentValues,
  options: FactoryOptions = {},
): Promise<EnrichmentRow> {
  const now = options.now ?? FACTORY_NOW;
  const jobs = options.jobs ?? new RecordingJobSink();
  const reviewState = values.reviewState ?? 'ok';
  const profileVersions = values.profileVersions ?? {};
  return db.transaction(async (tx) => {
    const locked = await lockPerson(tx, values.personId, values.projectId);
    const projectId = locked.projectId;
    const configVersion = values.configVersion ?? (await latestConfigVersion(tx, projectId));
    const lock =
      values.lockId === undefined
        ? await makeLock(tx, { projectId, personId: values.personId, configVersion, profileVersions }, { now })
        : await lockById(tx, values.lockId);
    if (!(await closeLock(tx, lock.lockId, 'saved')))
      throw new Error('makeEnrichment: no active lock with this lock_id');
    const { id } = await insertEnrichment(
      tx,
      {
        projectId,
        personId: values.personId,
        lockId: lock.lockId,
        tokenId: lock.tokenId,
        configVersion,
        profileVersions,
        modelDeclared: values.modelDeclared ?? 'test-model',
        payload: values.payload ?? makePayload(),
        crawlDossier: values.crawlDossier ?? makeCrawlDossier(),
        agentReview: values.agentReview ?? null,
        serverReview:
          values.serverReview === undefined ? (reviewState === 'to_review' ? 'sampled' : null) : values.serverReview,
        reviewState,
      },
      now,
    );
    const type = reviewState === 'ok' ? 'saved_ok' : 'saved_to_review';
    await applyPersonEvent(tx, jobs, { projectId, personId: values.personId, event: { type, enrichmentId: id }, now });
    const [row] = await tx.select().from(schema.enrichments).where(eq(schema.enrichments.id, id));
    if (row === undefined) throw new Error(`no enrichment ${id}`);
    return row;
  });
}

async function lockById(db: Executor, lockId: string): Promise<LockRow> {
  const [row] = await db.select().from(schema.locks).where(eq(schema.locks.lockId, lockId));
  if (row === undefined) throw new Error(`no lock ${lockId}`);
  return row;
}

async function latestConfigVersion(db: Executor, projectId: number): Promise<number> {
  const [latest] = await db
    .select({ version: schema.configVersions.version })
    .from(schema.configVersions)
    .where(eq(schema.configVersions.projectId, projectId))
    .orderBy(desc(schema.configVersions.version))
    .limit(1);
  return latest?.version ?? (await makeConfigVersion(db, { projectId })).version;
}

export async function skipPerson(
  db: Executor,
  personId: number,
  reason: AgentSkipReason = 'no_public_info',
  options: FactoryOptions = {},
): Promise<void> {
  const now = options.now ?? FACTORY_NOW;
  await db.transaction(async (tx) => {
    const person = await lockPerson(tx, personId);
    const lock = await makeLock(tx, { projectId: person.projectId, personId }, { now });
    await closeLock(tx, lock.lockId, 'skipped');
    await applyPersonEvent(tx, options.jobs ?? new RecordingJobSink(), {
      projectId: person.projectId,
      personId,
      event: { type: 'skipped', reason, lockId: lock.lockId },
      now,
    });
  });
}

export async function failPerson(db: Executor, personId: number, options: FactoryOptions = {}): Promise<void> {
  const now = options.now ?? FACTORY_NOW;
  await db.transaction(async (tx) => {
    const person = await lockPerson(tx, personId);
    const lock = await makeLock(tx, { projectId: person.projectId, personId }, { now });
    for (let refusal = 1; refusal <= 3; refusal += 1) await addLockRefusal(tx, lock.lockId);
    await closeLock(tx, lock.lockId, 'failed');
    await applyPersonEvent(tx, options.jobs ?? new RecordingJobSink(), {
      projectId: person.projectId,
      personId,
      event: { type: 'refused_3' },
      now,
    });
  });
}

export async function makePersonInState(
  db: Executor,
  state: EnrichState,
  overrides: Partial<PersonInsert> = {},
  options: FactoryOptions = {},
): Promise<PersonRow> {
  const person = await makePerson(db, overrides, options);
  if (state === 'done')
    await makeEnrichment(db, { projectId: person.projectId, personId: person.id, reviewState: 'ok' }, options);
  if (state === 'to_review')
    await makeEnrichment(
      db,
      {
        projectId: person.projectId,
        personId: person.id,
        reviewState: 'to_review',
        payload: makePayload({ confidence: 'low' }),
        agentReview: 'low_confidence',
        serverReview: null,
      },
      options,
    );
  if (state === 'skipped') await skipPerson(db, person.id, 'no_public_info', options);
  if (state === 'error') await failPerson(db, person.id, options);
  return personById(db, person.id);
}

export async function setOverride(
  db: Executor,
  values: { personId: number; field: string; entry: Record<string, unknown> | unknown[] | null; actor: number },
  options: FactoryOptions = {},
): Promise<void> {
  const now = options.now ?? FACTORY_NOW;
  await db.transaction(async (tx) => {
    const person = await lockPerson(tx, values.personId);
    const current: Record<string, unknown> =
      person.overrides !== null && typeof person.overrides === 'object' && !Array.isArray(person.overrides)
        ? { ...person.overrides }
        : {};
    if (values.entry === null) delete current[values.field];
    else if (Array.isArray(values.entry)) current[values.field] = values.entry;
    else current[values.field] = { ...values.entry, by: values.actor, at: now.toISOString() };
    await tx.update(schema.people).set({ overrides: current }).where(eq(schema.people.id, values.personId));
    await applyPersonEvent(tx, options.jobs ?? new RecordingJobSink(), {
      projectId: person.projectId,
      personId: values.personId,
      event: {
        type: values.entry === null ? 'override_removed' : 'override_set',
        actor: values.actor,
        field: values.field,
      },
      now,
    });
  });
}

export async function excludePerson(db: Executor, personId: number, options: FactoryOptions = {}): Promise<void> {
  const now = options.now ?? FACTORY_NOW;
  await db.transaction(async (tx) => {
    const person = await lockPerson(tx, personId);
    const [facts] = await tx
      .select({ shown: schema.personFacts.shown })
      .from(schema.personFacts)
      .where(eq(schema.personFacts.personId, personId));
    const counted = person.processed || facts?.shown === true;
    await tx.insert(schema.excludedPeople).values({
      projectId: person.projectId,
      githubId: person.githubId,
      excludedAt: now,
      counted,
      windowStarredAt: counted ? person.firstStarredAt : null,
    });
    await tx.delete(schema.people).where(eq(schema.people.id, personId));
    await applyPersonEvent(tx, options.jobs ?? new RecordingJobSink(), {
      projectId: person.projectId,
      personId,
      event: { type: 'excluded' },
      now,
    });
  });
}

export async function removePersonEmail(
  db: Executor,
  values: { personId: number; emailNorm: string; actor: number },
  options: FactoryOptions = {},
): Promise<void> {
  const now = options.now ?? FACTORY_NOW;
  await db.transaction(async (tx) => {
    const person = await lockPerson(tx, values.personId);
    const removed = await tx
      .update(schema.personEmails)
      .set({ removedBy: values.actor, removedAt: now })
      .where(
        and(eq(schema.personEmails.personId, values.personId), eq(schema.personEmails.emailNorm, values.emailNorm)),
      )
      .returning({ personId: schema.personEmails.personId });
    if (removed.length === 0) throw new Error(`removePersonEmail: no address ${values.emailNorm}`);
    await applyPersonEvent(tx, options.jobs ?? new RecordingJobSink(), {
      projectId: person.projectId,
      personId: values.personId,
      event: { type: 'email_removed', actor: values.actor },
      now,
    });
  });
}
