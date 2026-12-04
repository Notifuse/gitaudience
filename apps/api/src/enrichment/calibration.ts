import { ownRepoHasClosedPass, readCalibrationState } from '@gitaudience/db/enrichment/read';
import { drawCalibration } from '@gitaudience/db/enrichment/write';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { calibrationSince, DomainError, enrichmentRules } from '@gitaudience/shared';
import type { UnitOfWork } from '../infra/db/unit-of-work.js';

const DRAW_ATTEMPTS = 5;

export async function runCalibrationDraw(
  uow: UnitOfWork,
  input: {
    projectId: number;
    mode: 'first' | 'redraw';
    seed: () => string;
    now: Date;
    restrictedToFreeWindow?: boolean;
  },
): Promise<{ drawn: number } | null> {
  const { projectId, mode, now } = input;
  for (let attempt = 0; attempt < DRAW_ATTEMPTS; attempt += 1) {
    const outcome = await uow.run(async ({ tx, jobs }) => {
      const state = await readCalibrationState(tx, projectId);
      if (state === null) {
        if (mode === 'redraw') throw new DomainError('not_found');
        return 'not_due' as const;
      }
      if (state.phase !== 'calibration') {
        if (mode === 'redraw') throw new DomainError('invalid_transition');
        return 'not_due' as const;
      }
      if (mode === 'first' && (state.seed !== null || !(await ownRepoHasClosedPass(tx, projectId))))
        return 'not_due' as const;
      const result = await drawCalibration(
        tx,
        projectId,
        {
          seed: input.seed(),
          since: calibrationSince(now),
          size: enrichmentRules.calibrationSize,
          expected: state,
          requireClosedPasses: mode === 'first',
          ...(input.restrictedToFreeWindow === undefined
            ? {}
            : { restrictedToFreeWindow: input.restrictedToFreeWindow }),
        },
        now,
      );
      if (result.outcome !== 'drawn') return result.outcome;
      for (const personId of result.changed) {
        await applyPersonEvent(tx, jobs, { projectId, personId, event: { type: 'calibration_drawn' }, now });
      }
      return { drawn: result.drawn };
    });
    if (outcome === 'not_due') return null;
    if (outcome !== 'changed') return outcome;
  }
  throw new Error('the calibration settings changed during every try of the draw');
}
