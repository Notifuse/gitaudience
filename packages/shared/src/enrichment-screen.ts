import { z } from 'zod';
import { confidences, profileLevels } from './enrichment.js';
import { enrichStates } from './lifecycle.js';
import { listFactSchema } from './people.js';
import { enrichmentPhases, syncRunStatuses } from './sync.js';

/**
 * `GET /api/enrichment` (fiche 14, v16, ratification of the maquettes v2):
 * the screen Enrichissement in one read, in one snapshot. No email, no name,
 * no free text of a person or of an enrichment: the `login` only (E21:
 * nothing to mask).
 */

const count = z.number().int().min(0);
const id = z.number().int().positive();
const datetime = z.iso.datetime({ offset: true });

/** No parameter: any one is refused (`validation`). */
export const enrichmentScreenQuerySchema = z.strictObject({});

/**
 * A row of a person (calibration and latest enrichments): four values read
 * raw in the enrichment of the row (`enrichments.payload` and
 * `crawl_dossier` as stored: the work of the agent, without the
 * corrections); all four null without an enrichment.
 */
export const enrichmentScreenRowSchema = z.object({
  personId: id,
  login: z.string(),
  /**
   * The values of the fact `roles` of the payload, in the form of a fact of
   * the list (option keys, `removed` when one is no longer a published
   * option); null when the published configuration has no fact `roles` of
   * type `multi` and scope `person`, or without an enrichment.
   */
  roles: listFactSchema.nullable(),
  /**
   * The score of the agent for the first active profile (`display_order`):
   * `level` null when the enrichment has none; `stale` when its version in
   * `enrichments.profile_versions` is below the `current_version` of the
   * profile. Null without an active profile, or without an enrichment.
   */
  profile: z.object({ profileId: id, level: z.enum(profileLevels).nullable(), stale: z.boolean() }).nullable(),
  confidence: z.enum(confidences).nullable(),
  /** The number of sources of the dossier (0 to 8). */
  sources: count.nullable(),
});
export type EnrichmentScreenRow = z.infer<typeof enrichmentScreenRowSchema>;

export const enrichmentScreenViewSchema = z.object({
  phase: z.enum(enrichmentPhases),
  /** `instance_settings.enrichment_opened_at`; null before the launch (« — » in phase `open` without a date). */
  openedAt: datetime.nullable(),
  /** The published version, null before the first publication. */
  configVersion: id.nullable(),
  /** The partition of the audience by state: the same function and figures as the KPI of the dashboard (fiche 18). */
  progress: z.object({
    audience: count,
    enriched: count,
    pending: count,
    toReview: count,
    skipped: count,
    error: count,
  }),
  calibration: z.object({
    /** The seed is set (`calibrationDrawn` of the onboarding, fiche 21). */
    drawn: z.boolean(),
    /** The people `people.calibration` (50 at most, 0 before the draw). */
    count,
    /** Those people, `first_starred_at DESC`, `id DESC`. */
    people: z.array(enrichmentScreenRowSchema.extend({ enrichState: z.enum(enrichStates) })),
  }),
  /** The 20 latest enrichments not hidden of people of the audience, the most recent first. */
  recent: z.array(
    enrichmentScreenRowSchema.extend({
      enrichmentId: id,
      createdAt: datetime,
      reviewState: z.enum(['ok', 'validated', 'to_review']),
    }),
  ),
  /** The people E11 aims at now, by cause (one may count in several), and their total without duplicate. */
  requalify: z.object({ configOutdated: count, profileMissing: count, profileOutdated: count, total: count }),
  /** The last pass `bulk` of a requalification, or null. */
  lastRequalification: z
    .object({
      runId: id,
      status: z.enum(syncRunStatuses),
      expected: count.nullable(),
      done: count,
      startedAt: datetime,
      /** `outdated` for a pass stopped « à relancer », null otherwise. */
      stopped: z.literal('outdated').nullable(),
    })
    .nullable(),
});
export type EnrichmentScreenView = z.infer<typeof enrichmentScreenViewSchema>;
