import type { Executor } from '@gitaudience/db';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import {
  countPeople,
  countPeopleMany,
  countScored,
  type PeopleWhere,
  readBuiltInCounts,
  readBulkRun,
  readLabels,
  readListPeople,
  readPeopleEmployers,
  readPeopleFactValues,
  readPeopleScores,
  readSavedFilters,
  readScoredPage,
  readStarKeyPage,
  readStarPage,
} from '@gitaudience/db/people/read';
import { addPersonLabels, createSavedFilter, setSuspectOverride } from '@gitaudience/db/people/write';
import { requireDefaultProjectId } from '@gitaudience/db/projects/read';
import { readRemovedEmailsIn } from '@gitaudience/db/reports/read';
import { closeRun, openRun } from '@gitaudience/db/runs/write';
import {
  type BulkActionView,
  type BulkRelaunchTarget,
  type BulkRunView,
  type BulkTarget,
  bulkActionViewSchema,
  bulkRunViewSchema,
  DomainError,
  decodeSearchCursor,
  encodeSearchCursor,
  enrichStates,
  isDomainError,
  type LabelListView,
  labelListViewSchema,
  PEOPLE_PAGE_SIZE,
  type PeopleFilter,
  type PeopleFilterView,
  type PeopleListQuery,
  type PeopleSort,
  type PersonListItem,
  type PersonListView,
  type PersonPublic,
  peopleFilterSchema,
  personListViewSchema,
  personListViewSchemaFor,
  queryNamesEmail,
  type SavedFilterInput,
  type SavedFilterListView,
  type SavedFilterProblem,
  type SavedFilterView,
  type SearchPeopleInput,
  type SearchPeopleOutput,
  savedFilterListViewSchema,
  savedFilterProblems,
  savedFilterViewSchema,
  scrubView,
  searchPeopleOutputSchema,
  searchPeopleOutputSchemaFor,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { ID_GENERATOR, type IdGenerator } from '../infra/ids.js';
import type { McpCaller } from '../infra/mcp/mcp-tool.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { type HydratedPerson, hydratePeople } from './hydrate.js';
import {
  checkSort,
  type ListContext,
  listFacts,
  listProfileScores,
  listWhereFor,
  outputContext,
  profileScores,
  publicFacts,
  readListContext,
  searchWhere,
} from './list-context.js';

export const BULK_SLICE = 1000;

const employerSchema = z.object({ name: z.string(), domain: z.string().nullable() });

export interface Asker {
  id: number;
}

function listItem(person: HydratedPerson, context: ListContext): PersonListItem {
  const { row } = person;
  const item: PersonListItem = {
    personId: row.personId,
    githubId: row.githubId,
    login: row.login,
    name: row.name,
    emails: person.emails,
    employerName: row.employerName,
    countryCode: row.countryCode,
    repos: person.repos,
    followers: row.followers,
    enrichState: z.enum(enrichStates).parse(row.enrichState),
    suspect: row.suspect,
    firstStarredAt: row.firstStarredAt.toISOString(),
    labels: person.labels,
    facts: listFacts(context, person.factValues, row.employerKey),
    profiles: listProfileScores(context, person.scores),
  };
  return scrubView(item, { fixture: false, removedEmails: person.removedEmails });
}

@Injectable()
export class PeopleService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
  ) {}

  private snapshot<T>(read: (db: Executor) => Promise<T>): Promise<T> {
    return this.db.transaction(read, { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }

  async list(query: PeopleListQuery, projectId?: number): Promise<PersonListView> {
    return this.snapshot(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const context = await readListContext(db, pid);
      const where = await listWhereFor(db, pid, query.filter ?? {}, query.q, context, this.clock.now());
      checkSort(query.sort, context);
      const pageSize = query.page_size ?? PEOPLE_PAGE_SIZE;
      const offset = (query.page - 1) * pageSize;
      const { ids, total } = await pageIds(db, pid, where, query.sort, offset, pageSize);
      const items = (await hydratePeople(db, pid, ids)).map((person) => listItem(person, context));
      const view = personListViewSchemaFor(outputContext(context)).parse({
        items,
        total,
        page: query.page,
        pageSize,
        pages: Math.ceil(total / pageSize),
      });
      return personListViewSchema.parse(view);
    });
  }

  async labels(projectId?: number): Promise<LabelListView> {
    return this.snapshot(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const labels = await readLabels(db, pid);
      const removed = await readRemovedEmailsIn(
        db,
        pid,
        labels.map((row) => row.label),
      );
      const items = labels.map(({ label, id }) => {
        const shown = scrubView(label, { fixture: false, removedEmails: removed });
        return { label: shown, value: shown === label ? label : id };
      });
      return labelListViewSchema.parse({ items });
    });
  }

  async savedFilters(projectId?: number): Promise<SavedFilterListView> {
    return this.snapshot(async (db) => {
      const pid = projectId ?? (await requireDefaultProjectId(db));
      const context = await readListContext(db, pid);
      const now = this.clock.now();
      const views: Awaited<ReturnType<typeof savedFilterView>>[] = [];
      for (const saved of await readSavedFilters(db, pid))
        views.push(await savedFilterView(db, pid, context, saved, now));
      const counts = await countPeopleMany(
        db,
        pid,
        views.flatMap((view) => (view.where === null ? [] : [view.where])),
      );
      let next = 0;
      const items: SavedFilterView[] = views.map(({ view, where }) =>
        where === null ? view : { ...view, count: counts[next++] ?? 0 },
      );
      return savedFilterListViewSchema.parse({ items, builtinCounts: await readBuiltInCounts(db, pid) });
    });
  }

  async createSavedFilter(asker: Asker, input: SavedFilterInput, projectId?: number): Promise<SavedFilterView> {
    return this.uow.run(async ({ tx }) => {
      const pid = projectId ?? (await requireDefaultProjectId(tx));
      const context = await readListContext(tx, pid);
      const now = this.clock.now();
      await listWhereFor(tx, pid, input.filter, undefined, context, now);
      const saved = await createSavedFilter(tx, pid, { name: input.name, filter: input.filter, createdBy: asker.id });
      const { view, where } = await savedFilterView(tx, pid, context, saved, now);
      const [count] = where === null ? [] : await countPeopleMany(tx, pid, [where]);
      return savedFilterViewSchema.parse(count === undefined ? view : { ...view, count });
    });
  }

  async bulkLabel(asker: Asker, target: BulkTarget, label: string, projectId?: number): Promise<BulkActionView> {
    if ('person_ids' in target) {
      const updated = await this.uow.run(async ({ tx }) => {
        const pid = projectId ?? (await requireDefaultProjectId(tx));
        return addPersonLabels(tx, pid, target.person_ids, label, this.ids.labelId());
      });
      return bulkActionViewSchema.parse({ mode: 'page', updated });
    }
    return this.bulkAll(asker, target, { action: 'label', label }, projectId);
  }

  /** Relaunch (E14) a page, every result of the list, or the queue « À revoir » of a filter (fiche 15, T15.23). */
  async bulkRelaunch(asker: Asker, target: BulkRelaunchTarget, projectId?: number): Promise<BulkActionView> {
    if ('person_ids' in target) {
      const now = this.clock.now();
      const updated = await this.uow.run(async ({ tx, jobs }) => {
        const pid = projectId ?? (await requireDefaultProjectId(tx));
        let count = 0;
        for (const personId of sortedIds(target.person_ids)) {
          if (await applyOrSkipMissing(() => relaunchOne(tx, jobs, pid, personId, asker.id, now))) count += 1;
        }
        return count;
      });
      return bulkActionViewSchema.parse({ mode: 'page', updated });
    }
    return this.bulkAll(asker, target, { action: 'relaunch' }, projectId);
  }

  async bulkSuspect(asker: Asker, target: BulkTarget, projectId?: number): Promise<BulkActionView> {
    if ('person_ids' in target) {
      const now = this.clock.now();
      const updated = await this.uow.run(async ({ tx, jobs }) => {
        const pid = projectId ?? (await requireDefaultProjectId(tx));
        let count = 0;
        for (const personId of sortedIds(target.person_ids)) {
          if (await applyOrSkipMissing(() => markSuspect(tx, jobs, pid, personId, asker.id, now))) count += 1;
        }
        return count;
      });
      return bulkActionViewSchema.parse({ mode: 'page', updated });
    }
    return this.bulkAll(asker, target, { action: 'suspect' }, projectId);
  }

  private async bulkAll(
    asker: Asker,
    target: Exclude<BulkRelaunchTarget, { person_ids: number[] }>,
    action: { action: 'label'; label: string } | { action: 'relaunch' } | { action: 'suspect' },
    projectId?: number,
  ): Promise<BulkActionView> {
    const now = this.clock.now();
    return this.uow.run(async ({ tx, jobs }) => {
      const pid = projectId ?? (await requireDefaultProjectId(tx));
      // The queue « À revoir » has no filter of audience (fiche 15): anyone with a case of this filter of reasons.
      const where: PeopleWhere =
        'review' in target
          ? { population: 'anyone', review: target.review, search: { kind: 'none' } }
          : await listWhereFor(tx, pid, target.filter, target.q, await readListContext(tx, pid), now);
      const count = await countPeople(tx, pid, where);
      const expected = Math.ceil(count / BULK_SLICE);
      const run = await openRun(tx, { projectId: pid, kind: 'bulk', expected, detail: { action: action.action } }, now);
      if (count === 0) {
        await closeRun(tx, run.id, 'complete', now);
      } else {
        await jobs.send('people.bulk', {
          project_id: pid,
          run_id: run.id,
          action: action.action,
          where,
          ...(action.action === 'label' ? { label: action.label } : {}),
          actor: asker.id,
        });
      }
      return bulkActionViewSchema.parse({ mode: 'all', runId: run.id, expected });
    });
  }

  async bulkRun(runId: number, projectId?: number): Promise<BulkRunView> {
    const pid = projectId ?? (await requireDefaultProjectId(this.db));
    const run = await readBulkRun(this.db, pid, runId);
    if (run === null) throw new DomainError('not_found');
    return bulkRunViewSchema.parse({ runId, status: run.status, expected: run.expected, done: run.done });
  }

  async searchPeople(caller: McpCaller, input: SearchPeopleInput): Promise<SearchPeopleOutput> {
    return this.snapshot(async (db) => {
      const pid = caller.projectId;
      const context = await readListContext(db, pid);
      const where = searchWhere(input, context, this.clock.now());
      const cursor = input.cursor === undefined ? null : decodeSearchCursor(input.cursor);
      // The same issue as the schema of the cursor, in `details.issues` as on every tool of /mcp (model §4.9).
      if (input.cursor !== undefined && cursor === null) {
        throw new DomainError('validation', {
          issues: [{ path: 'cursor', message: 'a cursor given by search_people' }],
        });
      }
      const schema = searchPeopleOutputSchemaFor(outputContext(context));
      const parse = (value: unknown) => searchPeopleOutputSchema.parse(schema.parse(value));
      if (queryNamesEmail(input.query ?? '')) return parse({ people: [], total: 0, next_cursor: null });
      const after = cursor === null ? null : { firstStarredAt: new Date(cursor.t), personId: cursor.id };
      const total = await countPeople(db, pid, where);
      const keys = await readStarKeyPage(db, pid, where, after, input.limit + 1);
      const page = keys.slice(0, input.limit);
      const last = page.at(-1);
      const next =
        keys.length > input.limit && last !== undefined
          ? encodeSearchCursor({ t: last.firstStarredAt.toISOString(), id: last.personId })
          : null;
      const people = await this.publicPeople(
        db,
        context,
        page.map((key) => key.personId),
      );
      return parse({ people, total, next_cursor: next });
    });
  }

  private async publicPeople(db: Executor, context: ListContext, ids: readonly number[]): Promise<PersonPublic[]> {
    const rows = await readListPeople(db, ids);
    const kept = rows.map((row) => row.personId);
    const facts = await readPeopleFactValues(db, kept);
    const scores = await readPeopleScores(db, kept);
    const employers = await readPeopleEmployers(db, kept);
    return rows.map((row) => {
      const stored = employers.get(row.personId);
      const override = employerSchema.safeParse(stored?.override);
      const agent = employerSchema.safeParse(stored?.agent);
      const employer = override.success ? override.data : agent.success ? agent.data : null;
      return {
        login: row.login,
        name: row.name,
        bio: row.bio,
        company: row.company,
        location: row.location,
        country_code: row.countryCode,
        first_starred_at: row.firstStarredAt.toISOString(),
        employer: employer === null ? null : { name: employer.name, domain: employer.domain },
        facts: publicFacts(context, facts.get(row.personId), row.employerKey),
        profiles: profileScores(context, scores.get(row.personId)),
      };
    });
  }
}

async function savedFilterView(
  db: Executor,
  projectId: number,
  context: ListContext,
  saved: { id: number; name: string; filter: unknown },
  now: Date,
): Promise<{ view: SavedFilterView; where: PeopleWhere | null }> {
  const parsed = peopleFilterSchema.safeParse(saved.filter);
  if (!parsed.success) {
    const problems: SavedFilterProblem[] = [{ kind: 'unreadable', key: '' }];
    const shown = await maskedSavedFilter(db, projectId, saved.name, {});
    if (shown.masked) problems.push({ kind: 'removed_email', key: '' });
    return { view: { id: saved.id, name: shown.name, filter: null, count: null, problems }, where: null };
  }
  const problems = savedFilterProblems(
    parsed.data,
    { facts: context.facts, activeProfileIds: context.profiles.map((profile) => profile.id) },
    new Set(context.repos.map((repo) => repo.id)),
  );
  const shown = await maskedSavedFilter(db, projectId, saved.name, parsed.data);
  if (shown.masked) problems.push({ kind: 'removed_email', key: '' });
  const view = { id: saved.id, name: shown.name, filter: shown.filter, count: null, problems };
  return {
    view,
    where: problems.length > 0 ? null : await listWhereFor(db, projectId, parsed.data, undefined, context, now),
  };
}

function distinct(texts: readonly string[]): string[] {
  return [...new Set(texts)];
}

async function maskedSavedFilter(
  db: Executor,
  projectId: number,
  name: string,
  filter: PeopleFilter,
): Promise<{ name: string; filter: PeopleFilterView; masked: boolean }> {
  const texts = [
    name,
    ...(filter.labels ?? []),
    ...(filter.countries ?? []),
    ...Object.values(filter.facts ?? {}).flatMap((criterion) => [
      ...(criterion.values ?? []),
      ...(criterion.range?.from === undefined ? [] : [criterion.range.from]),
      ...(criterion.range?.to === undefined ? [] : [criterion.range.to]),
      ...(criterion.contains === undefined ? [] : [criterion.contains]),
    ]),
  ];
  const removed = await readRemovedEmailsIn(db, projectId, texts);
  if (removed.size === 0) return { name, filter, masked: false };
  const scrub = (text: string) => scrubView(text, { fixture: false, removedEmails: removed });
  const ids = new Map((await readLabels(db, projectId)).map((row) => [row.label, row.id]));
  const shown: PeopleFilterView = { ...filter };
  if (filter.labels !== undefined) {
    shown.labels = distinct(
      filter.labels.map((label) => (scrub(label) === label ? label : (ids.get(label) ?? scrub(label)))),
    );
  }
  if (filter.countries !== undefined) shown.countries = distinct(filter.countries.map(scrub));
  if (filter.facts !== undefined) {
    shown.facts = Object.fromEntries(
      Object.entries(filter.facts).map(([key, criterion]) => [
        key,
        {
          ...criterion,
          ...(criterion.values === undefined ? {} : { values: distinct(criterion.values.map(scrub)) }),
          ...(criterion.range === undefined
            ? {}
            : {
                range: {
                  ...(criterion.range.from === undefined ? {} : { from: scrub(criterion.range.from) }),
                  ...(criterion.range.to === undefined ? {} : { to: scrub(criterion.range.to) }),
                },
              }),
          ...(criterion.contains === undefined ? {} : { contains: scrub(criterion.contains) }),
        },
      ]),
    );
  }
  const shownName = scrub(name);
  const masked = shownName !== name || JSON.stringify(shown) !== JSON.stringify(filter);
  return { name: shownName, filter: shown, masked };
}

async function pageIds(
  db: Executor,
  projectId: number,
  where: PeopleWhere,
  sort: PeopleSort,
  offset: number,
  limit: number,
): Promise<{ ids: number[]; total: number }> {
  if (sort.kind === 'first_star') {
    const total = await countPeople(db, projectId, where);
    return { ids: offset < total ? await readStarPage(db, projectId, where, { limit, offset }) : [], total };
  }
  const unscored: PeopleWhere = { ...where, unscoredFor: sort.profileId };
  const scored = await countScored(db, projectId, where, sort.profileId);
  const rest = await countPeople(db, projectId, unscored);
  const total = scored + rest;
  if (offset >= total) return { ids: [], total };
  if (offset >= scored) {
    return { ids: await readStarPage(db, projectId, unscored, { limit, offset: offset - scored }), total };
  }
  const ids = await readScoredPage(db, projectId, where, sort.profileId, { limit, offset });
  if (ids.length < limit) {
    ids.push(...(await readStarPage(db, projectId, unscored, { limit: limit - ids.length, offset: 0 })));
  }
  return { ids, total };
}

function sortedIds(ids: readonly number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

export async function applyOrSkipMissing(apply: () => Promise<void>): Promise<boolean> {
  try {
    await apply();
    return true;
  } catch (error) {
    if (isDomainError(error) && error.code === 'not_found') return false;
    throw error;
  }
}

type Jobs = Parameters<typeof applyPersonEvent>[1];

export async function relaunchOne(
  tx: Executor,
  jobs: Jobs,
  projectId: number,
  personId: number,
  actor: number,
  now: Date,
): Promise<void> {
  await applyPersonEvent(tx, jobs, { projectId, personId, event: { type: 'relaunched', actor }, now });
}

export async function markSuspect(
  tx: Executor,
  jobs: Jobs,
  projectId: number,
  personId: number,
  actor: number,
  now: Date,
): Promise<void> {
  await lockPerson(tx, personId, projectId);
  await setSuspectOverride(tx, projectId, personId, true);
  await applyPersonEvent(tx, jobs, { projectId, personId, event: { type: 'suspect_changed', actor }, now });
}
