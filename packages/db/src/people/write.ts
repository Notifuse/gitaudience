import {
  DomainError,
  labelTextSchema,
  type Overrides,
  overridesSchema,
  type PeopleFilter,
  peopleFilterSchema,
} from '@gitaudience/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { Executor } from '../client.js';
import { lockPerson } from '../lifecycle/write.js';
import {
  excludedPeople,
  labels,
  people,
  personFacts,
  personLabels,
  personNotes,
  savedFilters,
} from '../schema/index.js';
import { excludeLockKey } from '../sync/read.js';

/**
 * Writes of PeopleModule (model §2.6, fiches 19 and 20, v17): `person_labels`
 * and `labels`, `saved_filters`, `person_notes`, and the columns the caller of
 * an event writes before `applyPersonEvent`, in the same transaction:
 * `people.overrides` (E15), `people.suspect_override` (E16),
 * `person_emails.removed_by` and `removed_at` (E21), `excluded_people` (with
 * `counted` and `window_starred_at`) and deletion of `people` (E20).
 */

export async function addPersonLabels(
  tx: Executor,
  projectId: number,
  personIds: readonly number[],
  label: string,
  labelId: string,
): Promise<number> {
  const text = labelTextSchema.parse(label);
  const sorted = [...new Set(personIds)].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  await tx.execute(
    sql`INSERT INTO ${labels} (id, project_id, label) VALUES (${labelId}, ${projectId}, ${text}) ON CONFLICT (project_id, label) DO NOTHING`,
  );
  const { rows } = await tx.execute<{ n: number }>(sql`
    WITH targets AS (
      SELECT p.id FROM ${people} AS p
      WHERE p.project_id = ${projectId} AND p.id = ANY(${sql.param(sorted)}::int[]) ORDER BY p.id
    ),
    inserted AS (
      INSERT INTO ${personLabels} (person_id, project_id, label)
      SELECT t.id, ${projectId}, ${text} FROM targets AS t ORDER BY t.id
      ON CONFLICT (person_id, label) DO NOTHING
    )
    SELECT count(*)::int AS n FROM targets`);
  return rows[0]?.n ?? 0;
}

export async function setSuspectOverride(
  tx: Executor,
  projectId: number,
  personId: number,
  value: boolean | null,
): Promise<boolean> {
  const rows = await tx
    .update(people)
    .set({ suspectOverride: value })
    .where(and(eq(people.projectId, projectId), eq(people.id, personId)))
    .returning({ id: people.id });
  return rows.length > 0;
}

export async function createSavedFilter(
  tx: Executor,
  projectId: number,
  input: { name: string; filter: PeopleFilter; createdBy: number },
): Promise<{ id: number; name: string; filter: PeopleFilter }> {
  const filter = peopleFilterSchema.parse(input.filter);
  const [row] = await tx
    .insert(savedFilters)
    .values({ projectId, name: input.name, filter, createdBy: input.createdBy })
    .returning({ id: savedFilters.id, name: savedFilters.name });
  if (row === undefined) throw new Error('insert into saved_filters returned no row');
  return { id: row.id, name: row.name, filter };
}

export async function writePersonOverrides(
  tx: Executor,
  projectId: number,
  personId: number,
  overrides: Overrides,
): Promise<void> {
  await tx
    .update(people)
    .set({ overrides: overridesSchema.parse(overrides) })
    .where(and(eq(people.projectId, projectId), eq(people.id, personId)));
}

export async function removePersonEmail(
  tx: Executor,
  input: { personId: number; emailNorm: string; actor: number },
  now: Date,
): Promise<'removed' | 'already_removed' | 'absent'> {
  const { rows } = await tx.execute<{ was_removed: boolean }>(sql`
    WITH target AS (
      SELECT person_id, email_norm, removed_at IS NOT NULL AS was_removed FROM person_emails
      WHERE person_id = ${input.personId} AND email_norm = ${input.emailNorm}
      FOR UPDATE
    ),
    written AS (
      UPDATE person_emails SET removed_by = ${input.actor}, removed_at = ${now.toISOString()}::timestamptz
      FROM target
      WHERE person_emails.person_id = target.person_id AND person_emails.email_norm = target.email_norm
        AND NOT target.was_removed
    )
    SELECT was_removed FROM target`);
  const [row] = rows;
  if (row === undefined) return 'absent';
  return row.was_removed ? 'already_removed' : 'removed';
}

export async function savePersonNote(
  tx: Executor,
  input: { personId: number; body: string; actor: number },
  now: Date,
): Promise<void> {
  const [existing] = await tx
    .select({ id: personNotes.id })
    .from(personNotes)
    .where(eq(personNotes.personId, input.personId))
    .orderBy(asc(personNotes.id))
    .limit(1);
  if (existing === undefined) {
    await tx
      .insert(personNotes)
      .values({ personId: input.personId, body: input.body, updatedBy: input.actor, updatedAt: now });
    return;
  }
  await tx
    .update(personNotes)
    .set({ body: input.body, updatedBy: input.actor, updatedAt: now })
    .where(eq(personNotes.id, existing.id));
}

export async function removePersonLabel(tx: Executor, personId: number, label: string): Promise<void> {
  await tx.delete(personLabels).where(and(eq(personLabels.personId, personId), eq(personLabels.label, label)));
}

/**
 * « Supprimer et ne plus traiter » (E20, D9, model §2.2, §3 bis, #118):
 * takes the per-project advisory lock `exclude:<projectId>`, locks the person,
 * verifies exact login confirmation, records `excluded_people` with `counted =
 * people.processed OR person_facts.shown` and `window_starred_at =
 * first_starred_at` when eligible for `free_window` (`in_audience AND gone_at
 * IS NULL AND NOT suspect_auto`, else `NULL`), and deletes `people`.
 */
export async function excludePerson(
  tx: Executor,
  input: { projectId: number; personId: number; confirmation: string; actor: number },
  now: Date,
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${excludeLockKey(input.projectId)}, 0))`);
  const person = await lockPerson(tx, input.personId, input.projectId);
  if (input.confirmation !== person.login) throw new DomainError('validation', { path: 'confirmation' });
  const [factsRow] = await tx
    .select({ shown: personFacts.shown })
    .from(personFacts)
    .where(eq(personFacts.personId, person.id));
  const counted = person.processed || (factsRow?.shown ?? false);
  const windowStarredAt =
    person.inAudience && person.goneAt === null && !person.suspectAuto ? person.firstStarredAt : null;
  await tx
    .insert(excludedPeople)
    .values({
      projectId: input.projectId,
      githubId: person.githubId,
      counted,
      windowStarredAt,
      excludedAt: now,
      excludedBy: input.actor,
    })
    .onConflictDoNothing();
  await tx.delete(people).where(and(eq(people.projectId, input.projectId), eq(people.id, input.personId)));
}
