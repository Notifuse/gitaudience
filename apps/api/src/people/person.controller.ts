import {
  LABEL_ID_PATTERN,
  type PersonView,
  personDeleteInputSchema,
  personEmailRemoveInputSchema,
  personLabelInputSchema,
  personNoteInputSchema,
  personSuspectInputSchema,
} from '@gitaudience/shared';
import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { PersonService } from './person.service.js';

/** `:id` of a person: a positive int32 written in decimal (fiche 20), otherwise `validation`. */
const personIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/)
  .transform(Number)
  .pipe(z.number().int().max(2_147_483_647));

const labelQuerySchema = z.union([
  personLabelInputSchema,
  z.strictObject({ labelId: z.string().regex(LABEL_ID_PATTERN) }),
]);

/**
 * The routes of the fiche of a stargazer (fiche 20, v17 scoped per project).
 */
@Controller('api/projects/:slug/people/:id')
export class PersonController {
  constructor(@Inject(PersonService) private readonly person: PersonService) {}

  @Get()
  @RouteAction('read', 'read')
  view(@Req() request: Request, @Param('id') id: string): Promise<PersonView> {
    return this.person.view(parseInput(personIdSchema, id), currentProject(request).id);
  }

  @Put('overrides/:field')
  @RouteAction('review', 'write')
  setOverride(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('field') field: string,
    @Body() body: unknown,
  ): Promise<PersonView> {
    return this.person.setOverride(
      currentMember(request),
      parseInput(personIdSchema, id),
      field,
      body,
      currentProject(request).id,
    );
  }

  @Delete('overrides/:field')
  @RouteAction('review', 'write')
  removeOverride(@Req() request: Request, @Param('id') id: string, @Param('field') field: string): Promise<PersonView> {
    return this.person.removeOverride(
      currentMember(request),
      parseInput(personIdSchema, id),
      field,
      currentProject(request).id,
    );
  }

  @Post('emails/remove')
  @HttpCode(200)
  @RouteAction('review', 'write')
  removeEmail(@Req() request: Request, @Param('id') id: string, @Body() body: unknown): Promise<PersonView> {
    const { email } = parseInput(personEmailRemoveInputSchema, body);
    return this.person.removeEmail(
      currentMember(request),
      parseInput(personIdSchema, id),
      email,
      currentProject(request).id,
    );
  }

  @Put('notes')
  @RouteAction('annotate', 'write')
  saveNote(@Req() request: Request, @Param('id') id: string, @Body() body: unknown): Promise<PersonView> {
    const input = parseInput(personNoteInputSchema, body);
    return this.person.saveNote(
      currentMember(request),
      parseInput(personIdSchema, id),
      input.body,
      currentProject(request).id,
    );
  }

  @Post('labels')
  @HttpCode(200)
  @RouteAction('annotate', 'write')
  addLabel(@Req() request: Request, @Param('id') id: string, @Body() body: unknown): Promise<PersonView> {
    const { label } = parseInput(personLabelInputSchema, body);
    return this.person.addLabel(parseInput(personIdSchema, id), label, currentProject(request).id);
  }

  @Delete('labels')
  @RouteAction('annotate', 'write')
  removeLabel(@Req() request: Request, @Param('id') id: string, @Query() query: unknown): Promise<PersonView> {
    return this.person.removeLabel(
      parseInput(personIdSchema, id),
      parseInput(labelQuerySchema, query),
      currentProject(request).id,
    );
  }

  @Post('relaunch')
  @HttpCode(200)
  @RouteAction('curate', 'write')
  relaunch(@Req() request: Request, @Param('id') id: string): Promise<PersonView> {
    return this.person.relaunch(currentMember(request), parseInput(personIdSchema, id), currentProject(request).id);
  }

  @Put('suspect')
  @RouteAction('curate', 'write')
  setSuspect(@Req() request: Request, @Param('id') id: string, @Body() body: unknown): Promise<PersonView> {
    const { value } = parseInput(personSuspectInputSchema, body);
    return this.person.setSuspect(
      currentMember(request),
      parseInput(personIdSchema, id),
      value,
      currentProject(request).id,
    );
  }

  @Delete()
  @RouteAction('exclude', 'write')
  exclude(@Req() request: Request, @Param('id') id: string, @Body() body: unknown): Promise<{ deleted: true }> {
    const { confirmation } = parseInput(personDeleteInputSchema, body);
    return this.person.exclude(
      currentMember(request),
      parseInput(personIdSchema, id),
      confirmation,
      currentProject(request).id,
    );
  }
}
