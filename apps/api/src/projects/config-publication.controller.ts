import { type ConfigPublishView, configPublishInputSchema } from '@gitaudience/shared';
import { Body, Controller, HttpCode, Inject, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { ConfigPublicationService } from './config-publication.service.js';

/** `POST /api/projects/:slug/config/publish` (fiche 16, #146): served by ProjectsModule. */
@Controller('api/projects/:slug/config')
export class ConfigPublicationController {
  constructor(@Inject(ConfigPublicationService) private readonly publication: ConfigPublicationService) {}

  @Post('publish')
  @RouteAction('configure', 'write')
  @HttpCode(201)
  async publish(@Req() request: Request, @Body() body: unknown): Promise<ConfigPublishView> {
    const input = parseInput(configPublishInputSchema, body);
    return this.publication.publish(currentMember(request), input.draft_revision, currentProject(request).id);
  }
}
