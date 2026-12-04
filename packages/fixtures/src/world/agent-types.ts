import type { AgentSkipReason, UNKNOWN_VALUE } from '@gitaudience/shared';

/**
 * The types of the agent of the world (fiche 23, v16 #106 to #109), apart
 * from `agent.ts` so that the types of the world (`types.ts`) read them
 * without a cycle.
 */

/** The `bool` facts of the person in the world configurations (v1, and `active_oss_contributor` of the v2). */
export const BOOL_FACTS = ['decision_maker', 'expressed_need', 'blog_or_talks', 'active_oss_contributor'] as const;
export type BoolFact = (typeof BOOL_FACTS)[number];

/** A value of a `bool` fact: written on a page (`true`, `false`), or not found. */
export type Tri = boolean | typeof UNKNOWN_VALUE;

/** The values of the `company` facts of an employer (fiche 23: drawn by employer, copied to each of its people). */
export interface EmployerFacts {
  competitor_tool: string[] | typeof UNKNOWN_VALUE;
  company_stage: 'startup' | 'scaleup' | 'established' | typeof UNKNOWN_VALUE;
  self_hosted: Tri;
  main_product: string;
  has_public_api: Tri;
}

/** The pages of the personal site the crawler may read, under `https://<login>.example/` (fiche 23). */
export const SITE_PAGES = ['about', 'blog', 'talks', 'cv', 'now'] as const;
export type SitePage = (typeof SITE_PAGES)[number];

/** What the agent can find about a person (not the person's profile, which the sync reads). */
export interface WorldTruth {
  /** `roles`: the first role, and a distinct second one for 30 % of the known first roles; empty when unknown. */
  roles: string[];
  bools: Record<BoolFact, Tri>;
  /** `headline` (`text`, person, #129): one of the 16 generic technical taglines (60 %) or `'unknown'` (40 %). */
  headline: string;
  /** The pages of the site read besides `about`, in order (at most 3). */
  pages: SitePage[];
  /** The addresses the crawler sees, each on a page of the site. */
  emails: Array<{ email: string; page: SitePage }>;
  /** More than 10 addresses were seen: 10 kept (fiche 23, `emails_truncated`). */
  emailsTruncated: boolean;
  /** The confidence of the decider when nothing sends the answer to review. */
  confidence: 'high' | 'medium';
}

/**
 * How a `save` answer goes to review (fiche 23): by the answer itself; `sampled` comes from the lock_id. The answer
 * built for a profile without any lead (`empty_profile`, #145) goes to no review: its low confidence and its flag
 * `sparse_profile` are ignored by the server. The answer built for a company account (`company_account`, #148)
 * describes its founder named by the website of the company and goes to review by its flag.
 */
export const saveMotives = [
  'low_confidence',
  'flag',
  'evidence_not_admissible',
  'company_fact_without_employer',
  'insufficient_research',
  'empty_profile',
  'company_account',
] as const;
export type SaveMotive = (typeof saveMotives)[number];

/**
 * An answer of the agent of the world to a lock: a `save` (dossier then
 * payload, rendered for the snapshot of the lock), a skip, or three schema
 * refusals (E4, E4, E5).
 */
export type WorldAnswer =
  | { kind: 'save'; motive: SaveMotive | null; model: string }
  | { kind: 'skip'; reason: AgentSkipReason }
  | { kind: 'refuse' };
