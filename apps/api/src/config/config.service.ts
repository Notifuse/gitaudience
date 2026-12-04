import type { Executor } from '@gitaudience/db';
import type { MemberRow } from '@gitaudience/db/auth/read';
import {
  type ConfigVersionRow,
  countEnrichmentsBefore,
  parseStoredDraft,
  readConfigExport,
  readConfigState,
  readConfigVersion,
  readTargetProfile,
  type TargetProfileRow,
} from '@gitaudience/db/config/read';
import {
  archiveTargetProfile,
  createTargetProfile,
  discardConfigDraft,
  importConfigDraft,
  importInitialConfigDraft,
  lockDraftForPublication,
  type PendingForPublication,
  type PublishConfigResult,
  publishConfigDraft,
  publishInitialConfig,
  reactivateTargetProfile,
  resetSubagentsForClient,
  saveConfigDraft,
  updateTargetProfile,
} from '@gitaudience/db/config/write';
import {
  type AgentClient,
  type AiGoal,
  type ConfigDraftInput,
  type ConfigDraftSavedView,
  type ConfigExport,
  type ConfigStateView,
  type ConfigVersionView,
  checkImport,
  configStateViewSchema,
  configVersionViewSchema,
  DomainError,
  type ImportData,
  isMemberLocale,
  type JobSink,
  type MemberLocale,
  matchMemberLocale,
  type TargetProfileInput,
  type TargetProfileView,
  targetProfileViewSchema,
} from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK, DB } from '../infra/tokens.js';

function versionView(row: ConfigVersionRow): ConfigVersionView {
  return {
    version: row.version,
    publishedAt: row.publishedAt.toISOString(),
    publishedBy: row.publishedBy,
    config: row.config,
  };
}

function profileView(row: TargetProfileRow): TargetProfileView {
  return targetProfileViewSchema.parse({
    id: row.id,
    version: row.version,
    name: row.name,
    description: row.description,
    focus: row.focus,
    displayOrder: row.displayOrder,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    publishedAt: row.publishedAt.toISOString(),
    publishedBy: row.publishedBy,
  });
}

/**
 * The language of the texts the server writes for a member: `members.locale`;
 * when null (« the browser »), the first supported locale (`en`, `fr`, `de`,
 * `es`, `pt-BR`, `zh-CN`) matched by primary subtag in `Accept-Language`, else `en` (#152).
 */
export function localeOf(member: MemberRow, acceptLanguage: string | undefined): MemberLocale {
  if (isMemberLocale(member.locale)) return member.locale;
  for (const range of (acceptLanguage ?? '').split(',')) {
    const matched = matchMemberLocale(range.split(';')[0] ?? '');
    if (matched !== null) return matched;
  }
  return 'en';
}

/**
 * ConfigModule (fiche 16, fiche 01, v17): per-project configuration, draft,
 * versions and target profiles. Writes through `config/write.ts` only, under
 * the lock of `projects`.
 */
@Injectable()
export class ConfigService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async state(projectId: number): Promise<ConfigStateView> {
    const {
      settings,
      published,
      versions,
      publishedFacts,
      removedFacts,
      removedOptions,
      profiles,
      compareRepos,
      highlightedReports,
    } = await readConfigState(this.db, projectId);
    return configStateViewSchema.parse({
      published: published === null ? null : versionView(published),
      draft: parseStoredDraft(settings.draft),
      draftRevision: settings.draftRevision,
      versions: versions.map((version) => ({
        version: version.version,
        publishedAt: version.publishedAt.toISOString(),
        publishedBy: version.publishedBy,
      })),
      publishedFacts,
      removedFacts,
      removedOptions,
      profiles: profiles.map(profileView),
      profilesRevision: settings.profilesRevision,
      compareRepos,
      highlightedReports,
    });
  }

  /**
   * « Download the config » (`GET /api/projects/:slug/config/export`, fiche 16,
   * #146): the published version in the format of the import; `not_found`
   * before the first publication.
   */
  async exportConfig(projectId: number): Promise<ConfigExport> {
    const file = await readConfigExport(this.db, projectId);
    if (file === null) throw new DomainError('not_found');
    return file;
  }

  async version(version: number, projectId: number): Promise<ConfigVersionView> {
    const row = await readConfigVersion(this.db, projectId, version);
    if (row === null) throw new DomainError('not_found');
    return configVersionViewSchema.parse(versionView(row));
  }

  async saveDraft(input: ConfigDraftInput, projectId: number): Promise<ConfigDraftSavedView> {
    const { draft_revision: draftRevision, ...draft } = input;
    const now = this.clock.now();
    const revision = await this.uow.run(({ tx }) => saveConfigDraft(tx, projectId, { draft, draftRevision }, now));
    return { draftRevision: revision };
  }

  async discardDraft(projectId: number): Promise<void> {
    const now = this.clock.now();
    await this.uow.run(({ tx }) => discardConfigDraft(tx, projectId, now));
  }

  /** Initial AI import during onboarding step 2 (fiche 01 & 21), inside the caller's transaction. */
  async importDraft(
    tx: Executor,
    projectId: number,
    input: { data: ImportData; locale: MemberLocale; goals: readonly AiGoal[]; agentClient?: AgentClient | undefined },
    now: Date,
  ): Promise<number> {
    return importInitialConfigDraft(tx, projectId, input, now);
  }

  /** Recalibrates draft subagents to `client` defaults inside `ProjectAgentClientService`'s transaction (#125). */
  async resetSubagentsForClient(
    tx: Executor,
    projectId: number,
    client: AgentClient,
    now: Date,
  ): Promise<number | null> {
    return resetSubagentsForClient(tx, projectId, client, now);
  }

  /** The import by AI in Consignes (fiche 16, #110): `data` checked by `importSchema`, its errors listed by path. */
  async importConsignesDraft(
    member: MemberRow,
    input: { draft_revision: number; data: unknown },
    acceptLanguage: string | undefined,
    projectId: number,
  ): Promise<ConfigDraftSavedView> {
    const locale = localeOf(member, acceptLanguage);
    const checked = checkImport(input.data, locale);
    if (!checked.success) throw new DomainError('validation', { issues: checked.issues });
    const now = this.clock.now();
    const revision = await this.uow.run(({ tx }) =>
      importConfigDraft(tx, projectId, { data: checked.data, draftRevision: input.draft_revision, locale }, now),
    );
    return { draftRevision: revision };
  }

  /**
   * First step of the publication of Consignes, inside `ConfigPublicationService`'s
   * transaction (fiche 16, #146, R3): the project locked, the publication
   * checked, the pending compare repositories and highlighted reports given.
   */
  async lockDraftForPublication(
    tx: Executor,
    projectId: number,
    draftRevision: number,
  ): Promise<PendingForPublication> {
    return lockDraftForPublication(tx, projectId, draftRevision);
  }

  /**
   * Publishes the draft inside `ConfigPublicationService`'s transaction (fiche
   * 16, #146): a version only when the configuration changes, the pending
   * profiles applied.
   */
  async publish(
    tx: Executor,
    jobs: JobSink,
    projectId: number,
    member: MemberRow,
    draftRevision: number,
    now: Date,
  ): Promise<PublishConfigResult> {
    return publishConfigDraft(tx, jobs, projectId, { publishedBy: member.id, draftRevision }, now);
  }

  /** The current enrichments made with a version earlier than `version`, read after the COMMIT (`enrichmentsBefore`). */
  async enrichmentsBefore(projectId: number, version: number): Promise<number> {
    return countEnrichmentsBefore(this.db, projectId, version);
  }

  /** Initial publication during onboarding (fiche 21), inside the caller's transaction. */
  async publishInitial(
    tx: Executor,
    jobs: JobSink,
    projectId: number,
    member: MemberRow,
    draftRevision: number,
    now: Date,
  ): Promise<{ version: number }> {
    const result = await publishInitialConfig(tx, jobs, projectId, { publishedBy: member.id, draftRevision }, now);
    return { version: result.version };
  }

  async createProfile(member: MemberRow, profile: TargetProfileInput, projectId: number): Promise<TargetProfileView> {
    const now = this.clock.now();
    const id = await this.uow.run(({ tx, jobs }) =>
      createTargetProfile(tx, jobs, projectId, { profile, publishedBy: member.id }, now),
    );
    return this.profile(projectId, id);
  }

  async updateProfile(
    member: MemberRow,
    id: number,
    profile: TargetProfileInput,
    projectId: number,
  ): Promise<TargetProfileView> {
    const now = this.clock.now();
    await this.uow.run(({ tx, jobs }) =>
      updateTargetProfile(tx, jobs, projectId, { id, profile, publishedBy: member.id }, now),
    );
    return this.profile(projectId, id);
  }

  async archiveProfile(id: number, projectId: number): Promise<TargetProfileView> {
    const now = this.clock.now();
    await this.uow.run(({ tx, jobs }) => archiveTargetProfile(tx, jobs, projectId, id, now));
    return this.profile(projectId, id);
  }

  async reactivateProfile(id: number, projectId: number): Promise<TargetProfileView> {
    const now = this.clock.now();
    await this.uow.run(({ tx, jobs }) => reactivateTargetProfile(tx, jobs, projectId, id, now));
    return this.profile(projectId, id);
  }

  private async profile(projectId: number, id: number): Promise<TargetProfileView> {
    const row = await readTargetProfile(this.db, projectId, id);
    if (row === null) throw new DomainError('not_found');
    return profileView(row);
  }
}
