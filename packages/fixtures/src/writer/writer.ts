import type { FixtureStage } from '@gitaudience/shared';
import { calibrationStep } from './calibration.js';
import { configTeamStep } from './config.js';
import { enrichmentStep, secondServiceDailyStep, secondServiceTeamStep } from './enrichment.js';
import { onboardingStep } from './instance.js';
import { membersStep } from './members.js';
import { labelsAndFiltersStep } from './people.js';
import { reposStep } from './repos.js';
import { starredNewStep } from './starred.js';
import type { TimelineStep, WriterContext, WriterStep } from './step.js';
import { dailyPassesStep, firstPassStep } from './sync.js';
import { peopleTeamStep, reviewDecisionsStep } from './team.js';
import { tokensStep } from './tokens.js';

/**
 * The writer (fiche 23, "Écriture : la chronologie simulée"): it replays the
 * world through the functions of the write.ts of packages/db, as their
 * owner modules do, in the same order, each with the simulated `now` of its
 * step. It never writes SQL (T23.9).
 *
 * Steps of the simulated timeline:
 * 1. installation: instance, members, agent token, configuration v1 (fiches 21, 10, 16);
 * 2. followed repositories and catalog (11, 13);
 * 3. first pass of each "own" repository (12);
 * 4. calibration draw (14);
 * 5. `starred_new` pass (13);
 * 6. calibration, launch, enrichments (14, 15);
 * 7. daily passes of the last 90 days (12);
 * 8. team work (15, 16, 19, 20);
 * 9. end: companies, marker, view of the repository counts (17, 18; the marker is set by `runSeed`).
 *
 * Each fiche from 10 to 21 adds its part to `writerSteps` for its tables
 * (scenarios `dev` and `perf` first), without rewriting the others; `make
 * seed` keeps passing and `checkInvariants` stays green (T23.6, T23.7).
 * Fiche 10 brings the members (step 1); fiche 21 the onboarding, with (v16)
 * the configuration v1, its target profiles and the highlighted reports
 * (step 1); fiche 16 (v16) the configuration v2 and the target profiles of
 * the team work (step 8); fiche 11 the followed repositories and their lookup (step 2);
 * fiche 22 the MCP tokens (step 1, after the members); fiche 12 the first
 * pass of each "own" repository (step 3) and the daily passes (step 7), with
 * (v16) `person_emails.from_github` through `lifecycle`; fiche 13 the
 * `starred_new` pass (step 5), the passes of the lists sent by the daily
 * passes (step 7), with (v16) `last_compare_starred_at` through `lifecycle`,
 * and the refresh of `audience_repo_counts` (step 9, in `runSeed`); fiche 14
 * (v16 step 5) the calibration draw (step 4); fiche 17 (v16 step 6) the
 * full recomputation of the companies (step 9, in `runSeed`, before the
 * validation).
 *
 * v16 step 9: fiche 20 brings back the work of the team on the people (step 8): suspects (E16),
 * exclusions (E20), corrections and decisions of employer (E15), the removal of an address (E21), the note.
 *
 * v16 step 10 (generator complete): the enrichments of fiches 14 and 15 by the real chain of the agent (step 6:
 * the calibration, the launch, the locks, the dossiers, `save_enrichment`, the skips, the refusals, the proof of the
 * tools), the second services of steps 7 and 8 (#96), the decisions of the review and the partial requalification
 * of the team (step 8).
 */
export type { RunTx, TimelineStep, WriterContext, WriterStep } from './step.js';

/** The parts of the writer, added fiche by fiche (see above): fiche 10, the members; fiche 22, the tokens; fiche 21, the onboarding and the configuration v1; fiche 11, the repositories; fiche 12, the passes; fiche 13, the starred lists; fiche 14, the calibration draw; fiche 16, the configuration v2 and the target profiles of the team; fiche 19, the labels and the saved filters; fiche 20 (v16 step 9), the work of the team on the people (suspects, exclusions, corrections, decisions of employer, the removal of an address, the note). */
export const writerSteps: readonly WriterStep[] = [
  membersStep,
  tokensStep,
  onboardingStep,
  reposStep,
  firstPassStep,
  calibrationStep,
  starredNewStep,
  enrichmentStep,
  dailyPassesStep,
  secondServiceDailyStep,
  configTeamStep,
  labelsAndFiltersStep,
  peopleTeamStep,
  reviewDecisionsStep,
  secondServiceTeamStep,
];

/** The last step a stage reaches: `day1` stops at 5, `calibration` at 6 (inside the step), `full` goes to 9. */
export function lastStep(stage: FixtureStage): TimelineStep {
  switch (stage) {
    case 'day1':
      return 5;
    case 'calibration':
      return 6;
    case 'full':
      return 9;
  }
}

/** Runs the steps of the timeline in order, up to the last step of the stage of the world. */
export async function runWriter(ctx: WriterContext, steps: readonly WriterStep[] = writerSteps): Promise<string[]> {
  const last = lastStep(ctx.world.meta.stage);
  const ordered = steps
    .map((step, order) => ({ step, order }))
    .filter(({ step }) => step.step <= last)
    .sort((a, b) => a.step.step - b.step.step || a.order - b.order);
  const ran: string[] = [];
  for (const { step } of ordered) {
    await step.run(ctx);
    ran.push(`${step.step}:${step.name}`);
  }
  return ran;
}
