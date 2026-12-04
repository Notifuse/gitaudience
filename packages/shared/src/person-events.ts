import { z } from 'zod';
import { agentSkipReasons, initialReviewStates, type PersonEventKind } from './lifecycle.js';
import { overrideKeySchema } from './overrides.js';

/**
 * `person_events.detail` (model §2.3: JSON, a union discriminated by
 * `kind`, strict objects): what identifies the event (the enrichment, the
 * reason, the corrected key), never a value of the profile, of the payload
 * or of the dossier; no address is ever copied there.
 */
const enrichmentId = z.number().int().positive();

/**
 * The profile fields whose change triggers E10 and moves `profile_updated_at`
 * (model §2.2, §3), in this order.
 */
export const trackedProfileFields = ['company', 'blog', 'bio', 'location', 'email'] as const;
export type TrackedProfileField = (typeof trackedProfileFields)[number];

/** Names of the changed fields (#81): at least one, no duplicate, in the order of `trackedProfileFields`. */
const changedFields = z
  .array(z.enum(trackedProfileFields))
  .min(1)
  .refine((fields) => {
    let previous = -1;
    for (const name of fields) {
      const rank = trackedProfileFields.indexOf(name);
      if (rank <= previous) return false;
      previous = rank;
    }
    return true;
  }, 'fields must be distinct, in the order company, blog, bio, location, email');

export const personEventDetailSchemas = {
  profile_changed: z.strictObject({ fields: changedFields }),
  enriched: z.strictObject({ enrichment_id: enrichmentId, review_state: z.enum(initialReviewStates) }),
  // Provisional (revue de l'étape 4): the lock_id of the skip, so that a replay of skip_person finds its own reason.
  skipped: z.strictObject({ skip_reason: z.enum(agentSkipReasons), lock_id: z.uuid() }),
  failed: z.strictObject({}),
  validated: z.strictObject({ enrichment_id: enrichmentId }),
  hidden: z.strictObject({ enrichment_id: enrichmentId }),
  relaunched: z.strictObject({}),
  /** The corrected key of v16 (`employer`, `facts.<key>`, `profiles.<profile_id>`, `company_facts`), never the value. */
  overridden: z.strictObject({ field: overrideKeySchema }),
  override_removed: z.strictObject({ field: overrideKeySchema }),
  suspect_marked: z.strictObject({ suspect_override: z.boolean().nullable() }),
  /** E21 (v16, #109): never the address. */
  email_removed: z.strictObject({}),
  /** E22 (v17, #120): excess enrichment trimmed beyond the 500 most recent. */
  enrichment_trimmed: z.strictObject({}),
} as const satisfies Record<PersonEventKind, z.ZodType>;

export type PersonEventDetail<K extends PersonEventKind> = z.infer<(typeof personEventDetailSchemas)[K]>;

/** A row of `person_events` as it is written: its kind and its detail, checked together. */
export const personEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('profile_changed'), detail: personEventDetailSchemas.profile_changed }),
  z.strictObject({ kind: z.literal('enriched'), detail: personEventDetailSchemas.enriched }),
  z.strictObject({ kind: z.literal('skipped'), detail: personEventDetailSchemas.skipped }),
  z.strictObject({ kind: z.literal('failed'), detail: personEventDetailSchemas.failed }),
  z.strictObject({ kind: z.literal('validated'), detail: personEventDetailSchemas.validated }),
  z.strictObject({ kind: z.literal('hidden'), detail: personEventDetailSchemas.hidden }),
  z.strictObject({ kind: z.literal('relaunched'), detail: personEventDetailSchemas.relaunched }),
  z.strictObject({ kind: z.literal('overridden'), detail: personEventDetailSchemas.overridden }),
  z.strictObject({ kind: z.literal('override_removed'), detail: personEventDetailSchemas.override_removed }),
  z.strictObject({ kind: z.literal('suspect_marked'), detail: personEventDetailSchemas.suspect_marked }),
  z.strictObject({ kind: z.literal('email_removed'), detail: personEventDetailSchemas.email_removed }),
  z.strictObject({ kind: z.literal('enrichment_trimmed'), detail: personEventDetailSchemas.enrichment_trimmed }),
]);
export type PersonEvent = z.infer<typeof personEventSchema>;
