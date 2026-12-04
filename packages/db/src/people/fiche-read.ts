import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Executor } from '../client.js';
import {
  companies,
  enrichments,
  labels as labelRows,
  members,
  people,
  personEmails,
  personEvents,
  personFacts,
  personFactValues,
  personLabels,
  personNotes,
  personProfileScores,
  projects,
  stars,
} from '../schema/index.js';

/**
 * What the fiche of a stargazer reads (fiche 20, v17), scoped by `project_id`.
 */

export type FichePersonRow = typeof people.$inferSelect;
export type FicheFactsRow = typeof personFacts.$inferSelect;

export interface FicheEnrichmentRow {
  id: number;
  createdAt: Date;
  configVersion: number;
  profileVersions: unknown;
  modelDeclared: string | null;
  reviewState: string;
  agentReview: string | null;
  serverReview: string | null;
  payload: unknown;
  crawlDossier: unknown;
}

export interface FicheFactValueRow {
  factKey: string;
  factType: string;
  scope: string;
  valueNorm: string;
  valueDisplay: string;
  position: number;
  employerKey: string | null;
}

export type FicheScoreRow = typeof personProfileScores.$inferSelect;
export type FicheEmailRow = typeof personEmails.$inferSelect;
export type FicheEventRow = typeof personEvents.$inferSelect;
export type FicheNoteRow = typeof personNotes.$inferSelect;

export interface FicheStarRow {
  id: number;
  repo: string;
  starredAt: Date;
  removedAt: Date | null;
}

export interface FicheRows {
  person: FichePersonRow;
  facts: FicheFactsRow | null;
  enrichments: FicheEnrichmentRow[];
  factValues: FicheFactValueRow[];
  scores: FicheScoreRow[];
  emails: FicheEmailRow[];
  events: FicheEventRow[];
  stars: FicheStarRow[];
  notes: FicheNoteRow[];
  labels: { label: string; id: string }[];
}

/** The rows of the fiche of a person in a project; null when the person does not exist in that project. */
export async function readFicheRows(db: Executor, projectId: number, personId: number): Promise<FicheRows | null> {
  const [person] = await db
    .select()
    .from(people)
    .where(and(eq(people.projectId, projectId), eq(people.id, personId)));
  if (person === undefined) return null;
  const [facts] = await db.select().from(personFacts).where(eq(personFacts.personId, personId));
  const enrichmentRows = await db
    .select({
      id: enrichments.id,
      createdAt: enrichments.createdAt,
      configVersion: enrichments.configVersion,
      profileVersions: enrichments.profileVersions,
      modelDeclared: enrichments.modelDeclared,
      reviewState: enrichments.reviewState,
      agentReview: enrichments.agentReview,
      serverReview: enrichments.serverReview,
      payload: enrichments.payload,
      crawlDossier: enrichments.crawlDossier,
    })
    .from(enrichments)
    .where(eq(enrichments.personId, personId))
    .orderBy(desc(enrichments.createdAt), desc(enrichments.id));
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
    .orderBy(asc(personFactValues.factKey), asc(personFactValues.position), asc(personFactValues.valueNorm));
  const scores = await db
    .select()
    .from(personProfileScores)
    .where(eq(personProfileScores.personId, personId))
    .orderBy(asc(personProfileScores.profileId));
  const emails = await db
    .select()
    .from(personEmails)
    .where(eq(personEmails.personId, personId))
    .orderBy(desc(personEmails.fromGithub), asc(personEmails.firstSeenAt), asc(personEmails.emailNorm));
  const events = await db
    .select()
    .from(personEvents)
    .where(eq(personEvents.personId, personId))
    .orderBy(desc(personEvents.at), desc(personEvents.id));
  const starRows = await db
    .select({ id: stars.id, repo: projects.repoFullName, starredAt: stars.starredAt, removedAt: stars.removedAt })
    .from(stars)
    .innerJoin(projects, eq(projects.id, stars.projectId))
    .where(eq(stars.personId, personId))
    .orderBy(desc(stars.starredAt), desc(stars.id));
  const notes = await db
    .select()
    .from(personNotes)
    .where(eq(personNotes.personId, personId))
    .orderBy(asc(personNotes.id));
  const labels = await db
    .select({ label: personLabels.label, id: labelRows.id })
    .from(personLabels)
    .leftJoin(labelRows, and(eq(labelRows.projectId, personLabels.projectId), eq(labelRows.label, personLabels.label)))
    .where(eq(personLabels.personId, personId))
    .orderBy(asc(personLabels.label));
  return {
    person,
    facts: facts ?? null,
    enrichments: enrichmentRows,
    factValues,
    scores,
    emails,
    events,
    stars: starRows,
    notes,
    labels: labels.map((row) => ({ label: row.label, id: row.id ?? row.label })),
  };
}

export async function readMemberEmails(db: Executor, ids: readonly number[]): Promise<Map<number, string>> {
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  if (sorted.length === 0) return new Map();
  const rows = await db
    .select({ id: members.id, email: members.email })
    .from(members)
    .where(inArray(members.id, sorted))
    .orderBy(asc(members.id));
  return new Map(rows.map((row) => [row.id, row.email]));
}

export async function companyExists(db: Executor, projectId: number, key: string): Promise<boolean> {
  const [row] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(and(eq(companies.projectId, projectId), eq(companies.key, key)))
    .limit(1);
  return row !== undefined;
}

export async function readCompanyNames(
  db: Executor,
  projectId: number,
  keys: readonly string[],
): Promise<Map<string, string>> {
  const sorted = [...new Set(keys)].sort();
  if (sorted.length === 0) return new Map();
  const rows = await db
    .select({ key: companies.key, name: companies.name })
    .from(companies)
    .where(and(eq(companies.projectId, projectId), inArray(companies.key, sorted)));
  return new Map(rows.map((row) => [row.key, row.name]));
}

export async function readPersonEmail(
  db: Executor,
  personId: number,
  emailNorm: string,
): Promise<{ removedAt: Date | null } | null> {
  const [row] = await db
    .select({ removedAt: personEmails.removedAt })
    .from(personEmails)
    .where(and(eq(personEmails.personId, personId), eq(personEmails.emailNorm, emailNorm)));
  return row ?? null;
}

export async function readPersonLogin(db: Executor, projectId: number, personId: number): Promise<string | null> {
  const [row] = await db
    .select({ login: people.login })
    .from(people)
    .where(and(eq(people.projectId, projectId), eq(people.id, personId)));
  return row?.login ?? null;
}

export async function readLabelById(db: Executor, projectId: number, id: string): Promise<string | null> {
  const [row] = await db
    .select({ label: labelRows.label })
    .from(labelRows)
    .where(and(eq(labelRows.projectId, projectId), eq(labelRows.id, id)));
  return row?.label ?? null;
}
