import type { FactScope, FactType } from './config.js';
import { citedSources, type StoredCrawlDossier, type StoredPayload } from './enrichment.js';
import type { GithubRepoSummary } from './github-repos.js';
import type { InitialReviewState } from './lifecycle.js';
import { websiteOf } from './mcp.js';
import { UNKNOWN_VALUE } from './norm.js';
import { sensitiveTermIn } from './sensitive-terms.js';
import { sha256 } from './sha256.js';
import type { EnrichmentPhase } from './sync.js';

/**
 * The server checks of an accepted payload (model §4.5, fiche 15, #108):
 * one pure function, called by EnrichmentModule and by the generator of
 * fictitious data (fiche 23), on the payload **and** the dossier of the lock
 * (`lock_dossiers`, or the `crawl_dossier` of the fallback). The refusals
 * (shape, bounds, exact keys, `'unknown'` written as a text) are those of
 * `buildPayloadSchema`; an unknown `source_id` is `payloadSourceIssues`.
 */

/** The checks of the server, in the order they are written in `enrichments.server_review` (model §4.5). */
export const serverReviewChecks = [
  'evidence_not_admissible',
  'company_fact_without_employer',
  'sensitive_text',
  'search_snippet_evidence',
  'insufficient_research',
  'sampled',
] as const;
export type ServerReviewCheck = (typeof serverReviewChecks)[number];

/** A fact of the configuration of the enrichment, as the checks read it: its scope. */
export interface ReviewFact {
  key: string;
  scope: FactScope;
  /** `sensitive_text` reads the values of the facts `text` and `list` only, never an option key. */
  type: FactType;
}

export interface ReviewContext {
  /** The lock of the saving: the 2 % draw reads it (P20), so that a replay gives the same result. */
  lockId: string;
  /** `instance_settings.enrichment_phase`: `search_snippet_evidence` fires during the calibration only. */
  phase: EnrichmentPhase;
  /** The facts of the configuration of the enrichment (its version): which ones are `company`. */
  facts: readonly ReviewFact[];
  /** What the profile of the person gives to read (#144), from its row read in the transaction of the saving. */
  profileLeads: ProfileLeads;
}

/**
 * The leads of a profile (model §4.5, #144): a declared site that gives a
 * link, an employer in `company` that is not generic, a repository read
 * that is not trivial. With one of them, a dossier without any page read
 * goes to review (`insufficient_research`). The other three (#145) tell a
 * profile without any lead (`isEmptyProfile`).
 */
export interface ProfileLeads {
  website: boolean;
  company: boolean;
  ownRepos: boolean;
  /** #145: the repositories are known: read (`repos_read_at` not null), or none at all (`public_repos = 0`). */
  reposKnown: boolean;
  /** #145: a bio that is not empty once trimmed. */
  bio: boolean;
  /** #145: organisations not read yet (`orgs_read_at` null), or at least one. */
  orgs: boolean;
}

/**
 * The flags the server ignores on a profile without any lead (#145, Q8): a
 * closed list, extended by a decision only.
 */
export const EMPTY_PROFILE_FLAGS = ['sparse_profile'] as const;
const emptyProfileFlags: ReadonlySet<string> = new Set(EMPTY_PROFILE_FLAGS);

/**
 * A profile without any lead (model §4.5, #145): none of the leads of
 * `insufficient_research`, its repositories known, no bio and its
 * organisations read and none. Its low confidence and the flags of
 * `EMPTY_PROFILE_FLAGS` send nothing to review.
 */
export function isEmptyProfile(leads: ProfileLeads): boolean {
  return !leads.website && !leads.company && !leads.ownRepos && leads.reposKnown && !leads.bio && !leads.orgs;
}

/**
 * The values of `company` that name no employer (#144, Q2), after
 * `isGenericCompany`'s normalisation: a closed list.
 */
export const GENERIC_COMPANIES = ['freelance', 'self employed', 'student', 'none', 'n a', 'na'] as const;
const genericCompanies: ReadonlySet<string> = new Set(GENERIC_COMPANIES);

/**
 * Whether `company` names no employer (#144, Q2): NFC, lowercase, every run
 * of characters that are neither letters nor digits (spaces, `@`, `-`, `/`,
 * `.`, dashes…) replaced by one space, edges removed; generic when nothing
 * is left or when the result is in `GENERIC_COMPANIES`. Apart from
 * `companyNameKey` (the key of the employers is not changed).
 */
export function isGenericCompany(company: string | null): boolean {
  const key = (company ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return key === '' || genericCompanies.has(key);
}

/** The repositories that say nothing of the work (#144, Q1): `dotfiles`, `.github`, the one named like the login. */
const TRIVIAL_REPOS = ['dotfiles', '.github'] as const;

/** What `hasNonTrivialRepo` reads of a repository. */
export type LeadRepo = Pick<GithubRepoSummary, 'name' | 'description' | 'language' | 'homepage' | 'stars'>;

/**
 * Whether a person has a repository that is not trivial (#144, Q1; #145,
 * R1), whatever the case: `<login>.github.io` never is trivial (a personal
 * site), even empty; any other repository is trivial when it is named
 * `dotfiles`, `.github` or like the login, or when it is empty: no
 * description, language nor homepage, and no star.
 */
export function hasNonTrivialRepo(login: string, repos: readonly LeadRepo[]): boolean {
  const own = login.toLowerCase();
  const trivial = new Set<string>([...TRIVIAL_REPOS, own]);
  return repos.some((repo) => {
    const name = repo.name.toLowerCase();
    if (name === `${own}.github.io`) return true;
    const empty = repo.description === null && repo.language === null && repo.homepage === null && repo.stars === 0;
    return !trivial.has(name) && !empty;
  });
}

/**
 * The leads of a profile (#144, #145), from the row `people` read in the
 * transaction of the saving: `blog` that gives a link (the rule of
 * `links`), a `company` that is not generic, and a non-trivial repository
 * among repositories read (`repos_read_at` not null: repositories not read
 * yet are no lead); its repositories known (read, or `public_repos = 0`),
 * a bio, organisations not read or held.
 */
export function profileLeadsOf(profile: {
  login: string;
  blog: string | null;
  company: string | null;
  bio: string | null;
  orgs: readonly string[];
  orgsReadAt: Date | null;
  publicRepos: number;
  repos: readonly LeadRepo[];
  reposReadAt: Date | null;
}): ProfileLeads {
  return {
    website: websiteOf(profile.blog) !== null,
    company: !isGenericCompany(profile.company),
    ownRepos: profile.reposReadAt !== null && hasNonTrivialRepo(profile.login, profile.repos),
    reposKnown: profile.reposReadAt !== null || profile.publicRepos === 0,
    bio: (profile.bio ?? '').trim() !== '',
    orgs: profile.orgsReadAt === null || profile.orgs.length > 0,
  };
}

export interface ReviewResult {
  reviewState: InitialReviewState;
  /** The checks of the server that fired, comma-separated in their order, or null. */
  serverReview: string | null;
  /** What the agent itself said (`low_confidence`, `flag:<flag>`), comma-separated, or null. */
  agentReview: string | null;
}

/** A dossier as the checks read it. */
export type ReviewDossier = Pick<StoredCrawlDossier, 'sources' | 'pages_visited' | 'searches'>;

/** What the places of the codes read of a dossier: its sources and its searches (#145). */
type SourcesOnly = Pick<StoredCrawlDossier, 'sources' | 'searches'>;

/**
 * The draw of 2 % (model §4.5, P20): the first 4 bytes of `sha256(lock_id)`,
 * read as an unsigned integer, modulo 100, below 2. Deterministic.
 */
export function sampledForReview(lockId: string): boolean {
  const digest = sha256(lockId);
  const value = new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0);
  return value % 100 < 2;
}

/** Where a check fired (`findings`, fiche 15): the sources and the fields of the payload in cause. */
export interface Finding {
  code: Exclude<ServerReviewCheck, 'insufficient_research' | 'sampled'>;
  /** `source_id` of the sources in cause, in the order of the dossier. */
  sources: string[];
  /**
   * Fields of the payload in cause: `employer.name`, `summary`,
   * `facts.<key>`, `profiles.<profile_id>.reason`; or of the dossier:
   * `searches.<i>`, a query (#145).
   */
  fields: string[];
}

/** Whether a fact value asserts something: anything but `{value: 'unknown'}` (`false` asserts). */
function asserts(value: StoredPayload['facts'][string]): boolean {
  return !('value' in value && value.value === UNKNOWN_VALUE && !('source' in value));
}

/**
 * Whether the payload asserts nothing (#136): employer `'unknown'`, every
 * fact `{value: 'unknown'}` and every profile score `unknown`. An empty
 * payload is a processed person with everything unknown: its `low`
 * confidence does not send it to review, a flag or a check still does.
 */
export function assertsNothing(payload: StoredPayload): boolean {
  return (
    payload.employer === UNKNOWN_VALUE &&
    Object.values(payload.facts).every((value) => !asserts(value)) &&
    Object.values(payload.profile_scores).every((score) => score.level === 'unknown')
  );
}

/** The four checks with a place, computed once: what fired and where. */
function locate(payload: StoredPayload, dossier: SourcesOnly, facts: readonly ReviewFact[]): Finding[] {
  const order = new Map(dossier.sources.map((source, index) => [source.source_id, index]));
  const sorted = (ids: Iterable<string>) =>
    [...new Set(ids)].sort(
      (a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER),
    );
  const byId = new Map(dossier.sources.map((source) => [source.source_id, source]));
  const cited = citedSources(payload).map((item) => item.source);

  const withoutNotes = cited.filter((id) => (byId.get(id)?.notes ?? '').trim() === '');

  // Provisional: the facts in the order of the configuration (a stored payload is a `jsonb`, whose keys come back in
  // its own order), then any other key of the payload by its name, so that `findings` keeps one order.
  const configured = new Set(facts.map((fact) => fact.key));
  const entries = [
    ...facts.flatMap((fact) => {
      const value = payload.facts[fact.key];
      return value === undefined ? [] : [[fact.key, value] as const];
    }),
    ...Object.entries(payload.facts)
      .filter(([key]) => !configured.has(key))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ];
  const companyKeys = new Set(facts.filter((fact) => fact.scope === 'company').map((fact) => fact.key));
  const companyAsserted =
    payload.employer === UNKNOWN_VALUE
      ? entries.filter(([key, value]) => companyKeys.has(key) && asserts(value)).map(([key]) => key)
      : [];

  const sensitiveSources = dossier.sources
    .filter((source) => sensitiveTermIn(source.notes) !== null)
    .map((source) => source.source_id);
  const sensitiveFields: string[] = [];
  if (payload.employer !== UNKNOWN_VALUE && sensitiveTermIn(payload.employer.name) !== null) {
    sensitiveFields.push('employer.name');
  }
  if (sensitiveTermIn(payload.summary) !== null) sensitiveFields.push('summary');
  const textTypes = new Map(facts.map((fact) => [fact.key, fact.type]));
  for (const [key, value] of entries) {
    const type = textTypes.get(key);
    // By the type of the fact in the configuration of the enrichment: a text value, or the values of a list.
    const texts =
      type === 'list' && 'values' in value
        ? value.values.flatMap((item) => ('value' in item ? [item.value] : []))
        : type === 'text' && 'source' in value && typeof value.value === 'string'
          ? [value.value]
          : [];
    if (texts.some((text) => sensitiveTermIn(text) !== null)) sensitiveFields.push(`facts.${key}`);
  }
  for (const [id, score] of Object.entries(payload.profile_scores)) {
    if (score.reason !== undefined && sensitiveTermIn(score.reason) !== null) {
      sensitiveFields.push(`profiles.${id}.reason`);
    }
  }
  // #145: the queries of the web searches, kept and shown by the console.
  (dossier.searches ?? []).forEach((search, index) => {
    if (sensitiveTermIn(search.query) !== null) sensitiveFields.push(`searches.${index}`);
  });

  const snippets = cited.filter((id) => byId.get(id)?.kind === 'search_snippet');

  return [
    { code: 'evidence_not_admissible', sources: sorted(withoutNotes), fields: [] },
    { code: 'company_fact_without_employer', sources: [], fields: companyAsserted.map((key) => `facts.${key}`) },
    { code: 'sensitive_text', sources: sorted(sensitiveSources), fields: sensitiveFields },
    { code: 'search_snippet_evidence', sources: sorted(snippets), fields: [] },
  ];
}

function fired(finding: Finding): boolean {
  return finding.sources.length > 0 || finding.fields.length > 0;
}

/**
 * The server checks (model §4.5, fiche 15): all evaluated, the codes
 * written in their order. `evidence_not_admissible`: a cited source (by the
 * employer, a fact, `false` included, an item of a `multi` or a `list`)
 * whose notes are empty or only spaces, `github_profile` included;
 * `company_fact_without_employer`: a `company` fact asserted (anything but
 * `{value: 'unknown'}`) with `employer = 'unknown'`; `sensitive_text`: a
 * sensitive term in the notes of any source (cited or not), a reason, a
 * `text` or `list` value, the summary, the name of the employer or a query
 * of `searches` (#145); `search_snippet_evidence`: a cited `search_snippet` during the
 * calibration; `insufficient_research` (#144): no page read
 * (`pages_visited` empty) although the profile has a lead
 * (`ProfileLeads`), whether the payload asserts something or not;
 * `sampled`: the draw of 2 %. An address present only in
 * `pages_visited`, `public_accounts` or an `image_url` supports nothing:
 * the payload cites sources only. The payload goes to review when a check
 * fires, when it has a flag, or when its confidence is `low` and it asserts
 * something (`assertsNothing`, #136). On a profile without any lead
 * (`isEmptyProfile`, #145), neither the low confidence nor a flag of
 * `EMPTY_PROFILE_FLAGS` is written in `agent_review` nor sends to review;
 * any other flag, the checks of the server and the draw keep their effect.
 */
export function reviewPayload(payload: StoredPayload, dossier: ReviewDossier, context: ReviewContext): ReviewResult {
  const findings = locate(payload, dossier, context.facts);
  const codes: ServerReviewCheck[] = findings
    .filter(
      (finding) => fired(finding) && (finding.code !== 'search_snippet_evidence' || context.phase === 'calibration'),
    )
    .map((finding): ServerReviewCheck => finding.code);
  if (insufficientResearch(dossier, context.profileLeads)) codes.push('insufficient_research');
  if (sampledForReview(context.lockId)) codes.push('sampled');
  const empty = isEmptyProfile(context.profileLeads);
  const agent = [
    ...(payload.confidence === 'low' && !assertsNothing(payload) && !empty ? ['low_confidence'] : []),
    ...payload.flags.filter((flag) => !(empty && emptyProfileFlags.has(flag))).map((flag) => `flag:${flag}`),
  ];
  return {
    reviewState: codes.length > 0 || agent.length > 0 ? 'to_review' : 'ok',
    serverReview: codes.length > 0 ? codes.join(',') : null,
    agentReview: agent.length > 0 ? agent.join(',') : null,
  };
}

/** `insufficient_research` (model §4.5, #144): no page read although the profile has a lead. */
export function insufficientResearch(dossier: ReviewDossier, leads: ProfileLeads): boolean {
  return dossier.pages_visited.length === 0 && (leads.website || leads.company || leads.ownRepos);
}

/**
 * The places of the codes of `server_review` (`EnrichmentView.findings`,
 * fiche 15), computed again when the case is read: only for a code present
 * in `server_review`, with the configuration of the enrichment's version
 * and without the current phase (`search_snippet_evidence` names its
 * sources after the calibration too); `sensitive_text` with the current
 * list of terms, so it may have no place; `insufficient_research` and
 * `sampled` have none.
 */
export function reviewFindings(
  payload: StoredPayload,
  dossier: SourcesOnly,
  facts: readonly ReviewFact[],
  serverReview: string | null,
): Finding[] {
  const present = new Set(splitReasons(serverReview));
  return locate(payload, dossier, facts).filter((finding) => present.has(finding.code));
}

/** The reasons stored comma-separated (`agent_review`, `server_review`), as a list; null gives none. */
export function splitReasons(stored: string | null): string[] {
  return stored === null || stored === '' ? [] : stored.split(',');
}
