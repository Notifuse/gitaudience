import { z } from 'zod';
import { profileLevels } from './enrichment.js';
import { factStates } from './facts.js';
import { enrichStates, reviewStates } from './lifecycle.js';
import { labelTextSchema } from './people.js';
import { personEventDetailSchemas } from './person-events.js';
import { type DossierViewOptions, dossierViewSchema, scrubView } from './review-queue.js';

/**
 * The fiche of a stargazer (fiche 20, v16 #106 to #109): `PersonView`, a
 * REST-only view (members see the emails, model §2.1), analysed for every
 * answer of the routes of the fiche, and the bodies of these routes.
 */

const datetime = z.iso.datetime({ offset: true });
const actor = { by: z.number().int().optional(), at: datetime.optional() };

/** The effective employer (fiche 20): the correction, otherwise the employer of the current enrichment. */
export const personEmployerSchema = z.union([
  z.literal('unknown'),
  z.object({
    name: z.string(),
    domain: z.string().nullable(),
    /** Its key, with a link to the company only when a row `companies` has it (no foreign key, fiche 17). */
    companyKey: z.string().nullable(),
    origin: z.enum(['agent', 'override']),
    sourceId: z.string().optional(),
    ...actor,
  }),
]);

/**
 * A value of a fact of the fiche (fiche 20): the raw value (or option key,
 * for the window of correction), its display, the source it cites, whether
 * its option was removed (« (retiré) ») and whether it is a `company` value
 * « à confirmer », with the employer it was given for.
 */
export const personFactValueSchema = z.object({
  value: z.union([z.boolean(), z.string()]),
  display: z.string(),
  sourceId: z.string().optional(),
  removed: z.boolean(),
  pending: z.boolean(),
  fromEmployerKey: z.string().optional(),
});

/** A fact of the published configuration, in its order (fiche 20): its state, its values, where they come from. */
export const personFactSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(['bool', 'text', 'choice', 'multi', 'list']),
  scope: z.enum(['person', 'company']),
  state: z.enum(factStates),
  values: z.array(personFactValueSchema).optional(),
  /** `agent` or `override`; null for `not_searched` and without a current enrichment. */
  origin: z.enum(['agent', 'override']).nullable(),
  ...actor,
});
export type PersonFact = z.infer<typeof personFactSchema>;

/** A score of an active profile, in the order of display (fiche 20): null level for « Non noté ». */
export const personProfileSchema = z.object({
  profileId: z.number().int(),
  name: z.string(),
  level: z.enum(profileLevels).nullable(),
  reason: z.string().nullable(),
  origin: z.enum(['agent', 'override']).nullable(),
  ...actor,
  scoredAt: datetime.nullable(),
  /** `profile_version` earlier than the current version: « À recalculer » (agent), « Profil modifié depuis » (correction). */
  stale: z.boolean(),
});
export type PersonProfile = z.infer<typeof personProfileSchema>;

/** An address not removed, in the order of display (fiche 20): GitHub first, then `first_seen_at`, then `email_norm`. */
export const personEmailSchema = z.object({
  email: z.string(),
  fromGithub: z.boolean(),
  sourceUrl: z.string().nullable(),
  firstSeenAt: datetime,
});

const eventBase = { id: z.number().int(), at: datetime, actor: z.number().int().nullable() };
const enrichmentRefKinds = new Set(['enriched', 'validated', 'hidden']);
export const personHistorySchema = z.union([
  z.object({
    ...eventBase,
    kind: z.literal('enriched'),
    detail: personEventDetailSchemas.enriched,
    enrichmentId: z.number().int().positive().nullable(),
  }),
  z.object({
    ...eventBase,
    kind: z.literal('validated'),
    detail: personEventDetailSchemas.validated,
    enrichmentId: z.number().int().positive().nullable(),
  }),
  z.object({
    ...eventBase,
    kind: z.literal('hidden'),
    detail: personEventDetailSchemas.hidden,
    enrichmentId: z.number().int().positive().nullable(),
  }),
  ...Object.entries(personEventDetailSchemas)
    .filter(([kind]) => !enrichmentRefKinds.has(kind))
    .map(([kind, detail]) => z.object({ ...eventBase, kind: z.literal(kind), detail })),
  z.object({
    ...eventBase,
    kind: z.literal('star'),
    detail: z.object({ repo: z.string(), removedAt: datetime.nullable() }),
  }),
]);

/** An enrichment of the history (fiche 20): « Voir » reads it whole by `GET /api/enrichments/{id}`. */
export const personEnrichmentSchema = z.object({
  enrichmentId: z.number().int(),
  createdAt: datetime,
  configVersion: z.number().int(),
  modelDeclared: z.string().nullable(),
  reviewState: z.enum(reviewStates),
  agentReview: z.string().nullable(),
  serverReview: z.string().nullable(),
  summary: z.string(),
});

/**
 * `PersonView` (fiche 20, v16): the GitHub profile, the effective employer,
 * the facts of the published configuration, the company facts « à
 * confirmer », the scores of the active profiles, the emails not removed,
 * the dossier of the current enrichment (without its emails: they are in
 * `emails`), the enrichments, the history, the notes and the labels.
 */
export const personViewSchema = z.object({
  personId: z.number().int(),
  githubId: z.number().int(),
  login: z.string(),
  name: z.string().nullable(),
  bio: z.string().nullable(),
  company: z.string().nullable(),
  location: z.string().nullable(),
  blog: z.string().nullable(),
  twitter: z.string().nullable(),
  orgs: z.array(z.string()),
  starredRepos: z.array(z.object({ name: z.string(), starredAt: datetime })),
  languages: z.array(z.string()),
  followers: z.number().int(),
  publicRepos: z.number().int(),
  githubCreatedAt: datetime.nullable(),
  profileUpdatedAt: datetime.nullable(),
  firstStarredAt: datetime,
  countryCode: z.string().nullable(),
  lastCompareStarredAt: datetime.nullable(),
  enrichState: z.enum(enrichStates),
  /** Whether the person counts toward the free-tier 500 processed limit (`people.processed OR person_facts.shown`, fiche 20 & 25). */
  processed: z.boolean(),
  suspect: z.boolean(),
  suspectOverride: z.boolean().nullable(),
  suspectReasons: z.array(z.string()),
  fixture: z.boolean(),
  currentEnrichmentId: z.number().int().nullable(),
  employer: personEmployerSchema,
  facts: z.array(personFactSchema),
  companyFactsPending: z.object({
    pending: z.boolean(),
    /** The earlier employers of the values « à confirmer ». */
    employers: z.array(z.object({ key: z.string(), name: z.string().nullable() })),
  }),
  profiles: z.array(personProfileSchema),
  emails: z.array(personEmailSchema),
  dossier: dossierViewSchema.nullable(),
  enrichments: z.array(personEnrichmentSchema),
  history: z.array(personHistorySchema),
  notes: z.array(
    z.object({ id: z.number().int(), body: z.string(), updatedBy: z.number().int(), updatedAt: datetime }),
  ),
  actors: z.array(z.object({ id: z.number().int(), email: z.string() })),
  /**
   * The labels of the person, as the catalogue gives them (revue de l'étape
   * 9): `label` its text (masked where it holds an address removed), `value`
   * the identifier of its row `labels`, which `DELETE …/labels` accepts.
   */
  labels: z.array(z.object({ label: z.string(), value: z.string() })),
});
export type PersonView = z.infer<typeof personViewSchema>;

/**
 * `PersonView` as the service parses each answer of the fiche (fiche 20,
 * #109): an address removed by the owner appears nowhere, neither in the
 * profile (bio, blog…), the summaries, the notes of the team nor the dossier;
 * with fictitious data, no `imageUrl` (T20.17).
 */
export function personViewSchemaFor(options: DossierViewOptions) {
  return personViewSchema.transform((view) => scrubView(view, options));
}

/** `PUT /api/people/:id/notes`: 0 to 10,000 characters, without NUL. */
export const personNoteInputSchema = z.strictObject({
  body: z
    .string()
    .max(10_000)
    .refine((body) => !body.includes('\u0000'), 'NUL is not valid text'),
});
export const personLabelInputSchema = z.strictObject({ label: labelTextSchema });
export const personSuspectInputSchema = z.strictObject({ value: z.boolean().nullable() });
export const personDeleteInputSchema = z.strictObject({ confirmation: z.string().min(1).max(100) });
/**
 * `POST /api/people/:id/emails/remove` (fiche 20, #109): the address in the
 * body, never in the URL; compared in lowercase (`email_norm`).
 */
export const personEmailRemoveInputSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .transform((email) => email.toLowerCase()),
});
export type PersonEmailRemoveInput = z.infer<typeof personEmailRemoveInputSchema>;
