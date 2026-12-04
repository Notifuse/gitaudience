import type { FicheFactValueRow, FicheRows } from '@gitaudience/db/people/read';
import {
  type DossierViewOptions,
  dossierView,
  type EmployerRef,
  effectiveEmployer,
  enrichStates,
  factOverrideOf,
  type Overrides,
  overridesSchema,
  type PersonFact,
  type PersonProfile,
  type PersonView,
  personEventDetailSchemas,
  profileLevels,
  profileOverrideOf,
  reviewStates,
  type StoredCrawlDossier,
  type StoredFact,
  type StoredFactValue,
  type StoredPayload,
  storedCrawlDossierSchema,
  storedPayloadSchema,
  UNKNOWN_VALUE,
  valueNorm,
} from '@gitaudience/shared';
import type { ListContext } from './list-context.js';

/**
 * `PersonView` before its output schema (fiche 20, « Contrats de la
 * fiche », v16): built from the rows of the fiche (`readFicheRows`), the
 * published configuration and the active profiles (`readListContext`).
 * The service parses it with `personViewSchemaFor` (the addresses removed
 * and, with fictitious data, the images masked in every text).
 */

export interface PersonViewInput {
  rows: FicheRows;
  context: ListContext;
  /** A row `companies` has the key of the employer: the fiche links to it. */
  companyLinked: boolean;
  /** The names of the earlier employers of the values « à confirmer », by key. */
  pendingNames: ReadonlyMap<string, string>;
  /** The emails of the members the fiche names, by id. */
  memberEmails: ReadonlyMap<number, string>;
  /** The identity of the employer of the values of each `company` fact (`projectPerson`). */
  companyEmployers: Readonly<Record<string, EmployerRef | null>>;
  options: DossierViewOptions;
}

/** The current enrichment of a person, its payload and dossier read. */
export interface CurrentReading {
  id: number;
  payload: StoredPayload;
  dossier: StoredCrawlDossier;
}

/** The current enrichment of the rows of a fiche, or null. */
export function currentOf(rows: FicheRows): CurrentReading | null {
  const id = rows.person.currentEnrichmentId;
  const row = id === null ? undefined : rows.enrichments.find((enrichment) => enrichment.id === id);
  if (row === undefined) return null;
  return {
    id: row.id,
    payload: storedPayloadSchema.parse(row.payload),
    dossier: storedCrawlDossierSchema.parse(row.crawlDossier),
  };
}

/** The label of an option: the published one, otherwise the one of the latest version that holds it (model §6). */
function optionLabel(fact: StoredFact, key: string, context: ListContext): { label: string; removed: boolean } {
  const published = fact.options?.find((option) => option.key === key);
  if (published !== undefined) return { label: published.label, removed: false };
  for (const facts of context.olderFacts) {
    const older = facts.find((item) => item.key === fact.key)?.options?.find((option) => option.key === key);
    if (older !== undefined) return { label: older.label, removed: true };
  }
  return { label: key, removed: true };
}

/** The `source_id` the agent cited for a value of the payload (fiche 20: each value with its source). */
function agentSource(value: StoredFactValue | undefined, row: FicheFactValueRow): string | undefined {
  if (value === undefined) return undefined;
  if ('values' in value) {
    const found = value.values.find((item) =>
      'key' in item ? item.key === row.valueNorm : valueNorm(item.value) === row.valueNorm,
    );
    return found?.source;
  }
  return 'source' in value ? value.source : undefined;
}

type FactValueView = NonNullable<PersonFact['values']>[number];

/**
 * The same employer when no key tells them apart: both known, with the same `{name, domain}` (fiche 20, spec
 * 69f9262: the effective employer must be known); an identity null is never the same.
 */
function sameIdentity(a: EmployerRef | null, b: EmployerRef | null): boolean {
  if (a === null || b === null) return false;
  return a.name === b.name && a.domain === b.domain;
}

/**
 * A fact of the published configuration as the fiche shows it (fiche 20):
 * `not_searched` without a row; otherwise its values, a `company` value of
 * an earlier employer « à confirmer » (`pending`, with the key it was given
 * for), and `known` when one value at least counts (a `person` value, or a
 * `company` value of the current employer). Provisional: a row whose type
 * is not the published type reads `unknown` (as the companies, decision
 * 94); a `company` value without key counts only for an employer without
 * key and the same identity (the fiche shows it; the companies never count
 * it; revue de l'étape 9).
 */
function factView(
  fact: StoredFact,
  rows: readonly FicheFactValueRow[],
  input: {
    overrides: Overrides;
    current: CurrentReading | null;
    employerKey: string | null;
    /** The identity of the effective employer, null when not known. */
    employer: EmployerRef | null;
    /** The identity of the employer of the values of this fact, null when not known. */
    valuesEmployer: EmployerRef | null;
    context: ListContext;
  },
): PersonFact {
  const correction = factOverrideOf(input.overrides, fact.key);
  const base = { key: fact.key, label: fact.label, type: fact.type, scope: fact.scope };
  if (rows.length === 0) return { ...base, state: 'not_searched', values: [], origin: null };
  const origin = correction !== undefined ? 'override' : input.current === null ? null : 'agent';
  const actor = correction === undefined ? {} : { by: correction.by, at: correction.at };
  if (rows.some((row) => row.factType !== fact.type))
    return { ...base, state: 'unknown', values: [], origin, ...actor };
  const payloadValue =
    correction === undefined && input.current !== null && Object.hasOwn(input.current.payload.facts, fact.key)
      ? input.current.payload.facts[fact.key]
      : undefined;
  const values: FactValueView[] = [];
  let known = false;
  for (const row of [...rows].sort((a, b) => a.position - b.position)) {
    if (row.valueNorm === UNKNOWN_VALUE) continue;
    const pending = fact.scope === 'company' && row.employerKey !== null && row.employerKey !== input.employerKey;
    // Without any key, the values count for the effective employer when they were given for the same identity.
    const counts =
      fact.scope === 'person' ||
      (row.employerKey !== null
        ? row.employerKey === input.employerKey
        : input.employerKey === null && sameIdentity(input.valuesEmployer, input.employer));
    if (!pending && !counts) continue;
    if (counts) known = true;
    const option =
      fact.type === 'choice' || fact.type === 'multi' ? optionLabel(fact, row.valueNorm, input.context) : null;
    const sourceId = agentSource(payloadValue, row);
    values.push({
      value: fact.type === 'bool' ? row.valueNorm === 'true' : option !== null ? row.valueNorm : row.valueDisplay,
      display: option?.label ?? row.valueDisplay,
      ...(sourceId === undefined ? {} : { sourceId }),
      removed: option?.removed ?? false,
      pending,
      ...(pending && row.employerKey !== null ? { fromEmployerKey: row.employerKey } : {}),
    });
  }
  return { ...base, state: known ? 'known' : 'unknown', values, origin, ...actor };
}

function levelOf(value: string | null): PersonProfile['level'] {
  return profileLevels.find((level) => level === value) ?? null;
}

/** The members a fiche names: authors of the notes, of the events and of the corrections. */
function actorIds(rows: FicheRows, overrides: Overrides): number[] {
  const ids = new Set<number>();
  for (const note of rows.notes) ids.add(note.updatedBy);
  for (const event of rows.events) if (event.actor !== null) ids.add(event.actor);
  for (const entry of Object.values(overrides)) {
    if (Array.isArray(entry)) for (const decision of entry) ids.add(decision.by);
    else if (entry !== undefined) ids.add(entry.by);
  }
  return [...ids].sort((a, b) => a - b);
}

export function personActorIds(rows: FicheRows): number[] {
  return actorIds(rows, overridesSchema.parse(rows.person.overrides));
}

/** `PersonView` before its output schema (fiche 20). */
export function buildPersonView(input: PersonViewInput): PersonView {
  const { rows, context } = input;
  const { person } = rows;
  const overrides = overridesSchema.parse(person.overrides);
  const current = currentOf(rows);
  const employerKey = rows.facts?.employerKey ?? null;

  const employer = effectiveEmployer(current, overrides);
  const corrected = overrides.employer;
  const employerView: PersonView['employer'] =
    employer === null
      ? 'unknown'
      : {
          name: employer.name,
          domain: employer.domain,
          companyKey: input.companyLinked ? employerKey : null,
          origin: employer.origin,
          ...(employer.sourceId === undefined ? {} : { sourceId: employer.sourceId }),
          ...(employer.origin === 'override' && corrected !== undefined ? { by: corrected.by, at: corrected.at } : {}),
        };

  const facts = context.facts.map((fact) =>
    factView(
      fact,
      rows.factValues.filter((row) => row.factKey === fact.key),
      {
        overrides,
        current,
        employerKey,
        employer: employer === null ? null : { name: employer.name, domain: employer.domain },
        valuesEmployer: input.companyEmployers[fact.key] ?? null,
        context,
      },
    ),
  );

  const pending = rows.facts?.companyFactsPending ?? false;
  const pendingKeys = [
    ...new Set(
      rows.factValues.flatMap((row) =>
        row.scope === 'company' &&
        row.valueNorm !== UNKNOWN_VALUE &&
        row.employerKey !== null &&
        row.employerKey !== employerKey
          ? [row.employerKey]
          : [],
      ),
    ),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const profiles: PersonProfile[] = context.profiles.map((profile) => {
    const score = rows.scores.find((row) => row.profileId === profile.id);
    if (score === undefined) {
      return {
        profileId: profile.id,
        name: profile.name,
        level: null,
        reason: null,
        origin: null,
        scoredAt: null,
        stale: false,
      };
    }
    const correction = score.effectiveSource === 'override' ? profileOverrideOf(overrides, profile.id) : undefined;
    return {
      profileId: profile.id,
      name: profile.name,
      level: levelOf(score.effectiveLevel),
      reason: score.reason,
      origin: score.effectiveSource === 'override' ? 'override' : 'agent',
      ...(correction === undefined ? {} : { by: correction.by, at: correction.at }),
      scoredAt: score.scoredAt?.toISOString() ?? null,
      stale: score.profileVersion < profile.version,
    };
  });

  let dossier: PersonView['dossier'] = null;
  if (current !== null) {
    // The addresses of the dossier are shown by the list of the emails only (fiche 20).
    const { emails: _emails, ...view } = dossierView(current.dossier, input.options);
    dossier = view;
  }

  const existingEnrichmentIds = new Set(rows.enrichments.map((enrichment) => enrichment.id));
  const history: PersonView['history'] = [
    ...rows.events.map((event) => {
      const kind = eventKind(event.kind);
      const detail = personEventDetailSchemas[kind].parse(event.detail);
      // T20.19 (fiche 20): events referencing a trimmed enrichment keep their label/date with `enrichmentId: null`.
      if (
        (kind === 'enriched' || kind === 'validated' || kind === 'hidden') &&
        'enrichment_id' in detail &&
        typeof detail.enrichment_id === 'number'
      ) {
        return {
          id: event.id,
          at: event.at.toISOString(),
          actor: event.actor,
          kind,
          detail,
          enrichmentId: existingEnrichmentIds.has(detail.enrichment_id) ? detail.enrichment_id : null,
        };
      }
      return {
        id: event.id,
        at: event.at.toISOString(),
        actor: event.actor,
        kind,
        detail,
      };
    }),
    ...rows.stars.map((star) => ({
      id: star.id,
      at: star.starredAt.toISOString(),
      actor: null,
      kind: 'star' as const,
      detail: { repo: star.repo, removedAt: star.removedAt?.toISOString() ?? null },
    })),
  ]
    // Provisional: the newest first, then by id.
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.id - a.id)) as PersonView['history']; // parsed by personViewSchema

  return {
    personId: person.id,
    githubId: person.githubId,
    login: person.login,
    name: person.name,
    bio: person.bio,
    company: person.company,
    location: person.location,
    blog: person.blog,
    twitter: person.twitter,
    orgs: person.orgs,
    starredRepos: rows.stars
      .filter((star) => star.removedAt === null)
      .map((star) => ({ name: star.repo, starredAt: star.starredAt.toISOString() })),
    languages: person.languages,
    followers: person.followers,
    publicRepos: person.publicRepos,
    githubCreatedAt: person.githubCreatedAt?.toISOString() ?? null,
    profileUpdatedAt: person.profileUpdatedAt?.toISOString() ?? null,
    firstStarredAt: person.firstStarredAt.toISOString(),
    countryCode: person.countryCode,
    lastCompareStarredAt: rows.facts?.lastCompareStarredAt?.toISOString() ?? null,
    enrichState: enrichStateOf(person.enrichState),
    processed: person.processed || (rows.facts?.shown ?? false),
    suspect: person.suspectEffective,
    suspectOverride: person.suspectOverride,
    suspectReasons: person.suspectReasons,
    fixture: input.options.fixture,
    currentEnrichmentId: person.currentEnrichmentId,
    employer: employerView,
    facts,
    companyFactsPending: {
      pending,
      employers: pending ? pendingKeys.map((key) => ({ key, name: input.pendingNames.get(key) ?? null })) : [],
    },
    profiles,
    emails: rows.emails
      .filter((email) => email.removedAt === null)
      .map((email) => ({
        email: email.emailNorm,
        fromGithub: email.fromGithub,
        sourceUrl: email.crawlSourceUrl,
        firstSeenAt: email.firstSeenAt.toISOString(),
      })),
    dossier,
    enrichments: rows.enrichments.map((enrichment) => ({
      enrichmentId: enrichment.id,
      createdAt: enrichment.createdAt.toISOString(),
      configVersion: enrichment.configVersion,
      modelDeclared: enrichment.modelDeclared,
      reviewState: reviewStateOf(enrichment.reviewState),
      agentReview: enrichment.agentReview,
      serverReview: enrichment.serverReview,
      summary: storedPayloadSchema.parse(enrichment.payload).summary,
    })),
    history,
    notes: rows.notes.map((note) => ({
      id: note.id,
      body: note.body,
      updatedBy: note.updatedBy,
      updatedAt: note.updatedAt.toISOString(),
    })),
    actors: actorIds(rows, overrides).flatMap((id) => {
      const email = input.memberEmails.get(id);
      return email === undefined ? [] : [{ id, email }];
    }),
    labels: rows.labels.map((item) => ({ label: item.label, value: item.id })),
  };
}

const eventKinds = Object.keys(personEventDetailSchemas) as Array<keyof typeof personEventDetailSchemas>; // its own keys

function eventKind(kind: string): keyof typeof personEventDetailSchemas {
  const found = eventKinds.find((candidate) => candidate === kind);
  if (found === undefined) throw new Error(`person_events: unknown kind ${kind}`);
  return found;
}

function enrichStateOf(state: string): PersonView['enrichState'] {
  const found = enrichStates.find((candidate) => candidate === state);
  if (found === undefined) throw new Error(`people: unknown enrich_state ${state}`);
  return found;
}

function reviewStateOf(state: string): PersonView['enrichments'][number]['reviewState'] {
  const found = reviewStates.find((candidate) => candidate === state);
  if (found === undefined) throw new Error(`enrichments: unknown review_state ${state}`);
  return found;
}
