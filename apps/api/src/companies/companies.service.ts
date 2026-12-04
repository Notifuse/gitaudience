import type { Executor } from '@gitaudience/db';
import {
  type CompanyAudience,
  type CompanyFactCondition,
  type CompanyPersonRow,
  type CompanyProfileFilter,
  readBestStargazers,
  readBestStargazersForProfile,
  readCompaniesTotals,
  readCompany,
  readCompanyChoiceCounts,
  readCompanyCountries,
  readCompanyPage,
  readCompanyPeople,
  readCompanyRepos,
  readCompanyTopValues,
  readConfigFactsOfVersions,
  readPeopleRepos,
  readUpToDateScores,
} from '@gitaudience/db/companies/read';
import { listTargetProfiles, readConfigSettings } from '@gitaudience/db/config/read';
import { readCompareRepo } from '@gitaudience/db/github/read';
import { requireDefaultProjectId } from '@gitaudience/db/projects/read';
import { readRemovedEmailsIn } from '@gitaudience/db/reports/read';
import {
  type ActiveProfile,
  type BestStargazer,
  COMPANIES_PAGE_SIZE,
  COMPANY_FACT_FILTER_VALUES,
  COMPANY_PEOPLE_SHOWN,
  COMPANY_PROFILE_NOT_ACTIVE,
  type CompaniesQuery,
  type CompaniesSummaryView,
  type CompanyDetailQuery,
  type CompanyDetailView,
  type CompanyFactCard,
  type CompanyFactFilter,
  type CompanyFactFilterView,
  type CompanyListView,
  type CompanyPerson,
  companiesSummaryViewSchema,
  companyDetailViewSchema,
  companyFactEntries,
  companyListViewSchema,
  companyProfileScores,
  DomainError,
  type LabelledConfig,
  type ProfileLevel,
  profileLevels,
  profileSliceReportFilter,
  resolveCompanyFactFilters,
  type StoredFact,
  scrubView,
  shownProfileOf,
  storedCompanyFactsSchema,
  storedProfileScoresSchema,
  valueLabelOf,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { profileConditionOf, resolveDashboardFilter } from '../people/list-context.js';

interface ActiveProfileWithVersion extends ActiveProfile {
  version: number;
}

interface ScreenContext {
  facts: StoredFact[];
  published: LabelledConfig | null;
  older: LabelledConfig[];
  profiles: ActiveProfileWithVersion[];
}

function textsOf(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (Array.isArray(node)) return node.flatMap(textsOf);
  if (typeof node === 'object' && node !== null) return Object.values(node).flatMap(textsOf);
  return [];
}

async function removedEmailsMask(db: Executor, projectId: number, view: unknown): Promise<<T>(value: T) => T> {
  const removed = await readRemovedEmailsIn(db, projectId, textsOf(view));
  return (value) => (removed.size === 0 ? value : scrubView(value, { fixture: false, removedEmails: removed }));
}

async function withoutRemovedEmails<T>(db: Executor, projectId: number, view: T): Promise<T> {
  return (await removedEmailsMask(db, projectId, view))(view);
}

function levelOf(value: string): ProfileLevel {
  return profileLevels.find((level) => level === value) ?? 'unknown';
}

@Injectable()
export class CompaniesService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(query: CompaniesQuery, projectId?: number): Promise<CompanyListView> {
    return this.snapshot(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const context = await this.context(db, pid);
      const conditions = this.factConditions(query.facts, context);
      const audience = await this.audienceOf(db, pid, query.repo);

      let profileFilter: CompanyProfileFilter | undefined;
      let activeProfile: ActiveProfileWithVersion | undefined;
      if (query.profile !== undefined) {
        activeProfile = context.profiles.find((candidate) => candidate.id === query.profile);
        if (activeProfile === undefined) {
          throw new DomainError('validation', { key: 'profile', check: COMPANY_PROFILE_NOT_ACTIVE });
        }
        const slice = query.profile_slice ?? 'high_medium';
        profileFilter = {
          condition: profileConditionOf(activeProfile.id, profileSliceReportFilter(slice), activeProfile.version),
          currentVersion: activeProfile.version,
        };
      }

      const peopleFilter =
        query.people_filter === undefined
          ? null
          : await resolveDashboardFilter(db, pid, query.people_filter, this.clock.now());

      const pageSize = query.page_size ?? COMPANIES_PAGE_SIZE;
      const offset = (query.page - 1) * pageSize;
      const page = await readCompanyPage(
        db,
        pid,
        {
          search: (query.q ?? '').trim(),
          audience,
          facts: conditions,
          min: query.min,
          profile: profileFilter,
          peopleFilter,
        },
        { limit: pageSize, offset },
      );
      const keys = page.rows.map((row) => row.key);
      const [repos, countries] = await Promise.all([
        readCompanyRepos(db, pid, keys),
        readCompanyCountries(db, pid, keys, audience),
      ]);

      let items: CompanyListView['items'];
      if (profileFilter !== undefined && activeProfile !== undefined) {
        const best = await readBestStargazersForProfile(db, pid, keys, {
          audience,
          profile: profileFilter,
          peopleFilter,
        });
        const target = activeProfile;
        items = page.rows.map((row) => {
          const person = best.get(row.key);
          return {
            key: row.key,
            name: row.name,
            domain: row.domain,
            countries: countries.get(row.key) ?? [],
            facts: this.factEntries(context, row.facts),
            stargazers: row.stargazers,
            repos: repos.get(row.key) ?? [],
            best:
              person === undefined
                ? null
                : {
                    personId: person.personId,
                    login: person.login,
                    name: person.name,
                    profile: {
                      profileId: target.id,
                      name: target.name,
                      level: levelOf(person.level),
                      stale: person.stale,
                    },
                  },
            ...(row.profileCounts === undefined ? {} : { profileCounts: row.profileCounts }),
          };
        });
      } else {
        const best = await readBestStargazers(db, pid, keys, audience);
        const shown = await this.shownProfiles(db, pid, [...best.values()], context.profiles);
        items = page.rows.map((row) => {
          const person = best.get(row.key);
          return {
            key: row.key,
            name: row.name,
            domain: row.domain,
            countries: countries.get(row.key) ?? [],
            facts: this.factEntries(context, row.facts),
            stargazers: row.stargazers,
            repos: repos.get(row.key) ?? [],
            best: person === undefined ? null : this.bestOf(person, shown),
          };
        });
      }

      return companyListViewSchema.parse({
        items: await withoutRemovedEmails(db, pid, items),
        total: page.total,
        page: query.page,
        pageSize,
        pages: Math.ceil(page.total / pageSize),
      });
    });
  }

  async summary(projectId?: number): Promise<CompaniesSummaryView> {
    return this.snapshot(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const context = await this.context(db, pid);
      const totals = await readCompaniesTotals(db, pid);
      const companyFacts = context.facts.filter((fact) => fact.scope === 'company');
      const choices = companyFacts.filter((fact) => fact.type === 'choice');
      const counts = await readCompanyChoiceCounts(
        db,
        pid,
        choices.map((fact) => fact.key),
      );
      const texts = companyFacts.flatMap((fact) =>
        fact.type === 'text' || fact.type === 'list' ? [{ key: fact.key, type: fact.type }] : [],
      );
      const tops = await readCompanyTopValues(db, pid, texts, COMPANY_FACT_FILTER_VALUES);
      const filters: CompanyFactFilterView[] = companyFacts.map((fact) =>
        this.filterOf(fact, tops.get(fact.key) ?? []),
      );
      const cards: CompanyFactCard[] = choices.map((fact) => {
        const bars = counts.get(fact.key) ?? [];
        return {
          key: fact.key,
          label: fact.label,
          known: bars.reduce((sum, bar) => sum + bar.count, 0),
          bars: bars.map((bar) => ({
            value: valueLabelOf(context.published, context.older, fact.key, bar.value),
            count: bar.count,
          })),
        };
      });
      const mask = await removedEmailsMask(db, pid, { filters, cards });
      const proposed = filters.map((filter) => ({
        ...filter,
        values: filter.values.filter((entry) => mask(entry.value) === entry.value && mask(entry.label) === entry.label),
      }));
      return companiesSummaryViewSchema.parse({
        companies: totals.companies,
        people: totals.people,
        computedAt: totals.computedAt?.toISOString() ?? null,
        filters: mask(proposed),
        cards: mask(cards),
      });
    });
  }

  async detail(key: string, query: CompanyDetailQuery, projectId?: number): Promise<CompanyDetailView> {
    return this.snapshot(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const context = await this.context(db, pid);
      const audience = await this.audienceOf(db, pid, query.repo);
      const company = await readCompany(db, pid, key, audience);
      if (company === null) throw new DomainError('not_found');
      const people = await readCompanyPeople(db, pid, key, audience, COMPANY_PEOPLE_SHOWN);
      const ids = people.map((person) => person.personId);
      const [repos, countries] = await Promise.all([
        readCompanyRepos(db, pid, [key]),
        readCompanyCountries(db, pid, [key], audience),
      ]);
      const personRepos = await readPeopleRepos(db, pid, ids);
      const shown = await this.shownProfiles(db, pid, people, context.profiles);
      const panelPeople: CompanyPerson[] = people.map((person) => ({
        ...this.bestOf(person, shown),
        done: person.done,
        repos: personRepos.get(person.personId) ?? [],
      }));
      return companyDetailViewSchema.parse(
        await withoutRemovedEmails(db, pid, {
          key: company.key,
          name: company.name,
          domain: company.domain,
          countries: countries.get(key) ?? [],
          facts: this.factEntries(context, company.facts),
          stargazers: company.stargazers,
          repos: repos.get(key) ?? [],
          enrichedCount: company.enrichedCount,
          computedAt: company.computedAt.toISOString(),
          profileScores: companyProfileScores(storedProfileScoresSchema.parse(company.profileScores), context.profiles),
          people: panelPeople,
        }),
      );
    });
  }

  private snapshot<T>(read: (db: Executor) => Promise<T>): Promise<T> {
    return this.db.transaction(read, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  private async context(db: Executor, projectId: number): Promise<ScreenContext> {
    const settings = await readConfigSettings(db, projectId);
    const versions = await readConfigFactsOfVersions(db, projectId);
    const profiles = (await listTargetProfiles(db, projectId))
      .filter((profile) => profile.archivedAt === null)
      .map((profile) => ({
        id: profile.id,
        name: profile.name,
        displayOrder: profile.displayOrder,
        version: profile.version,
      }));
    if (settings.configVersion === null) return { facts: [], published: null, older: [], profiles };
    const published = versions.find((version) => version.version === settings.configVersion);
    const older = versions.filter((version) => version.version !== settings.configVersion);
    return { facts: published?.facts ?? [], published: published ?? null, older, profiles };
  }

  private async audienceOf(db: Executor, projectId: number, repoId: number | undefined): Promise<CompanyAudience> {
    if (repoId === undefined) return { kind: 'all' };
    const compare = await readCompareRepo(db, projectId, repoId);
    if (compare !== null) return { kind: 'compare', githubRepoId: compare.githubRepoId };
    if (repoId === projectId) return { kind: 'own' };
    throw new DomainError('not_found');
  }

  private factConditions(filters: CompaniesQuery['facts'], context: ScreenContext): CompanyFactCondition[] {
    const resolved = resolveCompanyFactFilters(filters, context.facts);
    if (!resolved.ok) throw new DomainError('validation', { key: resolved.key, check: resolved.check });
    return resolved.filters.map(
      (filter: CompanyFactFilter): CompanyFactCondition =>
        filter.match === 'unknown'
          ? { key: filter.key, type: filter.type, match: 'unknown' }
          : { key: filter.key, type: filter.type, match: 'value', value: filter.value },
    );
  }

  private filterOf(fact: StoredFact, top: readonly { value: string; label: string }[]): CompanyFactFilterView {
    const base = { key: fact.key, label: fact.label, type: fact.type };
    switch (fact.type) {
      case 'choice':
      case 'multi':
        return { ...base, values: (fact.options ?? []).map((option) => ({ value: option.key, label: option.label })) };
      case 'bool':
        return { ...base, values: [] };
      case 'text':
      case 'list':
        return { ...base, values: top.map((entry) => ({ value: entry.value, label: entry.label })) };
    }
  }

  private factEntries(context: ScreenContext, stored: Record<string, unknown>) {
    if (context.published === null) return [];
    const published = { facts: context.facts };
    return companyFactEntries(published, context.older, storedCompanyFactsSchema.parse(stored));
  }

  private async shownProfiles(
    db: Executor,
    projectId: number,
    people: readonly CompanyPersonRow[],
    profiles: readonly ActiveProfile[],
  ): Promise<Map<number, BestStargazer['profile']>> {
    const scored = people.filter((person) => person.done && person.bestRank !== null).map((person) => person.personId);
    const scores = await readUpToDateScores(db, projectId, scored);
    const shown = new Map<number, BestStargazer['profile']>();
    for (const id of scored) {
      const own = scores
        .filter((score) => score.personId === id)
        .map((score) => ({ profileId: score.profileId, level: levelOf(score.level) }));
      shown.set(id, shownProfileOf(own, profiles));
    }
    return shown;
  }

  private bestOf(person: CompanyPersonRow, shown: Map<number, BestStargazer['profile']>): BestStargazer {
    return {
      personId: person.personId,
      login: person.login,
      name: person.name,
      profile: shown.get(person.personId) ?? null,
    };
  }
}
