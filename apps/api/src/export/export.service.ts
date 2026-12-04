import type { Writable } from 'node:stream';
import type { Executor } from '@gitaudience/db';
import {
  type PeopleWhere,
  readScoreKeyPage,
  readStarKeyPage,
  type ScoreKey,
  type StarKey,
} from '@gitaudience/db/people/read';
import { countProcessedCapped, requireDefaultProjectId } from '@gitaudience/db/projects/read';
import { readRemovedEmailsIn } from '@gitaudience/db/reports/read';
import {
  CSV_BOM,
  csvLine,
  DomainError,
  EXPORT_FREE_LIMIT,
  EXPORT_PAGE_SIZE,
  type ExportContext,
  type ExportPerson,
  type ExportQuery,
  exportCells,
  exportHeaderNames,
  FREE_TIER_LIMIT,
  type PeopleSort,
  type ProfileLevel,
  scrubView,
  uniqueHeaders,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { type HydratedPerson, hydratePeople } from '../people/hydrate.js';
import { checkSort, type ListContext, listWhereFor, profileScores, readListContext } from '../people/list-context.js';
import { EntitlementService } from '../projects/entitlement.service.js';

const CHUNK_BYTES = 64 * 1024;

export interface PreparedExport {
  projectId: number;
  context: ExportContext;
  header: string[];
  list: ListContext;
  where: PeopleWhere;
  sort: PeopleSort;
  /** Shared maximum exported rows across `scored` and `byStar` (`500` in `free`/`unknown`, `null` in `unlimited`). */
  maxRows: number | null;
}

async function write(stream: Writable, chunk: string): Promise<boolean> {
  if (stream.destroyed || stream.writableEnded) return false;
  if (stream.write(chunk)) return true;
  return new Promise<boolean>((resolve) => {
    const done = (open: boolean) => {
      stream.off('drain', onDrain);
      stream.off('close', onClose);
      stream.off('error', onClose);
      resolve(open);
    };
    const onDrain = () => done(!stream.destroyed && !stream.writableEnded);
    const onClose = () => done(false);
    stream.once('drain', onDrain);
    stream.once('close', onClose);
    stream.once('error', onClose);
  });
}

@Injectable()
export class ExportService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async prepare(query: ExportQuery, projectId?: number): Promise<PreparedExport> {
    const resolvedPid = projectId ?? (await requireDefaultProjectId(this.db));
    // Live check (model §3 bis, §7, T19.21, T26.6): updates RAM cache, 0 SQL writes, falls back to < 48h cache on outage.
    const entitlement = await this.entitlement.evaluate(resolvedPid, 'live');
    if (entitlement.state !== 'unlimited') {
      const used = await countProcessedCapped(this.db, resolvedPid, FREE_TIER_LIMIT + 1);
      if (used > FREE_TIER_LIMIT) throw new DomainError('project_limit_exceeded');
    }

    const { pid, list, removed, context } = await this.db.transaction(
      async (db) => {
        const read = await readListContext(db, resolvedPid);
        const columns: ExportContext = {
          facts: read.facts,
          olderFacts: read.olderFacts,
          profiles: read.profiles.map((profile) => ({ id: profile.id, name: profile.name })),
          emails: query.emails === 'true',
          fixture: read.fixture,
        };
        return {
          pid: resolvedPid,
          list: read,
          context: columns,
          removed: await readRemovedEmailsIn(db, resolvedPid, exportHeaderNames(columns)),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    const where = await listWhereFor(this.db, pid, query.filter ?? {}, query.q, list, this.clock.now());
    checkSort(query.sort, list);
    const restricted = entitlement.state !== 'unlimited';
    const effectiveWhere: PeopleWhere = restricted
      ? {
          ...where,
          states: where.states === undefined || where.states.includes('done') ? ['done'] : [],
        }
      : where;
    return {
      projectId: pid,
      context,
      header: uniqueHeaders(scrubView(exportHeaderNames(context), { fixture: false, removedEmails: removed })),
      list,
      where: effectiveWhere,
      sort: query.sort,
      maxRows: restricted ? EXPORT_FREE_LIMIT : null,
    };
  }

  async stream(prepared: PreparedExport, stream: Writable, batch = EXPORT_PAGE_SIZE): Promise<void> {
    if (!(await write(stream, `${CSV_BOM}${csvLine(prepared.header)}`))) return;
    const budget = { remaining: prepared.maxRows };
    const ok =
      prepared.sort.kind === 'profile'
        ? (await this.scored(prepared, prepared.sort.profileId, stream, batch, budget)) &&
          (await this.byStar(
            prepared,
            { ...prepared.where, unscoredFor: prepared.sort.profileId },
            stream,
            batch,
            budget,
          ))
        : await this.byStar(prepared, prepared.where, stream, batch, budget);
    if (ok && !stream.destroyed && !stream.writableEnded) stream.end();
  }

  private async byStar(
    prepared: PreparedExport,
    where: PeopleWhere,
    stream: Writable,
    batch: number,
    budget: { remaining: number | null },
  ) {
    let after: StarKey | null = null;
    for (;;) {
      if (budget.remaining !== null && budget.remaining <= 0) return true;
      const limit = budget.remaining === null ? batch : Math.min(batch, budget.remaining);
      const keys = await readStarKeyPage(this.db, prepared.projectId, where, after, limit);
      const slice = budget.remaining === null ? keys : keys.slice(0, budget.remaining);
      if (budget.remaining !== null) budget.remaining -= slice.length;
      if (!(await this.rows(prepared, slice, stream))) return false;
      const last = slice.at(-1);
      if (last === undefined || slice.length < limit) return true;
      after = last;
    }
  }

  private async scored(
    prepared: PreparedExport,
    profileId: number,
    stream: Writable,
    batch: number,
    budget: { remaining: number | null },
  ) {
    let after: ScoreKey | null = null;
    for (;;) {
      if (budget.remaining !== null && budget.remaining <= 0) return true;
      const limit = budget.remaining === null ? batch : Math.min(batch, budget.remaining);
      const keys = await readScoreKeyPage(this.db, prepared.projectId, prepared.where, profileId, after, limit);
      const slice = budget.remaining === null ? keys : keys.slice(0, budget.remaining);
      if (budget.remaining !== null) budget.remaining -= slice.length;
      if (!(await this.rows(prepared, slice, stream))) return false;
      const last = slice.at(-1);
      if (last === undefined || slice.length < limit) return true;
      after = last;
    }
  }

  private async rows(
    prepared: PreparedExport,
    keys: readonly { personId: number }[],
    stream: Writable,
  ): Promise<boolean> {
    if (keys.length === 0) return !stream.destroyed;
    const people = await hydratePeople(
      this.db,
      prepared.projectId,
      keys.map((key) => key.personId),
    );
    const names = new Map(prepared.list.repos.map((repo) => [repo.id, repo.fullName]));
    let chunk = '';
    for (const person of people) {
      chunk += csvLine(this.cells(prepared, person, names));
      if (chunk.length >= CHUNK_BYTES) {
        if (!(await write(stream, chunk))) return false;
        chunk = '';
      }
    }
    return chunk === '' ? !stream.destroyed : write(stream, chunk);
  }

  private cells(prepared: PreparedExport, person: HydratedPerson, names: ReadonlyMap<number, string>): string[] {
    const { row } = person;
    const levels: Record<string, ProfileLevel> = {};
    for (const [id, score] of Object.entries(profileScores(prepared.list, person.scores))) levels[id] = score.level;
    const exported: ExportPerson = {
      githubId: row.githubId,
      login: row.login,
      name: row.name,
      emails: person.emails,
      company: row.company,
      location: row.location,
      countryCode: row.countryCode,
      bio: row.bio,
      blog: row.blog,
      twitter: row.twitter,
      followers: row.followers,
      publicRepos: row.publicRepos,
      firstStarredAt: row.firstStarredAt,
      repos: person.repos.flatMap((id) => {
        const name = names.get(id);
        return name === undefined ? [] : [name];
      }),
      enrichState: row.enrichState,
      employerName: row.employerName,
      employerKey: row.employerKey,
      lastCompareStarredAt: row.lastCompareStarredAt,
      labels: person.labels,
      suspect: row.suspect,
      factValues: Object.fromEntries(person.factValues),
      profileLevels: levels,
    };
    return scrubView(exportCells(exported, prepared.context), {
      fixture: false,
      removedEmails: person.removedEmails,
    });
  }
}
