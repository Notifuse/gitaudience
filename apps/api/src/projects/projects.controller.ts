import {
  type EntitlementStatusView,
  entitlementCheckInputSchema,
  highlightedReportsChangeSchema,
  type ProjectDeleteView,
  type ProjectListView,
  type ProjectView,
  projectAgentClientChangeSchema,
  projectCreateInputSchema,
  projectDeleteInputSchema,
  projectMcpServerNameChangeSchema,
  projectOnboardingStepChangeSchema,
} from '@gitaudience/shared';
import { Body, Controller, Delete, Get, HttpCode, Inject, Post, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { AllowWhenLimitBlocked } from '../infra/projects/allow-when-limit-blocked.js';
import { currentProject } from '../infra/projects/project-context.js';
import { ProjectAgentClientService } from './project-agent-client.service.js';
import { ProjectsService } from './projects.service.js';

/**
 * Multi-project CRUD and project settings (fiches 11, 22, 24):
 * - `GET /api/projects` lists projects visible to the member (`created_at ASC, id ASC`);
 * - `POST /api/projects` creates a project for a granted public repo (owner only);
 * - `GET /api/projects/:slug`, `PUT …/mcp-server-name`, `PUT …/agent-client`,
 *   `PUT …/highlighted-reports`, and `DELETE /api/projects/:slug` operate on
 *   the project resolved by `ProjectScopeGuard`.
 */
@Controller('api/projects')
export class ProjectsController {
  constructor(
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(ProjectAgentClientService) private readonly agentClient: ProjectAgentClientService,
  ) {}

  @Get()
  @RouteAction('read', 'read')
  async list(@Req() request: Request): Promise<ProjectListView> {
    return this.projects.list(currentMember(request).role === 'owner' ? 'owner' : 'member');
  }

  @Post()
  @RouteAction('administer', 'write')
  @HttpCode(201)
  async create(@Body() body: unknown): Promise<ProjectView> {
    const input = parseInput(projectCreateInputSchema, body);
    return this.projects.create(input.full_name);
  }

  @Get(':slug')
  @RouteAction('read', 'read')
  @AllowWhenLimitBlocked()
  async view(@Req() request: Request): Promise<ProjectView> {
    return this.projects.view(currentProject(request).id);
  }

  @Post(':slug/entitlement/check')
  @RouteAction('annotate', 'write')
  @AllowWhenLimitBlocked()
  @HttpCode(200)
  async checkEntitlement(@Req() request: Request, @Body() body: unknown): Promise<EntitlementStatusView> {
    const input = parseInput(entitlementCheckInputSchema, body ?? {});
    return this.projects.checkEntitlement(currentProject(request).id, input.force);
  }

  @Put(':slug/mcp-server-name')
  @RouteAction('administer', 'write')
  @HttpCode(200)
  async changeMcpServerName(@Req() request: Request, @Body() body: unknown): Promise<ProjectView> {
    const input = parseInput(projectMcpServerNameChangeSchema, body);
    return this.projects.changeMcpServerName(currentProject(request).id, input.mcp_server_name);
  }

  @Put(':slug/agent-client')
  @RouteAction('administer', 'write')
  @HttpCode(200)
  async changeAgentClient(@Req() request: Request, @Body() body: unknown): Promise<ProjectView> {
    const input = parseInput(projectAgentClientChangeSchema, body);
    return this.agentClient.changeAgentClient(currentProject(request).id, input.agent_client);
  }

  @Put(':slug/highlighted-reports')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async changeHighlightedReports(@Req() request: Request, @Body() body: unknown): Promise<ProjectView> {
    const input = parseInput(highlightedReportsChangeSchema, body);
    return this.projects.changeHighlightedReports(currentProject(request).id, input.highlighted_reports);
  }

  @Put(':slug/onboarding-step')
  @RouteAction('administer', 'write')
  @HttpCode(200)
  async changeOnboardingStep(@Req() request: Request, @Body() body: unknown): Promise<ProjectView> {
    const input = parseInput(projectOnboardingStepChangeSchema, body);
    return this.projects.changeOnboardingStep(currentProject(request).id, input.step);
  }

  @Delete(':slug')
  @RouteAction('administer', 'write')
  @AllowWhenLimitBlocked()
  @HttpCode(200)
  async remove(@Req() request: Request, @Body() body: unknown): Promise<ProjectDeleteView> {
    const input = parseInput(projectDeleteInputSchema, body);
    return this.projects.remove(currentProject(request), input.confirmation);
  }
}
