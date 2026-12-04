import type { AgentClient, ProjectView } from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '../config/config.service.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { CLOCK } from '../infra/tokens.js';
import { ProjectsService } from './projects.service.js';

/**
 * Coordinates switching a project's MCP client (`PUT /api/projects/:slug/agent-client`,
 * model §2.1, §2.6, fiche 22, #125). Imports no `write.ts`: locks `projects` and
 * delegates `projects.agent_client` to `ProjectsService` and the recalibration
 * of `projects.config_draft` subagent defaults to `ConfigService` in one transaction.
 */
@Injectable()
export class ProjectAgentClientService {
  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  async changeAgentClient(projectId: number, client: AgentClient): Promise<ProjectView> {
    const now = this.clock.now();
    await this.uow.run(async ({ tx }) => {
      const locked = await this.projects.lockForOnboarding(tx, projectId);
      if (locked.agentClient === client) return;
      await this.projects.setAgentClient(tx, projectId, client);
      await this.config.resetSubagentsForClient(tx, projectId, client, now);
    });
    return this.projects.view(projectId);
  }
}
