import { countRequalifyTargets, readRequalifySettings } from '@gitaudience/db/people/read';
import { requireDefaultProjectId } from '@gitaudience/db/projects/read';
import { closeRun, lockRunningRequalifyAll, openRun } from '@gitaudience/db/runs/write';
import {
  type RequalifyInput,
  type RequalifyView,
  requalifyInputSchema,
  requalifyViewSchema,
} from '@gitaudience/shared';
import { Body, Controller, HttpCode, Inject, Injectable, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { RouteAction } from '../infra/auth/route-action.js';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { parseInput } from '../infra/http/parse-input.js';
import { currentProject } from '../infra/projects/project-context.js';
import { CLOCK } from '../infra/tokens.js';

const SLICE = 1000;

@Injectable()
export class RequalifyService {
  constructor(
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async requalify(input: RequalifyInput, projectId?: number): Promise<RequalifyView> {
    const now = this.clock.now();
    return this.uow.run(async ({ tx, jobs }) => {
      const pid = projectId ?? (await requireDefaultProjectId(tx));
      if ('all' in input) {
        const running = await lockRunningRequalifyAll(tx, pid);
        if (running !== null) return requalifyViewSchema.parse({ runId: running.id, expected: running.expected ?? 0 });
      }
      const settings = await readRequalifySettings(tx, pid);
      const { activeProfiles } = settings;
      let expected = 0;
      if (settings.configVersion !== null) {
        const context = { publishedVersion: settings.configVersion, activeProfiles };
        if ('all' in input) {
          expected = Math.ceil((await countRequalifyTargets(tx, pid, context)) / SLICE);
        } else if ((await countRequalifyTargets(tx, pid, context, input.person_ids)) > 0) {
          expected = Math.ceil(input.person_ids.length / SLICE);
        }
      }
      const detail = 'all' in input ? { action: 'requalify', all: true } : { action: 'requalify' };
      const run = await openRun(tx, { projectId: pid, kind: 'bulk', expected, detail }, now);
      if (settings.configVersion === null || expected === 0) {
        await closeRun(tx, run.id, 'complete', now);
      } else {
        await jobs.send('people.bulk', {
          project_id: pid,
          run_id: run.id,
          action: 'requalify',
          ...('all' in input ? {} : { person_ids: input.person_ids }),
          config_version: settings.configVersion,
          profiles_revision: settings.profilesRevision,
        });
      }
      return requalifyViewSchema.parse({ runId: run.id, expected });
    });
  }
}

@Controller('api/projects/:slug/enrichment')
export class RequalifyController {
  constructor(@Inject(RequalifyService) private readonly requalification: RequalifyService) {}

  @Post('requalify')
  @RouteAction('configure', 'write')
  @HttpCode(202)
  async requalify(@Req() request: Request, @Body() body: unknown): Promise<RequalifyView> {
    return this.requalification.requalify(parseInput(requalifyInputSchema, body), currentProject(request).id);
  }
}
