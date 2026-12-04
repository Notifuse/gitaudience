import {
  aiGoalsSchema,
  type OnboardingProgressView,
  type OnboardingPublishView,
  onboardingPublishInputSchema,
  type ProjectOnboardingAiImportView,
} from '@gitaudience/shared';
import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { OnboardingService } from './onboarding.service.js';

const aiImportBodySchema = z.strictObject({
  ai_goals: aiGoalsSchema,
  data: z.unknown(),
});

/**
 * Per-project onboarding routes (fiche 21, v17):
 * - `POST /api/projects/:slug/onboarding/ai-import` (step 2 mandatory AI import);
 * - `POST /api/projects/:slug/onboarding/publish` (step 6 initial publication + step 7);
 * - `GET /api/projects/:slug/onboarding/progress` (step 7 sync & calibration progress).
 */
@Controller('api/projects/:slug/onboarding')
export class OnboardingController {
  constructor(@Inject(OnboardingService) private readonly onboarding: OnboardingService) {}

  @Post('ai-import')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async importInitial(@Req() request: Request, @Body() body: unknown): Promise<ProjectOnboardingAiImportView> {
    const input = parseInput(aiImportBodySchema, body);
    return this.onboarding.importInitial(
      currentProject(request).id,
      currentMember(request),
      input,
      request.headers['accept-language'],
    );
  }

  @Post('publish')
  @RouteAction('configure', 'write')
  async publish(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
    @Body() body: unknown,
  ): Promise<OnboardingPublishView> {
    const input = parseInput(onboardingPublishInputSchema, body);
    const result = await this.onboarding.publishAndAdvance(
      currentProject(request).id,
      currentMember(request),
      input.draft_revision,
    );
    response.status(result.created ? 201 : 200);
    return result.view;
  }

  @Get('progress')
  @RouteAction('read', 'read')
  async progress(@Req() request: Request): Promise<OnboardingProgressView> {
    return this.onboarding.progress(currentProject(request));
  }
}
