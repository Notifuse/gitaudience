import type { Executor } from '@gitaudience/db';
import type { MemberRow } from '@gitaudience/db/auth/read';
import { readConfigVersion } from '@gitaudience/db/config/read';
import {
  readDecisionStates,
  readEnrichmentPersonId,
  readEnrichmentRecord,
  readRemovedEmails,
  readRemovedEmailsOf,
  readReviewQueue,
  readSnapshotProfiles,
} from '@gitaudience/db/enrichment/read';
import { readInstanceSettings } from '@gitaudience/db/instance/read';
import { applyPersonEvent, type PersonEventInput } from '@gitaudience/db/lifecycle/write';
import { requireDefaultProjectId } from '@gitaudience/db/projects/read';
import {
  buildEnrichmentView,
  DomainError,
  dossierImageUrls,
  type EnrichmentView,
  enrichmentViewSchemaFor,
  lookupEnrichmentId,
  REVIEW_PAGE_SIZE,
  type ReviewDecisionView,
  type ReviewQueueQuery,
  type ReviewQueueView,
  reviewDecisionViewSchema,
  reviewQueueViewSchema,
  scrubView,
  splitReasons,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK, DB } from '../infra/tokens.js';

export type ReviewDecision = 'validate' | 'hide' | 'relaunch';

@Injectable()
export class ReviewService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async queue(query: ReviewQueueQuery, projectId?: number): Promise<ReviewQueueView> {
    const pid = projectId ?? (await requireDefaultProjectId(this.db));
    const { rows, counts } = await readReviewQueue(this.db, pid, {
      filter: query.filter,
      limit: REVIEW_PAGE_SIZE,
      offset: (query.page - 1) * REVIEW_PAGE_SIZE,
    });
    const removed = await readRemovedEmailsOf(
      this.db,
      rows.map((row) => row.personId),
    );
    const summaryOf = (row: (typeof rows)[number]) =>
      scrubView(row.summary, { fixture: false, removedEmails: removed.get(row.personId) ?? new Set<string>() });
    return reviewQueueViewSchema.parse({
      items: rows.map((row) => ({
        enrichmentId: row.enrichmentId,
        personId: row.personId,
        login: row.login,
        createdAt: row.createdAt.toISOString(),
        modelDeclared: row.modelDeclared,
        summary: summaryOf(row),
        agentReasons: splitReasons(row.agentReview),
        serverReasons: splitReasons(row.serverReview),
      })),
      counts,
      page: query.page,
      pageSize: REVIEW_PAGE_SIZE,
    });
  }

  async enrichment(idText: string, projectId?: number): Promise<EnrichmentView> {
    const id = lookupEnrichmentId(idText);
    if (id === null) throw new DomainError('not_found');
    const view = await this.db.transaction(
      async (tx) => {
        const pid = projectId ?? (await requireDefaultProjectId(tx));
        const record = await readEnrichmentRecord(tx, pid, id);
        if (record === null) return null;
        const config = await readConfigVersion(tx, pid, record.configVersion);
        if (config === null) throw new Error(`the configuration version ${record.configVersion} has no row`);
        const profiles = await readSnapshotProfiles(tx, pid, record.profileVersions);
        const options = {
          fixture: (await readInstanceSettings(tx)).fixture !== null,
          removedEmails: await readRemovedEmails(tx, record.personId),
          imageUrls: record.crawlDossier === null ? new Set<string>() : dossierImageUrls(record.crawlDossier),
        };
        return enrichmentViewSchemaFor(options).parse(
          buildEnrichmentView(record, config.config.facts, profiles, options),
        );
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    if (view === null) throw new DomainError('not_found');
    return view;
  }

  async decide(
    member: MemberRow,
    enrichmentId: string,
    decision: ReviewDecision,
    projectId?: number,
  ): Promise<ReviewDecisionView> {
    const lookup = lookupEnrichmentId(enrichmentId);
    if (lookup === null) throw new DomainError('not_found');
    const pid = projectId ?? (await requireDefaultProjectId(this.db));
    const found = await readEnrichmentPersonId(this.db, pid, lookup);
    if (found === null) throw new DomainError('not_found');
    const { enrichmentId: id, personId } = found;
    const now = this.clock.now();
    const event: PersonEventInput =
      decision === 'validate'
        ? { type: 'review_validated', enrichmentId: id, actor: member.id }
        : decision === 'hide'
          ? { type: 'review_hidden', enrichmentId: id, actor: member.id }
          : { type: 'relaunched', actor: member.id };
    return this.uow.run(async ({ tx, jobs }) => {
      await applyPersonEvent(tx, jobs, { projectId: pid, personId, event, now });
      const after = await readDecisionStates(tx, id);
      if (after === null) throw new DomainError('not_found');
      return reviewDecisionViewSchema.parse({ enrichmentId: id, ...after });
    });
  }
}
