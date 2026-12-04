import { z } from 'zod';
import type { StoredFact } from './config.js';
import {
  FLAG_PATTERN,
  imageRejections,
  matchHints,
  profileLevels,
  publicAccountTypes,
  type StoredCrawlDossier,
  type StoredFactValue,
  type StoredPayload,
  sourceKinds,
} from './enrichment.js';
import { enrichStates, type ReviewState, reviewStates } from './lifecycle.js';
import { UNKNOWN_VALUE } from './norm.js';
import { reviewFindings, type ServerReviewCheck, serverReviewChecks, splitReasons } from './review.js';

/**
 * The screen « À revoir » (fiche 15, v16): the enrichments still to review,
 * newest first, with the reasons of the agent and of the server; a case
 * read whole (`EnrichmentView`, « Lire un cas »); the decisions of an owner
 * on one of them (Valider, Masquer, Relancer l'agent).
 */

/** A reason of the agent in `enrichments.agent_review` (model §2.3): `low_confidence` or `flag:<flag>`. */
export const agentReviewReasonSchema = z
  .string()
  .refine(
    (reason) =>
      reason === 'low_confidence' || (reason.startsWith('flag:') && FLAG_PATTERN.test(reason.slice('flag:'.length))),
    'low_confidence or flag:<flag>',
  );

/**
 * The chips of the screen: every case; flagged by the agent (an agent
 * reason); a check of the server other than the draw; the draw of 2 %. A
 * case with several reasons is under each of its chips.
 */
export const reviewFilters = ['all', 'agent', 'server', 'sampled'] as const;
export type ReviewFilter = (typeof reviewFilters)[number];

export const REVIEW_PAGE_SIZE = 50;

/** `GET /api/review?filter=&page=`. */
export const reviewQueueQuerySchema = z.strictObject({
  filter: z.enum(reviewFilters).default('all'),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
export type ReviewQueueQuery = z.infer<typeof reviewQueueQuerySchema>;

const datetime = z.iso.datetime({ offset: true });

export const reviewItemSchema = z.object({
  enrichmentId: z.number().int(),
  personId: z.number().int(),
  login: z.string(),
  createdAt: datetime,
  modelDeclared: z.string().nullable(),
  /** `payload.summary`; the rest of the payload and the dossier are not read by the queue. */
  summary: z.string(),
  agentReasons: z.array(agentReviewReasonSchema),
  serverReasons: z.array(z.enum(serverReviewChecks)),
});
export type ReviewItem = z.infer<typeof reviewItemSchema>;

export const reviewCountsSchema = z.object({
  all: z.number().int(),
  agent: z.number().int(),
  server: z.number().int(),
  sampled: z.number().int(),
});
export type ReviewCounts = z.infer<typeof reviewCountsSchema>;

export const reviewQueueViewSchema = z.object({
  items: z.array(reviewItemSchema),
  counts: reviewCountsSchema,
  page: z.number().int(),
  pageSize: z.number().int(),
});
export type ReviewQueueView = z.infer<typeof reviewQueueViewSchema>;

/** The answer of `POST /api/enrichments/{id}/validate`, `/hide` and `/relaunch`. */
export const reviewDecisionViewSchema = z.object({
  enrichmentId: z.number().int(),
  personId: z.number().int(),
  reviewState: z.enum(reviewStates),
  enrichState: z.enum(enrichStates),
});
export type ReviewDecisionView = z.infer<typeof reviewDecisionViewSchema>;

/** The largest `bigint` of Postgres (2^63 − 1). */
const BIGINT_MAX = 9_223_372_036_854_775_807n;

/**
 * `:id` of `GET /api/enrichments/{id}` and of the three decisions: a
 * positive `bigint`, otherwise `validation` (fiche 15). Kept as its decimal
 * text, never converted to a `number` by the schema: an id beyond
 * `MAX_SAFE_INTEGER` stays a valid `bigint`, then `lookupEnrichmentId`
 * answers it `not_found` without a query (model §2).
 */
export const enrichmentIdParamSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/, { message: 'a positive integer', abort: true })
  .refine((id) => BigInt(id) <= BIGINT_MAX, 'at most 2^63 - 1');

/**
 * The id to look up, from the decimal text of `enrichmentIdParamSchema`
 * (model §2, fiche 15): a `number` up to `Number.MAX_SAFE_INTEGER`, null
 * beyond. The route answers `not_found` for null before any lookup, without
 * a query: `enrichments.id` is read as a `number` (Drizzle `mode: 'number'`),
 * so no row beyond can be read back exactly.
 */
export function lookupEnrichmentId(id: string): number | null {
  return BigInt(id) <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(id) : null;
}

/**
 * A source of a dossier as the console shows it (fiche 15, « Lire un
 * cas »): its address, its provenance, its notes, the hints of a search
 * result, the address of an image (never loaded; absent as soon as
 * `instance_settings.fixture` is set) or why it was removed.
 */
export const dossierSourceViewSchema = z.object({
  sourceId: z.string(),
  url: z.string(),
  kind: z.enum(sourceKinds),
  notes: z.string(),
  matchedOn: z.array(z.enum(matchHints)),
  /** Absent without an image, and as soon as `instance_settings.fixture` is set (fiches 15 and 20). */
  imageUrl: z.string().optional(),
  imageRejected: z.enum(imageRejections).nullable(),
});

/**
 * The dossier of an enrichment as the console shows it (fiches 15 and 20):
 * pages attempted and read, sources in the order of their `source_id`,
 * emails with their page (`EnrichmentView` only: the fiche shows the
 * addresses by its list of emails), `emailsTruncated`, public accounts with
 * their page, the web searches (#145: absent for a dossier stored before
 * #145, `[]` when none was made; shown as plain text).
 */
export const dossierViewSchema = z.object({
  pagesAttempted: z.array(z.string()),
  pagesVisited: z.array(z.string()),
  sources: z.array(dossierSourceViewSchema),
  emailsTruncated: z.boolean(),
  publicAccounts: z.array(z.object({ type: z.enum(publicAccountTypes), url: z.string(), sourceUrl: z.string() })),
  searches: z.array(z.object({ query: z.string(), used: z.boolean() })).optional(),
});
export type DossierView = z.infer<typeof dossierViewSchema>;

/** A value of a fact of an enrichment, with the source it cites and its label at the version of the enrichment. */
const enrichmentFactValueSchema = z.object({
  /** The raw value: `true` / `false`, a text, an option key. */
  value: z.union([z.boolean(), z.string()]),
  /** The label of the option at the version of the enrichment; the text itself otherwise. */
  display: z.string(),
  sourceId: z.string(),
});

/**
 * `EnrichmentView` (fiche 15, « Lire un cas », v16): an enrichment read
 * whole, whatever its `review_state`, by `GET /api/enrichments/{id}`; REST
 * only, the MCP never uses it. Its facts in the order of **its**
 * configuration version, with the labels of that version; its profile
 * scores with the name of the profile at the version of its snapshot; its
 * dossier, emails included save the addresses removed from the person
 * (E21); the places of the codes of `server_review` (`findings`).
 */
export const enrichmentViewSchema = z.object({
  enrichmentId: z.number().int(),
  personId: z.number().int(),
  login: z.string(),
  createdAt: datetime,
  modelDeclared: z.string().nullable(),
  configVersion: z.number().int(),
  reviewState: z.enum(reviewStates),
  confidence: z.enum(['high', 'medium', 'low']),
  summary: z.string(),
  agentReasons: z.array(agentReviewReasonSchema),
  serverReasons: z.array(z.enum(serverReviewChecks)),
  employer: z.union([
    z.literal('unknown'),
    z.object({ name: z.string(), domain: z.string().nullable(), sourceId: z.string() }),
  ]),
  facts: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      type: z.string(),
      scope: z.enum(['person', 'company']),
      state: z.enum(['known', 'unknown']),
      values: z.array(enrichmentFactValueSchema),
    }),
  ),
  profiles: z.array(
    z.object({
      profileId: z.number().int(),
      /** The name of the profile at the version of the snapshot of the enrichment. */
      name: z.string(),
      version: z.number().int().nullable(),
      level: z.enum(profileLevels),
      reason: z.string().nullable(),
    }),
  ),
  dossier: dossierViewSchema
    .extend({ emails: z.array(z.object({ email: z.string(), sourceUrl: z.string() })) })
    .nullable(),
  findings: z.array(
    z.object({
      code: z.enum(serverReviewChecks),
      sources: z.array(z.string()),
      fields: z.array(z.string()),
    }),
  ),
});
export type EnrichmentView = z.infer<typeof enrichmentViewSchema>;

/**
 * What replaces an address removed by the owner (E21) in a text of a view:
 * it appears nowhere (fiche 20). The spec writes the marker « [adresse
 * retirée] »; the data of the api are in English (#71), the console shows
 * its own text.
 */
export const REMOVED_EMAIL_MASK = '[email removed]';
/** What replaces the address of an image in a text, as soon as `instance_settings.fixture` is set (fiche 15). */
export const IMAGE_MASK = '[image hidden]';

/** What the views of a person and of an enrichment leave out (fiches 15 and 20). */
export interface DossierViewOptions {
  /** `instance_settings.fixture` set (mode démo included): no `imageUrl`, no address of an image anywhere. */
  fixture: boolean;
  /** `email_norm` of the addresses removed from the person (E21): never shown, in no text. */
  removedEmails: ReadonlySet<string>;
  /**
   * With fictitious data, the addresses of the images of the stored dossiers
   * of the view (`dossierImageUrls`): masked in every text of the answer,
   * `summary` included (T15.17, T20.17).
   */
  imageUrls?: ReadonlySet<string>;
}

/** The addresses of the images of a stored dossier, kept or not (what `scrubView` masks with fictitious data). */
export function dossierImageUrls(dossier: Pick<StoredCrawlDossier, 'sources'>): Set<string> {
  return new Set(
    dossier.sources.flatMap((source) =>
      source.image_url === undefined || source.image_url === '' ? [] : [source.image_url],
    ),
  );
}

/** A pattern per address of an image, with fictitious data only. */
function imagePatterns(options: DossierViewOptions): Array<[RegExp, string]> {
  if (!options.fixture) return [];
  return [...(options.imageUrls ?? [])]
    .filter((url) => url !== '')
    .map((url): [RegExp, string] => [new RegExp(escapeRegExp(url), 'g'), IMAGE_MASK]);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The rule of confidentiality (precision 151, decision of the review of
 * step 9): a removed address is masked unless a letter, a digit or one of
 * `. _ - +` precedes it; any other character (quotes, `&`, `=`, `/`, `?`,
 * `#`, a space, punctuation) or the start of the text is a delimiter.
 * Masking too much is accepted (`o'alice@x`, `x&alice@x`), never too little.
 */
const BEFORE = '(?<![\\p{L}\\p{N}._+-])';

/** A pattern per address removed: the whole address, whatever its case, `%40` for its at sign included. */
function removedEmailPatterns(removedEmails: ReadonlySet<string>): Array<[RegExp, string]> {
  const patterns: Array<[RegExp, string]> = [];
  for (const email of removedEmails) {
    const at = email.lastIndexOf('@');
    if (at <= 0) continue;
    // The whole address only: not the end of a longer local part, nor the start of a longer domain.
    const pattern = `${BEFORE}${escapeRegExp(email.slice(0, at))}(?:@|%40)${escapeRegExp(email.slice(at + 1))}(?![\\p{L}\\p{N}-]|\\.[\\p{L}\\p{N}])`;
    patterns.push([new RegExp(pattern, 'giu'), REMOVED_EMAIL_MASK]);
  }
  return patterns;
}

/**
 * A whole view (`PersonView`, `EnrichmentView`) as the console receives it
 * (fiches 15 and 20): each address removed from the person replaced in every
 * text, at any depth (bio, summary, notes of the team, values, reasons,
 * dossier); with fictitious data, no key `imageUrl` and no address of an
 * image of the dossiers (`imageUrls`) in any text, `summary` included.
 */
export function scrubView<T>(value: T, options: DossierViewOptions): T {
  // The addresses of the images first: an image URL that holds a removed address is masked whole (revue de l'étape 5).
  const patterns = [...imagePatterns(options), ...removedEmailPatterns(options.removedEmails)];
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return patterns.reduce((current, [pattern, mask]) => current.replace(pattern, () => mask), node);
    }
    if (Array.isArray(node)) return node.map(visit);
    if (typeof node === 'object' && node !== null) {
      return Object.fromEntries(
        Object.entries(node)
          .filter(([key]) => !(options.fixture && key === 'imageUrl'))
          .map(([key, item]) => [key, visit(item)]),
      );
    }
    return node;
  };
  return visit(value) as T; // the same shape: strings replaced by strings, only `imageUrl` (optional) dropped
}

/**
 * The texts of a dossier as the console shows them: each address removed
 * by the owner replaced whole, whatever its case, `%40` for its at sign
 * included; with fictitious data, each address of an image of the dossier.
 */
function scrubber(dossier: StoredCrawlDossier, options: DossierViewOptions): (text: string) => string {
  const imageUrls = new Set([...(options.imageUrls ?? []), ...dossierImageUrls(dossier)]);
  const replacements = [...imagePatterns({ ...options, imageUrls }), ...removedEmailPatterns(options.removedEmails)];
  return (text) => replacements.reduce((current, [pattern, mask]) => current.replace(pattern, () => mask), text);
}

/**
 * A stored dossier as the console shows it (`EnrichmentView`; `PersonView`
 * without its `emails`): an address removed from the person appears nowhere,
 * neither in the emails nor in a note, an URL or a page (E21, fiche 20);
 * `imageUrl` is absent without an image, for an image set aside and with
 * fictitious data, where no text holds the address of an image either
 * (fiches 15 and 20).
 */
export function dossierView(
  dossier: StoredCrawlDossier,
  options: DossierViewOptions,
): DossierView & { emails: Array<{ email: string; sourceUrl: string }> } {
  const scrub = scrubber(dossier, options);
  return {
    pagesAttempted: dossier.pages_attempted.map(scrub),
    pagesVisited: dossier.pages_visited.map(scrub),
    sources: dossier.sources.map((source) => ({
      sourceId: source.source_id,
      url: scrub(source.url),
      kind: source.kind,
      notes: scrub(source.notes),
      matchedOn: source.matched_on ?? [],
      // An image set aside (`image_rejected`, fiche 15, v16) is never shown, even if an address was kept with it.
      ...(options.fixture || source.image_url === undefined || source.image_rejected !== undefined
        ? {}
        : { imageUrl: scrub(source.image_url) }),
      imageRejected: source.image_rejected ?? null,
    })),
    emailsTruncated: dossier.emails_truncated,
    publicAccounts: dossier.public_accounts.map((account) => ({
      type: account.type,
      url: scrub(account.url),
      sourceUrl: scrub(account.source_url),
    })),
    // #145: the queries masked like every text of the dossier (E21, images of fictitious data); absent before #145.
    ...(dossier.searches === undefined
      ? {}
      : { searches: dossier.searches.map((search) => ({ query: scrub(search.query), used: search.used })) }),
    emails: dossier.emails
      .filter((item) => !options.removedEmails.has(item.email.trim().toLowerCase()))
      .map((item) => ({ email: item.email, sourceUrl: scrub(item.source_url) })),
  };
}

/** `EnrichmentView` as the service parses its answer (fiche 15): the addresses removed and, with fictitious data, the images left out. */
export function enrichmentViewSchemaFor(options: DossierViewOptions) {
  return enrichmentViewSchema.transform((view) => scrubView(view, options));
}

/** An enrichment as `GET /api/enrichments/{id}` reads it (fiche 15, « Lire un cas »). */
export interface EnrichmentRecord {
  id: number;
  personId: number;
  login: string;
  createdAt: Date;
  modelDeclared: string | null;
  configVersion: number;
  /** `{ profile_id: version }` of the snapshot of its lock (`enrichments.profile_versions`). */
  profileVersions: Readonly<Record<string, number>>;
  reviewState: ReviewState;
  agentReview: string | null;
  serverReview: string | null;
  payload: StoredPayload;
  crawlDossier: StoredCrawlDossier | null;
}

/** A target profile at the version of the snapshot of an enrichment: its name then. */
export interface SnapshotProfileName {
  id: number;
  version: number;
  name: string;
}

type EnrichmentFactView = EnrichmentView['facts'][number];

/** The values of a fact of the payload, each with the source it cites and its label at the version of the enrichment. */
function factValues(
  fact: Pick<StoredFact, 'options'> | undefined,
  value: StoredFactValue,
): EnrichmentFactView['values'] {
  const label = (key: string) => fact?.options?.find((option) => option.key === key)?.label ?? key;
  if ('values' in value) {
    return value.values.map((item) =>
      'key' in item
        ? { value: item.key, display: label(item.key), sourceId: item.source }
        : { value: item.value, display: item.value, sourceId: item.source },
    );
  }
  if (!('source' in value)) return [];
  if (typeof value.value === 'boolean') {
    // Provisional: a bool is shown by its value; the console writes it in its language.
    return [{ value: value.value, display: String(value.value), sourceId: value.source }];
  }
  return [
    {
      value: value.value,
      display: fact?.options === undefined ? value.value : label(value.value),
      sourceId: value.source,
    },
  ];
}

const serverChecks: ReadonlySet<string> = new Set(serverReviewChecks);

function isServerReviewCheck(code: string): code is ServerReviewCheck {
  return serverChecks.has(code);
}

function isUnknown(value: StoredFactValue): boolean {
  return 'value' in value && value.value === UNKNOWN_VALUE && !('source' in value);
}

/**
 * `EnrichmentView` before its output schema (fiche 15, « Lire un cas »):
 * the facts in the order of the configuration of **its** version, with the
 * labels of that version (a fact of the payload absent from it, which the
 * exact keys of the saving rule out, comes last under its key); the employer
 * and each value with the `sourceId` it cites; the profile scores with the
 * name of the profile at the version of the snapshot; the dossier (its
 * emails, the removed addresses left out by `dossierView`); `findings`, for
 * the codes of `server_review` only, computed again with the configuration
 * of the enrichment. The service parses it with `enrichmentViewSchemaFor`.
 */
export function buildEnrichmentView(
  record: EnrichmentRecord,
  facts: readonly StoredFact[],
  profiles: readonly SnapshotProfileName[],
  options: DossierViewOptions,
): EnrichmentView {
  const { payload } = record;
  const configured = new Map(facts.map((fact) => [fact.key, fact]));
  const keys = [
    ...facts.map((fact) => fact.key).filter((key) => Object.hasOwn(payload.facts, key)),
    ...Object.keys(payload.facts).filter((key) => !configured.has(key)),
  ];
  const factViews = keys.flatMap((key): EnrichmentFactView[] => {
    const value = payload.facts[key];
    if (value === undefined) return [];
    const fact = configured.get(key);
    return [
      {
        key,
        label: fact?.label ?? key,
        type: fact?.type ?? ('values' in value ? 'list' : 'text'),
        scope: fact?.scope ?? 'person',
        state: isUnknown(value) ? 'unknown' : 'known',
        values: factValues(fact, value),
      },
    ];
  });
  const names = new Map(profiles.map((profile) => [`${profile.id}:${profile.version}`, profile.name]));
  const profileViews = Object.entries(payload.profile_scores)
    .map(([id, score]) => {
      const version = record.profileVersions[id] ?? null;
      return {
        profileId: Number(id),
        // Provisional: a profile is never deleted (archived only); its id stands for a name that cannot be read.
        name: names.get(`${id}:${version}`) ?? `#${id}`,
        version,
        level: score.level,
        reason: score.reason ?? null,
      };
    })
    // Provisional: the profiles by id (the fiche gives no order).
    .sort((a, b) => a.profileId - b.profileId);
  const dossier = record.crawlDossier;
  const findings = reviewFindings(
    payload,
    dossier ?? { sources: [] },
    facts.map((fact) => ({ key: fact.key, scope: fact.scope, type: fact.type })),
    record.serverReview,
  );
  return {
    enrichmentId: record.id,
    personId: record.personId,
    login: record.login,
    createdAt: record.createdAt.toISOString(),
    modelDeclared: record.modelDeclared,
    configVersion: record.configVersion,
    reviewState: record.reviewState,
    confidence: payload.confidence,
    summary: payload.summary,
    agentReasons: splitReasons(record.agentReview),
    serverReasons: splitReasons(record.serverReview).filter(isServerReviewCheck),
    employer:
      payload.employer === UNKNOWN_VALUE
        ? 'unknown'
        : { name: payload.employer.name, domain: payload.employer.domain, sourceId: payload.employer.source },
    facts: factViews,
    profiles: profileViews,
    dossier: dossier === null ? null : dossierView(dossier, options),
    findings: findings.map((finding) => ({ code: finding.code, sources: finding.sources, fields: finding.fields })),
  };
}
