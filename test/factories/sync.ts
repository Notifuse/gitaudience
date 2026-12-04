import { type Executor, schema } from '@gitaudience/db';
import { eq } from 'drizzle-orm';
import { defineFactory } from './factory.js';
import { ensureDefaultProjectId } from './projects.js';

const at = new Date('2026-11-17T09:00:00.000Z');

type StarInsert = typeof schema.stars.$inferInsert;
type StarRow = typeof schema.stars.$inferSelect;
type SyncRunInsert = typeof schema.syncRuns.$inferInsert;
type SyncRunRow = typeof schema.syncRuns.$inferSelect;
type StarredReadInsert = typeof schema.starredReads.$inferInsert;
type StarredReadRow = typeof schema.starredReads.$inferSelect;
type AudienceStarInsert = typeof schema.audienceStars.$inferInsert;
type AudienceStarRow = typeof schema.audienceStars.$inferSelect;

async function projectIdOfPerson(db: Executor, personId: number): Promise<number> {
  const [row] = await db
    .select({ projectId: schema.people.projectId })
    .from(schema.people)
    .where(eq(schema.people.id, personId));
  if (row === undefined) throw new Error(`no person ${personId}`);
  return row.projectId;
}

const starFactory = defineFactory(schema.stars, (n) => ({
  projectId: 0,
  personId: 0,
  starredAt: new Date(at.getTime() - n * 3_600_000),
  removedAt: null,
}));

/** `stars` (v17, model §2.2): active star of a person on its project's repository. */
export async function makeStar(
  db: Executor,
  overrides: Pick<StarInsert, 'personId'> & Partial<StarInsert>,
): Promise<StarRow> {
  const projectId = overrides.projectId ?? (await projectIdOfPerson(db, overrides.personId));
  return starFactory.make(db, { ...overrides, projectId });
}

const syncRunFactory = defineFactory(schema.syncRuns, () => ({
  projectId: 0,
  kind: 'own_repo',
  startedAt: at,
  finishedAt: at,
  status: 'complete',
}));

/** `sync_runs` (v17, model §2.2): closed `complete` `own_repo` pass of a project. */
export async function makeSyncRun(db: Executor, overrides: Partial<SyncRunInsert> = {}): Promise<SyncRunRow> {
  const projectId = overrides.projectId ?? (await ensureDefaultProjectId(db));
  return syncRunFactory.make(db, { ...overrides, projectId });
}

const starredReadFactory = defineFactory(schema.starredReads, () => ({
  projectId: 0,
  personId: 0,
  state: 'pending',
}));

/** `starred_reads` (v17, model §2.2): starred list state of a person in its project. */
export async function makeStarredRead(
  db: Executor,
  overrides: Pick<StarredReadInsert, 'personId'> & Partial<StarredReadInsert>,
): Promise<StarredReadRow> {
  const projectId = overrides.projectId ?? (await projectIdOfPerson(db, overrides.personId));
  return starredReadFactory.make(db, { ...overrides, projectId });
}

const audienceStarFactory = defineFactory(schema.audienceStars, (n) => ({
  projectId: 0,
  personId: 0,
  repoId: 0,
  starredAt: new Date(at.getTime() - n * 3_600_000),
}));

/** `audience_stars` (v17, model §2.2): star read in a starred list (`repoId` = `github_repos.id`). */
export async function makeAudienceStar(
  db: Executor,
  overrides: Pick<AudienceStarInsert, 'personId' | 'repoId'> & Partial<AudienceStarInsert>,
): Promise<AudienceStarRow> {
  const projectId = overrides.projectId ?? (await projectIdOfPerson(db, overrides.personId));
  return audienceStarFactory.make(db, { ...overrides, projectId });
}

export const syncRunLotFactory = defineFactory(schema.syncRunLots, (n) => ({
  runId: 0,
  lot: n - 1,
  firstPersonId: 0,
  lastPersonId: 0,
  finishedAt: null,
  failed: false,
}));
export const makeSyncRunLot = syncRunLotFactory.make;
