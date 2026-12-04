import type { MemberRow } from '@gitaudience/db/auth/read';
import { type ConfigPublishView, configPublishViewSchema } from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '../config/config.service.js';
import { GithubService } from '../github/github.service.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK } from '../infra/tokens.js';
import { ProjectsService } from './projects.service.js';

/**
 * Publication of Consignes (`POST /api/projects/:slug/config/publish`, fiche
 * 01, fiche 16, model §2.6, #146): a draft may carry the pending parts of an
 * import, written by three modules. Imports no `write.ts`: in one
 * `UnitOfWork` transaction, `ConfigService` locks the project and checks the
 * publication, `ProjectsService` writes the pending highlighted reports,
 * `ConfigService` publishes (a version only when the configuration changes,
 * the pending profiles, the removal of the absent fact keys from the reports
 * it reads again), then `GithubService` replaces the compare repositories by
 * difference. Any error rolls back everything, jobs included.
 */
@Injectable()
export class ConfigPublicationService {
  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(GithubService) private readonly github: GithubService,
  ) {}

  async publish(member: MemberRow, draftRevision: number, projectId: number): Promise<ConfigPublishView> {
    const now = this.clock.now();
    const result = await this.uow.run(async ({ tx, jobs }) => {
      const pending = await this.config.lockDraftForPublication(tx, projectId, draftRevision);
      if (pending.highlightedReports !== undefined) {
        await this.projects.setHighlightedReports(tx, projectId, pending.highlightedReports);
      }
      const published = await this.config.publish(tx, jobs, projectId, member, draftRevision, now);
      const compareRepos =
        pending.compareRepos === undefined
          ? { added: [], removed: [] }
          : await this.github.syncCompareRepos(tx, jobs, projectId, pending.compareRepos, now);
      return { ...published, compareRepos, highlightedReports: pending.highlightedReports !== undefined };
    });
    const enrichmentsBefore = result.configPublished
      ? await this.config.enrichmentsBefore(projectId, result.version)
      : 0;
    return configPublishViewSchema.parse({
      ...result,
      publishedAt: result.publishedAt.toISOString(),
      enrichmentsBefore,
    });
  }
}
