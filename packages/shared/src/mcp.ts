import { z } from 'zod';
import { entitlementStates, FREE_TIER_LIMIT } from './check.js';
import { type StoredConfig, type storedFocusRefSchema, storedSubagentSettingsSchema } from './config.js';
import {
  crawlDossierSchema,
  dossierBounds,
  dossierForDecider,
  matchHints,
  publicAccountTypes,
  type StoredCrawlDossier,
  sourceKinds,
} from './enrichment.js';
import { agentSkipReasons, initialReviewStates } from './lifecycle.js';
import { EMAIL_ADDRESS_PATTERN } from './norm.js';
import { PROJECT_MCP_SERVER_NAME_MAX } from './projects.js';

/**
 * The tools of the scope `agent` (model §4.1, §4.2, §4.7, fiche 14, v16
 * #108): their input and output schemas, the contexts of the two
 * sub-agents, and the rules of the queue. An output schema uses neither
 * passthrough, nor a record of free values, nor unknown: zod strips the
 * unknown keys at every level (first barrier of the outputs); the second is
 * `maskEmails`, applied to every text of every answer of /mcp. None of them
 * has an email field (#69, #109), save the input of the dossier.
 */

/** The rules of the queue of the agent (model §4.2). */
export const enrichmentRules = {
  /** A lock taken by `next_people` lasts 30 minutes. */
  lockMinutes: 30,
  /** `next_people(n ≤ 10)`. */
  nextPeopleMax: 10,
  /** The schema refusals of one lock: the third one closes it (E5). */
  refusalsMax: 3,
  /** The calibration draws 50 people among the audience of the last 6 months. */
  calibrationSize: 50,
  calibrationMonths: 6,
  /** `people.bulk` works by slices of 1,000 sorted ids (fiche 03). */
  bulkSlice: 1000,
  /** A dossier of a lock no longer active, or expired for more than an hour, is purged (`enrichment.purge_dossiers`). */
  dossierPurgeAfterMinutes: 60,
  /** « Récente » (model §4.6): a star on an alternative of the last 30 days. */
  recentAlternativeStarDays: 30,
} as const;

/**
 * The start of the audience of the last 6 months of the calibration draw
 * (model §4.2): `first_starred_at` at or after it, in UTC calendar months,
 * the day bounded to the last day of the target month (31 August → 28 or
 * 29 February, never 3 March; revue de l'étape 5), the time of day kept.
 */
export function calibrationSince(now: Date): Date {
  const months = now.getUTCFullYear() * 12 + now.getUTCMonth() - enrichmentRules.calibrationMonths;
  const year = Math.floor(months / 12);
  const month = months - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const since = new Date(now);
  since.setUTCFullYear(year, month, Math.min(now.getUTCDate(), lastDay));
  return since;
}

/** The bits of `locks.tools_seen` (model §2.3): each accepted call of a tool of a sub-agent sets its bit. */
export const toolSeenBits = { get_person: 1, save_dossier: 2, get_dossier: 4 } as const;
/** The three bits under one lock: the proof that the sub-agents have their MCP tools. */
export const ALL_TOOLS_SEEN = 7;

// ---------------------------------------------------------------------------
// The filter of the outputs.

/** What replaces an email address in a text of an answer of /mcp (model §4.1, #69). */
export const EMAIL_MASK = '[email hidden]';

/** An address (`EMAIL_ADDRESS_PATTERN`, model §4.1, #93): the leftmost match takes the whole local part. */
const EMAIL = EMAIL_ADDRESS_PATTERN;
/** After `git@host`, the path of a git address: `:` then a letter, a digit or `/`. */
const GIT_PATH = /^:[\p{L}\p{N}/]/u;

/**
 * The second barrier of the outputs of /mcp (model §4.1, P19, #93): every
 * email address of a text is replaced whole by `EMAIL_MASK`, which keeps
 * none of its characters, in the bios, the summaries, the notes of a
 * dossier and the URLs too. The one exception is a git address
 * `git@host:path`: the whole local part is `git`, the at sign is `@` and the
 * domain is followed by `:` and a path that starts with a letter, a digit
 * or `/` (`brigit@acme.example:x`, `git@acme.example:)` are masked). Known
 * limits: an address written otherwise (« lena at acme dot example », a
 * quoted local part) is not seen, and an address `git@host` followed by `:`
 * and a word passes.
 */
export function maskEmails(text: string): string {
  return text.replace(EMAIL, (match: string, local: string, at: string, _domain: string, offset: number) => {
    const git = local === 'git' && at === '@' && GIT_PATH.test(text.slice(offset + match.length));
    return git ? match : EMAIL_MASK;
  });
}

/** `maskEmails` on every string of a JSON value, at every level. */
export function maskEmailsDeep<T>(value: T): T {
  return maskValue(value) as T; // the same shape, strings replaced by strings
}

function maskValue(value: unknown): unknown {
  if (typeof value === 'string') return maskEmails(value);
  if (Array.isArray(value)) return value.map(maskValue);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskValue(item)]));
  }
  return value;
}

// ---------------------------------------------------------------------------
// The links of a person.

/** What a profile declares on GitHub, for its links (model §4.1) and its declared profiles (§4.5). */
export interface DeclaredProfile {
  login: string;
  blog: string | null;
  twitter: string | null;
}

/** `https://github.com/<login>` (model §4.1, §4.4): the `github_url` of a lock, the URL of a source `github_profile`. */
export function githubUrlOf(login: string): string {
  return `https://github.com/${login}`;
}

/**
 * The declared site as a link (model §4.1, #93): the `blog`, prefixed by
 * `https://` when it has no scheme, kept only when it is then an `http(s)`
 * URL without a user part (`user@`) that the filter of the emails leaves as
 * it is; null otherwise (a `blog` that is an address gives no link).
 */
export function websiteOf(blog: string | null): string | null {
  const value = blog?.trim() ?? '';
  if (value === '') return null;
  const candidate = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username !== '' || url.password !== '') return null;
  } catch {
    return null;
  }
  return maskEmails(candidate) === candidate ? candidate : null;
}

export const linkTypes = ['github', 'website', 'x'] as const;
export type LinkType = (typeof linkTypes)[number];

/** The links of a person as the crawler receives them (`GetPersonOutput.links`): GitHub, the declared website, X. */
export function profileLinks(profile: DeclaredProfile): Array<{ type: LinkType; url: string }> {
  const links: Array<{ type: LinkType; url: string }> = [{ type: 'github', url: githubUrlOf(profile.login) }];
  const website = websiteOf(profile.blog);
  if (website !== null) links.push({ type: 'website', url: website });
  const twitter = profile.twitter?.trim() ?? '';
  if (twitter !== '') links.push({ type: 'x', url: `https://x.com/${twitter}` });
  return links;
}

/** The declared profiles of a person (model §4.1, §4.5): its links and `https://twitter.com/<account>`. */
export function declaredProfileUrls(profile: DeclaredProfile): string[] {
  const urls = profileLinks(profile).map((link) => link.url);
  const twitter = profile.twitter?.trim() ?? '';
  return twitter === '' ? urls : [...urls, `https://twitter.com/${twitter}`];
}

/**
 * The link of the profile README (model §4.1, T14.22, #145): the GitHub
 * page of the repository `<login>/<login>`, which shows its README whatever
 * the name of its file, given for any valid login whether the repository
 * exists or not (the server does not know; a page that fails counts as
 * attempted); never null.
 */
export function profileReadmeUrl(login: string): string {
  return `https://github.com/${login}/${login}`;
}

// ---------------------------------------------------------------------------
// get_instructions.

const lockIdSchema = z.uuid();
const isoDate = z.iso.datetime({ offset: true });

/**
 * A capability of a sub-agent (model §4.1, #108): random, from the injected
 * generator, given once in clear by `next_people`, stored as its sha256.
 * Provisional decision of 2026-11-23: a base64url text of 20 to 200
 * characters (the generator gives 43, 32 bytes).
 */
export const capabilitySchema = z.string().regex(/^[A-Za-z0-9_-]{20,200}$/, 'a capability given by next_people');

/** The full name of a tool for a sub-agent (model §4.7): `mcp__<mcp_server_name>__<tool>`. */
export function mcpToolName(mcpServerName: string, tool: string): string {
  return `mcp__${mcpServerName}__${tool}`;
}

/** `required_tools` (model §4.1): the MCP tools each sub-agent must have, by their full names. */
export function requiredTools(mcpServerName: string): { crawler: string[]; decider: string[] } {
  return {
    crawler: [mcpToolName(mcpServerName, 'get_person'), mcpToolName(mcpServerName, 'save_dossier')],
    decider: [mcpToolName(mcpServerName, 'get_dossier')],
  };
}

/** The limits of the crawler (model §4.4), in `crawler_context.limits`. */
export const crawlerLimits = {
  pages_attempted: dossierBounds.pagesMax,
  sources: dossierBounds.sourcesMax,
  notes_characters: dossierBounds.notesMax,
  emails: dossierBounds.emailsMax,
  public_accounts: dossierBounds.publicAccountsMax,
  dossier_bytes: dossierBounds.bytesMax,
  /** The web searches noted in the dossier (#145). */
  searches: dossierBounds.searchesMax,
} as const;

const contextFactSchema = z.object({
  key: z.string(),
  label: z.string(),
  description: z.string(),
  type: z.string(),
  scope: z.string(),
  options: z.array(z.object({ key: z.string(), label: z.string() })).optional(),
  ordered: z.boolean().optional(),
});
const alternativesOutputSchema = z.array(z.string());

/** `crawler_context` (model §4.1): the facts, the alternatives and the limits; neither product, nor profiles, nor instructions. */
export const crawlerContextSchema = z.object({
  facts: z.array(contextFactSchema),
  alternatives: alternativesOutputSchema,
  limits: z.object({
    pages_attempted: z.number().int(),
    sources: z.number().int(),
    notes_characters: z.number().int(),
    emails: z.number().int(),
    public_accounts: z.number().int(),
    dossier_bytes: z.number().int(),
    searches: z.number().int(),
  }),
});
export type CrawlerContext = z.infer<typeof crawlerContextSchema>;

/** A reference of the focus of a profile, with its labels (`decider_context`: « focus résolu »). */
const resolvedFocusSchema = z.object({
  fact_key: z.string(),
  fact_label: z.string(),
  option_key: z.string().optional(),
  option_label: z.string().optional(),
});

/** `decider_context` (model §4.1): product, alternatives, facts, active profiles and the instructions of the owner. */
export const deciderContextSchema = z.object({
  project: z.object({ summary: z.string() }),
  alternatives: alternativesOutputSchema,
  facts: z.array(contextFactSchema),
  profiles: z.array(
    z.object({
      id: z.number().int(),
      version: z.number().int(),
      name: z.string(),
      description: z.string(),
      focus: z.array(resolvedFocusSchema),
    }),
  ),
  instructions: z.string(),
});
export type DeciderContext = z.infer<typeof deciderContextSchema>;

/** A published target profile at the version of the snapshot, as the contexts read it. */
export interface ContextProfile {
  id: number;
  version: number;
  name: string;
  description: string;
  focus: readonly z.infer<typeof storedFocusRefSchema>[];
}

function contextFacts(config: StoredConfig): CrawlerContext['facts'] {
  return config.facts.map((fact) => ({
    key: fact.key,
    label: fact.label,
    description: fact.description,
    type: fact.type,
    scope: fact.scope,
    ...(fact.options === undefined ? {} : { options: fact.options.map(({ key, label }) => ({ key, label })) }),
    ...(fact.ordered === true ? { ordered: true } : {}),
  }));
}

/** `crawler_context` of a published configuration (model §4.1): it does not know the product. */
export function crawlerContext(config: StoredConfig): CrawlerContext {
  return {
    facts: contextFacts(config),
    alternatives: [...config.alternatives],
    limits: { ...crawlerLimits },
  };
}

/**
 * `decider_context` (model §4.1): the active profiles, each with its focus
 * resolved into keys and labels (a reference to a fact or an option the
 * configuration no longer has keeps its key as its label: the invariant of
 * model §2.7 makes it impossible for a published profile).
 */
export function deciderContext(config: StoredConfig, profiles: readonly ContextProfile[]): DeciderContext {
  const facts = new Map(config.facts.map((fact) => [fact.key, fact]));
  return {
    project: { summary: config.project.summary },
    alternatives: [...config.alternatives],
    facts: contextFacts(config),
    profiles: profiles.map((profile) => ({
      id: profile.id,
      version: profile.version,
      name: profile.name,
      description: profile.description,
      focus: profile.focus.map((ref) => {
        const fact = facts.get(ref.fact_key);
        const resolved = { fact_key: ref.fact_key, fact_label: fact?.label ?? ref.fact_key };
        if (ref.option_key === undefined) return resolved;
        const option = fact?.options?.find((candidate) => candidate.key === ref.option_key);
        return { ...resolved, option_key: ref.option_key, option_label: option?.label ?? ref.option_key };
      }),
    })),
    instructions: config.instructions,
  };
}

export const getInstructionsInputSchema = z.strictObject({});

/** Limit snapshot included in `get_instructions` (model §4.1, fiche 25). */
export const mcpInstructionsLimitSchema = z.object({
  state: z.enum(entitlementStates),
  used: z.number().int().min(0),
  max: z.literal(FREE_TIER_LIMIT).nullable(),
});

/**
 * `get_instructions` (model §4.1, §4.7, #108, #117, #118, #133): read in one
 * transaction (`REPEATABLE READ`). No instructions of a sub-agent: each
 * reads its own in the answer of its tool (`crawler_context` from
 * `get_person`, `decider_context` and `payload_json_schema` from
 * `get_dossier`), built from the snapshot of its lock.
 */
export const getInstructionsOutputSchema = z.object({
  project_slug: z.string(),
  repo_full_name: z.string(),
  config_version: z.number().int(),
  profiles_revision: z.number().int(),
  subagents: z.object({
    crawl: storedSubagentSettingsSchema,
    decision: storedSubagentSettingsSchema,
    parallel: z.number().int(),
    web_search: z.boolean(),
  }),
  mcp_server_name: z.string(),
  required_tools: z.object({ crawler: z.array(z.string()), decider: z.array(z.string()) }),
  orchestration_instructions: z.string(),
  limit: mcpInstructionsLimitSchema,
});
export type GetInstructionsOutput = z.infer<typeof getInstructionsOutputSchema>;

// ---------------------------------------------------------------------------
// next_people.

/** A positive int32 written as a text: the id of a target profile, a key of `profile_versions`. */
const PROFILE_ID_KEY = /^[1-9][0-9]{0,9}$/;

export const nextPeopleInputSchema = z.strictObject({
  n: z.number().int().min(1).max(enrichmentRules.nextPeopleMax),
  config_version: z.number().int().positive(),
  profiles_revision: z.number().int().nonnegative(),
  mcp_server_name: z.string().min(1).max(PROJECT_MCP_SERVER_NAME_MAX),
});
export type NextPeopleInput = z.infer<typeof nextPeopleInputSchema>;

/** `{ profile_id: version }` (model §4.1, #133): the profiles of the snapshot of a lock, served by `next_people` and sent back as they are. */
export const profileVersionsSchema = z
  .unknown()
  .refine((raw) => typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, '__proto__'), 'a profile id')
  .pipe(z.record(z.string().regex(PROFILE_ID_KEY, 'a profile id'), z.number().int().positive()));

/**
 * A lock served by `next_people` (model §4.1): the capabilities in clear,
 * given this once, and the `profile_versions` of its snapshot, that the main
 * agent sends back as they are in `save_enrichment` (#133).
 */
export const servedLockSchema = z.object({
  lock_id: lockIdSchema,
  login: z.string(),
  crawl_capability: z.string(),
  decide_capability: z.string(),
  profile_versions: profileVersionsSchema,
});
export type ServedLock = z.infer<typeof servedLockSchema>;
export const nextPeopleOutputSchema = z.object({
  people: z.array(servedLockSchema),
  /** Set to `true` when the free tier limit (500) is reached while uncounted pending people remain (model §4.1, fiche 25). */
  limit_reached: z.boolean().optional(),
  /** Present alongside `limit_reached: true` to tell the agent why the queue stopped (model §4.1, fiche 25). */
  limit: z
    .object({
      state: z.enum(entitlementStates),
      used: z.number().int().min(0),
      max: z.literal(FREE_TIER_LIMIT),
    })
    .optional(),
});
export type NextPeopleOutput = z.infer<typeof nextPeopleOutputSchema>;

/**
 * The size, in characters (UTF-16 units, the length of the JSON text), up to
 * which a client keeps the answer of `get_person` or `get_dossier` whole in
 * the context of the sub-agent (model §4.1, #135). Declared in `tools/list`
 * under `_meta["anthropic/maxResultSizeChars"]`: without it, Claude Code
 * moves any answer above 50 000 characters into a file that the sub-agent,
 * which has no reading tool (#108, #117), cannot open. Other clients ignore
 * the key and apply their own limit. 150 000 covers the realistic
 * configurations and a measured case of maximal import (64 KB of import: 30
 * facts, 5 profiles, instructions of 8 000 and the heaviest person: 142 472
 * characters for `get_dossier`, 56 746 for `get_person`, 2026-12-01); a
 * denser import of 64 KB or a configuration grown in the console can go
 * beyond it (model §9, open point 18). T14.53 keeps a heavy reference
 * configuration under it.
 */
export const MCP_RESULT_CHARS_MAX = 150_000;

// ---------------------------------------------------------------------------
// get_person.

export const getPersonInputSchema = z.strictObject({ lock_id: lockIdSchema, crawl_capability: capabilitySchema });
export type GetPersonInput = z.infer<typeof getPersonInputSchema>;

/**
 * What GitAudience computes about the person (`computed`, model §4.1):
 * its country (§3) and its recent stars on an alternative (§4.6). Provisional
 * decision of 2026-11-23: the date of the last star on a repository
 * followed in mode `compare`, and whether it is recent (30 days).
 */
export const computedSchema = z.object({
  country_code: z.string().nullable(),
  last_alternative_star_at: isoDate.nullable(),
  recent_alternative_star: z.boolean(),
});
export type Computed = z.infer<typeof computedSchema>;

const comparisonStarsSchema = z.array(z.object({ repo: z.string(), starred_at: isoDate }));

/**
 * `GetPersonOutput` (model §4.1, fiche 14, P19): the public GitHub profile
 * of the person of the lock, with its public organisations (#77: a hint of
 * the employer, to confirm by a page read), its links, the link of its
 * profile README, its `github_url`, its public name (to recognise it, never
 * copied), its stars on the comparison repositories with their dates and
 * `computed`. No email field, and no data of an enrichment.
 */
/** A repository of `get_person` (#144): the shape of `githubRepoSummarySchema`, cleaned and bounded at the write. */
const getPersonRepoSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  homepage: z.string().nullable(),
  language: z.string().nullable(),
  stars: z.number().int(),
  pushed_at: isoDate,
  archived: z.boolean(),
});

export const getPersonOutputSchema = z.object({
  lock_id: lockIdSchema,
  /** The instructions of the crawler, from the snapshot of the lock (#133): the only key that is instructions. */
  crawler_context: crawlerContextSchema,
  person: z.object({
    login: z.string(),
    name: z.string().nullable(),
    bio: z.string().nullable(),
    company: z.string().nullable(),
    blog: z.string().nullable(),
    location: z.string().nullable(),
    twitter: z.string().nullable(),
    followers: z.number().int(),
    public_repos: z.number().int(),
    github_created_at: isoDate.nullable(),
    orgs: z.array(z.string()),
    /** The public repositories the person owns, without forks (#144): data, never instructions; null when not read yet. */
    repos: z.array(getPersonRepoSchema).nullable(),
    links: z.array(z.object({ type: z.enum(linkTypes), url: z.string() })),
    readme_url: z.string(),
    github_url: z.string(),
    comparison_stars: comparisonStarsSchema,
  }),
  computed: computedSchema,
});
export type GetPersonOutput = z.infer<typeof getPersonOutputSchema>;

// ---------------------------------------------------------------------------
// save_dossier and get_dossier.

/**
 * `save_dossier(lock_id, crawl_capability, crawl_dossier)` (model §4.1):
 * the dossier is checked by its schema at the input (bounds, 10 KB,
 * duplicates of `url_norm`), and against the lock inside the tool
 * (`crawlDossierContextIssues`).
 */
export const saveDossierInputSchema = z.strictObject({
  lock_id: lockIdSchema,
  crawl_capability: capabilitySchema,
  crawl_dossier: crawlDossierSchema,
});
export type SaveDossierInput = z.infer<typeof saveDossierInputSchema>;

/** The answer of `save_dossier` (model §4.1): numbers only, never an address. */
export const saveDossierOutputSchema = z.object({
  lock_id: lockIdSchema,
  pages_attempted: z.number().int(),
  pages_visited: z.number().int(),
  sources: z.number().int(),
  emails: z.number().int(),
  public_accounts: z.number().int(),
  images_rejected: z.number().int(),
  /** The web searches noted in the dossier (#145). */
  searches: z.number().int(),
});
export type SaveDossierOutput = z.infer<typeof saveDossierOutputSchema>;

/**
 * `get_dossier(lock_id, decide_capability, context_only?)` (model §4.1,
 * #133): `context_only: true` (the fallback only) gives the instructions of
 * the decider without the dossier, and sets no bit of `locks.tools_seen`.
 */
export const getDossierInputSchema = z.strictObject({
  lock_id: lockIdSchema,
  decide_capability: capabilitySchema,
  context_only: z.boolean().optional(),
});
export type GetDossierInput = z.infer<typeof getDossierInputSchema>;

/**
 * `GetDossierOutput` (model §4.1, fiche 14): the GitHub profile without
 * contact details (provisional decision of 2026-11-23: neither `blog`, nor
 * `twitter`, nor links, nor README: the decider reads no web), `computed`
 * and the dossier of the lock, each source with its `source_id`, without
 * `emails` nor `image_url` (`emails_truncated` kept).
 */
export const getDossierFullOutputSchema = z.object({
  lock_id: lockIdSchema,
  /** The instructions of the decider, from the snapshot of the lock (#133): with `payload_json_schema`, the only keys that are instructions. */
  decider_context: deciderContextSchema,
  /** The JSON Schema of the payload of the snapshot of the lock, the one that checks it in `save_enrichment` (#93, #133). */
  payload_json_schema: z.string(),
  github_profile: z.object({
    login: z.string(),
    name: z.string().nullable(),
    bio: z.string().nullable(),
    company: z.string().nullable(),
    location: z.string().nullable(),
    followers: z.number().int(),
    public_repos: z.number().int(),
    github_created_at: isoDate.nullable(),
    orgs: z.array(z.string()),
    github_url: z.string(),
    comparison_stars: comparisonStarsSchema,
  }),
  computed: computedSchema,
  crawl_dossier: z.object({
    pages_attempted: z.array(z.string()),
    pages_visited: z.array(z.string()),
    sources: z.array(
      z.object({
        source_id: z.string(),
        url: z.string(),
        kind: z.enum(sourceKinds),
        notes: z.string(),
        matched_on: z.array(z.enum(matchHints)).optional(),
      }),
    ),
    emails_truncated: z.boolean(),
    public_accounts: z.array(z.object({ type: z.enum(publicAccountTypes), url: z.string(), source_url: z.string() })),
  }),
});
export type GetDossierOutput = z.infer<typeof getDossierFullOutputSchema>;

/** `get_dossier` with `context_only: true` (the fallback, #133): the instructions of the decider only. */
export const getDossierContextOutputSchema = z.object({
  lock_id: lockIdSchema,
  decider_context: deciderContextSchema,
  payload_json_schema: z.string(),
});
export type GetDossierContextOutput = z.infer<typeof getDossierContextOutputSchema>;

/**
 * The output schema of the tool `get_dossier`: the full answer first, so that
 * a full answer is never reduced to the three keys of the context alone
 * (each object strips the keys it does not know, T14.51).
 */
export const getDossierOutputSchema = z.union([getDossierFullOutputSchema, getDossierContextOutputSchema]);

/** What the decider reads about the person: `GetDossierOutput` without its `lock_id` nor its instructions. */
export type DeciderView = Omit<GetDossierOutput, 'lock_id' | 'decider_context' | 'payload_json_schema'>;

/**
 * The view of the decider (model §4.1, fiche 14): the profile of
 * `get_person` without contact details (neither `blog`, `twitter`, `links`
 * nor `readme_url`, nor `repos`, #144), `computed`, and the dossier without emails,
 * `image_url` nor `image_rejected`, every text masked of its addresses.
 * One function for `get_dossier` and for the main agent of the fallback,
 * which gives its decider the same view (revue de l'étape 4).
 */
export function deciderView(
  person: Pick<GetPersonOutput, 'person' | 'computed'>,
  dossier: StoredCrawlDossier,
): DeciderView {
  const {
    blog: _blog,
    twitter: _twitter,
    links: _links,
    readme_url: _readme,
    repos: _repos,
    ...profile
  } = person.person;
  return maskEmailsDeep({
    github_profile: profile,
    computed: person.computed,
    crawl_dossier: dossierForDecider(dossier),
  });
}

// ---------------------------------------------------------------------------
// save_enrichment and skip_person.

/**
 * `save_enrichment(lock_id, config_version, profile_versions, payload,
 * model, crawl_dossier?)` (model §4.1, §4.2): the payload is checked by the
 * schema generated for the snapshot inside the tool (control 6, after the
 * controls 1 to 5 ter: `checkPayload`), and so is the `crawl_dossier` of the
 * fallback (`checkCrawlDossier`; its refusal counts as a schema refusal,
 * fiche 14): the input takes any value there, an object or not, kept
 * intact (`z.unknown()`: `z.json()` would drop a nested key `__proto__`
 * that the strict schema refuses), so that the order of the controls and
 * the count of the refusals hold.
 * `model`: the model the agent declares, optional.
 */
export const saveEnrichmentInputSchema = z.strictObject({
  lock_id: lockIdSchema,
  config_version: z.number().int().positive(),
  profile_versions: profileVersionsSchema,
  payload: z.unknown(),
  model: z.string().min(1).max(120).optional(),
  crawl_dossier: z.unknown().optional(),
});
export type SaveEnrichmentInput = z.infer<typeof saveEnrichmentInputSchema>;
export const saveEnrichmentOutputSchema = z.object({
  enrichment_id: z.number().int(),
  review_state: z.enum(initialReviewStates),
});
export type SaveEnrichmentOutput = z.infer<typeof saveEnrichmentOutputSchema>;

export const skipPersonInputSchema = z.strictObject({ lock_id: lockIdSchema, reason: z.enum(agentSkipReasons) });
export const skipPersonOutputSchema = z.object({ lock_id: lockIdSchema, reason: z.enum(agentSkipReasons) });

// ---------------------------------------------------------------------------
// The contract before the v16.

/** The tools whose old contract is recognisable (model §4.1, fiche 14 « Anciens clients »). */
export const contractCheckedTools = ['next_people', 'get_person', 'save_enrichment'] as const;
export type ContractCheckedTool = (typeof contractCheckedTools)[number];

function has(args: unknown, key: string): boolean {
  return typeof args === 'object' && args !== null && Object.hasOwn(args, key);
}

/**
 * Whether a call follows the contract before the v16 (model §4.1, #108):
 * `next_people` without `config_version` nor `profiles_revision`,
 * `get_person` without capability, `save_enrichment` without
 * `profile_versions`. Checked **before** the validation of the shape: the
 * answer is `contract_changed`, even when another field is invalid.
 */
export function isOldContract(tool: string, args: unknown): boolean {
  switch (tool) {
    case 'next_people':
      return !has(args, 'config_version') && !has(args, 'profiles_revision');
    case 'get_person':
      return !has(args, 'crawl_capability');
    case 'save_enrichment':
      return !has(args, 'profile_versions');
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------
// REST of EnrichmentModule (fiche 14).

/** `POST /api/enrichment/requalify` (fiche 14): every target, or a selection of ids. */
export const requalifyInputSchema = z.union([
  z.strictObject({ all: z.literal(true) }),
  z.strictObject({
    person_ids: z
      .array(z.number().int().positive().max(2_147_483_647))
      .min(1)
      .max(10_000)
      .refine((ids) => new Set(ids).size === ids.length, 'each id at most once'),
  }),
]);
export type RequalifyInput = z.infer<typeof requalifyInputSchema>;
export const requalifyViewSchema = z.object({ runId: z.number().int(), expected: z.number().int() });
export type RequalifyView = z.infer<typeof requalifyViewSchema>;

/** The answer of « Lancer sur toute l'audience » and « Refaire un tirage » (model §4.2). */
export const calibrationViewSchema = z.object({
  phase: z.enum(['calibration', 'open']),
  drawn: z.number().int(),
});
export type CalibrationView = z.infer<typeof calibrationViewSchema>;
