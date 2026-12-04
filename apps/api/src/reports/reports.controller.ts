import {
  type AlertBannerView,
  type DashboardView,
  dashboardQuerySchema,
  type FactDistribution,
  factReportQuerySchema,
  type GeoView,
  geoQuerySchema,
  type OverlapView,
  overlapQuerySchema,
  type ProfileCountsView,
  type ProfileReportView,
  profileIdParamSchema,
  type RepoAudienceView,
  repoAudienceQuerySchema,
  type TopReposView,
} from '@gitaudience/shared';
import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { AllowWhenLimitBlocked } from '../infra/projects/allow-when-limit-blocked.js';
import { currentProject } from '../infra/projects/project-context.js';
import { ReportsService } from './reports.service.js';

/** The routes of the reports (fiche 18, v17 scoped per project). */
@Controller('api/projects/:slug/reports')
export class ReportsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  @Get('dashboard')
  @RouteAction('read', 'read')
  async dashboard(@Req() request: Request, @Query() query: unknown): Promise<DashboardView> {
    return this.reports.dashboard(parseInput(dashboardQuerySchema, query), currentProject(request).id);
  }

  @Get('repo')
  @RouteAction('read', 'read')
  async repo(@Req() request: Request, @Query() query: unknown): Promise<RepoAudienceView> {
    return this.reports.repoAudience(parseInput(repoAudienceQuerySchema, query), currentProject(request).id);
  }

  @Get('fact')
  @RouteAction('read', 'read')
  async fact(@Req() request: Request, @Query() query: unknown): Promise<FactDistribution> {
    return this.reports.fact(parseInput(factReportQuerySchema, query), currentProject(request).id);
  }

  @Get('overlap')
  @RouteAction('read', 'read')
  async overlap(@Req() request: Request, @Query() query: unknown): Promise<OverlapView> {
    return this.reports.overlap(parseInput(overlapQuerySchema, query), currentProject(request).id);
  }

  @Get('top-repos')
  @RouteAction('read', 'read')
  async topRepos(@Req() request: Request, @Query() query: unknown): Promise<TopReposView> {
    parseInput(z.strictObject({}), query);
    return this.reports.topRepos(currentProject(request).id);
  }

  @Get('geo')
  @RouteAction('read', 'read')
  async geo(@Req() request: Request, @Query() query: unknown): Promise<GeoView> {
    return this.reports.geo(parseInput(geoQuerySchema, query), currentProject(request).id);
  }

  @Get('profiles')
  @RouteAction('read', 'read')
  async profiles(@Req() request: Request, @Query() query: unknown): Promise<ProfileCountsView> {
    parseInput(z.strictObject({}), query);
    return this.reports.profileCounts(currentProject(request).id);
  }

  @Get('profiles/:profileId')
  @RouteAction('read', 'read')
  async profileDetail(
    @Req() request: Request,
    @Param('profileId') rawProfileId: string,
    @Query() query: unknown,
  ): Promise<ProfileReportView> {
    parseInput(z.strictObject({}), query);
    const profileId = parseInput(profileIdParamSchema, rawProfileId);
    return this.reports.profileDetail(profileId, currentProject(request).id);
  }
}

/** `GET /api/projects/:slug/alerts` (fiche 18): open alerts of this project and its GitHub App. */
@Controller('api/projects/:slug/alerts')
export class AlertsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  @Get()
  @RouteAction('read', 'read')
  @AllowWhenLimitBlocked()
  async list(@Req() request: Request, @Query() query: unknown): Promise<AlertBannerView> {
    parseInput(z.strictObject({}), query);
    return this.reports.alerts(currentProject(request).id);
  }
}
