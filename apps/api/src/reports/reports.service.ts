import type { Executor } from '@gitaudience/db';
import { readOpenAlerts } from '@gitaudience/db/alerts/read';
import { readPublishedConfig } from '@gitaudience/db/config/read';
import { readRemovedEmailsOf } from '@gitaudience/db/enrichment/read';
import {
  type CompareRepoRow,
  readCompareRepo,
  readCompareRepos,
  readReadyGithubAppIdByOwnerGithubId,
} from '@gitaudience/db/github/read';
import {
  type ProjectWithRepo,
  parseHighlightedReports,
  readProjectById,
  requireDefaultProjectId,
} from '@gitaudience/db/projects/read';
import {
  type DashboardFilterSql,
  type OverlapRepo,
  type ProfileFocusDiagnosticSpec,
  type ReportPersonRow,
  type ReportScope,
  readActiveProfileDetail,
  readAudienceCounts,
  readCohorts,
  readCompareCounts,
  readCountryCounts,
  readCoverage,
  readDistinguish,
  readEnrichedCount,
  readFactBaseCounts,
  readFactListValues,
  readFactValueGroups,
  readGeoGroups,
  readLanguageCounts,
  readLastSyncAt,
  readListsRead,
  readOverlapMasks,
  readOwnRepoStars,
  readProfileCounts,
  readProfileDetailCounts,
  readProfileFocusDiagnostics,
  readProfileTrend,
  readProjectHasEnriched,
  readRecentPeople,
  readRemovedEmailsIn,
  readRepoCountsRefreshedAt,
  readSample,
  readScopeCounts,
  readScopePeople,
  readScopeStarBuckets,
  readSelectionPeople,
  readSelectionRoles,
  readStarBuckets,
  readStarDates,
  readStarOrders,
  readStarredBefore,
  readTopCompanies,
  readTopRepos,
} from '@gitaudience/db/reports/read';
import {
  type AlertBannerView,
  alertBannerViewSchema,
  alertKinds,
  bucketPoints,
  cohortsView,
  cumulatedPoints,
  type DashboardQuery,
  type DashboardView,
  DomainError,
  dashboardCards,
  dashboardViewSchema,
  FACT_LIST_TOP,
  FACT_NOT_DISTRIBUTABLE,
  type FactBar,
  type FactDistribution,
  type FactReportQuery,
  factDistributionBars,
  factDistributionSchema,
  factOptionKeys,
  GEO_CITIES,
  type GeoQuery,
  type GeoView,
  type GetAudienceStatsOutput,
  geoViewSchema,
  getAudienceStatsOutputSchema,
  type HighlightedReport,
  highlightedReportSchema,
  isDistributableType,
  isEmptyDashboardFilter,
  OVERLAP_PEOPLE,
  type OverlapQuery,
  type OverlapView,
  overlapViewSchema,
  type ProfileCountsView,
  type ProfileFocusDiagnostic,
  type ProfileFocusDisplayItem,
  type ProfileReportView,
  periodBounds,
  profileCountRow,
  profileCountsViewSchema,
  profileReportViewSchema,
  profileTrendView,
  quarterStart,
  RECENT_STARGAZERS,
  REPORT_MIN_GROUP,
  type RepoAudienceQuery,
  type RepoAudienceView,
  type ReportPeriod,
  type ReportPerson,
  type ReportRepo,
  repoAudienceViewSchema,
  rolesFactOf,
  SAME_WEEK_MS,
  SMALL_GROUP_PEOPLE,
  type StarCurve,
  type StoredFact,
  scrubView,
  storedFocusRefSchema,
  TOP_COMPANIES,
  TOP_COUNTRIES,
  TOP_REPOS,
  type TopReposView,
  topReposViewSchema,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Clock } from '../infra/clock/clock.js';
import { Semaphore } from '../infra/concurrency/semaphore.js';
import type { McpCaller } from '../infra/mcp/mcp-tool.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { resolveDashboardFilter } from '../people/list-context.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const REPORTS_AT_ONCE = 4;
const TOP_LANGUAGES = 6;

interface ResolvedRepo {
  id: number;
  fullName: string;
  mode: 'own' | 'compare';
  githubId: number | null;
  githubRepoId: number | null;
  publicStars: number | null;
  description: string | null;
}

function projectAsRepo(project: ProjectWithRepo): ResolvedRepo {
  return {
    id: project.id,
    fullName: project.repoFullName,
    mode: 'own',
    githubId: project.repoGithubId,
    githubRepoId: project.githubRepoId,
    publicStars: project.stargazerCountApi,
    description: null,
  };
}

function compareAsRepo(row: CompareRepoRow): ResolvedRepo {
  return {
    id: row.id,
    fullName: row.fullName,
    mode: 'compare',
    githubId: row.githubId,
    githubRepoId: row.githubRepoId,
    publicStars: row.catalog?.stargazerCount ?? null,
    description: row.catalog?.description ?? null,
  };
}

function reportRepo(repo: ResolvedRepo): ReportRepo {
  return { id: repo.id, fullName: repo.fullName, mode: repo.mode, githubId: repo.githubId };
}

function scopeOf(repo: ResolvedRepo): ReportScope {
  return repo.mode === 'own' ? { kind: 'own' } : { kind: 'compare', githubRepoId: repo.githubRepoId };
}

function overlapRepoOf(repo: ResolvedRepo): OverlapRepo {
  return repo.mode === 'own' ? { kind: 'own' } : { kind: 'compare', githubRepoId: repo.githubRepoId };
}

function reportPerson(person: ReportPersonRow): ReportPerson {
  return {
    personId: person.personId,
    githubId: person.githubId,
    login: person.login,
    name: person.name,
    employerName: person.employerName,
    countryCode: person.countryCode,
    enrichState: reportEnrichState(person.enrichState),
  };
}

function reportEnrichState(state: string): ReportPerson['enrichState'] {
  switch (state) {
    case 'pending':
    case 'done':
    case 'to_review':
    case 'skipped':
    case 'error':
      return state;
    default:
      throw new Error(`unknown enrich_state ${state}`);
  }
}

async function withoutRemovedEmails<T extends ReportPerson>(db: Executor, people: readonly T[]): Promise<T[]> {
  const removed = await readRemovedEmailsOf(
    db,
    people.map((person) => person.personId),
  );
  return people.map((person) =>
    scrubView(person, { fixture: false, removedEmails: removed.get(person.personId) ?? new Set<string>() }),
  );
}

async function companiesWithoutRemovedEmails<T extends { key: string; name: string; count: number }>(
  db: Executor,
  projectId: number,
  companies: { total: number; people: number; top: T[] },
): Promise<{ total: number; people: number; top: T[] }> {
  const removed = await readRemovedEmailsIn(
    db,
    projectId,
    companies.top.map((company) => company.name),
  );
  return { ...companies, top: scrubView(companies.top, { fixture: false, removedEmails: removed }) };
}

async function listBarsWithoutRemovedEmails(
  db: Executor,
  projectId: number,
  bars: readonly FactBar[],
): Promise<FactBar[]> {
  const texts = bars.flatMap((bar) =>
    bar.kind === 'value' ? [bar.key, ...(bar.label === undefined ? [] : [bar.label])] : [],
  );
  const removed = await readRemovedEmailsIn(db, projectId, texts);
  if (removed.size === 0) return [...bars];
  const masked = scrubView([...bars], { fixture: false, removedEmails: removed });
  const taken = new Set(
    masked.flatMap((bar, index) => {
      const before = bars[index];
      return bar.kind === 'value' && before?.kind === 'value' && before.key === bar.key ? [bar.key] : [];
    }),
  );
  return masked.map((bar, index) => {
    const before = bars[index];
    if (bar.kind !== 'value' || before?.kind !== 'value' || before.key === bar.key) return bar;
    let key = bar.key;
    for (let n = 2; taken.has(key); n += 1) key = `${bar.key} (${n})`;
    taken.add(key);
    return { ...bar, key };
  });
}

export function selectionSides(
  masks: ReadonlyMap<number, { count: number; enriched: number }>,
  pivotBit: number,
  required: number,
): Record<'selected' | 'rest', { total: number; enriched: number }> {
  const sides = { selected: { total: 0, enriched: 0 }, rest: { total: 0, enriched: 0 } };
  for (const [mask, { count, enriched }] of masks) {
    if ((mask & pivotBit) === 0) continue;
    const side = (mask & required) === required ? sides.selected : sides.rest;
    side.total += count;
    side.enriched += enriched;
  }
  return sides;
}

@Injectable()
export class ReportsService {
  constructor(
    @Inject(DB) private readonly pool: Executor,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private readonly reports = new Semaphore(REPORTS_AT_ONCE);

  private read<T>(work: (db: Executor) => Promise<T>): Promise<T> {
    return this.reports.run(() =>
      this.pool.transaction(work, { isolationLevel: 'repeatable read', accessMode: 'read only' }),
    );
  }

  private async publishedFacts(db: Executor, projectId: number): Promise<StoredFact[]> {
    return (await readPublishedConfig(db, projectId))?.config.facts ?? [];
  }

  private async scale(db: Executor): Promise<number> {
    const sample = await readSample(db);
    return sample === null ? 1 : sample.total / sample.size;
  }

  private async requireProject(db: Executor, projectId?: number): Promise<ProjectWithRepo> {
    const pid = projectId ?? (await requireDefaultProjectId(db));
    const project = await readProjectById(db, pid);
    if (project === null) throw new DomainError('not_found');
    return project;
  }

  private async resolveRepo(db: Executor, project: ProjectWithRepo, id: number | undefined): Promise<ResolvedRepo> {
    if (id === undefined) return projectAsRepo(project);
    const compare = await readCompareRepo(db, project.id, id);
    if (compare !== null) return compareAsRepo(compare);
    throw new DomainError('not_found');
  }

  async fact(query: FactReportQuery, projectId?: number): Promise<FactDistribution> {
    return this.read(async (db) => {
      const project = await this.requireProject(db, projectId);
      const pid = project.id;
      const now = this.clock.now();
      const hasFilter = !isEmptyDashboardFilter(query.filter);
      if (query.repo !== undefined && hasFilter) {
        throw new DomainError('validation', { path: 'filter', paths: ['filter'] });
      }
      const fact = (await this.publishedFacts(db, pid)).find((candidate) => candidate.key === query.fact);
      if (fact === undefined || !isDistributableType(fact.type)) {
        throw new DomainError('validation', { key: 'fact', check: FACT_NOT_DISTRIBUTABLE });
      }
      const type = fact.type;
      if (query.limit !== undefined && type !== 'list') {
        throw new DomainError('validation', { path: 'limit', paths: ['limit'] });
      }
      const filterSql = await resolveDashboardFilter(db, pid, query.filter, now, fact.key);
      const scope: ReportScope =
        query.repo === undefined ? { kind: 'all' } : scopeOf(await this.resolveRepo(db, project, query.repo));
      const optionKeys = type === 'bool' ? ['true', 'false'] : factOptionKeys(fact);
      const limit = query.limit ?? FACT_LIST_TOP;
      const [enriched, counts, values] = await Promise.all([
        readEnrichedCount(db, pid, scope, filterSql),
        readFactBaseCounts(db, pid, scope, fact, optionKeys, filterSql),
        type === 'list'
          ? readFactListValues(db, pid, scope, fact, limit, filterSql)
          : readFactValueGroups(db, pid, scope, fact, filterSql).then((groups) => ({
              values: groups,
              distinctValues: 0,
            })),
      ]);
      const shown = factDistributionBars({ type, options: fact.options }, values.values, counts);
      const bars = type === 'list' ? await listBarsWithoutRemovedEmails(db, pid, shown) : shown;
      return factDistributionSchema.parse({
        fact: fact.key,
        type,
        scope: fact.scope,
        base: counts.base,
        not_searched: Math.max(0, enriched - counts.base),
        bars,
        ...(type === 'list' ? { distinct_values: values.distinctValues } : {}),
        computed_at: now.toISOString(),
      });
    });
  }

  async dashboard(query: DashboardQuery, projectId?: number): Promise<DashboardView> {
    return this.read(async (db) => {
      const project = await this.requireProject(db, projectId);
      const pid = project.id;
      const now = this.clock.now();
      const filterSql = await resolveDashboardFilter(db, pid, query.filter, now);
      const [facts, compareRows, counts, countries, companies, lastSyncAt, recent, scale, listsRead] =
        await Promise.all([
          this.publishedFacts(db, pid),
          readCompareRepos(db, pid),
          readAudienceCounts(db, pid, new Date(now.getTime() - 30 * DAY_MS), filterSql),
          readCountryCounts(db, pid, { kind: 'all' }, filterSql),
          readTopCompanies(db, pid, TOP_COMPANIES, filterSql),
          readLastSyncAt(db, pid),
          readRecentPeople(db, pid, RECENT_STARGAZERS, filterSql),
          this.scale(db),
          readListsRead(db, pid, filterSql),
        ]);
      const ownRepo = projectAsRepo(project);
      const compare = compareRows.map(compareAsRepo);
      const compareIds = compare.flatMap((repo) => (repo.githubRepoId === null ? [] : [repo.githubRepoId]));
      const roles = rolesFactOf(facts);
      const roleOptionKeys = roles === null ? null : factOptionKeys(roles);
      const [profiles, curve, overlap, cohorts, projectHasEnriched] = await Promise.all([
        this.readProfiles(db, pid, filterSql, counts.audience),
        this.starCurve(db, project, query.period, now, scale, filterSql),
        readCompareCounts(db, pid, compareIds, false, filterSql),
        readCohorts(db, pid, { kind: 'own' }, quarterStart(now, -3), roles?.key ?? null, filterSql),
        filterSql === null ? Promise.resolve(counts.enriched > 0) : readProjectHasEnriched(db, pid),
      ]);
      const { highlighted, cards } = dashboardCards(
        storedHighlighted(parseHighlightedReports(project.highlightedReports)),
        facts,
      );
      return dashboardViewSchema.parse({
        computedAt: now.toISOString(),
        projectHasEnriched,
        highlighted,
        cards,
        scope: {
          own: [reportRepo(ownRepo)],
          compare: compare.map(reportRepo),
          lastSyncAt: lastSyncAt?.toISOString() ?? null,
        },
        kpis: {
          stargazers: counts.stargazers,
          suspects: counts.suspects,
          audience: counts.audience,
          new30Days: counts.newSince,
          enriched: counts.enriched,
          pending: counts.pending,
          toReview: counts.toReview,
          skipped: counts.skipped,
          error: counts.error,
          withEmployer: counts.withEmployer,
          companies: counts.employers,
          declaredCompanies: counts.declaredCompanies,
        },
        curve,
        profiles,
        countries: {
          located: countries.reduce((sum, row) => sum + row.count, 0),
          top: countries.slice(0, TOP_COUNTRIES),
        },
        companies: await companiesWithoutRemovedEmails(db, pid, companies),
        overlap: {
          listsRead,
          repos: compare.map((repo) => ({
            repo: reportRepo(repo),
            count: repo.githubRepoId === null ? 0 : (overlap.get(repo.githubRepoId) ?? 0),
          })),
        },
        recent: await withoutRemovedEmails(
          db,
          recent.map((person) => ({
            ...reportPerson(person),
            starredAt: person.firstStarredAt.toISOString(),
            repos: [project.repoFullName],
          })),
        ),
        cohorts: cohortsView(cohorts.quarters, cohorts.values, {
          now,
          period: '12m',
          optionKeys: roleOptionKeys,
        }),
      });
    });
  }

  async audienceStats(caller: McpCaller): Promise<GetAudienceStatsOutput> {
    return this.read(async (db) => {
      const pid = caller.projectId;
      const now = this.clock.now();
      const counts = await readAudienceCounts(db, pid, new Date(now.getTime() - 30 * DAY_MS));
      const { audience, rows } = await readProfileCounts(db, pid);
      return getAudienceStatsOutputSchema.parse({
        computed_at: now.toISOString(),
        stargazers: counts.stargazers,
        suspects: counts.suspects,
        audience: counts.audience,
        new_30_days: counts.newSince,
        enriched: counts.enriched,
        pending: counts.pending,
        to_review: counts.toReview,
        skipped: counts.skipped,
        error: counts.error,
        with_employer: counts.withEmployer,
        companies: counts.employers,
        profiles: Object.fromEntries(
          rows.map((row) => {
            const { profileId, ...counters } = profileCountRow(row, audience);
            return [String(profileId), counters];
          }),
        ),
      });
    });
  }

  async profileCounts(projectId?: number): Promise<ProfileCountsView> {
    return this.read(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      return this.readProfiles(db, pid);
    });
  }

  async profileDetail(profileId: number, projectId?: number): Promise<ProfileReportView> {
    return this.read(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const now = this.clock.now();
      const active = await readActiveProfileDetail(db, pid, profileId);
      if (active === null) throw new DomainError('not_found');

      const focus = z.array(storedFocusRefSchema).parse(active.focus);
      const facts = await this.publishedFacts(db, pid);
      const projectHasEnriched = await readProjectHasEnriched(db, pid);
      const counts = await readProfileDetailCounts(db, pid, active.id, active.version);
      const trendRows = await readProfileTrend(db, pid, active.id, active.version, quarterStart(now, -3));

      const factsByKey = new Map(facts.map((fact) => [fact.key, fact]));
      const focusDisplay: ProfileFocusDisplayItem[] = focus.map((ref) => {
        const fact = factsByKey.get(ref.fact_key);
        const option =
          ref.option_key === undefined
            ? undefined
            : (fact?.options ?? []).find((candidate) => candidate.key === ref.option_key);
        return {
          factKey: ref.fact_key,
          factLabel: fact?.label ?? ref.fact_key,
          optionKey: ref.option_key ?? null,
          optionLabel: ref.option_key === undefined ? null : (option?.label ?? ref.option_key),
        };
      });

      // Group focus refs by distinct fact in order of first appearance.
      const grouped = new Map<
        string,
        { fact: StoredFact; wholeFact: boolean; optionKeys: string[]; optionLabels: Map<string, string> }
      >();
      for (const ref of focus) {
        const fact = factsByKey.get(ref.fact_key);
        if (fact === undefined) continue;
        let entry = grouped.get(fact.key);
        if (entry === undefined) {
          entry = { fact, wholeFact: false, optionKeys: [], optionLabels: new Map() };
          grouped.set(fact.key, entry);
        }
        if (ref.option_key === undefined) {
          entry.wholeFact = true;
          entry.optionKeys = [];
        } else if (!entry.wholeFact && !entry.optionKeys.includes(ref.option_key)) {
          const option = (fact.options ?? []).find((candidate) => candidate.key === ref.option_key);
          if (option !== undefined) {
            entry.optionKeys.push(option.key);
            entry.optionLabels.set(option.key, option.label);
          }
        }
      }

      const specs: ProfileFocusDiagnosticSpec[] = [...grouped.values()].map((entry) => {
        const targetOptions = entry.wholeFact ? [] : entry.optionKeys;
        const matchKind = targetOptions.length > 0 ? 'options' : entry.fact.type === 'bool' ? 'bool_true' : 'known';
        return {
          factKey: entry.fact.key,
          scope: entry.fact.scope,
          matchKind,
          targetOptions,
        };
      });

      const diag = await readProfileFocusDiagnostics(db, pid, active.id, active.version, specs);
      const focusDiagnostics: ProfileFocusDiagnostic[] = [...grouped.values()].map((entry) => {
        const row = diag.byFact.get(entry.fact.key);
        const searched = row?.searched ?? 0;
        const known = row?.known ?? 0;
        const unknown = Math.max(0, searched - known);
        const notSearched = Math.max(0, diag.enriched - searched);
        const targetOptions = entry.wholeFact
          ? []
          : entry.optionKeys.map((key) => ({ key, label: entry.optionLabels.get(key) ?? key }));
        return {
          factKey: entry.fact.key,
          label: entry.fact.label,
          type: entry.fact.type,
          scope: entry.fact.scope,
          targetOptions,
          coverage: { enriched: diag.enriched, known, unknown, notSearched },
          comparison: {
            targetMatched: row?.targetMatched ?? 0,
            targetBase: diag.targetBase,
            restMatched: row?.restMatched ?? 0,
            restBase: diag.restBase,
          },
        };
      });

      // Server-side E21 masking within the current project for every display text of the detail view.
      const texts: string[] = [
        active.name,
        active.description,
        ...focusDisplay.flatMap((item) => [item.factLabel, ...(item.optionLabel === null ? [] : [item.optionLabel])]),
        ...focusDiagnostics.flatMap((item) => [item.label, ...item.targetOptions.map((opt) => opt.label)]),
      ];
      const removed = await readRemovedEmailsIn(db, pid, texts);
      const scrub = (text: string) =>
        removed.size === 0 ? text : scrubView(text, { fixture: false, removedEmails: removed });

      const maskedName = scrub(active.name);
      const countRow = profileCountRow(
        {
          profileId: active.id,
          name: maskedName,
          high: counts.high,
          medium: counts.medium,
          low: counts.low,
          unknown: counts.unknown,
          stale: counts.stale,
          scored: counts.scored,
        },
        counts.audience,
      );

      return profileReportViewSchema.parse({
        computedAt: now.toISOString(),
        projectHasEnriched,
        profile: {
          id: active.id,
          version: active.version,
          name: maskedName,
          description: scrub(active.description),
          focus,
          focusDisplay: focusDisplay.map((item) => ({
            ...item,
            factLabel: scrub(item.factLabel),
            optionLabel: item.optionLabel === null ? null : scrub(item.optionLabel),
          })),
          displayOrder: active.displayOrder,
          publishedAt: active.publishedAt.toISOString(),
        },
        counts: {
          ...countRow,
          audience: counts.audience,
          enriched: counts.enriched,
          overrides: counts.overrides,
        },
        trend: profileTrendView(trendRows, now),
        focusDiagnostics: focusDiagnostics.map((item) => ({
          ...item,
          label: scrub(item.label),
          targetOptions: item.targetOptions.map((opt) => ({ ...opt, label: scrub(opt.label) })),
        })),
      });
    });
  }

  private async readProfiles(
    db: Executor,
    projectId: number,
    filter?: DashboardFilterSql | null,
    audienceSize?: number,
  ): Promise<ProfileCountsView> {
    const { audience, rows } = await readProfileCounts(db, projectId, filter, audienceSize);
    const removed = await readRemovedEmailsIn(
      db,
      projectId,
      rows.map((row) => row.name),
    );
    const profiles = rows.map((row) => {
      const masked =
        removed.size === 0 ? row : { ...row, name: scrubView(row.name, { fixture: false, removedEmails: removed }) };
      return profileCountRow(masked, audience);
    });
    return profileCountsViewSchema.parse({ base: audience, profiles });
  }

  private async starCurve(
    db: Executor,
    project: ProjectWithRepo,
    period: ReportPeriod,
    now: Date,
    scale: number,
    filter?: DashboardFilterSql | null,
  ): Promise<StarCurve | null> {
    const totals = await readOwnRepoStars(db, project.id, filter);
    if (totals.stars === 0) return null;
    const bounds = periodBounds(period, now, totals.first);
    const counts = await readStarBuckets(db, project.id, bounds, filter);
    return {
      repo: reportRepo(projectAsRepo(project)),
      trackedSince: project.createdAt.toISOString(),
      points: cumulatedPoints(bounds, counts, now, scale),
      scale,
      tooFew: [],
    };
  }

  async repoAudience(query: RepoAudienceQuery, projectId?: number): Promise<RepoAudienceView> {
    return this.read(async (db) => {
      const project = await this.requireProject(db, projectId);
      const pid = project.id;
      const now = this.clock.now();
      const repo = await this.resolveRepo(db, project, query.repo);
      const scope = scopeOf(repo);
      const [facts, compareRows, coverage, counts, sample] = await Promise.all([
        this.publishedFacts(db, pid),
        readCompareRepos(db, pid),
        readCoverage(db, pid),
        readScopeCounts(db, pid, scope, new Date(now.getTime() - 30 * DAY_MS)),
        this.scale(db),
      ]);
      const listsRead = coverage.complete + coverage.capped;
      const roles = rolesFactOf(facts);
      const optionKeys = roles === null ? null : factOptionKeys(roles);
      const bounds = periodBounds(query.period, now, query.period === 'all' ? counts.first : null);
      const ownRepo = projectAsRepo(project);
      const small = counts.audience < REPORT_MIN_GROUP;
      const [months, people, starredBefore, cohorts, languages, distinguish] = await Promise.all([
        readScopeStarBuckets(db, pid, scope, bounds),
        small ? readScopePeople(db, pid, scope, SMALL_GROUP_PEOPLE) : Promise.resolve(null),
        scope.kind === 'compare' && scope.githubRepoId !== null
          ? readStarredBefore(db, pid, scope.githubRepoId)
          : Promise.resolve({ before: 0, both: 0 }),
        readCohorts(db, pid, scope, query.period === 'all' ? null : quarterStart(now, -3), roles?.key ?? null),
        readLanguageCounts(db, pid, scope),
        scope.kind === 'own' && roles !== null && optionKeys !== null
          ? this.distinguish(db, pid, compareRows.map(compareAsRepo), roles.key, optionKeys)
          : Promise.resolve(null),
      ]);
      return repoAudienceViewSchema.parse({
        computedAt: now.toISOString(),
        repo: { ...reportRepo(repo), description: repo.description },
        publicStars: repo.publicStars,
        audience: counts.audience,
        enriched: counts.enriched,
        stargazers: counts.stargazers,
        suspects: counts.suspects,
        new30Days: counts.newSince,
        withEmployer: counts.withEmployer,
        listsRead,
        coverage,
        scale: repo.mode === 'compare' ? sample : 1,
        starredBefore: {
          ...starredBefore,
          own: repo.mode === 'compare' ? reportRepo(ownRepo) : null,
        },
        months: bucketPoints(bounds, months),
        people: people === null ? null : await withoutRemovedEmails(db, people.map(reportPerson)),
        distinguish,
        cohorts: cohortsView(cohorts.quarters, cohorts.values, { now, period: query.period, optionKeys }),
        languages: {
          base: languages.reduce((sum, row) => sum + row.count, 0),
          top: languages
            .flatMap((row) => (row.language === null ? [] : [{ language: row.language, count: row.count }]))
            .slice(0, TOP_LANGUAGES),
        },
      });
    });
  }

  private async distinguish(
    db: Executor,
    projectId: number,
    compare: readonly ResolvedRepo[],
    rolesKey: string,
    optionKeys: readonly string[],
  ): Promise<RepoAudienceView['distinguish']> {
    const known = compare.filter((row) => row.githubRepoId !== null);
    const counts = await readCompareCounts(
      db,
      projectId,
      known.flatMap((row) => (row.githubRepoId === null ? [] : [row.githubRepoId])),
      true,
    );
    const size = (row: ResolvedRepo) => (row.githubRepoId === null ? 0 : (counts.get(row.githubRepoId) ?? 0));
    const best = [...known].sort((a, b) => size(b) - size(a) || a.id - b.id)[0];
    if (best === undefined || best.githubRepoId === null || size(best) === 0) return null;
    const groups = await readDistinguish(db, projectId, best.githubRepoId, rolesKey);
    const byKey = new Map(groups.values.map((value) => [value.key, value]));
    return {
      compare: reportRepo(best),
      withBase: groups.withBase,
      withoutBase: groups.withoutBase,
      rows: optionKeys.flatMap((key) => {
        const row = byKey.get(key);
        return row === undefined ? [] : [{ key, with: row.with, without: row.without }];
      }),
    };
  }

  async overlap(query: OverlapQuery, projectId?: number): Promise<OverlapView> {
    return this.read(async (db) => {
      const project = await this.requireProject(db, projectId);
      const pid = project.id;
      const now = this.clock.now();
      const compareRows = (await readCompareRepos(db, pid)).map(compareAsRepo);
      const pivot = projectAsRepo(project);
      const chosen: ResolvedRepo[] = [
        pivot,
        ...query.repos.map((id) => {
          const row = compareRows.find((candidate) => candidate.id === id);
          if (row === undefined) throw new DomainError('not_found');
          return row;
        }),
      ];
      const repos = chosen.map(overlapRepoOf);
      const listsOnly = chosen.some((row) => row.mode === 'compare');
      const bit = (index: number) => 2 ** index;
      const all = chosen.reduce((bits, _row, index) => bits | bit(index), 0);
      const others = chosen.slice(1);
      const compareBitOf = new Map(others.map((row, index) => [row.id, bit(index + 1)]));
      const selected = query.selected ?? null;
      const reading = readOverlapMasks(db, pid, repos, listsOnly);
      const [coverage, scale, masks, orders, selection] = await Promise.all([
        readCoverage(db, pid),
        this.scale(db),
        reading,
        readStarOrders(db, pid, repos[0] ?? overlapRepoOf(pivot), repos.slice(1), listsOnly, SAME_WEEK_MS / 1000),
        selected === null
          ? Promise.resolve(null)
          : this.selection(
              db,
              pid,
              repos,
              chosen,
              listsOnly,
              selected === 'all' ? all : bit(0) | (compareBitOf.get(selected) ?? 0),
              selected,
              reading,
            ),
      ]);
      const within = (bits: number) => {
        let n = 0;
        for (const [mask, { count }] of masks) if ((mask & bits) === bits) n += count;
        return n;
      };
      const intersections: OverlapView['intersections'] = others.map((row, index) => ({
        with: row.id,
        count: within(bit(0) | bit(index + 1)),
        order: (['other_first', 'pivot_first', 'same_week'] as const).map((kind) => ({
          kind,
          other: row.id,
          count: orders.pairs.find((pair) => pair.other === index && pair.kind === kind)?.count ?? 0,
        })),
      }));
      if (others.length >= 2) {
        intersections.push({
          with: 'all',
          count: within(all),
          order: (['pivot_last', 'pivot_middle', 'pivot_first', 'pivot_same_week', 'all_same_week'] as const).map(
            (kind) => ({ kind, other: null, count: orders.all.find((order) => order.kind === kind)?.count ?? 0 }),
          ),
        });
      }
      return overlapViewSchema.parse({
        computedAt: now.toISOString(),
        pivot: reportRepo(pivot),
        repos: chosen.map((row, index) => ({
          ...reportRepo(row),
          publicStars: row.publicStars,
          audience: within(bit(index)),
        })),
        coverage,
        base: [...masks.values()].reduce((sum, { count }) => sum + count, 0),
        pivotBase: within(bit(0)),
        scale,
        upset: [...masks.entries()]
          .map(([mask, { count }]) => ({
            repos: chosen.filter((_row, index) => (mask & bit(index)) !== 0).map((row) => row.id),
            count,
          }))
          .sort((a, b) => b.count - a.count || a.repos.length - b.repos.length || compareIds(a.repos, b.repos)),
        intersections,
        matrix: chosen.map((row, r) => ({
          row: row.id,
          cells: chosen.flatMap((col, c) =>
            c === r
              ? []
              : [
                  {
                    col: col.id,
                    count: row.mode === 'compare' && col.mode === 'compare' ? null : within(bit(r) | bit(c)),
                  },
                ],
          ),
        })),
        selection,
      });
    });
  }

  private async selection(
    db: Executor,
    projectId: number,
    repos: readonly OverlapRepo[],
    chosen: readonly ResolvedRepo[],
    listsOnly: boolean,
    required: number,
    selected: number | 'all',
    masks: Promise<ReadonlyMap<number, { count: number; enriched: number }>>,
  ): Promise<OverlapView['selection']> {
    const pivot = repos[0];
    if (pivot === undefined) return null;
    const facts = await this.publishedFacts(db, projectId);
    const roles = rolesFactOf(facts);
    const [sides, groups, people] = await Promise.all([
      masks.then((read) => selectionSides(read, 1, required)),
      roles === null
        ? Promise.resolve(null)
        : readSelectionRoles(db, projectId, repos, listsOnly, 1, required, roles.key, factOptionKeys(roles)),
      readSelectionPeople(db, projectId, repos, listsOnly, required, OVERLAP_PEOPLE),
    ]);
    const inSelection = chosen
      .map((row, index) => ({ row, index }))
      .filter(({ index }) => (required & (2 ** index)) !== 0);
    const dates = await readStarDates(
      db,
      projectId,
      inSelection.map(({ index }) => repos[index] ?? pivot),
      people.map((person) => person.personId),
    );
    const rolesOf = (side: 'selected' | 'rest'): { base: number; bars: FactBar[] } | null => {
      if (roles === null || groups === null) return null;
      const { groups: values, counts } = groups[side];
      return {
        base: counts.base,
        bars: factDistributionBars({ type: 'multi', options: roles.options }, values, counts),
      };
    };
    return {
      with: selected,
      total: sides.selected.total,
      enriched: sides.selected.enriched,
      roles: rolesOf('selected'),
      rest: { total: sides.rest.total, enriched: sides.rest.enriched, roles: rolesOf('rest') },
      people: await withoutRemovedEmails(
        db,
        people.map((person) => ({
          ...reportPerson(person),
          stars: inSelection.flatMap(({ row }, position) => {
            const at = dates.get(position)?.get(person.personId);
            return at === undefined ? [] : [{ repo: row.id, at: at.toISOString() }];
          }),
        })),
      ),
    };
  }

  async topRepos(projectId?: number): Promise<TopReposView> {
    return this.read(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const [rows, refreshedAt, compareRows, listsRead] = await Promise.all([
        readTopRepos(db, pid, TOP_REPOS),
        readRepoCountsRefreshedAt(db),
        readCompareRepos(db, pid),
        readListsRead(db, pid),
      ]);
      const followed = new Map(
        compareRows.flatMap((row) => (row.githubRepoId !== null ? [[row.githubRepoId, row.id]] : [])),
      );
      return topReposViewSchema.parse({
        computedAt: refreshedAt?.toISOString() ?? null,
        listsRead,
        repos: rows.map((row) => ({
          githubId: row.githubId,
          fullName: row.fullName,
          topics: row.topics,
          count: row.count,
          followed: followed.get(row.githubRepoId) ?? null,
        })),
      });
    });
  }

  async geo(query: GeoQuery, projectId?: number): Promise<GeoView> {
    return this.read(async (db) => {
      const project = await this.requireProject(db, projectId);
      const pid = project.id;
      const now = this.clock.now();
      const filterSql = await resolveDashboardFilter(db, pid, query.filter, now);
      const groups = await readGeoGroups(db, pid, filterSql);
      const countries = new Map<string, { count: number; cities: Map<string, number> }>();
      let base = 0;
      for (const group of groups) {
        base += group.count;
        if (group.code === null) continue;
        const country = countries.get(group.code) ?? { count: 0, cities: new Map<string, number>() };
        country.count += group.count;
        if (group.city !== null && group.city !== '') {
          country.cities.set(group.city, (country.cities.get(group.city) ?? 0) + group.count);
        }
        countries.set(group.code, country);
      }
      return geoViewSchema.parse({
        computedAt: now.toISOString(),
        base,
        located: [...countries.values()].reduce((sum, country) => sum + country.count, 0),
        countries: [...countries.entries()]
          .map(([code, country]) => ({
            code,
            count: country.count,
            cities: [...country.cities.entries()]
              .map(([city, count]) => ({ city, count }))
              .sort((a, b) => b.count - a.count || binary(a.city, b.city))
              .slice(0, GEO_CITIES),
          }))
          .sort((a, b) => b.count - a.count || binary(a.code, b.code)),
      });
    });
  }

  async alerts(projectId?: number): Promise<AlertBannerView> {
    return this.read(async (db) => {
      const project = await this.requireProject(db, projectId);
      const appId = await readReadyGithubAppIdByOwnerGithubId(db, project.repoOwnerGithubId);
      const [projectRows, appRows] = await Promise.all([
        readOpenAlerts(db, alertKinds, { projectId: project.id }),
        appId === null ? Promise.resolve([]) : readOpenAlerts(db, alertKinds, { githubAppId: appId }),
      ]);
      const rows = [...projectRows, ...appRows].sort(
        (a, b) => a.firstAt.getTime() - b.firstAt.getTime() || a.id - b.id,
      );
      return alertBannerViewSchema.parse({
        alerts: rows.map((row) => ({
          kind: row.kind,
          key: row.key,
          detail: row.detail,
          firstAt: row.firstAt.toISOString(),
          lastAt: row.lastAt.toISOString(),
        })),
      });
    });
  }
}

function storedHighlighted(stored: readonly string[] | null): HighlightedReport[] {
  return (stored ?? []).flatMap((entry) => {
    const parsed = highlightedReportSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

function binary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareIds(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}
