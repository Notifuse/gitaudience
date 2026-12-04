import {
  type CompaniesSummaryView,
  type CompanyDetailView,
  type CompanyListView,
  companiesQuerySchema,
  companyDetailQuerySchema,
  EMPLOYER_KEY_MAX,
} from '@gitaudience/shared';
import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { CompaniesService } from './companies.service.js';

const companyKeySchema = z.string().min(1).max(EMPLOYER_KEY_MAX);

/** The screen Entreprises (fiche 17, v17 scoped per project). */
@Controller('api/projects/:slug/companies')
export class CompaniesController {
  constructor(@Inject(CompaniesService) private readonly companies: CompaniesService) {}

  @Get()
  @RouteAction('read', 'read')
  async list(@Req() request: Request, @Query() query: unknown): Promise<CompanyListView> {
    return this.companies.list(parseInput(companiesQuerySchema, query), currentProject(request).id);
  }

  @Get('summary')
  @RouteAction('read', 'read')
  async summary(@Req() request: Request, @Query() query: unknown): Promise<CompaniesSummaryView> {
    parseInput(z.strictObject({}), query);
    return this.companies.summary(currentProject(request).id);
  }

  @Get(':key')
  @RouteAction('read', 'read')
  async detail(
    @Req() request: Request,
    @Param('key') key: string,
    @Query() query: unknown,
  ): Promise<CompanyDetailView> {
    return this.companies.detail(
      parseInput(companyKeySchema, key),
      parseInput(companyDetailQuerySchema, query),
      currentProject(request).id,
    );
  }
}
