import type { Executor } from '@gitaudience/db';
import { readConfigFactsOfVersions } from '@gitaudience/db/companies/read';
import { listTargetProfiles, readConfigSettings } from '@gitaudience/db/config/read';
import { readCompareRepos } from '@gitaudience/db/github/read';
import { readInstanceSettings } from '@gitaudience/db/instance/read';
import type { ListFactValueRow, ListScoreRow } from '@gitaudience/db/people/read';
import { type DashboardFilterSql, readRemovedEmailsIn } from '@gitaudience/db/reports/read';
import {
  type DashboardFilter,
  DomainError,
  type ExportFact,
  type FactCondition,
  type FactPublic,
  type FollowedRepo,
  ISSUES_MAX,
  isEmptyDashboardFilter,
  LABEL_ID_PATTERN,
  type ListFact,
  type PeopleFilter,
  type PeopleSearch,
  type PeopleSort,
  type PeopleWhere,
  type PersonListProfileScore,
  type ProfileCondition,
  type ProfileFilter,
  type ProfileLevel,
  peopleFilterIssues,
  profileLevels,
  publicFactValue,
  rangeKeys,
  readFact,
  type SearchPeopleInput,
  type StoredFact,
  scrubView,
  searchFilterIssues,
  valueNorm,
  withoutFactKey,
} from '@gitaudience/shared';

export interface ActiveProfileRef {
  id: number;
  name: string;
  version: number;
}

export interface ListContext {
  facts: StoredFact[];
  olderFacts: StoredFact[][];
  profiles: ActiveProfileRef[];
  /** Comparison repositories of the project (`compare_repos.id`). */
  repos: { id: number; mode: 'own' | 'compare'; githubRepoId: number | null; fullName: string }[];
  fixture: boolean;
}

export async function readListContext(db: Executor, projectId: number): Promise<ListContext> {
  const settings = await readConfigSettings(db, projectId);
  const versions = await readConfigFactsOfVersions(db, projectId);
  const profiles = (await listTargetProfiles(db, projectId))
    .filter((profile) => profile.archivedAt === null)
    .map((profile) => ({ id: profile.id, name: profile.name, version: profile.version }));
  const repos = (await readCompareRepos(db, projectId)).map((repo) => ({
    id: repo.id,
    mode: 'compare' as const,
    githubRepoId: repo.githubRepoId,
    fullName: repo.fullName,
  }));
  const fixture = (await readInstanceSettings(db)).fixture !== null;
  const published = versions.find((version) => version.version === settings.configVersion);
  return {
    facts: published?.facts ?? [],
    olderFacts: versions.filter((version) => version !== published).map((version) => version.facts),
    profiles,
    repos,
    fixture,
  };
}

export function outputContext(context: ListContext) {
  return { facts: context.facts, activeProfileIds: context.profiles.map((profile) => profile.id) };
}

const RECENT_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const RANKS: Readonly<Record<'high' | 'medium' | 'low', 1 | 2 | 3>> = { high: 3, medium: 2, low: 1 };
const LEVEL_RANKS: Readonly<Record<ProfileLevel, 0 | 1 | 2 | 3>> = { high: 3, medium: 2, low: 1, unknown: 0 };

function refuse(issues: readonly { path: string }[]): void {
  const paths = [...new Set(issues.map((issue) => issue.path))];
  const first = paths[0];
  if (first !== undefined) throw new DomainError('validation', { path: first, paths });
}

function withRemovedOptions(context: ListContext): Array<StoredFact & { removedOptions?: { key: string }[] }> {
  return context.facts.map((fact) => {
    if (fact.type !== 'choice' && fact.type !== 'multi') return fact;
    const keys = new Set((fact.options ?? []).map((option) => option.key));
    const removed = context.olderFacts.flatMap((facts) =>
      (facts.find((older) => older.key === fact.key && older.type === fact.type)?.options ?? []).filter((option) => {
        if (keys.has(option.key)) return false;
        keys.add(option.key);
        return true;
      }),
    );
    return { ...fact, removedOptions: removed };
  });
}

export function listSearch(q: string | undefined): PeopleSearch {
  const text = (q ?? '').trim();
  if (text === '') return { kind: 'none' };
  if (text.includes('@')) return { kind: 'email', email: text.toLowerCase() };
  return textSearch(text);
}

function textSearch(text: string): PeopleSearch {
  const lower = text.toLowerCase();
  const words = lower.split(/[^\p{L}\p{N}]+/u).filter((word) => word !== '');
  const alphanumerics = lower.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  return { kind: 'text', words, contains: alphanumerics >= 3 ? lower : null };
}

function factConditionOf(fact: StoredFact, criterion: NonNullable<PeopleFilter['facts']>[string]): FactCondition {
  const values = (criterion.values ?? []).map((value) => (fact.type === 'list' ? valueNorm(value) : value));
  if (criterion.range !== undefined) values.push(...rangeKeys(fact.options ?? [], criterion.range));
  return {
    fact: fact.key,
    scope: fact.scope,
    values: [...new Set(values)],
    known: criterion.known === true,
    contains: criterion.contains === undefined ? null : valueNorm(criterion.contains),
    unknown: criterion.unknown === true,
    notSearched: criterion.not_searched === true,
  };
}

function validatePeopleFilter(filter: PeopleFilter, context: ListContext): void {
  const issues = peopleFilterIssues(filter, {
    facts: withRemovedOptions(context),
    activeProfileIds: context.profiles.map((profile) => profile.id),
  });
  if (filter.repos !== undefined) {
    const followed = new Set(context.repos.map((repo) => repo.id));
    if (filter.repos.ids.some((id) => !followed.has(id))) {
      issues.push({ path: 'repos.ids', message: 'not a comparison repository of this project' });
    }
  }
  refuse(issues);
}

export interface ResolvedLabels {
  texts: string[];
  ids: string[];
}

export async function resolveLabels(
  db: Executor,
  projectId: number,
  values: readonly string[],
): Promise<ResolvedLabels> {
  const removed = await readRemovedEmailsIn(db, projectId, values);
  return {
    texts: values.filter((text) => scrubView(text, { fixture: false, removedEmails: removed }) === text),
    ids: values.filter((value) => LABEL_ID_PATTERN.test(value)),
  };
}

/**
 * Validates and resolves a `DashboardFilter` into a `DashboardFilterSql` for
 * `ReportsService` (fiche 18, #129). When `excludeFactKey` is provided
 * (cross-faceting on `GET /reports/fact`), the full filter is always validated
 * first before stripping `excludeFactKey`.
 */
export async function resolveDashboardFilter(
  db: Executor,
  projectId: number,
  filter: DashboardFilter | undefined,
  now: Date,
  excludeFactKey?: string,
): Promise<DashboardFilterSql | null> {
  if (filter === undefined || isEmptyDashboardFilter(filter)) return null;
  const context = await readListContext(db, projectId);
  validatePeopleFilter(filter, context);
  const effective = excludeFactKey === undefined ? filter : withoutFactKey(filter, excludeFactKey);
  if (effective === undefined || isEmptyDashboardFilter(effective)) return null;
  const where = await listWhereFor(db, projectId, effective, undefined, context, now, { validated: true });
  return {
    ...(where.repos === undefined ? {} : { repos: where.repos }),
    ...(where.labels === undefined ? {} : { labels: where.labels }),
    ...(where.labelIds === undefined ? {} : { labelIds: where.labelIds }),
    ...(where.countries === undefined ? {} : { countries: where.countries }),
    ...(where.recentAlternativeStar === undefined ? {} : { recentAlternativeStar: where.recentAlternativeStar }),
    ...(where.facts === undefined ? {} : { facts: where.facts }),
    ...(where.profiles === undefined ? {} : { profiles: where.profiles }),
  };
}

export async function listWhereFor(
  db: Executor,
  projectId: number,
  filter: PeopleFilter,
  q: string | undefined,
  context: ListContext,
  now: Date,
  options?: { validated?: boolean },
): Promise<PeopleWhere> {
  if (options?.validated !== true) validatePeopleFilter(filter, context);
  const labels = filter.labels === undefined ? undefined : await resolveLabels(db, projectId, filter.labels);
  return listWhere(filter, q, context, now, labels, { validated: true });
}

export function listWhere(
  filter: PeopleFilter,
  q: string | undefined,
  context: ListContext,
  now: Date,
  labels?: ResolvedLabels,
  options?: { validated?: boolean },
): PeopleWhere {
  if (options?.validated !== true) validatePeopleFilter(filter, context);
  const where: PeopleWhere = {
    population: filter.suspects === 'only' ? 'suspects' : 'audience',
    search: listSearch(q),
  };
  if (filter.repos !== undefined) {
    const target = (repo: ListContext['repos'][number]): FollowedRepo =>
      repo.mode === 'own' ? { kind: 'own', repoId: repo.id } : { kind: 'compare', githubRepoId: repo.githubRepoId };
    const chosen = context.repos.filter((repo) => filter.repos?.ids.includes(repo.id));
    const others = context.repos.filter((repo) => !filter.repos?.ids.includes(repo.id));
    const mode = filter.repos.mode;
    where.repos = {
      mode,
      chosen: chosen.map(target),
      others: mode === 'exact' ? others.map(target) : [],
      listRead:
        (mode === 'none' && chosen.some((repo) => repo.mode === 'compare')) ||
        (mode === 'exact' && context.repos.some((repo) => repo.mode === 'compare')),
    };
  }
  if (filter.labels !== undefined) {
    if (labels === undefined) throw new Error('listWhere: the labels of the filter are resolved first (listWhereFor)');
    where.labels = labels.texts;
    if (labels.ids.length > 0) where.labelIds = labels.ids;
  }
  if (filter.countries !== undefined) where.countries = filter.countries;
  if (filter.states !== undefined) where.states = filter.states;
  if (filter.recent_alternative_star !== undefined) {
    where.recentAlternativeStar = {
      value: filter.recent_alternative_star,
      since: new Date(now.getTime() - RECENT_DAYS_MS).toISOString(),
    };
  }
  if (filter.facts !== undefined) {
    const facts = new Map(context.facts.map((fact) => [fact.key, fact]));
    where.facts = Object.entries(filter.facts).flatMap(([key, criterion]) => {
      const fact = facts.get(key);
      return fact === undefined ? [] : [factConditionOf(fact, criterion)];
    });
  }
  if (filter.profiles !== undefined) where.profiles = profileConditions(filter.profiles, context);
  return where;
}

/** Converts one profile filter criterion into a SQL `ProfileCondition` against the profile's active version (#150). */
export function profileConditionOf(
  profileId: number,
  criterion: ProfileFilter,
  currentVersion: number,
): ProfileCondition {
  const ranks =
    criterion.levels === undefined
      ? null
      : [...new Set(criterion.levels.map((level) => LEVEL_RANKS[level]))].sort((a, b) => b - a);
  return {
    profileId,
    minRank: criterion.min === undefined ? null : RANKS[criterion.min],
    ranks,
    freshVersion: criterion.fresh_only === true ? currentVersion : null,
    staleVersion: criterion.stale_only === true ? currentVersion : null,
  };
}

function profileConditions(
  profiles: Readonly<Record<string, ProfileFilter>>,
  context: ListContext,
): ProfileCondition[] {
  const versions = new Map(context.profiles.map((profile) => [String(profile.id), profile.version]));
  return Object.entries(profiles).map(([id, criterion]) => {
    const version = versions.get(id);
    if (version === undefined) throw new Error(`profileConditions: active version missing for profile ${id}`);
    return profileConditionOf(Number(id), criterion, version);
  });
}

export function searchWhere(input: SearchPeopleInput, context: ListContext, now: Date): PeopleWhere {
  const filter = input.filter;
  // `details.issues` as on every tool of /mcp (model §4.9): the path (`*` for the key or the id sent) and the
  // message that tells the reason apart; 20 at most (30 facts and 5 profiles may be sent).
  const issues = searchFilterIssues(filter, {
    facts: context.facts,
    activeProfileIds: context.profiles.map((p) => p.id),
  });
  if (issues.length > 0) throw new DomainError('validation', { issues: issues.slice(0, ISSUES_MAX) });
  const query = (input.query ?? '').trim();
  const where: PeopleWhere = { population: 'audience', search: query === '' ? { kind: 'none' } : textSearch(query) };
  if (filter === undefined) return where;
  if (filter.facts !== undefined) {
    const facts = new Map(context.facts.map((fact) => [fact.key, fact]));
    where.facts = Object.entries(filter.facts).flatMap(([key, criterion]) => {
      const fact = facts.get(key);
      if (fact === undefined) return [];
      return [
        factConditionOf(fact, {
          ...(criterion.values === undefined ? {} : { values: criterion.values }),
          ...(criterion.unknown === true ? { unknown: true as const } : {}),
          ...(criterion.not_searched === true ? { not_searched: true as const } : {}),
        }),
      ];
    });
  }
  if (filter.profiles !== undefined) {
    where.profiles = profileConditions(
      Object.fromEntries(Object.entries(filter.profiles).map(([id, min]) => [id, { min }])),
      context,
    );
  }
  if (filter.country !== undefined) where.countries = [filter.country];
  if (filter.recent_alternative_star !== undefined) {
    where.recentAlternativeStar = {
      value: filter.recent_alternative_star,
      since: new Date(now.getTime() - RECENT_DAYS_MS).toISOString(),
    };
  }
  return where;
}

export function listFacts(
  context: ListContext,
  rows: ReadonlyMap<string, readonly ListFactValueRow[]> | undefined,
  employerKey: string | null,
): Record<string, ListFact> {
  const facts: Record<string, ListFact> = {};
  for (const fact of context.facts) {
    if (fact.scope !== 'person') continue;
    const reading = readFact(rows?.get(fact.key) ?? [], employerKey);
    if (reading.state !== 'known') {
      facts[fact.key] = { state: reading.state };
      continue;
    }
    const value = publicFactValue(fact.type, reading.values);
    const options = new Set((fact.options ?? []).map((option) => option.key));
    const removed =
      (fact.type === 'choice' || fact.type === 'multi') && reading.values.some((row) => !options.has(row.valueNorm));
    facts[fact.key] = removed ? { state: 'known', value, removed: true } : { state: 'known', value };
  }
  return facts;
}

export function publicFacts(
  context: ListContext,
  rows: ReadonlyMap<string, readonly ListFactValueRow[]> | undefined,
  employerKey: string | null,
): Record<string, FactPublic> {
  const facts: Record<string, FactPublic> = {};
  for (const [key, fact] of Object.entries(listFacts(context, rows, employerKey))) {
    facts[key] = fact.state === 'known' ? { state: 'known', value: fact.value } : { state: fact.state };
  }
  return facts;
}

function levelOf(value: string): ProfileLevel {
  return profileLevels.find((level) => level === value) ?? 'unknown';
}

/** Public MCP profile scores (`PersonPublic.profiles`): strictly `{ level, stale }`, never `reason` nor `source`. */
export function profileScores(
  context: ListContext,
  scores: readonly ListScoreRow[] | undefined,
): Record<string, { level: ProfileLevel; stale: boolean }> {
  const found: Record<string, { level: ProfileLevel; stale: boolean }> = {};
  for (const profile of context.profiles) {
    const score = scores?.find((row) => row.profileId === profile.id);
    if (score === undefined) continue;
    found[String(profile.id)] = {
      level: levelOf(score.effectiveLevel),
      stale: score.profileVersion !== profile.version,
    };
  }
  return found;
}

/** REST list profile scores (`PersonListItem.profiles`, #150): includes effective `reason` and `source`. */
export function listProfileScores(
  context: ListContext,
  scores: readonly ListScoreRow[] | undefined,
): Record<string, PersonListProfileScore> {
  const found: Record<string, PersonListProfileScore> = {};
  for (const profile of context.profiles) {
    const score = scores?.find((row) => row.profileId === profile.id);
    if (score === undefined) continue;
    found[String(profile.id)] = {
      level: levelOf(score.effectiveLevel),
      stale: score.profileVersion !== profile.version,
      reason: score.reason,
      source: score.effectiveSource,
    };
  }
  return found;
}

export function exportFacts(context: ListContext): { facts: ExportFact[]; olderFacts: ExportFact[][] } {
  return { facts: context.facts, olderFacts: context.olderFacts };
}

export function checkSort(sort: PeopleSort, context: ListContext): void {
  if (sort.kind === 'profile' && !context.profiles.some((profile) => profile.id === sort.profileId)) {
    throw new DomainError('validation', { path: 'sort' });
  }
}
