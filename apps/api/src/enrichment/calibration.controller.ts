import type { Executor } from '@gitaudience/db';
import { openEnrichmentPhase } from '@gitaudience/db/enrichment/write';
import { requireDefaultProjectId } from '@gitaudience/db/projects/read';
import { type CalibrationView, calibrationViewSchema } from '@gitaudience/shared';
import { Controller, HttpCode, Inject, Injectable, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { RouteAction } from '../infra/auth/route-action.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { ID_GENERATOR, type IdGenerator } from '../infra/ids.js';
import { currentProject } from '../infra/projects/project-context.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { EntitlementService } from '../projects/entitlement.service.js';
import { runCalibrationDraw } from './calibration.js';

@Injectable()
export class CalibrationService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ID_GENERATOR) private readonly ids: IdGenerator,
    @Inject(EntitlementService) private readonly entitlement: EntitlementService,
  ) {}

  async launch(projectId?: number): Promise<CalibrationView> {
    const pid = projectId ?? (await requireDefaultProjectId(this.db));
    const now = this.clock.now();
    await this.uow.run(({ tx }) => openEnrichmentPhase(tx, pid, now));
    return calibrationViewSchema.parse({ phase: 'open', drawn: 0 });
  }

  async redraw(projectId?: number): Promise<CalibrationView> {
    const pid = projectId ?? (await requireDefaultProjectId(this.db));
    const entitlement = await this.entitlement.evaluate(pid, 'lazy');
    const result = await runCalibrationDraw(this.uow, {
      projectId: pid,
      mode: 'redraw',
      seed: () => this.ids.calibrationSeed(),
      now: this.clock.now(),
      restrictedToFreeWindow: entitlement.state !== 'unlimited',
    });
    return calibrationViewSchema.parse({ phase: 'calibration', drawn: result?.drawn ?? 0 });
  }
}

@Controller('api/projects/:slug/enrichment/calibration')
export class CalibrationController {
  constructor(@Inject(CalibrationService) private readonly calibration: CalibrationService) {}

  @Post('launch')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async launch(@Req() request: Request): Promise<CalibrationView> {
    return this.calibration.launch(currentProject(request).id);
  }

  @Post('redraw')
  @RouteAction('configure', 'write')
  @HttpCode(200)
  async redraw(@Req() request: Request): Promise<CalibrationView> {
    return this.calibration.redraw(currentProject(request).id);
  }
}
