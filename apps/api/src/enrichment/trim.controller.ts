import type { Executor } from '@gitaudience/db';
import { readTrimRun } from '@gitaudience/db/enrichment/read';
import { countProcessedExact, countProcessedPeopleExact, type ProjectWithRepo } from '@gitaudience/db/projects/read';
import { lockRunningTrimExcess, openRun } from '@gitaudience/db/runs/write';
import {
  DomainError,
  FREE_TIER_LIMIT,
  type TrimExcessView,
  type TrimRunView,
  trimExcessInputSchema,
  trimExcessViewSchema,
  trimRunViewSchema,
} from '@gitaudience/shared';
import { Body, Controller, Get, Inject, Injectable, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { currentMember } from '../auth/session.guard.js';
import { RouteAction } from '../infra/auth/route-action.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { parseInput } from '../infra/http/parse-input.js';
import { AllowWhenLimitBlocked } from '../infra/projects/allow-when-limit-blocked.js';
import { currentProject } from '../infra/projects/project-context.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { EntitlementService } from '../projects/entitlement.service.js';

const runIdSchema = z.coerce.number().int().positive().max(2_147_483_647);

/**
 * Starts and tracks `enrichment.trim_excess` (E22 purge of processed people
 * beyond the 500 most recent, fiche 25, T25.6, T25.12). Lives in
 * EnrichmentModule and reads entitlement state via `EntitlementService`.
 */
@Injectable()
export class TrimService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async start(
    project: ProjectWithRepo,
    confirmation: string,
    actorId: number,
  ): Promise<{ created: boolean; view: TrimExcessView }> {
    const entitlement = await this.entitlement.evaluate(project.id, 'lazy');
    if (entitlement.state === 'unknown') throw new DomainError('entitlement_check_unavailable');
    if (entitlement.state !== 'free') throw new DomainError('invalid_transition');
    if (confirmation !== project.slug) throw new DomainError('validation', { path: 'confirmation' });

    const now = this.clock.now();
    return this.uow.run(async ({ tx, jobs }) => {
      const existing = await lockRunningTrimExcess(tx, project.id);
      if (existing !== null) {
        return {
          created: false,
          view: trimExcessViewSchema.parse({ runId: existing.id, expected: existing.expected ?? 0 }),
        };
      }
      const totalUsed = await countProcessedExact(tx, project.id);
      if (totalUsed <= FREE_TIER_LIMIT) throw new DomainError('invalid_transition');
      const peopleUsed = await countProcessedPeopleExact(tx, project.id);
      const expected = Math.max(0, peopleUsed - FREE_TIER_LIMIT);
      const run = await openRun(
        tx,
        {
          projectId: project.id,
          kind: 'bulk',
          expected,
          detail: { action: 'trim_excess', keep: FREE_TIER_LIMIT },
        },
        now,
      );
      await jobs.send('enrichment.trim_excess', { project_id: project.id, run_id: run.id, actor: actorId });
      return {
        created: true,
        view: trimExcessViewSchema.parse({ runId: run.id, expected }),
      };
    });
  }

  async status(projectId: number, runId: number): Promise<TrimRunView> {
    const row = await readTrimRun(this.db, projectId, runId);
    if (row === null) throw new DomainError('not_found');
    return trimRunViewSchema.parse(row);
  }
}

@Controller('api/projects/:slug/enrichment/trim')
export class TrimController {
  constructor(@Inject(TrimService) private readonly trim: TrimService) {}

  @Post()
  @RouteAction('configure', 'write')
  @AllowWhenLimitBlocked()
  async start(
    @Req() request: Request,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TrimExcessView> {
    const input = parseInput(trimExcessInputSchema, body);
    const result = await this.trim.start(currentProject(request), input.confirmation, currentMember(request).id);
    response.status(result.created ? 202 : 200);
    return result.view;
  }

  @Get(':runId')
  @RouteAction('read', 'read')
  @AllowWhenLimitBlocked()
  async status(@Req() request: Request, @Param('runId') runId: string): Promise<TrimRunView> {
    return this.trim.status(currentProject(request).id, parseInput(runIdSchema, runId));
  }
}
