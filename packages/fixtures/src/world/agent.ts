import {
  type CrawlDossierInput,
  type FactOption,
  type FactScope,
  type FactType,
  isGenericCompany,
  type ProfileLevel,
  payloadBounds,
  type StoredFactValue,
  type StoredPayload,
  type StoredProfileScore,
  sourceIdAt,
  UNKNOWN_VALUE,
} from '@gitaudience/shared';
import type { Stream } from '../prng.js';
import {
  BOOL_FACTS,
  type BoolFact,
  type EmployerFacts,
  type SitePage,
  type Tri,
  type WorldAnswer,
} from './agent-types.js';
import { normalizeName } from './names.js';
import type { WorldEmployer, WorldPerson } from './types.js';
import { roleTitles, stacks } from './vocabulary.js';

/**
 * The agent of the world (fiche 23, « Faits, profils visés, dossiers et
 * emails (v16) », #106 to #109): what it knows of each person (`WorldTruth`,
 * drawn with the person), the answers it gives when served
 * (`WorldAnswer[]`, the first one at step 6, the next ones at the second
 * services of steps 7 and 8), and the pure rendering of a `save` answer: the
 * dossier of the crawler (`renderDossier`), the same whatever the snapshot,
 * and the payload of the decider for the snapshot of the lock
 * (`renderPayload`: exactly the facts of its configuration and a score for
 * each of its profiles). Every page is under `.example`, every address under
 * `@example.com`; no `image_url`, no source `github_profile` nor
 * `search_snippet`; notes in English bullets, without an email, a
 * conclusion nor the name of a person. A search on the name of a
 * non-generic `company` without a declared site, never opened (#145).
 */

export {
  BOOL_FACTS,
  type BoolFact,
  type EmployerFacts,
  type SaveMotive,
  SITE_PAGES,
  type SitePage,
  saveMotives,
  type Tri,
  type WorldAnswer,
  type WorldTruth,
} from './agent-types.js';

// ---------------------------------------------------------------------------
// Draws.

/** The 16 generic English taglines of `headline` (fiche 23, #129). */
export const HEADLINES = [
  'Internal workflow automation',
  'Event-driven pipelines',
  'Self-hosted operations',
  'API integration tooling',
  'Distributed systems architecture',
  'Data pipeline orchestration',
  'Developer platform engineering',
  'Cloud infrastructure reliability',
  'Observability and incident response',
  'Low-code process design',
  'Security automation and compliance',
  'Growth analytics and tracking',
  'Agency client delivery',
  'Open source maintenance',
  'Backend microservices design',
  'Frontend design systems',
] as const;

/** Draws `headline` on its dedicated sub-stream `headline`: known 60 % (uniform over 16), unknown 40 % (fiche 23, #129). */
export function drawHeadline(s: (name: string) => Stream): string {
  const stream = s('headline');
  return stream.chance(0.6) ? stream.pick(HEADLINES) : UNKNOWN_VALUE;
}

const BOOL_WEIGHTS: readonly (readonly [Tri, number])[] = [
  [true, 20],
  [false, 40],
  [UNKNOWN_VALUE, 40],
];

/** The `bool` facts of a person: true 20 %, false 40 % (written on a page), unknown 40 % (fiche 23). */
export function drawBools(s: (name: string) => Stream): Record<BoolFact, Tri> {
  const bools = {} as Record<BoolFact, Tri>; // filled for every key just below
  for (const key of BOOL_FACTS) bools[key] = s(`bool_${key}`).weighted(BOOL_WEIGHTS);
  return bools;
}

/**
 * The `company` facts of an employer (fiche 23, « Distributions »):
 * `competitor_tool` known 45 % (one tool 80 %, two 20 %), `company_stage`
 * startup 40 %, scale-up 30 %, established 20 %, unknown 10 %,
 * `self_hosted` true 30 %, false 40 %, unknown 30 %, `main_product` known
 * 60 %, `has_public_api` true 25 %, false 45 %, unknown 30 %.
 */
export function drawEmployerFacts(
  s: (name: string) => Stream,
  tools: readonly string[],
  products: readonly string[],
): EmployerFacts {
  let competitor: string[] | typeof UNKNOWN_VALUE = UNKNOWN_VALUE;
  if (s('competitor').chance(0.45)) {
    const first = s('competitor_first').pick(tools);
    const second = s('competitor_second').pick(tools.filter((tool) => tool !== first));
    competitor = s('competitor_count').chance(0.2) ? [first, second] : [first];
  }
  return {
    competitor_tool: competitor,
    company_stage: s('company_stage').weighted([
      ['startup', 40],
      ['scaleup', 30],
      ['established', 20],
      [UNKNOWN_VALUE, 10],
    ] as const),
    self_hosted: s('self_hosted').weighted<Tri>([
      [true, 30],
      [false, 40],
      [UNKNOWN_VALUE, 30],
    ]),
    main_product: s('main_product').chance(0.6) ? s('main_product_name').pick(products) : UNKNOWN_VALUE,
    has_public_api: s('has_public_api').weighted<Tri>([
      [true, 25],
      [false, 45],
      [UNKNOWN_VALUE, 30],
    ]),
  };
}

// ---------------------------------------------------------------------------
// The snapshot of a lock, as the answer reads it.

/** A fact of the configuration of the snapshot (model §4.1: `decider_context.facts`). */
export interface SnapshotFact {
  key: string;
  type: FactType;
  scope: FactScope;
  label: string;
  description: string;
  options?: readonly FactOption[] | undefined;
}

/** A target profile of the snapshot: its id in the base and the references of its focus. */
export interface SnapshotProfile {
  id: number;
  focus: readonly { fact_key: string; option_key?: string | undefined }[];
}

export interface AnswerSnapshot {
  facts: readonly SnapshotFact[];
  profiles: readonly SnapshotProfile[];
}

// ---------------------------------------------------------------------------
// The dossier.

/** The site of a person (fiche 23): under `.example`, its stem the login. */
export function siteOf(person: Pick<WorldPerson, 'login'>): string {
  return `https://${person.login}.example`;
}

/**
 * The page of a company account (#148, fiche 23) that names its founder: `https://<slug>.example/about`, on the
 * site of the company the profile declares.
 */
export function companyAboutPageOf(employer: Pick<WorldEmployer, 'name'>): string {
  return `https://${normalizeName(employer.name)}.example/about`;
}

/** The founder line of the page of a company account (#148): its title, never its name. */
const FOUNDER_NOTE = 'names the founder of the company as "Founder".';

/** The team page of an employer (fiche 23): `https://<slug>.example/team`, its slug the normalized name. */
export function teamPageOf(employer: Pick<WorldEmployer, 'name'>): string {
  return `https://${normalizeName(employer.name)}.example/team`;
}

const YES_NO = (value: boolean) => (value ? 'yes' : 'no');

/** The wording of a `bool` fact in the notes (each value written, `false` too). */
const boolNotes: Record<BoolFact, string> = {
  decision_maker: 'Chooses and buys the tools of the team',
  expressed_need: 'Says the team needs to automate its workflows',
  blog_or_talks: 'Writes a blog or gives talks',
  active_oss_contributor: 'Contributes to open source projects',
};

const companyNotes = {
  company_size: 'Team size',
  industry: 'Industry',
  competitor_tool: 'Tools in use',
  company_stage: 'Company stage',
  self_hosted: 'Self-hosts its tools',
  main_product: 'Main product',
  has_public_api: 'Offers a public API',
} as const;

const SIZE_WORDS: Record<string, string> = {
  '1': 'one person',
  '2-10': '2 to 10 people',
  '11-50': '11 to 50 people',
  '51-200': '51 to 200 people',
  '201-1000': '201 to 1,000 people',
  '1001-5000': '1,001 to 5,000 people',
  '5000+': 'more than 5,000 people',
};

const STAGE_WORDS: Record<string, string> = { startup: 'startup', scaleup: 'scale-up', established: 'established' };

/** The pages of a `save` answer, in the order of the dossier, with their notes. */
interface DossierPage {
  url: string;
  notes: string;
}

/** What a `save` answer reads and cites: the pages and the `source_id` of each fact. */
interface ReadDossier {
  pages: DossierPage[];
  /** `source_id` of the page of the person (`about`) and of the employer (its team page), or null. */
  about: string;
  team: string | null;
  /** The `source_id` of a page cited without notes (`evidence_not_admissible`), or null. */
  empty: string | null;
}

function bullets(lines: readonly string[]): string {
  return lines.map((line) => `- ${line}`).join('\n');
}

/** The labels of the roles the notes write (English, as the world configuration names them). */
const roleWords: Record<string, string> = { ...roleTitles, security: 'Security engineer' };

/**
 * Whether the world knows none of the facts every configuration of the world
 * asks (#136): no employer, no role, seniority, employment, headline, and the
 * three `bool` facts of the v1 all unknown. A `low_confidence` answer of such
 * a person would assert nothing, and the server ignores the confidence of a
 * payload that asserts nothing: its crawler then reads a seniority (`mid`),
 * so that the answer keeps its motive of review.
 */
function knowsNothing(person: WorldPerson, employer: WorldEmployer | null): boolean {
  const { truth, intent } = person;
  return (
    employer === null &&
    truth.roles.length === 0 &&
    intent.seniority === UNKNOWN_VALUE &&
    intent.employment === UNKNOWN_VALUE &&
    truth.headline === UNKNOWN_VALUE &&
    truth.bools.decision_maker === UNKNOWN_VALUE &&
    truth.bools.expressed_need === UNKNOWN_VALUE &&
    truth.bools.blog_or_talks === UNKNOWN_VALUE
  );
}

/**
 * Whether a `flag` answer leaves the employer of `company` unconfirmed (#145): a non-generic `company`. The crawler
 * then reads no page of the employer, and the decider leaves it `unknown` with the flag `employer_unconfirmed`;
 * otherwise the flag is `identity_uncertain`.
 */
function employerUnconfirmed(person: WorldPerson, answer: Extract<WorldAnswer, { kind: 'save' }>): boolean {
  return answer.motive === 'flag' && !isGenericCompany(person.profile.company);
}

/**
 * The searches of a dossier (#145): one on the name of a non-generic `company` (without its leading `@`) without a
 * declared site, never opened.
 */
function searchesOf(person: WorldPerson): CrawlDossierInput['searches'] {
  const company = person.profile.company;
  const declaredSite = person.profile.blog?.startsWith('https://') === true;
  return company === null || isGenericCompany(company) || declaredSite
    ? []
    : [{ query: `"${company.replace(/^@/, '')}" company`, used: false }];
}

/** The seniority the crawler reads: the one of the person, or `mid` for a `low_confidence` answer that would assert nothing (#136). */
function seniorityRead(
  person: WorldPerson,
  employer: WorldEmployer | null,
  answer: Extract<WorldAnswer, { kind: 'save' }>,
): string {
  return answer.motive === 'low_confidence' && knowsNothing(person, employer) ? 'mid' : person.intent.seniority;
}

/** Everything the crawler of the world reads for a `save` answer of a person (its employer passed). */
function readPages(
  person: WorldPerson,
  employer: WorldEmployer | null,
  answer: Extract<WorldAnswer, { kind: 'save' }>,
): ReadDossier {
  const { truth, intent } = person;
  const site = siteOf(person);
  const about: string[] = [];
  const [first, second] = truth.roles;
  if (first !== undefined) {
    about.push(
      `Role: ${roleWords[first] ?? first}${second === undefined ? '' : `, also ${roleWords[second] ?? second}`}.`,
    );
  }
  const seniority = seniorityRead(person, employer, answer);
  if (seniority !== UNKNOWN_VALUE) about.push(`Seniority: ${seniority}.`);
  if (intent.employment !== UNKNOWN_VALUE) about.push(`Employment: ${intent.employment}.`);
  for (const key of BOOL_FACTS) {
    const value = truth.bools[key];
    // The talks of `evidence_not_admissible` are cited from a page without notes.
    if (key === 'blog_or_talks' && answer.motive === 'evidence_not_admissible') continue;
    if (value !== UNKNOWN_VALUE) about.push(`${boolNotes[key]}: ${YES_NO(value)}.`);
  }
  if (truth.headline !== UNKNOWN_VALUE) about.push(`Headline: ${truth.headline}.`);
  if (answer.motive === 'company_fact_without_employer') about.push('Company stage: startup.');
  const stack = (stacks[first ?? 'unknown'] ?? stacks.unknown ?? []).slice(0, 3).join(', ');
  about.push(`Works with ${stack}.`);

  const pages: DossierPage[] = [{ url: `${site}/about`, notes: bullets(about) }];
  let team: string | null = null;
  if (employer !== null && !employerUnconfirmed(person, answer)) {
    const facts = employer.facts;
    const lines = [`Company: ${employer.name}.`];
    if (employer.size !== UNKNOWN_VALUE) lines.push(`${companyNotes.company_size}: ${SIZE_WORDS[employer.size]}.`);
    if (employer.industry !== UNKNOWN_VALUE) lines.push(`${companyNotes.industry}: ${employer.industry}.`);
    if (facts.competitor_tool !== UNKNOWN_VALUE)
      lines.push(`${companyNotes.competitor_tool}: ${facts.competitor_tool.join(', ')}.`);
    if (facts.company_stage !== UNKNOWN_VALUE)
      lines.push(`${companyNotes.company_stage}: ${STAGE_WORDS[facts.company_stage]}.`);
    if (facts.self_hosted !== UNKNOWN_VALUE) lines.push(`${companyNotes.self_hosted}: ${YES_NO(facts.self_hosted)}.`);
    if (facts.main_product !== UNKNOWN_VALUE) lines.push(`${companyNotes.main_product}: ${facts.main_product}.`);
    if (facts.has_public_api !== UNKNOWN_VALUE)
      lines.push(`${companyNotes.has_public_api}: ${YES_NO(facts.has_public_api)}.`);
    team = sourceIdAt(pages.length);
    pages.push({ url: teamPageOf(employer), notes: bullets(lines) });
  }
  const pageNotes: Record<Exclude<SitePage, 'about'>, string> = {
    blog: bullets([`Posts about ${stack}.`]),
    talks: bullets(['Lists past conference talks.']),
    cv: bullets([`Lists past roles as ${(roleWords[first ?? 'unknown'] ?? 'Developer').toLowerCase()}.`]),
    now: bullets(['Describes the current projects.']),
  };
  let empty: string | null = null;
  for (const page of truth.pages) {
    if (page === 'about') continue;
    pages.push({ url: `${site}/${page}`, notes: pageNotes[page] });
  }
  if (answer.motive === 'evidence_not_admissible') {
    // A page read whose notes the crawler left empty, cited all the same: the answer built for the server check.
    const talks = pages.findIndex((page) => page.url === `${site}/talks`);
    if (talks >= 0) {
      const page = pages[talks];
      if (page !== undefined) page.notes = '';
      empty = sourceIdAt(talks);
    } else {
      empty = sourceIdAt(pages.length);
      pages.push({ url: `${site}/talks`, notes: '' });
    }
  }
  return { pages, about: sourceIdAt(0), team, empty };
}

/**
 * A dossier as the generator renders it: an input of `save_dossier` whose
 * sources never carry an `image_url` (nor its `null`, #147).
 */
export type RenderedDossier = Omit<CrawlDossierInput, 'sources'> & {
  sources: Array<Omit<CrawlDossierInput['sources'][number], 'image_url'>>;
};

/**
 * The dossier of a `save` answer (model §4.4, fiche 23): the pages of the
 * site and the team page of the employer, one source `page` per page read,
 * the addresses seen on their page, the blog as a public account. The same
 * for every snapshot.
 */
export function renderDossier(
  person: WorldPerson,
  employer: WorldEmployer | null,
  answer: Extract<WorldAnswer, { kind: 'save' }>,
): RenderedDossier {
  const site = siteOf(person);
  if (answer.motive === 'insufficient_research') {
    // The answer built for the server check (#144): the page of the site attempted and failed, nothing read.
    return {
      pages_attempted: [`${site}/about`],
      pages_visited: [],
      searches: searchesOf(person),
      sources: [],
      emails: [],
      emails_truncated: false,
      public_accounts: [],
    };
  }
  if (answer.motive === 'company_account' && employer !== null) {
    // The answer built for a company account (#148): the page of the company that names its founder, without the
    // name; no address nor account (the world names one founder, but keeps no address of the company).
    const about = companyAboutPageOf(employer);
    return {
      pages_attempted: [about],
      pages_visited: [about],
      searches: searchesOf(person),
      sources: [
        {
          source_id: sourceIdAt(0),
          url: about,
          kind: 'page' as const,
          notes: bullets([FOUNDER_NOTE, `${boolNotes.decision_maker}: yes.`]),
        },
      ],
      emails: [],
      emails_truncated: false,
      public_accounts: [],
    };
  }
  if (answer.motive === 'empty_profile') {
    // The answer built for a profile without any lead (#145): nothing to read, nothing searched.
    return {
      pages_attempted: [],
      pages_visited: [],
      searches: [],
      sources: [],
      emails: [],
      emails_truncated: false,
      public_accounts: [],
    };
  }
  const read = readPages(person, employer, answer);
  const visited = read.pages.map((page) => page.url);
  const pageUrl = (page: SitePage) => {
    const url = `${site}/${page}`;
    return visited.includes(url) ? url : `${site}/about`;
  };
  return {
    pages_attempted: visited,
    pages_visited: visited,
    searches: searchesOf(person),
    sources: read.pages.map((page, index) => ({
      source_id: sourceIdAt(index),
      url: page.url,
      kind: 'page' as const,
      notes: page.notes,
    })),
    emails: person.truth.emails.map((item) => ({ email: item.email, source_url: pageUrl(item.page) })),
    emails_truncated: person.truth.emailsTruncated,
    public_accounts: person.profile.blog?.startsWith('https://')
      ? [{ type: 'blog' as const, url: `${site}/blog`, source_url: `${site}/about` }]
      : [],
  };
}

// ---------------------------------------------------------------------------
// The payload.

function choice(value: string, source: string, fact: SnapshotFact): StoredFactValue {
  return (fact.options ?? []).some((option) => option.key === value) ? { value, source } : { value: UNKNOWN_VALUE };
}

/** The value of each fact of the snapshot the world knows, citing the page whose notes write it. */
function factValue(
  fact: SnapshotFact,
  person: WorldPerson,
  employer: WorldEmployer | null,
  read: ReadDossier,
  answer: Extract<WorldAnswer, { kind: 'save' }>,
): StoredFactValue {
  const unknown: StoredFactValue = { value: UNKNOWN_VALUE };
  const { truth, intent } = person;
  const about = read.about;
  if (fact.scope === 'company') {
    if (employer === null || read.team === null) {
      // The answer built for `company_fact_without_employer`: a company fact asserted without an employer.
      if (answer.motive === 'company_fact_without_employer' && fact.key === 'company_stage')
        return choice('startup', about, fact);
      return unknown;
    }
    const team = read.team;
    const facts = employer.facts;
    switch (fact.key) {
      case 'company_size':
        return employer.size === UNKNOWN_VALUE ? unknown : choice(employer.size, team, fact);
      case 'industry':
        return employer.industry === UNKNOWN_VALUE ? unknown : choice(employer.industry, team, fact);
      case 'competitor_tool':
        return facts.competitor_tool === UNKNOWN_VALUE
          ? unknown
          : { values: facts.competitor_tool.map((value) => ({ value, source: team })) };
      case 'company_stage':
        return facts.company_stage === UNKNOWN_VALUE ? unknown : choice(facts.company_stage, team, fact);
      case 'self_hosted':
      case 'has_public_api': {
        const value = facts[fact.key];
        return value === UNKNOWN_VALUE ? unknown : { value, source: team };
      }
      case 'main_product':
        return facts.main_product === UNKNOWN_VALUE ? unknown : { value: facts.main_product, source: team };
      default:
        return unknown;
    }
  }
  switch (fact.key) {
    case 'roles': {
      const keys = new Set((fact.options ?? []).map((option) => option.key));
      const kept = truth.roles.filter((role) => keys.has(role));
      return kept.length === 0 ? unknown : { values: kept.map((key) => ({ key, source: about })) };
    }
    case 'seniority': {
      const seniority = seniorityRead(person, employer, answer);
      return seniority === UNKNOWN_VALUE ? unknown : choice(seniority, about, fact);
    }
    case 'employment':
      return intent.employment === UNKNOWN_VALUE ? unknown : choice(intent.employment, about, fact);
    case 'headline':
      return truth.headline === UNKNOWN_VALUE ? unknown : { value: truth.headline, source: about };
    default: {
      const key = BOOL_FACTS.find((candidate) => candidate === fact.key);
      if (key === undefined) return unknown;
      if (key === 'blog_or_talks' && answer.motive === 'evidence_not_admissible' && read.empty !== null)
        return { value: true, source: read.empty };
      const value = truth.bools[key];
      return value === UNKNOWN_VALUE ? unknown : { value, source: about };
    }
  }
}

/** Whether a value is known: anything but `{value: 'unknown'}`. */
function known(value: StoredFactValue | undefined): value is StoredFactValue {
  return value !== undefined && !('value' in value && value.value === UNKNOWN_VALUE);
}

/**
 * The score of a profile, from the facts of the payload (fiche 23, #107),
 * without a draw of its own: `unknown` when no reference of the focus has
 * a known value; otherwise `high` with two references satisfied or more,
 * `medium` with one, `low` with none. An option reference is satisfied by
 * its option, a whole `bool` fact by `true`, any other whole fact by a
 * known value. The reason of `high` and `medium` names the references
 * satisfied, in English, 200 characters at most.
 */
export function profileScore(
  profile: SnapshotProfile,
  facts: Readonly<Record<string, StoredFactValue>>,
  definitions: readonly SnapshotFact[],
): StoredProfileScore {
  const byKey = new Map(definitions.map((fact) => [fact.key, fact]));
  let anyKnown = false;
  const satisfied: string[] = [];
  for (const ref of profile.focus) {
    const value = Object.hasOwn(facts, ref.fact_key) ? facts[ref.fact_key] : undefined;
    if (!known(value)) continue;
    anyKnown = true;
    const fact = byKey.get(ref.fact_key);
    const label = fact?.label ?? ref.fact_key;
    if (ref.option_key !== undefined) {
      const has =
        'values' in value
          ? value.values.some((item) => 'key' in item && item.key === ref.option_key)
          : value.value === ref.option_key;
      const option = fact?.options?.find((candidate) => candidate.key === ref.option_key);
      if (has) satisfied.push(`${label}: ${option?.label ?? ref.option_key}`);
    } else if (fact?.type === 'bool') {
      if ('value' in value && value.value === true) satisfied.push(label);
    } else {
      satisfied.push(label);
    }
  }
  if (!anyKnown) return { level: 'unknown' };
  const level: ProfileLevel = satisfied.length >= 2 ? 'high' : satisfied.length === 1 ? 'medium' : 'low';
  if (level === 'low') return { level };
  const reason = `Matches ${satisfied.join('; ')}.`;
  return { level, reason: reason.length <= payloadBounds.reasonMax ? reason : `${reason.slice(0, 199)}…` };
}

const seniorityWords: Record<string, string> = {
  junior: 'Junior',
  mid: '',
  senior: 'Senior',
  lead: 'Lead',
  executive: 'Executive',
  unknown: '',
};

/**
 * The payload of a `save` answer for the snapshot of its lock (model §4.4,
 * fiche 23): the employer, exactly the facts of the snapshot, a score for
 * each of its profiles (`profileScore`), a factual summary without the name
 * of the person, the flags and the confidence of the answer.
 */
export function renderPayload(
  person: WorldPerson,
  employer: WorldEmployer | null,
  answer: Extract<WorldAnswer, { kind: 'save' }>,
  snapshot: AnswerSnapshot,
): StoredPayload {
  if (answer.motive === 'insufficient_research') {
    // The answer built for the server check (#144): nothing read, nothing asserted, a low confidence.
    const unknown = { value: UNKNOWN_VALUE } as const;
    return {
      employer: UNKNOWN_VALUE,
      facts: Object.fromEntries(snapshot.facts.map((fact) => [fact.key, unknown])),
      profile_scores: Object.fromEntries(
        snapshot.profiles.map((profile) => [String(profile.id), { level: 'unknown' }]),
      ),
      summary: 'No page could be read.',
      flags: [],
      confidence: 'low',
    };
  }
  if (answer.motive === 'empty_profile') {
    // The answer built for a profile without any lead (#145): a low score of the first profile (no fact needed), a
    // low confidence and the flag sparse_profile, all ignored by the server on such a profile.
    const unknown = { value: UNKNOWN_VALUE } as const;
    return {
      employer: UNKNOWN_VALUE,
      facts: Object.fromEntries(snapshot.facts.map((fact) => [fact.key, unknown])),
      profile_scores: Object.fromEntries(
        snapshot.profiles.map((profile, index) => [String(profile.id), { level: index === 0 ? 'low' : 'unknown' }]),
      ),
      summary: 'Nothing public beyond the GitHub profile.',
      flags: ['sparse_profile'],
      confidence: 'low',
    };
  }
  if (answer.motive === 'company_account' && employer !== null) {
    // The answer built for a company account (#148): the founder named by the page of the company decides, the
    // company is the employer from that page; the other facts unknown; the flag company_account.
    const source = sourceIdAt(0);
    const facts: Record<string, StoredFactValue> = {};
    for (const fact of snapshot.facts) {
      facts[fact.key] =
        fact.key === 'decision_maker' && fact.type === 'bool' ? { value: true, source } : { value: UNKNOWN_VALUE };
    }
    const profileScores: Record<string, StoredProfileScore> = {};
    for (const profile of snapshot.profiles) {
      profileScores[String(profile.id)] = profileScore(profile, facts, snapshot.facts);
    }
    return {
      employer: { name: employer.name, domain: employer.domain, source },
      facts,
      profile_scores: profileScores,
      summary: 'Company account; the company website names its founder.',
      flags: ['company_account'],
      confidence: 'medium',
    };
  }
  const read = readPages(person, employer, answer);
  const facts: Record<string, StoredFactValue> = {};
  for (const fact of snapshot.facts) facts[fact.key] = factValue(fact, person, employer, read, answer);
  const profileScores: Record<string, StoredProfileScore> = {};
  for (const profile of snapshot.profiles) {
    profileScores[String(profile.id)] = profileScore(profile, facts, snapshot.facts);
  }
  const role = person.truth.roles[0] ?? 'unknown';
  const title = `${seniorityWords[person.intent.seniority] ?? ''} ${roleWords[role] ?? 'Developer'}`.trim();
  const stack = (stacks[role] ?? stacks.unknown ?? []).slice(0, 3).join(', ');
  const summary = `${title}${employer === null ? '' : ` at ${employer.name}`}; works with ${stack}.`;
  return {
    employer:
      employer === null || read.team === null
        ? UNKNOWN_VALUE
        : { name: employer.name, domain: employer.domain, source: read.team },
    facts,
    profile_scores: profileScores,
    summary: summary.slice(0, payloadBounds.summaryMax),
    flags:
      answer.motive === 'flag'
        ? [employerUnconfirmed(person, answer) ? 'employer_unconfirmed' : 'identity_uncertain']
        : [],
    confidence: answer.motive === 'low_confidence' ? 'low' : person.truth.confidence,
  };
}
