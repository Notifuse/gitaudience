import {
  ONBOARDING_DONE,
  ONBOARDING_PUBLISHED_STEP,
  PROJECT_ONBOARDING_PUBLISH_FROM_STEP,
  PROJECT_ONBOARDING_START,
} from '@gitaudience/shared';

/** First step inside `/p/:slug/onboarding` (step 1 is `/projects/new`). */
export const FIRST_PROJECT_STEP = PROJECT_ONBOARDING_START;

/** Step 6 (« Agent MCP »): stays reopenable after publication (steps 2..5 stay closed). */
export const POST_PUBLISH_FIRST_STEP = PROJECT_ONBOARDING_PUBLISH_FROM_STEP;

/** Last step of the 8-step project onboarding (step 8: Highlighted reports; 9 = done). */
export const LAST_STEP = ONBOARDING_DONE - 1;

export interface OpeningInput {
  /** `projects.onboarding_step` (2..8, 9 once finished). */
  reached: number;
  /** A version of the configuration is published. */
  published: boolean;
  /** Whether the project has a configuration draft (written by step 2 AI import). */
  hasDraft: boolean;
  /** Whether the draft would publish (summary present, profiles valid, schemas pass). */
  draftPublishable: boolean;
}

/**
 * The step `/p/:slug/onboarding` opens on (v17, fiche 21, #123):
 * - Once published (7 or 8), stays on that post-publication step (never returns to 2..6);
 * - Before publication (2..6):
 *   - steps 3, 4, 5, 6 without a draft return to step 2 (mandatory AI config);
 *   - step 6 with a draft that cannot publish returns to step 5 (Evaluation).
 */
export function openingStep(input: OpeningInput): number {
  const step = Math.max(FIRST_PROJECT_STEP, Math.min(input.reached, LAST_STEP));
  if (input.published) return Math.max(step, ONBOARDING_PUBLISHED_STEP);
  if (step >= ONBOARDING_PUBLISHED_STEP) return step;
  if (step >= 3 && !input.hasDraft) return FIRST_PROJECT_STEP;
  if (step === 6 && !input.draftPublishable) return 5;
  return step;
}

/**
 * Steps shown as reachable in the left step column of `/p/:slug/onboarding`
 * (steps 2..8; step 1 is already completed as the project exists):
 * - Before publication: 2..top;
 * - From step 7 onwards (v1 published): step 6 (« Agent MCP ») plus post-publication steps reached (6..top);
 *   steps 2..5 remain closed.
 */
export function reachableSteps(reached: number, shown: number): number[] {
  const top = Math.max(FIRST_PROJECT_STEP, Math.min(reached, LAST_STEP), shown);
  if (top >= ONBOARDING_PUBLISHED_STEP) {
    return Array.from({ length: top - POST_PUBLISH_FIRST_STEP + 1 }, (_, index) => POST_PUBLISH_FIRST_STEP + index);
  }
  return Array.from({ length: top - FIRST_PROJECT_STEP + 1 }, (_, index) => FIRST_PROJECT_STEP + index);
}

export interface StepPrerequisites {
  published: boolean;
  hasDraft: boolean;
}

/**
 * Steps clickable in the left column of `/p/:slug/onboarding` (fiche 21):
 * - Step 2 is always open before publication;
 * - Steps 3..6 require a draft before publication;
 * - Once published, steps 6, 7 (and 8 when reached) stay navigable between themselves while steps 2..5 stay closed.
 */
export function openableSteps(reached: number, shown: number, prerequisites: StepPrerequisites): number[] {
  const { published, hasDraft } = prerequisites;
  if (published) {
    return reachableSteps(Math.max(reached, ONBOARDING_PUBLISHED_STEP), shown);
  }
  return reachableSteps(reached, shown).filter((step) => {
    if (step === shown || step === FIRST_PROJECT_STEP || step >= ONBOARDING_PUBLISHED_STEP) return true;
    return hasDraft;
  });
}

/**
 * Immediate previous step (`activeStep - 1`) when it is openable according to
 * `openableSteps` (fiche 21), or `null` when it is closed (e.g. step 2 after
 * repo creation, or step 6 after publication where step 5 is closed).
 */
export function previousOpenableStep(activeStep: number, openable: readonly number[]): number | null {
  const prev = activeStep - 1;
  return openable.includes(prev) ? prev : null;
}

/**
 * Reconciles the displayed step when a project transitions to published (e.g.
 * published in another tab while this tab was on step 2..5): closed steps 2..5
 * advance to the reached post-publication step (7 or 8), while steps 6..8 stay
 * untouched so deliberate reopening of step 6 or navigation between 6/7/8 holds.
 */
export function reconcileStepOnPublish(currentStep: number | null, reached: number): number | null {
  if (currentStep === null || currentStep >= POST_PUBLISH_FIRST_STEP) return currentStep;
  return openingStep({ reached, published: true, hasDraft: false, draftPublishable: false });
}
