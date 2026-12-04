import { type ApiTokenCreatedView, type ApiTokenListView, tokenCreateSchema } from '@gitaudience/shared';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { AllowWhenLimitBlocked } from '../infra/projects/allow-when-limit-blocked.js';
import { currentProject } from '../infra/projects/project-context.js';
import { currentMember } from './session.guard.js';
import { TokensService } from './tokens.service.js';

const idSchema = z.coerce.number().int().positive().max(2_147_483_647);

/**
 * Per-project MCP tokens (fiche 22 & 24, Réglages › Projet › Agent MCP):
 * every member lists them (`read`); creating or revoking one is `administer`,
 * owner only (model §2.1).
 */
@Controller('api/projects/:slug/tokens')
export class TokensController {
  constructor(@Inject(TokensService) private readonly tokens: TokensService) {}

  @Get()
  @RouteAction('read', 'read')
  @AllowWhenLimitBlocked()
  async list(@Req() request: Request): Promise<ApiTokenListView> {
    return this.tokens.list(currentProject(request).id);
  }

  /** The token in clear, this one time only. */
  @Post()
  @RouteAction('administer', 'write')
  @HttpCode(201)
  async create(@Req() request: Request, @Body() body: unknown): Promise<ApiTokenCreatedView> {
    return this.tokens.create(currentMember(request), parseInput(tokenCreateSchema, body), currentProject(request).id);
  }

  @Delete(':id')
  @RouteAction('administer', 'write')
  @AllowWhenLimitBlocked()
  @HttpCode(204)
  async revoke(@Req() request: Request, @Param('id') id: string): Promise<void> {
    await this.tokens.revoke(parseInput(idSchema, id), currentProject(request).id);
  }
}
