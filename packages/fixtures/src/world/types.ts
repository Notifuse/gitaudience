import type { FixtureSample, FixtureScenario, FixtureStage, TrackedProfileField } from '@gitaudience/shared';
import type { Stream } from '../prng.js';
import type { Employment, Seniority } from '../scenarios/types.js';
import type { EmployerFacts, WorldAnswer, WorldTruth } from './agent-types.js';

/**
 * The fictitious world (v17, fiche 23): a pure value computed from the
 * scenario, the seed, `now` and the stage. Every simulated date is a `Date`
 * equal to `now` minus a drawn offset; the only absolute dates are the public
 * dates of real repositories, kept as `PublicDay` strings (never shifted).
 *
 * The world has one or more projects (`projects`, #115: one public repository
 * per project) and three views: GitHub, the agent, and the team. The writer
 * replays the world through the write functions of packages/db; the fake
 * GitHub view is written by `--to fake-github`.
 */

/** A public date of a real repository (`YYYY-MM-DD`), absolute. */
export type PublicDay = string;

export interface WorldMeta {
  scenario: FixtureScenario;
  seed: number;
  now: Date;
  stage: FixtureStage;
  generatorVersion: number;
  /** Sample mode (demo only): `{size, total}`. */
  sample: FixtureSample | null;
  /** Date of the record of the public figures of the real repositories. */
  publicDataRecordedAt: PublicDay;
}

/** The simulated steps (fiche 23, "Écriture : la chronologie simulée"). */
export interface WorldTimeline {
  /** Step 1: installation, members, projects, agent tokens, configuration v1. */
  install: Date;
  /** Step 3: first pass of each project's repository. */
  firstPass: Date;
  /** Step 4: calibration draw. */
  calibrationDraw: Date;
  /** Step 5: `starred_new` pass. */
  starredNew: Date;
  /** Step 6: enrichments, between these two dates. */
  enrichFrom: Date;
  enrichTo: Date;
  /** Step 7: daily passes of the last 90 days, from this date. */
  dailyFrom: Date;
  /**
   * The publications of the configuration and of the target profiles
   * (fiche 23, step 1 and step 8): the configuration v1 and P1 to P3 an
   * hour after the installation; the configuration v2 (P3 reduced) 20 days
   * before `now`, P1 v2 18 days before, P3 archived 15 days before, P4
   * created 12 days before (primary project only).
   */
  configV1: Date;
  configV2: Date;
  p1V2: Date;
  p3Archived: Date;
  p4Created: Date;
  /** Step 8: the team works on the people of the primary project from this date, one action a minute. */
  teamFrom: Date;
}

export interface WorldMember {
  key: string;
  name: string;
  email: string;
  role: 'owner' | 'member';
  isRoot: boolean;
  locale: 'en' | 'fr';
  createdAt: Date;
  /**
   * The token of the invitation link of a member who joined by invitation
   * (fiche 10), from the PRNG; null for the root member, who is a member
   * from the start (`ROOT_EMAIL`).
   */
  invitationToken: string | null;
}

export interface WorldToken {
  projectRank: number;
  key: string;
  name: string;
  scope: 'agent' | 'read';
  /** Key of the member who created it. */
  createdBy: string;
  /** The fictitious token itself, from the PRNG (a marked base is never exposed outside demo mode). */
  secret: string;
  createdAt: Date;
}

export interface WorldRepo {
  key: string;
  mode: 'own' | 'compare';
  /** A real public repository (demo repo, comparison repositories), with its public metadata only. */
  real: boolean;
  githubId: number;
  fullName: string;
  description: string | null;
  topics: string[];
  language: string | null;
  /** Public date for a real repository, simulated date for a fictitious one. */
  createdAt: Date | PublicDay;
  /** Project repository: the public star count (`projects.stargazer_count_api`). */
  stargazerCountApi: number | null;
  /** When the team added it. */
  addedAt: Date;
}

/** A project of the world (v17, fiche 23, #115). */
export interface WorldProject {
  /** 1-based rank in the world (`1` -> `0001` in `lock_id`, `2` -> `0002`). */
  rank: number;
  slug: string;
  primary: boolean;
  /** Slice of people in `world.person(index)`: `[personOffset, personOffset + personCount)`. */
  personOffset: number;
  personCount: number;
  /** Numeric GitHub owner id (`projects.repo_owner_github_id`). */
  ownerGithubId: number;
  /** Default MCP server name (`gitaudience-<slug>`). */
  mcpServerName: string;
  /** The single public repository of this project (`mode: 'own'`). */
  ownRepo: WorldRepo;
  /** Comparison repositories of this project (`mode: 'compare'`). */
  compareRepos: WorldRepo[];
  /** API tokens of this project (`agent`, plus `read` on primary). */
  tokens: WorldToken[];
  /** Sync incidents on this project's repository (`dev` primary only). */
  syncIncidents: WorldSyncIncident[];
}

/** A repository of the catalog that the starred lists may contain. */
export interface CatalogRepo {
  githubId: number;
  fullName: string;
  description: string | null;
  topics: string[];
  stargazerCount: number;
  /** Public day of a real repository; simulated date (`now` minus its age) of a synthetic one. */
  createdAt: PublicDay | Date;
  /** A synthetic repository completing the real catalog (perf only). */
  synthetic: boolean;
}

export interface WorldOrg {
  githubId: number;
  login: string;
  name: string;
}

/** A fictitious employer, under `.example`. */
export interface WorldEmployer {
  index: number;
  name: string;
  domain: string | null;
  /** Its size segment, or `unknown`. */
  size: string;
  /** Its industry segment, or `unknown`. */
  industry: string;
  /** The values of its other `company` facts, the same for each of its people (fiche 23, #86, #106). */
  facts: EmployerFacts;
}

/** The public GitHub profile of a person. */
export interface WorldProfile {
  name: string | null;
  bio: string | null;
  company: string | null;
  blog: string | null;
  location: string | null;
  twitter: string | null;
  followers: number;
  publicRepos: number;
  githubCreatedAt: Date;
  languages: string[];
  /** Logins of public organisations (at most 10). */
  orgs: string[];
  /** Public email of the profile, under `@example.com`. */
  email: string | null;
}

export interface WorldOwnStar {
  repo: string;
  starredAt: Date;
  /** The star was removed (the person leaves the audience when no star is left). */
  removedAt: Date | null;
}

export type StarredListState = 'complete' | 'capped' | 'hidden' | 'pending';

export interface WorldStarredRepo {
  repoGithubId: number;
  starredAt: Date;
}

export interface WorldStarredList {
  /** State of the reading by the instance (`starred_reads.state`): `pending` is a list not read yet. */
  state: StarredListState;
  /** `totalCount` on GitHub (0 for a hidden list); above the cap for a `capped` list. */
  totalCount: number;
  /** The list on GitHub, newest first, as far as the cap (3,000); empty for a hidden list. */
  stars: WorldStarredRepo[];
}

export interface WorldProfileChange {
  at: Date;
  fields: TrackedProfileField[];
  /** The profile after the change (the `profile` of the person is the one before). */
  after: WorldProfile;
}

/** The facts the world means for a person, used to check the data (not written as such). */
export interface WorldIntent {
  role: string;
  seniority: Seniority;
  employment: Employment;
  employer: number | null;
  countryCode: string | null;
  city: string | null;
  /** The special case of the plan this person carries, if any. */
  special: string | null;
}

export interface WorldPerson {
  index: number;
  projectRank: number;
  githubId: number;
  login: string;
  /** The profile when the person first starred. */
  profile: WorldProfile;
  /** A change of the profile during the daily passes (E10), if any. */
  profileChange: WorldProfileChange | null;
  /** Star on the project's repository. */
  ownStars: WorldOwnStar[];
  starredList: WorldStarredList;
  /** The account disappeared (E18). */
  goneAt: Date | null;
  intent: WorldIntent;
  /** What the agent can find about the person (v16, #106 to #109). */
  truth: WorldTruth;
  /** The answers of the agent when the person is served: the first at step 6, the next ones at the second services. */
  agent: WorldAnswer[];
}

/** A pass of a project's repository that ends `incomplete` (dev primary only), with its failed lot. */
export interface WorldSyncIncident {
  projectRank: number;
  repo: string;
  at: Date;
  failedLot: number;
}

/**
 * The catalog of the scenario, by rank (most starred first): real
 * repositories, completed with synthetic ones computed on demand (perf has
 * 500,000).
 */
export interface WorldCatalog {
  size: number;
  at(rank: number): CatalogRepo;
  byGithubId(githubId: number): CatalogRepo | undefined;
  /** A real repository of the catalog by its `full_name`. */
  byFullName(fullName: string): CatalogRepo | undefined;
  /** Number of real repositories, ranked first; the synthetic ones follow. */
  realCount: number;
}

/** Fictitious names drawn once per world for the special cases (#82). */
export interface WorldSpecialNames {
  /** Start of the 120-character company of `long_fields`. */
  longCompany: string;
  /** Company of `company_equals`, after its `=`. */
  equalsCompany: string;
  /** Employer set by `override_employer` for a person without one, and the stem of its domain. */
  overrideEmployer: { name: string; slug: string };
}

export interface World {
  meta: WorldMeta;
  timeline: WorldTimeline;
  instance: { name: string };
  members: WorldMember[];
  projects: WorldProject[];
  /** All tokens across all projects (in creation order). */
  tokens: WorldToken[];
  /** All distinct repositories followed across all projects (own repos first, then distinct compare repos). */
  repos: WorldRepo[];
  catalog: WorldCatalog;
  orgs: WorldOrg[];
  employers: WorldEmployer[];
  /** Six fictitious tool names (values of `competitor_tool`, the first three the alternatives of the configuration). */
  tools: string[];
  /** Twelve fictitious product names (values of `main_product`). */
  products: string[];
  specialNames: WorldSpecialNames;
  syncIncidents: WorldSyncIncident[];
  personCount: number;
  /** A stream of draws of the world (team decisions that need no person built: perf has 100,000 people). */
  stream(type: string, index: number, name: string): Stream;
  /** Person `index` (0 ≤ index < personCount), computed on demand: a pure function of the world parameters. */
  person(index: number): WorldPerson;
}
