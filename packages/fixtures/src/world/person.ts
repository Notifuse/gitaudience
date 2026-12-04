import type { TrackedProfileField } from '@gitaudience/shared';
import { UNKNOWN_VALUE } from '@gitaudience/shared';
import type { DrawSource, Stream } from '../prng.js';
import { demoLayout } from '../scenarios/demo.js';
import type { Employment, ScenarioParams, StarCurve } from '../scenarios/types.js';
import {
  drawBools,
  drawHeadline,
  type SaveMotive,
  SITE_PAGES,
  type SitePage,
  type WorldAnswer,
  type WorldTruth,
} from './agent.js';
import { normalizeName } from './names.js';
import { type SpecialCase, specialCaseOf } from './plan.js';
import { type EmployerPools, PERSON_ID_BASE, zipfRank } from './pools.js';
import { ascii, makeLogin } from './text.js';
import { DAY_MS, daysBefore, daysSinceAtRecord } from './time.js';
import type {
  WorldCatalog,
  WorldEmployer,
  WorldIntent,
  WorldOrg,
  WorldOwnStar,
  WorldPerson,
  WorldProfile,
  WorldProfileChange,
  WorldSpecialNames,
  WorldStarredList,
  WorldStarredRepo,
  WorldTimeline,
} from './types.js';
import {
  bioTemplates,
  type Country,
  type Culture,
  countries,
  defaultCultures,
  familyNameFirst,
  githubLanguages,
  loginWords,
  type NamePart,
  names,
  roleTitles,
  stacks,
} from './vocabulary.js';

/** A project's single public repository as its people see it: its id and how far back its stars may go. */
export interface OwnRepoView {
  key: string;
  githubId: number;
  /** Real repository: its star curve, between public days. */
  curve: StarCurve | null;
  /** Fictitious repository: its age in days (its stars follow a growth curve). */
  ageDays: number | null;
}

export interface CompareRepoView {
  githubId: number;
  share: number;
  /** Days between its creation and the record of the public figures. */
  maxOffset: number;
}

export interface ProjectPersonView {
  projectSlug: string;
  projectRank: number;
  personOffset: number;
  personCount: number;
  specialCases: boolean;
  ownRepo: OwnRepoView;
  compareRepos: readonly CompareRepoView[];
}

export interface PersonContext {
  draws: DrawSource;
  params: ScenarioParams;
  now: Date;
  timeline: WorldTimeline;
  recordedAt: string;
  catalog: WorldCatalog;
  employers: EmployerPools;
  orgs: readonly WorldOrg[];
  specialNames: WorldSpecialNames;
  /** σ of the log-normal of the uncapped starred lists. */
  listSigma: number;
}

/** Standard normal CDF (Abramowitz and Stegun 7.1.26), for the correlated comparison stars. */
function normalCdf(x: number): number {
  const t = 1 / (1 + (0.3275911 * Math.abs(x)) / Math.SQRT2);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-(x * x) / 2);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/** Days before the record of the public figures, for a day drawn uniformly in a segment of the curve. */
function curveOffset(s: Stream, curve: StarCurve, recordedAt: string): number {
  const segment = s.weighted(curve.segments.map((entry) => [entry, entry.share] as const));
  const from = daysSinceAtRecord(segment.from, recordedAt);
  const to = segment.to === 'reference' ? 1 : daysSinceAtRecord(segment.to, recordedAt);
  return Math.max(1, to + s.next() * (from - to));
}

/** A fictitious repository of `age` days: more stars lately (growth), never in the last day. */
function growthOffset(s: Stream, age: number): number {
  const fraction = s.next() ** (1 / 2.2);
  return Math.max(1, age - fraction * (age - 1));
}

/** Days before `now` of the earliest star of a served special case: before the first pass (120 days). */
export const SERVED_MIN_OFFSET = 121;

/** A Twitter handle of 16 characters or more: longer than X allows, it can name no real account (#82). */
export const TWITTER_MIN_LENGTH = 16;

function twitterHandle(first: string, word: string, index: number): string {
  const handle = `${ascii(first) || 'dev'}_${word}_${index}`;
  return handle.length >= TWITTER_MIN_LENGTH
    ? handle
    : `${handle}_${'x'.repeat(TWITTER_MIN_LENGTH)}`.slice(0, TWITTER_MIN_LENGTH);
}

/**
 * The special cases the agent of the world serves at step 6: their stars precede the first pass and are the
 * latest of it (`SERVED_MIN_OFFSET` to `SERVED_MIN_OFFSET + SERVED_SPREAD` days before `now`), so that the queue of
 * `next_people` (newest first) serves them among the first, whatever the seed.
 */
export const SERVED_SPECIALS: ReadonlySet<SpecialCase> = new Set<SpecialCase>([
  'review_low_confidence',
  'review_flag',
  'review_evidence_not_admissible',
  'review_company_without_employer',
  'review_insufficient_research',
  'ok_empty_profile',
  'review_company_account',
  'review_validated',
  'review_hidden_no_current',
  'review_hidden_with_current',
  'review_relaunched',
  'skipped_no_public_info',
  'skipped_not_a_person',
  'skipped_unreachable',
  'error_refused',
  'agent_email',
  'email_both',
  'email_many',
  'email_truncated',
  'email_removed',
  'override_role',
  'override_removed',
  'override_employer',
  'notes_labels',
  'requalified',
  'employer_change_confirm',
  'employer_change_clear',
  'employer_change_pending',
  'p4_high',
  'p4_medium',
  'p4_low',
  'p4_unknown',
  'profile_changed_reenriched',
  'profile_changed_pending',
  'suspect_marked_by_owner',
  // The edge cases of the profiles and of the lists: served too, so that the comparison of the two paths (T23.8)
  // has its domain fixed by the world.
  'long_fields',
  'empty_fields',
  'script_latin_accented',
  'script_cyrillic',
  'script_arabic',
  'script_chinese',
  'script_japanese',
  'bio_emoji',
  'email_in_bio',
  'blog_javascript',
  'company_equals',
  'list_capped',
  'list_hidden',
  'list_pending',
]);

/** Days over which the stars of the served special cases spread, from `SERVED_MIN_OFFSET` back. */
export const SERVED_SPREAD = 4;

/**
 * The special cases served again by the second service of step 7 (fiche 23, #96): a change of their profile
 * (E10) during the daily passes, before the configuration v2, then their second answer.
 */
export const CHANGED_AND_SERVED_AGAIN: ReadonlySet<SpecialCase> = new Set<SpecialCase>([
  'profile_changed_reenriched',
  'review_hidden_with_current',
]);

/** The special cases relaunched by the team (E14, step 8) and served again by the second service of step 8. */
export const RELAUNCHED_AND_SERVED_AGAIN: ReadonlySet<SpecialCase> = new Set<SpecialCase>([
  'email_removed',
  'p4_high',
  'p4_medium',
  'p4_low',
  'p4_unknown',
]);

/** The forced role, employment and value of `self_hosted` of the employer, of the cases of P4 and of the team. */
const forcedIntents: Partial<
  Record<SpecialCase, { role?: string; employment?: Employment; selfHosted?: boolean | 'unknown'; secondRole?: false }>
> = {
  p4_high: { role: 'devops', employment: 'employee', selfHosted: true, secondRole: false },
  p4_medium: { role: 'devops', employment: 'employee', selfHosted: false, secondRole: false },
  p4_low: { role: 'backend', employment: 'employee', selfHosted: false, secondRole: false },
  p4_unknown: { role: 'unknown', employment: 'unknown', secondRole: false },
  review_company_without_employer: { employment: 'freelance' },
  review_insufficient_research: { employment: 'employee' },
  // (#145) The employer of company left unconfirmed by the flag answer (employer_unconfirmed).
  review_flag: { employment: 'employee' },
  // (#145) Nothing to read: no role nor employer.
  ok_empty_profile: { role: 'unknown', employment: 'unknown', secondRole: false },
  // (#148) The account of a company: its founder is the person the answer describes.
  review_company_account: { employment: 'founder', secondRole: false },
  employer_change_confirm: { employment: 'employee' },
  employer_change_clear: { employment: 'employee' },
  employer_change_pending: { employment: 'employee' },
  override_role: { role: 'backend', employment: 'employee' },
};

const scriptCultures: Partial<Record<SpecialCase, Culture>> = {
  script_latin_accented: 'fr',
  script_cyrillic: 'cyrillic',
  script_arabic: 'arabic',
  script_chinese: 'zh',
  script_japanese: 'ja',
};

function exact(text: string, length: number): string {
  let out = text;
  while (out.length < length) out = `${out} ${text}`;
  return out.slice(0, length).trimEnd().padEnd(length, 'x');
}

/** Person `index` of the world: a pure function of the context and its project view. */
export function buildPerson(ctx: PersonContext, project: ProjectPersonView, index: number): WorldPerson {
  const { draws, params, now, timeline } = ctx;
  const s = (name: string): Stream => draws.stream('person', index, name);
  const localIndex = index - project.personOffset;
  const special = specialCaseOf(localIndex, project.specialCases, project.personCount);
  const servedSpecial = special !== null && SERVED_SPECIALS.has(special);

  // Where the person lives, and the culture of the name.
  let country: Country | null = null;
  if (special !== 'empty_fields' && s('location').chance(params.shares.location)) {
    const code = s('country').weighted(params.distributions.country);
    const listed = new Set(params.distributions.country.map(([key]) => key));
    country =
      code === 'other'
        ? s('country_other').pick(countries.filter((candidate) => !listed.has(candidate.code)))
        : (countries.find((candidate) => candidate.code === code) ?? null);
  }
  const forcedCulture = special === null ? undefined : scriptCultures[special];
  const culture: Culture = forcedCulture ?? s('culture').pick(country?.cultures ?? defaultCultures);
  let first: NamePart = s('first_name').pick(names[culture].first);
  let last: NamePart = s('last_name').pick(names[culture].last);
  if (special === 'script_latin_accented') {
    first = { native: 'Élodie', latin: 'Elodie' };
    last = { native: 'Lefèvre-Château', latin: 'Lefevre-Chateau' };
  }
  const fullName = familyNameFirst.has(culture) ? `${last.native}${first.native}` : `${first.native} ${last.native}`;

  // Login: GitHub syntax, unique across all projects thanks to the global index.
  const pattern = s('login_pattern').int(0, 4);
  const word = s('login_word').pick(loginWords);
  const suffix = String(index);
  let login: string;
  if (special === 'long_fields') {
    login = makeLogin(['maximilian', 'alexander', 'lichtenberg', 'schmidt', 'weber'], true, suffix);
    login = `${login.slice(0, 39 - suffix.length).replace(/-+$/, '')}${suffix}`.padStart(39, 'x');
  } else if (pattern === 0) login = makeLogin([first.latin, last.latin], false, suffix);
  else if (pattern === 1) login = makeLogin([first.latin, last.latin], true, suffix);
  else if (pattern === 2) login = makeLogin([first.latin.slice(0, 1), last.latin], false, suffix);
  else if (pattern === 3) login = makeLogin([word, first.latin], true, suffix);
  else login = makeLogin([first.latin, word], false, suffix);
  const site = `https://${login}.example`;

  // Role, seniority, employment, employer (fiche 23 distributions).
  const dist = params.distributions;
  const forced = special === null ? undefined : forcedIntents[special];
  const drawnRole = s('role').weighted(dist.role);
  const role = forced?.role ?? drawnRole;
  const seniority = s('seniority').weighted(dist.seniority);
  const drawnEmployment = employmentFor(s('employment'), role, dist.employment);
  const employment = forced?.employment ?? drawnEmployment;
  let employer: WorldEmployer | null = null;
  if (employment === 'employee' || employment === 'founder') {
    const size = s('employer_size').weighted(dist.employerSize);
    const industry = s('industry').weighted(dist.industry);
    const segment = ctx.employers.segment(size, industry);
    employer = ctx.employers.employers[segment.offset + zipfRank(s('employer'), segment.count)] ?? null;
    const selfHosted = forced?.selfHosted;
    if (selfHosted !== undefined) {
      // The case of P4 works for the first employer whose `self_hosted` gives its level.
      employer = ctx.employers.employers.find((candidate) => candidate.facts.self_hosted === selfHosted) ?? employer;
    }
  }
  // (#148) A company account always has its company: an employer of the world.
  if (special === 'review_company_account' && employer === null) employer = ctx.employers.employers[0] ?? null;

  // Star on the project's single public repository.
  const ownStars = buildOwnStars(ctx, project, index, special, servedSpecial);
  const demoBands = params.sample !== null ? demoLayout(params.sample.size) : null;
  const historicalExclusion =
    params.name === 'demo' && (special === 'excluded_1' || special === 'excluded_2' || special === 'excluded_3');
  if (historicalExclusion) {
    // The sample keeps its size and weight: exclusions concern historical people,
    // inserted by the first pass and already outside the sample before team work.
    for (const star of ownStars)
      star.starredAt = new Date(Math.min(star.starredAt.getTime(), ctx.timeline.firstPass.getTime() - DAY_MS));
  }
  const outOfAudience =
    historicalExclusion ||
    special === 'out_of_audience' ||
    (demoBands !== null
      ? special === null &&
        localIndex >= demoBands.activeCutoff &&
        localIndex < demoBands.activeCutoff + demoBands.extraOutOfAudience
      : special === null && s('out_of_audience').chance(params.shares.outOfAudience));
  if (outOfAudience) {
    for (const star of ownStars) {
      const starOffset = (now.getTime() - star.starredAt.getTime()) / DAY_MS;
      star.removedAt = historicalExclusion
        ? daysBefore(now, 31)
        : daysBefore(now, 1 + s('removed').next() * Math.max(0, starOffset - 1.5));
    }
  }
  const oldestStarOffset = Math.max(...ownStars.map((star) => (now.getTime() - star.starredAt.getTime()) / DAY_MS));

  // Account age: older than every star, except the young suspect account.
  let accountOffset = oldestStarOffset + Math.exp(Math.log(900) + 0.8 * s('account_age').normal());
  if (special === 'suspect_auto_new_account')
    accountOffset = Math.min(29, oldestStarOffset + 1 + s('account_age').int(1, 10));

  // Profile.
  const title = roleTitles[role] ?? 'Developer';
  const stack = (stacks[role] ?? stacks.unknown ?? []).slice(0, 3).join(', ');
  const suspectCounts =
    special === 'suspect_auto_counts' || (special === null && s('suspect').chance(params.shares.suspect));
  const companyText = (() => {
    if (special === 'empty_fields') return null;
    if (special === 'long_fields')
      return exact(`${ctx.specialNames.longCompany} International Holding for Automation Platforms and Services`, 120);
    if (special === 'company_equals') return `=${ctx.specialNames.equalsCompany}+1`;
    // (#144) The employer named on the profile: a lead, so that a dossier without any page read goes to review.
    if (special === 'review_insufficient_research') return employer?.name ?? null;
    // (#145) The employer declared, that the flag answer leaves unconfirmed.
    if (special === 'review_flag') return employer?.name ?? null;
    if (special === 'ok_empty_profile') return null;
    // (#148) The account carries the name of its company.
    if (special === 'review_company_account') return employer?.name ?? null;
    if (employer === null || !s('company').chance(0.7)) return null;
    return s('company_at').chance(0.4) ? `@${ascii(employer.name)}` : employer.name;
  })();
  const bioText = (() => {
    if (special === 'empty_fields' || special === 'ok_empty_profile' || special === 'review_company_account')
      return null;
    if (special === 'bio_emoji') return `${title} 🚀 coffee ☕ and ${stack} 🛠️`;
    if (special === 'email_in_bio') return `${title}. Contact: ${login}@example.com`;
    if (!s('bio').chance(0.6)) return null;
    return s('bio_template').pick(bioTemplates).replace('{title}', title).replace('{stack}', stack);
  })();
  // (#148) The website of the company account: the site of its company.
  const companySite =
    special === 'review_company_account' && employer !== null
      ? `https://${normalizeName(employer.name)}.example`
      : null;
  const profile: WorldProfile = {
    name:
      special === 'review_company_account' && employer !== null
        ? employer.name
        : special === 'empty_fields'
          ? null
          : special === 'long_fields'
            ? exact('Maximilian Alexander Friedrich von Lichtenberg-Schmidt', 120)
            : s('has_name').chance(0.92) || forcedCulture !== undefined
              ? fullName
              : null,
    bio: bioText,
    company: companyText,
    blog:
      companySite !== null
        ? companySite
        : special === 'blog_javascript'
          ? 'javascript:alert(1)'
          : special === 'empty_fields' || special === 'ok_empty_profile' || !s('blog').chance(0.45)
            ? null
            : site,
    location: country === null ? null : `${s('city').pick(country.cities)}, ${country.name}`,
    twitter: special === 'empty_fields' || !s('twitter').chance(0.2) ? null : twitterHandle(first.latin, word, index),
    // (#145) The empty profile: no repository at all, but a follower, so that it is not suspect (model §3).
    followers: suspectCounts
      ? 0
      : Math.max(
          special === 'ok_empty_profile' ? 1 : 0,
          Math.round(Math.exp(Math.log(12) + 1.5 * s('followers').normal())),
        ),
    publicRepos:
      suspectCounts || special === 'ok_empty_profile'
        ? 0
        : 1 + Math.round(Math.exp(Math.log(15) + 1.1 * s('public_repos').normal())),
    githubCreatedAt: daysBefore(now, accountOffset),
    languages: [...new Set([s('lang1').pick(githubLanguages), s('lang2').pick(githubLanguages)])].slice(
      0,
      s('lang_count').int(1, 2),
    ),
    orgs:
      special !== 'empty_fields' && special !== 'ok_empty_profile' && s('orgs').chance(params.shares.orgs)
        ? [
            ...new Set(
              Array.from(
                { length: s('org_count').int(1, 3) },
                (_, k) => ctx.orgs[zipfRank(s(`org_${k}`), ctx.orgs.length)]?.login ?? '',
              ),
            ),
          ]
            .filter(Boolean)
            .sort()
        : [],
    email: special === 'empty_fields' || !s('email').chance(params.shares.emailPublic) ? null : `${login}@example.com`,
  };
  if (special === 'empty_fields') {
    profile.twitter = null;
  }
  // (v16, #109) The public address of the profile: kept by the cases of two provenances, absent from the crawl-only one.
  if (special === 'email_both' || special === 'email_removed') profile.email = `${login}@example.com`;
  if (special === 'agent_email') profile.email = null;

  // The account disappeared (E18).
  const gone =
    special === 'gone' ||
    (demoBands !== null
      ? special === null && localIndex >= demoBands.activeCutoff + demoBands.extraOutOfAudience
      : special === null && s('gone').chance(params.shares.gone));
  const goneAt = gone
    ? daysBefore(now, 1 + s('gone_at').next() * Math.min(60, Math.max(0, oldestStarOffset - 1)))
    : null;

  const truth = buildTruth(ctx, index, special, login, role, forced?.secondRole !== false, profile.email);
  const agent = buildAnswers(ctx, index, special);

  const intent: WorldIntent = {
    role,
    seniority,
    employment,
    employer: employer?.index ?? null,
    countryCode: country?.code ?? null,
    city: profile.location === null ? null : (profile.location.split(', ')[0] ?? null),
    special,
  };

  // Profile change (E10), during the daily passes: before the configuration v2 for the cases served again at step 7,
  // so that their second answer has the snapshot published at its instant and follows their first enrichment
  // (step 6, before the daily passes; T23.24).
  let profileChange: WorldProfileChange | null = null;
  const servedAgain = special !== null && CHANGED_AND_SERVED_AGAIN.has(special);
  const wantsChange =
    servedAgain ||
    special === 'profile_changed_pending' ||
    (special === null && s('profile_change').chance(params.shares.profileChange));
  if (wantsChange) {
    const [late, early]: [Date, Date] = servedAgain
      ? [new Date(timeline.configV2.getTime() - 10 * DAY_MS), timeline.dailyFrom]
      : [daysBefore(now, 1), timeline.dailyFrom];
    const at = new Date(early.getTime() + s('change_at').next() * (late.getTime() - early.getTime()));
    const firstStar = Math.min(...ownStars.map((star) => star.starredAt.getTime()));
    const changeAt = new Date(Math.max(at.getTime(), firstStar + DAY_MS));
    const fields: TrackedProfileField[] = ['bio', 'company'];
    profileChange = {
      at: changeAt,
      fields,
      after: {
        ...profile,
        bio: `${title} — now freelancing with ${stack}.`,
        company: profile.company === null ? 'Freelance' : null,
      },
    };
  }

  const starredList = buildStarredList(ctx, project, index, special, ownStars, accountOffset, goneAt !== null);

  return {
    index,
    projectRank: project.projectRank,
    githubId: PERSON_ID_BASE + index,
    login,
    profile,
    profileChange,
    ownStars,
    starredList,
    goneAt,
    intent,
    truth,
    agent,
  };
}

/** The pages of the site besides `about`, in this order, of which a person has a few. */
const EXTRA_PAGES: readonly SitePage[] = SITE_PAGES.filter((page) => page !== 'about');

/**
 * What the agent can find about a person (fiche 23, « Distributions »): its
 * roles (a distinct second one for 30 % of the known first roles), its
 * `bool` facts, the pages of its site, the addresses seen (15 %, and the
 * cases of #109), the confidence of the decider.
 */
function buildTruth(
  ctx: PersonContext,
  index: number,
  special: SpecialCase | null,
  login: string,
  role: string,
  secondRoleAllowed: boolean,
  publicEmail: string | null,
): WorldTruth {
  const s = (name: string): Stream => ctx.draws.stream('person', index, name);
  const roles: string[] = [];
  if (role !== UNKNOWN_VALUE) {
    roles.push(role);
    const others = ctx.params.distributions.role
      .map(([key]) => key)
      .filter((key) => key !== role && key !== UNKNOWN_VALUE && key !== 'student');
    if (secondRoleAllowed && s('second_role').chance(ctx.params.shares.secondRole)) {
      roles.push(s('second_role_key').pick(others));
    }
  }
  const pageCount = s('page_count').int(0, 3);
  const pages = EXTRA_PAGES.filter((_, k) => k < pageCount);
  const address = (local: string): string => `${login}.${local}@example.com`;
  let emails: WorldTruth['emails'] = [];
  let emailsTruncated = false;
  const page: SitePage = pages.includes('cv') ? 'cv' : 'about';
  if (special === 'agent_email' || (special === null && s('agent_email').chance(ctx.params.shares.emailAgent))) {
    emails = [{ email: address('contact'), page }];
  } else if ((special === 'email_both' || special === 'email_removed') && publicEmail !== null) {
    emails = [{ email: publicEmail.toLowerCase(), page: 'about' }];
  } else if (special === 'email_many') {
    emails = ['contact', 'work', 'talks'].map((local) => ({ email: address(local), page }));
  } else if (special === 'email_truncated') {
    // More than 10 addresses seen: the crawler keeps 10 (model §4.4).
    emails = Array.from({ length: 10 }, (_, k) => ({ email: address(`seen${k + 1}`), page }));
    emailsTruncated = true;
  }
  return {
    roles,
    bools: drawBools(s),
    headline: drawHeadline(s),
    pages,
    emails,
    emailsTruncated,
    confidence: s('confidence').chance(0.7) ? 'high' : 'medium',
  };
}

const MODELS = ['fictitious-model-small', 'fictitious-model-large'] as const;

function save(motive: SaveMotive | null, k: number): WorldAnswer {
  return { kind: 'save', motive, model: MODELS[Math.min(k, 1)] ?? 'fictitious-model-small' };
}

/**
 * The answers of the agent of the world (fiche 23, #93, #96): the first
 * one at step 6, the next ones at the second services of steps 7 and 8. The
 * special cases have theirs; any other person draws its first answer
 * (done, to review by one of the motives, skipped, three refusals).
 */
function buildAnswers(ctx: PersonContext, index: number, special: SpecialCase | null): WorldAnswer[] {
  const s = (name: string): Stream => ctx.draws.stream('person', index, name);
  switch (special) {
    case 'review_low_confidence':
    case 'review_validated':
    case 'review_relaunched':
      return [save('low_confidence', 0)];
    case 'review_flag':
    case 'review_hidden_no_current':
      return [save('flag', 0)];
    case 'review_evidence_not_admissible':
      return [save('evidence_not_admissible', 0)];
    case 'review_company_without_employer':
      return [save('company_fact_without_employer', 0)];
    case 'review_insufficient_research':
      return [save('insufficient_research', 0)];
    case 'ok_empty_profile':
      return [save('empty_profile', 0)];
    case 'review_company_account':
      return [save('company_account', 0)];
    case 'review_hidden_with_current':
      return [save(null, 0), save('low_confidence', 1)];
    case 'skipped_no_public_info':
      return [{ kind: 'skip', reason: 'no_public_info' }];
    case 'skipped_not_a_person':
      return [{ kind: 'skip', reason: 'not_a_person' }];
    case 'skipped_unreachable':
      return [{ kind: 'skip', reason: 'unreachable' }];
    case 'error_refused':
      return [{ kind: 'refuse' }];
    case 'profile_changed_reenriched':
    case 'email_removed':
    case 'p4_high':
    case 'p4_medium':
    case 'p4_low':
    case 'p4_unknown':
      return [save(null, 0), save(null, 1)];
    case null: {
      const shares = ctx.params.agent;
      const kind = s('agent').weighted([
        ['ok', shares.ok],
        ['review', shares.toReview],
        ['skip', shares.skipped],
        ['refuse', shares.error],
      ] as const);
      if (kind === 'ok') return [save(null, 0)];
      if (kind === 'refuse') return [{ kind: 'refuse' }];
      if (kind === 'skip')
        return [{ kind: 'skip', reason: s('skip_reason').pick(['no_public_info', 'not_a_person', 'unreachable']) }];
      return [save(s('review_motive').pick(['low_confidence', 'flag', 'evidence_not_admissible'] as const), 0)];
    }
    default:
      return [save(null, 0)];
  }
}

/** Employment with the marginals of the distribution, founder and student roles being founders and students. */
function employmentFor(s: Stream, role: string, weights: readonly (readonly [Employment, number])[]): Employment {
  if (role === 'founder') return 'founder';
  if (role === 'student') return 'student';
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  const founderShare = (weights.find(([key]) => key === 'founder')?.[1] ?? 0) / total;
  // Founder roles are 8 %: the other founders come from the other roles; no other student.
  const adjusted = weights.map(([key, weight]) => {
    if (key === 'student') return [key, 0] as const;
    if (key === 'founder') return [key, Math.max(0, founderShare - 0.08) * total] as const;
    return [key, weight] as const;
  });
  return s.weighted(adjusted);
}

function buildOwnStars(
  ctx: PersonContext,
  project: ProjectPersonView,
  index: number,
  special: SpecialCase | null,
  served: boolean,
): WorldOwnStar[] {
  const { draws, now } = ctx;
  const repo = project.ownRepo;
  const s = draws.stream('person', index, `own_star_${repo.key}`);
  let offset: number;
  if (special === 'starred_yesterday') offset = 1 + s.next() * 0.9;
  else if (special === 'suspect_auto_new_account') offset = 2 + s.next() * 8;
  // A served special case is read by the first pass (`now` − 120 days + 2 h), before the enrichments.
  else if (served) offset = SERVED_MIN_OFFSET + s.next() * SERVED_SPREAD;
  else if (repo.curve !== null) offset = curveOffset(s, repo.curve, ctx.recordedAt);
  else offset = growthOffset(s, repo.ageDays ?? 365);
  return [{ repo: repo.key, starredAt: daysBefore(now, offset), removedAt: null }];
}

function buildStarredList(
  ctx: PersonContext,
  project: ProjectPersonView,
  index: number,
  special: SpecialCase | null,
  ownStars: readonly WorldOwnStar[],
  accountOffset: number,
  gone: boolean,
): WorldStarredList {
  const { draws, params, now } = ctx;
  const s = (name: string): Stream => draws.stream('person', index, name);
  const law = params.starredLists;
  let state: WorldStarredList['state'];
  if (special === 'list_hidden') state = 'hidden';
  else if (special === 'list_pending') state = 'pending';
  else if (special === 'list_capped') state = 'capped';
  else {
    const draw = s('list_state').next();
    if (draw < law.hiddenShare) state = 'hidden';
    else if (draw < law.hiddenShare + law.pendingShare) state = 'pending';
    else if (draw < law.hiddenShare + law.pendingShare + law.cappedShare) state = 'capped';
    else state = 'complete';
  }
  if (state === 'hidden' || gone) return { state: gone ? 'pending' : 'hidden', totalCount: 0, stars: [] };

  let total: number;
  if (state === 'capped') total = law.cap + 1 + s('list_total').int(0, 4000);
  else total = Math.max(1, Math.round(Math.exp(Math.log(law.median) + ctx.listSigma * s('list_total').normal())));
  if (state !== 'capped' && total > law.cap) state = 'capped';
  const size = Math.min(total, law.cap);

  const used = new Set<number>();
  const stars: WorldStarredRepo[] = [];
  const at = (maxOffset: number, draw: Stream): Date => {
    const bound = Math.max(1, Math.min(accountOffset, maxOffset));
    return daysBefore(now, 1 + (bound - 1) * draw.next() ** 2);
  };
  // The project's own repository starred, at the date of its star.
  for (const star of ownStars) {
    if (star.removedAt !== null) continue;
    if (project.ownRepo.key !== star.repo || used.has(project.ownRepo.githubId)) continue;
    used.add(project.ownRepo.githubId);
    stars.push({ repoGithubId: project.ownRepo.githubId, starredAt: star.starredAt });
  }
  // Comparison repositories of this project, correlated with each other (Gaussian copula, ρ = 0.6).
  const latent = s('compare_latent').normal();
  for (const [k, repo] of project.compareRepos.entries()) {
    if (stars.length >= size || used.has(repo.githubId)) continue;
    const z = 0.6 * latent + 0.8 * s(`compare_${k}`).normal();
    if (normalCdf(z) >= repo.share) continue;
    used.add(repo.githubId);
    stars.push({ repoGithubId: repo.githubId, starredAt: at(repo.maxOffset, s(`compare_at_${k}`)) });
  }
  // The rest from the catalog, popular repositories first (power law), without repeats; the
  // comparison and project repositories come only from the draws above, so that their shares hold.
  for (const repo of project.compareRepos) used.add(repo.githubId);
  used.add(project.ownRepo.githubId);
  const pick = s('catalog_pick');
  const catalog = ctx.catalog;
  let attempts = 0;
  let walk = Math.floor(pick.next() * catalog.size);
  while (stars.length < size && used.size < catalog.size + 1) {
    let rank: number;
    if (attempts < size * 4) {
      rank = zipfRank(pick, catalog.size, 0.9);
      attempts += 1;
    } else {
      rank = walk % catalog.size;
      walk += 1;
      if (walk > catalog.size * 2) break;
    }
    const repo = catalog.at(rank);
    if (used.has(repo.githubId)) continue;
    used.add(repo.githubId);
    const maxOffset =
      typeof repo.createdAt === 'string'
        ? daysSinceAtRecord(repo.createdAt, ctx.recordedAt)
        : (now.getTime() - repo.createdAt.getTime()) / DAY_MS;
    stars.push({ repoGithubId: repo.githubId, starredAt: at(maxOffset, pick) });
  }
  stars.sort((a, b) => b.starredAt.getTime() - a.starredAt.getTime() || a.repoGithubId - b.repoGithubId);
  return { state, totalCount: state === 'capped' ? total : stars.length, stars };
}
