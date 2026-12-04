import {
  type BulkActionView,
  type BulkRunView,
  bulkActionInputSchema,
  bulkLabelInputSchema,
  bulkRelaunchInputSchema,
  type LabelListView,
  type PersonListView,
  peopleListQuerySchema,
  type SavedFilterListView,
  type SavedFilterView,
  savedFilterInputSchema,
} from '@gitaudience/shared';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { PeopleService } from './people.service.js';

/** The id of a pass `bulk` in the URL: a positive `int`, as `sync_runs.id`. */
const runIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .transform(Number)
  .pipe(z.number().int().max(2_147_483_647));

/**
 * The routes of the screen Stargazers (fiche 19, #98, v17 scoped per project):
 * every member reads the list, the labels, the saved filters and the progress
 * of a pass (`read`), adds a label and saves a segment (`annotate`);
 * relaunching and marking suspect are `curate`, owner only (model §2.1). An
 * action on a page answers 200, on every result 202.
 */
@Controller('api/projects/:slug')
export class PeopleController {
  constructor(@Inject(PeopleService) private readonly people: PeopleService) {}

  @Get('people')
  @RouteAction('read', 'read')
  async list(@Req() request: Request, @Query() query: unknown): Promise<PersonListView> {
    return this.people.list(parseInput(peopleListQuerySchema, query), currentProject(request).id);
  }

  @Get('people/labels')
  @RouteAction('read', 'read')
  async labels(@Req() request: Request, @Query() query: unknown): Promise<LabelListView> {
    parseInput(z.strictObject({}), query);
    return this.people.labels(currentProject(request).id);
  }

  @Get('people/bulk/:runId')
  @RouteAction('read', 'read')
  async bulkRun(@Req() request: Request, @Param('runId') runId: string): Promise<BulkRunView> {
    return this.people.bulkRun(parseInput(runIdSchema, runId), currentProject(request).id);
  }

  @Post('people/bulk/label')
  @RouteAction('annotate', 'write')
  async bulkLabel(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BulkActionView> {
    const input = parseInput(bulkLabelInputSchema, body);
    return answered(
      response,
      await this.people.bulkLabel(currentMember(request), input.target, input.label, currentProject(request).id),
    );
  }

  @Post('people/bulk/relaunch')
  @RouteAction('curate', 'write')
  async bulkRelaunch(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BulkActionView> {
    const input = parseInput(bulkRelaunchInputSchema, body);
    return answered(
      response,
      await this.people.bulkRelaunch(currentMember(request), input.target, currentProject(request).id),
    );
  }

  @Post('people/bulk/suspect')
  @RouteAction('curate', 'write')
  async bulkSuspect(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BulkActionView> {
    const input = parseInput(bulkActionInputSchema, body);
    return answered(
      response,
      await this.people.bulkSuspect(currentMember(request), input.target, currentProject(request).id),
    );
  }

  @Get('saved-filters')
  @RouteAction('read', 'read')
  async savedFilters(@Req() request: Request, @Query() query: unknown): Promise<SavedFilterListView> {
    parseInput(z.strictObject({}), query);
    return this.people.savedFilters(currentProject(request).id);
  }

  @Post('saved-filters')
  @RouteAction('annotate', 'write')
  @HttpCode(201)
  async createSavedFilter(@Req() request: Request, @Body() body: unknown): Promise<SavedFilterView> {
    return this.people.createSavedFilter(
      currentMember(request),
      parseInput(savedFilterInputSchema, body),
      currentProject(request).id,
    );
  }
}

/** 200 for a page, 202 for every result (a pass `bulk`, fiche 19). */
function answered(response: Response, view: BulkActionView): BulkActionView {
  response.status(view.mode === 'all' ? 202 : 200);
  return view;
}
