import {
  type CurrentEnrichment,
  type Overrides,
  overridesSchema,
  type ProjectionFact,
  storedConfigSchema,
  storedPayloadSchema,
} from '@gitaudience/shared';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Executor } from '../client.js';
import { compareStars } from '../people/audience.js';
import {
  configVersions,
  enrichments,
  instanceSettings,
  people,
  personEmails,
  personFacts,
  personFactValues,
  personProfileScores,
  projects,
  starredReads,
} from '../schema/index.js';

/**
 * `instance_settings.employer_key_version` (model §2.1, §4.6): the
 * EMPLOYER_KEY_VERSION of every `person_facts.employer_key`; null when the
 * row or the value is absent (new database, or after `fixtures`).
 */
export async function readEmployerKeyVersion(db: Executor): Promise<number | null> {
  const [row] = await db.select({ version: instanceSettings.employerKeyVersion }).from(instanceSettings);
  return row?.version ?? null;
}

const profileVersionsSchema = z.record(z.string(), z.number().int());

/** The facts of a configuration as the projection reads them (type, scope, labels of the options). */
function projectionFacts(config: unknown): ProjectionFact[] {
  return storedConfigSchema.parse(config).facts.map((fact) => ({
    key: fact.key,
    type: fact.type,
    scope: fact.scope,
    options: fact.options,
  }));
}

/**
 * An enrichment as the projection reads it (model §2.3, §4.6): its payload,
 * its `profile_versions` and the facts of the configuration of its version.
 * Null when the enrichment does not exist.
 */
export async function readProjectionEnrichment(db: Executor, enrichmentId: number): Promise<CurrentEnrichment | null> {
  const [row] = await db
    .select({
      id: enrichments.id,
      createdAt: enrichments.createdAt,
      payload: enrichments.payload,
      profileVersions: enrichments.profileVersions,
      config: configVersions.config,
    })
    .from(enrichments)
    .innerJoin(
      configVersions,
      and(eq(configVersions.projectId, enrichments.projectId), eq(configVersions.version, enrichments.configVersion)),
    )
    .where(eq(enrichments.id, enrichmentId));
  if (row === undefined) return null;
  return {
    id: row.id,
    createdAt: row.createdAt,
    payload: storedPayloadSchema.parse(row.payload),
    profileVersions: profileVersionsSchema.parse(row.profileVersions),
    facts: projectionFacts(row.config),
  };
}

/**
 * Several enrichments as the projection reads them, by id, in one query;
 * the configuration of a (project, version) is parsed once (`recomputeEmployerKeys`).
 */
export async function readProjectionEnrichments(
  db: Executor,
  enrichmentIds: readonly number[],
): Promise<Map<number, CurrentEnrichment>> {
  const found = new Map<number, CurrentEnrichment>();
  if (enrichmentIds.length === 0) return found;
  const rows = await db
    .select({
      id: enrichments.id,
      projectId: enrichments.projectId,
      createdAt: enrichments.createdAt,
      payload: enrichments.payload,
      profileVersions: enrichments.profileVersions,
      configVersion: enrichments.configVersion,
      config: configVersions.config,
    })
    .from(enrichments)
    .innerJoin(
      configVersions,
      and(eq(configVersions.projectId, enrichments.projectId), eq(configVersions.version, enrichments.configVersion)),
    )
    .where(inArray(enrichments.id, [...enrichmentIds]));
  const factsOf = new Map<string, ProjectionFact[]>();
  for (const row of rows) {
    const cacheKey = `${row.projectId}:${row.configVersion}`;
    const facts = factsOf.get(cacheKey) ?? projectionFacts(row.config);
    factsOf.set(cacheKey, facts);
    found.set(row.id, {
      id: row.id,
      createdAt: row.createdAt,
      payload: storedPayloadSchema.parse(row.payload),
      profileVersions: profileVersionsSchema.parse(row.profileVersions),
      facts,
    });
  }
  return found;
}

/** The `person_fact_values` rows of several people, by person (`recomputeEmployerKeys`). */
export async function readStoredFactValues(db: Executor, personIds: readonly number[]) {
  const found = new Map<
    number,
    {
      factKey: string;
      factType: string;
      scope: string;
      valueNorm: string;
      valueDisplay: string;
      position: number;
      employerKey: string | null;
    }[]
  >();
  if (personIds.length === 0) return found;
  const rows = await db
    .select({
      personId: personFactValues.personId,
      factKey: personFactValues.factKey,
      factType: personFactValues.factType,
      scope: personFactValues.scope,
      valueNorm: personFactValues.valueNorm,
      valueDisplay: personFactValues.valueDisplay,
      position: personFactValues.position,
      employerKey: personFactValues.employerKey,
    })
    .from(personFactValues)
    .where(inArray(personFactValues.personId, [...personIds]));
  for (const { personId, ...row } of rows) {
    const list = found.get(personId) ?? [];
    list.push(row);
    found.set(personId, list);
  }
  return found;
}

/** The facts of the published configuration of a project (`projects.config_version`); none before first publication. */
export async function readPublishedFacts(db: Executor, projectId: number): Promise<ProjectionFact[]> {
  const [row] = await db
    .select({ config: configVersions.config })
    .from(projects)
    .innerJoin(
      configVersions,
      and(eq(configVersions.projectId, projects.id), eq(configVersions.version, projects.configVersion)),
    )
    .where(eq(projects.id, projectId));
  return row === undefined ? [] : projectionFacts(row.config);
}

/** What `projectPerson` reads of a person (packages/shared `facts.ts`): current enrichment, published facts, corrections. */
export interface PersonProjectionSource {
  current: CurrentEnrichment | null;
  publishedFacts: ProjectionFact[];
  overrides: Overrides;
}

/**
 * The inputs of the projection of a person, as `applyPersonEvent` reads
 * them (and the tests that rebuild the projections, T17.9); null when the
 * person does not exist.
 */
export async function readPersonProjectionSource(
  db: Executor,
  personId: number,
): Promise<PersonProjectionSource | null> {
  const [person] = await db
    .select({
      projectId: people.projectId,
      currentEnrichmentId: people.currentEnrichmentId,
      overrides: people.overrides,
    })
    .from(people)
    .where(eq(people.id, personId));
  if (person === undefined) return null;
  return {
    current:
      person.currentEnrichmentId === null ? null : await readProjectionEnrichment(db, person.currentEnrichmentId),
    publishedFacts: await readPublishedFacts(db, person.projectId),
    overrides: overridesSchema.parse(person.overrides),
  };
}

/** The stored projections of a person (`person_fact_values`, `person_profile_scores`), sorted by their key. */
export async function readStoredProjections(db: Executor, personId: number) {
  const factValues = await db
    .select({
      factKey: personFactValues.factKey,
      factType: personFactValues.factType,
      scope: personFactValues.scope,
      valueNorm: personFactValues.valueNorm,
      valueDisplay: personFactValues.valueDisplay,
      position: personFactValues.position,
      employerKey: personFactValues.employerKey,
    })
    .from(personFactValues)
    .where(eq(personFactValues.personId, personId))
    .orderBy(asc(personFactValues.factKey), asc(personFactValues.valueNorm));
  const profileScores = await db
    .select({
      profileId: personProfileScores.profileId,
      profileVersion: personProfileScores.profileVersion,
      enrichmentId: personProfileScores.enrichmentId,
      level: personProfileScores.level,
      effectiveLevel: personProfileScores.effectiveLevel,
      effectiveSource: personProfileScores.effectiveSource,
      reason: personProfileScores.reason,
      scoredAt: personProfileScores.scoredAt,
    })
    .from(personProfileScores)
    .where(eq(personProfileScores.personId, personId))
    .orderBy(asc(personProfileScores.profileId));
  return { factValues, profileScores };
}

/** A person as the invariants of the fictitious data read it (fiche 23, `checkInvariants`). */
export interface PersonStateRow {
  person: typeof people.$inferSelect;
  facts: typeof personFacts.$inferSelect | null;
  starredRead: typeof starredReads.$inferSelect | null;
}

/** People after `afterId`, by id, with their `person_facts` and `starred_reads` rows (optionally for one project). */
export async function readPersonStates(
  db: Executor,
  afterId: number,
  limit: number,
  projectId?: number,
): Promise<PersonStateRow[]> {
  const condition =
    projectId === undefined ? gt(people.id, afterId) : and(eq(people.projectId, projectId), gt(people.id, afterId));
  return db
    .select({ person: people, facts: personFacts, starredRead: starredReads })
    .from(people)
    .leftJoin(personFacts, eq(personFacts.personId, people.id))
    .leftJoin(starredReads, eq(starredReads.personId, people.id))
    .where(condition)
    .orderBy(asc(people.id))
    .limit(limit);
}

/** The `person_emails` rows of some people, by person then address (fiche 23, `checkInvariants`). */
export async function readPersonEmails(db: Executor, personIds: readonly number[]) {
  if (personIds.length === 0) return [];
  return db
    .select()
    .from(personEmails)
    .where(inArray(personEmails.personId, [...personIds]))
    .orderBy(asc(personEmails.personId), asc(personEmails.emailNorm));
}

/**
 * `person_facts.last_compare_starred_at` of some people in a project and its
 * value computed from the state (model §4.6).
 */
export async function readLastCompareStarChecks(
  db: Executor,
  projectId: number,
  personIds: readonly number[],
): Promise<Array<{ personId: number; stored: Date | null; expected: Date | null }>> {
  if (personIds.length === 0) return [];
  const { rows } = await db.execute<{ person_id: number; stored: string | null; expected: string | null }>(sql`
    SELECT f.person_id, f.last_compare_starred_at::text AS stored,
      (CASE WHEN r.state = 'complete' THEN (
        SELECT max(c.starred_at) FROM (${compareStars(projectId)}) AS c WHERE c.person_id = f.person_id) END)::text AS expected
    FROM person_facts f LEFT JOIN starred_reads r ON r.person_id = f.person_id
    WHERE f.project_id = ${projectId} AND f.person_id = ANY(${sql.param([...personIds])}::int[])
    ORDER BY f.person_id
  `);
  const date = (value: string | null) => (value === null ? null : new Date(value));
  return rows.map((row) => ({ personId: row.person_id, stored: date(row.stored), expected: date(row.expected) }));
}
