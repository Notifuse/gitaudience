import { deriveMcpServerName, type FixtureScenario, type FixtureStage } from '@gitaudience/shared';
import { createDraws, type DrawSource } from '../prng.js';
import { DEMO_RECORDED_AT, demoCompare, demoRepo } from '../scenarios/demo.js';
import { scenarioParams } from '../scenarios/index.js';
import type { ProjectSpec, RealRepo, ScenarioParams } from '../scenarios/types.js';
import { GENERATOR_VERSION } from '../version.js';
import { realCatalog, SYNTHETIC_REPO_ID_BASE, syntheticRepo } from './catalog.js';
import { denylist, ForbiddenNames, NameBook, realNameParts } from './names.js';
import {
  buildPerson,
  type CompareRepoView,
  type OwnRepoView,
  type PersonContext,
  type ProjectPersonView,
} from './person.js';
import { buildEmployers, buildOrgs } from './pools.js';
import { DAY_MS, daysBefore, daysSinceAtRecord, HOUR_MS, publicDayTime } from './time.js';
import type {
  CatalogRepo,
  World,
  WorldCatalog,
  WorldMember,
  WorldPerson,
  WorldProject,
  WorldRepo,
  WorldSpecialNames,
  WorldSyncIncident,
  WorldTimeline,
  WorldToken,
} from './types.js';
import { memberNames } from './vocabulary.js';

export interface WorldOptions {
  scenario: FixtureScenario;
  seed: number;
  now: Date;
  stage?: FixtureStage;
  /** Size of the world (the demo sample); the scenario's by default. */
  people?: number;
  /** The draws; `createDraws(seed)` by default (a test may decorate them). */
  draws?: DrawSource;
}

/** github_id of the fictitious "own" repositories (perf and dev): ≥ 10¹², like every fictitious repository (#82). */
export const OWN_REPO_ID_BASE = 3_000_000_000_000;

/** Fictitious tools (values of `competitor_tool`) and products (values of `main_product`) of a world (fiche 23). */
export const TOOL_COUNT = 6;
export const PRODUCT_COUNT = 12;

const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** `now` must not precede the record of the public figures: a star would then precede its repository. */
export class NowBeforeRecordError extends Error {
  constructor(now: Date, recordedAt: string) {
    super(
      `--now ${now.toISOString()} is before ${recordedAt}, the date of the public figures of the real repositories: ` +
        'pass a later --now.',
    );
    this.name = 'NowBeforeRecordError';
  }
}

/**
 * The fictitious world of a scenario (v17, fiche 23): a pure function of the
 * scenario, the seed, `now`, the stage and the generator version. People
 * are computed on demand (`world.person(i)`), so that the 100,000 + 1,000
 * people of `perf` never sit in memory at once.
 */
export function buildWorld(options: WorldOptions): World {
  const params = scenarioParams(options.scenario, options.people);
  const draws = options.draws ?? createDraws(options.seed);
  if (draws.seed !== options.seed) throw new Error('the draws must come from the seed of the world');
  const now = new Date(options.now.getTime());
  const real = realCatalog();
  // The later record: a star date bound by it never precedes a repository (ISO days sort as text).
  const recordedAt = [real.recordedAt, DEMO_RECORDED_AT].sort().at(-1) ?? DEMO_RECORDED_AT;
  if (now.getTime() < publicDayTime(recordedAt)) throw new NowBeforeRecordError(now, recordedAt);

  const timeline: WorldTimeline = {
    install: daysBefore(now, 120),
    firstPass: new Date(daysBefore(now, 120).getTime() + 2 * HOUR_MS),
    calibrationDraw: new Date(daysBefore(now, 120).getTime() + 3 * HOUR_MS),
    starredNew: new Date(daysBefore(now, 120).getTime() + 4 * HOUR_MS),
    enrichFrom: daysBefore(now, 119),
    enrichTo: daysBefore(now, 91),
    dailyFrom: daysBefore(now, 90),
    configV1: new Date(daysBefore(now, 120).getTime() + HOUR_MS),
    configV2: daysBefore(now, 20),
    p1V2: daysBefore(now, 18),
    p3Archived: daysBefore(now, 15),
    p4Created: daysBefore(now, 12),
    teamFrom: daysBefore(now, 10),
  };

  const catalog = buildCatalog(draws, params, real.repos, now);
  const { projects, personViews, repos, tokens, syncIncidents } = buildProjects(
    draws,
    params,
    catalog,
    timeline,
    now,
    recordedAt,
  );

  // Fictitious names (#82): the owners of the fictitious repositories first, then the names
  // of the special cases, the employers and the organisations.
  const book = new NameBook(fictitiousNameFilter());
  for (const project of params.projects) {
    if (project.ownRepo.kind === 'fictitious') book.reserve(ownerOf(project.ownRepo.fullName));
  }
  const specialNames = buildSpecialNames(draws, book);
  // The names of the tools and of the products follow the rule of the employers (fiche 23, #82, #86).
  const tools = Array.from({ length: TOOL_COUNT }, (_, k) => book.draw(draws.stream('tool', k, 'name')).name);
  const products = Array.from({ length: PRODUCT_COUNT }, (_, k) => book.draw(draws.stream('product', k, 'name')).name);
  const employedShare = employedFraction(params);
  const employers = buildEmployers(
    draws,
    params.people * employedShare,
    params.distributions.employerSize,
    params.distributions.industry,
    book,
    { tools, products },
  );
  const orgs = buildOrgs(draws, params.people, book);
  const members = buildMembers(draws, timeline);

  const ctx: PersonContext = {
    draws,
    params,
    now,
    timeline,
    recordedAt,
    catalog,
    employers,
    orgs,
    specialNames,
    listSigma: listSigma(params),
  };

  const projectForIndex = (index: number): ProjectPersonView => {
    for (const view of personViews) {
      if (index >= view.personOffset && index < view.personOffset + view.personCount) return view;
    }
    throw new RangeError(`no person ${index} in a world of ${params.people}`);
  };

  return {
    meta: {
      scenario: params.name,
      seed: options.seed,
      now,
      stage: options.stage ?? 'full',
      generatorVersion: GENERATOR_VERSION,
      sample: params.sample,
      publicDataRecordedAt: recordedAt,
    },
    timeline,
    instance: { name: params.instanceName },
    members,
    projects,
    tokens,
    repos,
    catalog,
    orgs,
    employers: employers.employers,
    tools,
    products,
    specialNames,
    syncIncidents,
    personCount: params.people,
    stream(type, index, name) {
      return draws.stream(`world_${type}`, index, name);
    },
    person(index) {
      if (!Number.isInteger(index) || index < 0 || index >= params.people) {
        throw new RangeError(`no person ${index} in a world of ${params.people}`);
      }
      return buildPerson(ctx, projectForIndex(index), index);
    },
  };
}

/** Share of people with an employer: employees and founders (employment distribution). */
function employedFraction(params: ScenarioParams): number {
  const weights = params.distributions.employment;
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  const employed = weights.filter(([key]) => key === 'employee' || key === 'founder');
  return employed.reduce((sum, [, weight]) => sum + weight, 0) / total;
}

/**
 * σ of the uncapped starred lists: a log-normal of median `median` such that,
 * with `cappedShare` lists at the cap, the mean is ≈ `mean` (fiche 23: median
 * ≈ 40, mean ≈ 150, 3 % capped at 3,000).
 */
export function listSigma(params: ScenarioParams): number {
  const { median, mean, cappedShare, cap } = params.starredLists;
  const ratio = (mean - cappedShare * cap) / ((1 - cappedShare) * median);
  return ratio > 1 ? Math.sqrt(2 * Math.log(ratio)) : 0.5;
}

function catalogEntry(repo: RealRepo): CatalogRepo {
  return {
    githubId: repo.githubId,
    fullName: repo.fullName,
    description: repo.description,
    topics: repo.topics,
    stargazerCount: repo.stargazerCount,
    createdAt: repo.createdAt,
    synthetic: false,
  };
}

/** The catalog of the scenario: real repositories (with the demo ones as recorded), then synthetic ones. */
function buildCatalog(
  draws: DrawSource,
  params: ScenarioParams,
  realRepos: readonly CatalogRepo[],
  now: Date,
): WorldCatalog {
  const kept = params.catalog.real === 'all' ? [...realRepos] : realRepos.slice(0, params.catalog.real);
  const pinned: RealRepo[] = [];
  for (const project of params.projects) {
    if (project.ownRepo.kind === 'real') pinned.push(project.ownRepo.repo);
    for (const spec of project.compareRepos) if ('fullName' in spec.repo) pinned.push(spec.repo);
  }
  for (const repo of pinned) {
    const at = kept.findIndex((entry) => entry.githubId === repo.githubId);
    if (at >= 0) kept[at] = catalogEntry(repo);
    else kept.push(catalogEntry(repo));
  }
  kept.sort((a, b) => b.stargazerCount - a.stargazerCount || a.githubId - b.githubId);
  const byId = new Map(kept.map((repo) => [repo.githubId, repo]));
  const byName = new Map(kept.map((repo) => [repo.fullName, repo]));
  const lowest = kept.at(-1)?.stargazerCount ?? 1000;
  const size = Math.max(kept.length, params.catalog.total ?? 0);
  const synthetic = new Map<number, CatalogRepo>();
  const syntheticAt = (k: number): CatalogRepo => {
    const known = synthetic.get(k);
    if (known !== undefined) return known;
    const repo = syntheticRepo(draws, k, lowest, now);
    if (synthetic.size < 100_000) synthetic.set(k, repo);
    return repo;
  };
  return {
    size,
    realCount: kept.length,
    at(rank) {
      if (rank < kept.length) {
        const repo = kept[rank];
        if (repo !== undefined) return repo;
      }
      if (rank < 0 || rank >= size) throw new RangeError(`no catalog repository at rank ${rank}`);
      return syntheticAt(rank - kept.length);
    },
    byFullName(fullName) {
      return byName.get(fullName);
    },
    byGithubId(githubId) {
      const found = byId.get(githubId);
      if (found !== undefined) return found;
      const k = githubId - SYNTHETIC_REPO_ID_BASE;
      if (k >= 0 && k < size - kept.length) return syntheticAt(k);
      return undefined;
    },
  };
}

function buildOwnRepo(spec: ProjectSpec, rank: number, timeline: WorldTimeline, now: Date): WorldRepo {
  const key = `own-${rank}`;
  const addedAt = new Date(timeline.install.getTime() + (rank - 1) * 60_000);
  if (spec.ownRepo.kind === 'real') {
    return {
      key,
      mode: 'own',
      real: true,
      githubId: spec.ownRepo.repo.githubId,
      fullName: spec.ownRepo.repo.fullName,
      description: spec.ownRepo.repo.description,
      topics: spec.ownRepo.repo.topics,
      language: spec.ownRepo.repo.language,
      createdAt: spec.ownRepo.repo.createdAt,
      stargazerCountApi: spec.ownRepo.repo.stargazerCount,
      addedAt,
    };
  }
  return {
    key,
    mode: 'own',
    real: false,
    githubId: OWN_REPO_ID_BASE + rank,
    fullName: spec.ownRepo.fullName,
    description: spec.ownRepo.description,
    topics: spec.ownRepo.topics,
    language: spec.ownRepo.language,
    createdAt: daysBefore(now, spec.ownRepo.ageDays),
    // The public count of a fictitious repository is its number of active stars, set by the writer (fiche 12).
    stargazerCountApi: null,
    addedAt,
  };
}

function buildProjects(
  draws: DrawSource,
  params: ScenarioParams,
  catalog: WorldCatalog,
  timeline: WorldTimeline,
  now: Date,
  recordedAt: string,
): {
  projects: WorldProject[];
  personViews: ProjectPersonView[];
  repos: WorldRepo[];
  tokens: WorldToken[];
  syncIncidents: WorldSyncIncident[];
} {
  const projects: WorldProject[] = [];
  const personViews: ProjectPersonView[] = [];
  const allOwnRepos: WorldRepo[] = [];
  const compareByGithubId = new Map<number, WorldRepo>();
  const allTokens: WorldToken[] = [];
  const allIncidents: WorldSyncIncident[] = [];
  const takenMcp: string[] = [];
  let personOffset = 0;
  let tokenIndex = 0;

  for (const [idx, spec] of params.projects.entries()) {
    const rank = idx + 1;
    const mcpServerName = deriveMcpServerName(spec.slug, takenMcp);
    takenMcp.push(mcpServerName);

    const ownRepo = buildOwnRepo(spec, rank, timeline, now);
    allOwnRepos.push(ownRepo);

    const compareRepos: WorldRepo[] = [];
    const compareViews: CompareRepoView[] = [];
    for (const [k, compareSpec] of spec.compareRepos.entries()) {
      const repo =
        'fullName' in compareSpec.repo
          ? catalog.byGithubId(compareSpec.repo.githubId)
          : catalog.byFullName(compareSpec.repo.catalogFullName);
      if (repo === undefined) throw new Error(`comparison repository ${k} of ${spec.slug} is not in the catalog`);
      const language = 'fullName' in compareSpec.repo ? compareSpec.repo.language : null;
      const worldRepo: WorldRepo = {
        key: `compare-${rank}-${k + 1}`,
        mode: 'compare',
        real: !repo.synthetic,
        githubId: repo.githubId,
        fullName: repo.fullName,
        description: repo.description,
        topics: repo.topics,
        language,
        createdAt: repo.createdAt,
        stargazerCountApi: null,
        addedAt: new Date(timeline.install.getTime() + (k + 1) * HOUR_MS),
      };
      compareRepos.push(worldRepo);
      if (!compareByGithubId.has(worldRepo.githubId)) compareByGithubId.set(worldRepo.githubId, worldRepo);
      compareViews.push({
        githubId: worldRepo.githubId,
        share: compareSpec.share,
        maxOffset: typeof worldRepo.createdAt === 'string' ? daysSinceAtRecord(worldRepo.createdAt, recordedAt) : 365,
      });
    }

    const tokenSpecs: Array<readonly [string, string, 'agent' | 'read', number]> = [
      ['agent', spec.primary ? 'Laptop agent' : `Laptop agent (${spec.slug})`, 'agent', HOUR_MS / 2 + idx * 60_000],
      ...(spec.primary ? ([['read', 'Read-only dashboard', 'read', 3 * DAY_MS]] as const) : []),
    ];
    const projectTokens: WorldToken[] = tokenSpecs.map(([key, name, scope, after]) => {
      const k = tokenIndex;
      tokenIndex += 1;
      return {
        projectRank: rank,
        key,
        name,
        scope,
        createdBy: 'owner',
        secret: `ga_${draws.stream('token', k, 'secret').token(40, TOKEN_ALPHABET)}`,
        createdAt: new Date(timeline.install.getTime() + after),
      };
    });
    allTokens.push(...projectTokens);

    const projectIncidents: WorldSyncIncident[] = spec.syncIncident
      ? [{ projectRank: rank, repo: ownRepo.key, at: daysBefore(now, 2), failedLot: 2 }]
      : [];
    allIncidents.push(...projectIncidents);

    const ownView: OwnRepoView = {
      key: ownRepo.key,
      githubId: ownRepo.githubId,
      curve: spec.ownRepo.kind === 'real' ? spec.ownRepo.curve : null,
      ageDays: spec.ownRepo.kind === 'fictitious' ? spec.ownRepo.ageDays : null,
    };

    projects.push({
      rank,
      slug: spec.slug,
      primary: spec.primary,
      personOffset,
      personCount: spec.people,
      ownerGithubId: spec.ownerGithubId,
      mcpServerName,
      ownRepo,
      compareRepos,
      tokens: projectTokens,
      syncIncidents: projectIncidents,
    });
    personViews.push({
      projectSlug: spec.slug,
      projectRank: rank,
      personOffset,
      personCount: spec.people,
      specialCases: spec.specialCases,
      ownRepo: ownView,
      compareRepos: compareViews,
    });
    personOffset += spec.people;
  }

  return {
    projects,
    personViews,
    repos: [...allOwnRepos, ...compareByGithubId.values()],
    tokens: allTokens,
    syncIncidents: allIncidents,
  };
}

function buildMembers(draws: DrawSource, timeline: WorldTimeline): WorldMember[] {
  return memberNames.map((member, k) => ({
    key: k === 0 ? 'owner' : 'member',
    name: member.name,
    email: member.email,
    role: k === 0 ? 'owner' : 'member',
    isRoot: k === 0,
    locale: member.locale,
    createdAt: new Date(timeline.install.getTime() + k * DAY_MS),
    invitationToken: k === 0 ? null : draws.stream('member', k, 'invitation_token').token(43, TOKEN_ALPHABET),
  }));
}

/** Every person of the world, in index order. */
export function* worldPeople(world: World): Generator<WorldPerson> {
  for (let index = 0; index < world.personCount; index += 1) yield world.person(index);
}

/** Every person of one project of the world, in index order. */
export function* worldProjectPeople(world: World, project: WorldProject): Generator<WorldPerson> {
  const end = project.personOffset + project.personCount;
  for (let index = project.personOffset; index < end; index += 1) yield world.person(index);
}

/** The `full_name` of every real repository: the catalog, `demo.repo` and `demo.compare`. */
export function realFullNames(): string[] {
  return [
    ...realCatalog().repos.map((repo) => repo.fullName),
    demoRepo.fullName,
    ...demoCompare.map((spec) => ('fullName' in spec.repo ? spec.repo.fullName : spec.repo.catalogFullName)),
  ];
}

/** The filter of the fictitious names (#82): the denylist and the parts of the real `full_name`. */
export function fictitiousNameFilter(): ForbiddenNames {
  return new ForbiddenNames([...denylist(), ...realNameParts(realFullNames())]);
}

export function ownerOf(fullName: string): string {
  return fullName.split('/')[0] ?? fullName;
}

function buildSpecialNames(draws: DrawSource, book: NameBook): WorldSpecialNames {
  return {
    longCompany: book.draw(draws.stream('special_name', 0, 'long_company')).name,
    equalsCompany: book.draw(draws.stream('special_name', 1, 'equals_company')).name,
    overrideEmployer: book.draw(draws.stream('special_name', 2, 'override_employer')),
  };
}
