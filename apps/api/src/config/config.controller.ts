import {
  type ConfigDraftSavedView,
  type ConfigStateView,
  type ConfigVersionView,
  configDraftInputSchema,
  configExportFilename,
  type TargetProfileView,
  targetProfileInputSchema,
} from '@gitaudience/shared';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { ConfigService } from './config.service.js';

const idSchema = z.coerce.number().int().positive().max(2_147_483_647);
const importBodySchema = z.strictObject({ draft_revision: z.number().int().nonnegative(), data: z.unknown() });

/**
 * Per-project configuration routes (fiche 16, v17 scoped per project). The
 * publication (`POST …/config/publish`) is served by `ConfigPublicationController`
 * of ProjectsModule (#146).
 */
@Controller('api/projects/:slug/config')
export class ConfigController {
  constructor(@Inject(ConfigService) private readonly config: ConfigService) {}

  @Get()
  @RouteAction('read', 'read')
  async state(@Req() request: Request): Promise<ConfigStateView> {
    return this.config.state(currentProject(request).id);
  }

  /**
   * « Download the config » (#146): `gitaudience-<slug>.json`, indented, never
   * cached; owner and member (`read`).
   */
  @Get('export')
  @RouteAction('read', 'read')
  async exportConfig(@Req() request: Request, @Res() response: Response): Promise<void> {
    const project = currentProject(request);
    const file = await this.config.exportConfig(project.id);
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Content-Disposition', `attachment; filename="${configExportFilename(project.slug)}"`);
    response.setHeader('Cache-Control', 'no-store');
    response.status(200).send(`${JSON.stringify(file, null, 2)}\n`);
  }

  @Get('versions/:version')
  @RouteAction('read', 'read')
  async version(@Req() request: Request, @Param('version') version: string): Promise<ConfigVersionView> {
    return this.config.version(parseInput(idSchema, version), currentProject(request).id);
  }

  @Put('draft')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async saveDraft(@Req() request: Request, @Body() body: unknown): Promise<ConfigDraftSavedView> {
    return this.config.saveDraft(parseInput(configDraftInputSchema, body), currentProject(request).id);
  }

  @Delete('draft')
  @RouteAction('configure', 'write')
  @HttpCode(204)
  async discardDraft(@Req() request: Request): Promise<void> {
    await this.config.discardDraft(currentProject(request).id);
  }

  @Post('draft/import')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async importDraft(@Req() request: Request, @Body() body: unknown): Promise<ConfigDraftSavedView> {
    return this.config.importConsignesDraft(
      currentMember(request),
      parseInput(importBodySchema, body),
      request.headers['accept-language'],
      currentProject(request).id,
    );
  }

  @Post('profiles')
  @RouteAction('configure', 'write')
  @HttpCode(201)
  async createProfile(@Req() request: Request, @Body() body: unknown): Promise<TargetProfileView> {
    return this.config.createProfile(
      currentMember(request),
      parseInput(targetProfileInputSchema, body),
      currentProject(request).id,
    );
  }

  @Put('profiles/:id')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async updateProfile(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<TargetProfileView> {
    const profileId = parseInput(idSchema, id);
    return this.config.updateProfile(
      currentMember(request),
      profileId,
      parseInput(targetProfileInputSchema, body),
      currentProject(request).id,
    );
  }

  @Post('profiles/:id/archive')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async archiveProfile(@Req() request: Request, @Param('id') id: string): Promise<TargetProfileView> {
    return this.config.archiveProfile(parseInput(idSchema, id), currentProject(request).id);
  }

  @Post('profiles/:id/reactivate')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async reactivateProfile(@Req() request: Request, @Param('id') id: string): Promise<TargetProfileView> {
    return this.config.reactivateProfile(parseInput(idSchema, id), currentProject(request).id);
  }
}
