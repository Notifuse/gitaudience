import {
  type EnrichmentView,
  enrichmentIdParamSchema,
  type ReviewDecisionView,
  type ReviewQueueView,
  reviewQueueQuerySchema,
} from '@gitaudience/shared';
import { Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { ReviewService } from './review.service.js';

/** The routes of the screen « À revoir » (fiche 15, v17 scoped per project). */
@Controller('api/projects/:slug')
export class ReviewController {
  constructor(@Inject(ReviewService) private readonly review: ReviewService) {}

  @Get('review')
  @RouteAction('read', 'read')
  async queue(@Req() request: Request, @Query() query: unknown): Promise<ReviewQueueView> {
    return this.review.queue(parseInput(reviewQueueQuerySchema, query), currentProject(request).id);
  }

  @Get('enrichments/:id')
  @RouteAction('read', 'read')
  async enrichment(@Req() request: Request, @Param('id') id: string): Promise<EnrichmentView> {
    return this.review.enrichment(parseInput(enrichmentIdParamSchema, id), currentProject(request).id);
  }

  @Post('enrichments/:id/validate')
  @RouteAction('review', 'write')
  @HttpCode(200)
  async validate(@Req() request: Request, @Param('id') id: string): Promise<ReviewDecisionView> {
    return this.review.decide(
      currentMember(request),
      parseInput(enrichmentIdParamSchema, id),
      'validate',
      currentProject(request).id,
    );
  }

  @Post('enrichments/:id/hide')
  @RouteAction('review', 'write')
  @HttpCode(200)
  async hide(@Req() request: Request, @Param('id') id: string): Promise<ReviewDecisionView> {
    return this.review.decide(
      currentMember(request),
      parseInput(enrichmentIdParamSchema, id),
      'hide',
      currentProject(request).id,
    );
  }

  @Post('enrichments/:id/relaunch')
  @RouteAction('curate', 'write')
  @HttpCode(200)
  async relaunch(@Req() request: Request, @Param('id') id: string): Promise<ReviewDecisionView> {
    return this.review.decide(
      currentMember(request),
      parseInput(enrichmentIdParamSchema, id),
      'relaunch',
      currentProject(request).id,
    );
  }
}
