import { ownRepoHasClosedPass, readCalibrationState } from '@gitaudience/db/enrichment/read';
import { drawCalibration } from '@gitaudience/db/enrichment/write';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { readProjects } from '@gitaudience/db/projects/read';
import { calibrationSince, enrichmentRules } from '@gitaudience/shared';
import { runTx, type WriterStep } from './step.js';

export const calibrationStep: WriterStep = {
  step: 4,
  fiche: '14',
  name: 'calibration draw',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    const rows = await readProjects(db);
    const now = world.timeline.calibrationDraw;
    const seed = `fixture-${world.meta.scenario}-${world.meta.seed}`;
    for (const project of world.projects) {
      const row = rows.find((candidate) => candidate.slug === project.slug);
      if (row === undefined) throw new Error(`the project ${project.slug} was not written`);
      const projectId = row.id;
      await tx(async (t) => {
        const state = await readCalibrationState(t, projectId);
        if (
          state === null ||
          state.phase !== 'calibration' ||
          state.seed !== null ||
          !(await ownRepoHasClosedPass(t, projectId))
        ) {
          throw new Error(`the calibration draw of ${project.slug} is not due (phase, seed or a first pass missing)`);
        }
        const result = await drawCalibration(
          t,
          projectId,
          {
            seed,
            since: calibrationSince(now),
            size: enrichmentRules.calibrationSize,
            expected: state,
            requireClosedPasses: true,
          },
          now,
        );
        if (result.outcome !== 'drawn') throw new Error(`the calibration draw of ${project.slug}: ${result.outcome}`);
        for (const personId of result.changed) {
          await applyPersonEvent(t, jobs, { projectId, personId, event: { type: 'calibration_drawn' }, now });
        }
      });
    }
  },
};
