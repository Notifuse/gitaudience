import { describe, expect, it } from 'vitest';
import {
  type OpeningInput,
  openableSteps,
  openingStep,
  previousOpenableStep,
  reachableSteps,
  reconcileStepOnPublish,
} from './opening.js';

const ready: OpeningInput = {
  reached: 6,
  published: false,
  hasDraft: true,
  draftPublishable: true,
};

describe('v17 8-step project onboarding resumption (fiche 21, #123)', () => {
  it('T21.2 opens on the written step from 2 to 8', () => {
    for (const reached of [2, 3, 4, 5, 6]) expect(openingStep({ ...ready, reached })).toBe(reached);
    expect(openingStep({ ...ready, reached: 7, published: true, hasDraft: false })).toBe(7);
    expect(openingStep({ ...ready, reached: 8, published: true, hasDraft: false })).toBe(8);
  });

  it('T21.20 before publication, steps 3..6 without a draft return to step 2 (mandatory AI config), and step 6 with an unpublishable draft returns to step 5', () => {
    for (const reached of [3, 4, 5, 6]) {
      expect(openingStep({ ...ready, reached, hasDraft: false, draftPublishable: false })).toBe(2);
    }
    expect(openingStep({ ...ready, reached: 6, draftPublishable: false })).toBe(5);
    expect(openingStep({ ...ready, reached: 5, draftPublishable: false })).toBe(5);
    expect(openingStep({ ...ready, reached: 2, hasDraft: true })).toBe(2);
  });

  it('T21.2 steps 7 and 8 stay on their post-publication step once v1 is published', () => {
    expect(openingStep({ ...ready, reached: 7, published: true, hasDraft: false })).toBe(7);
    expect(openingStep({ ...ready, reached: 8, published: true, hasDraft: false })).toBe(8);
    expect(openingStep({ ...ready, reached: 9, published: true, hasDraft: false })).toBe(8);
  });

  it('T21.2 column opens steps 2..reached before publication, and 6..reached after publication (2..5 stay closed)', () => {
    expect(reachableSteps(5, 3)).toEqual([2, 3, 4, 5]);
    expect(reachableSteps(5, 5)).toEqual([2, 3, 4, 5]);
    expect(reachableSteps(7, 7)).toEqual([6, 7]);
    expect(reachableSteps(7, 6)).toEqual([6, 7]);
    expect(reachableSteps(8, 8)).toEqual([6, 7, 8]);
    expect(reachableSteps(8, 7)).toEqual([6, 7, 8]);
    expect(reachableSteps(8, 6)).toEqual([6, 7, 8]);
  });

  it('T21.20 column enforces draft prerequisite before publication and keeps step 6 reopenable after publication', () => {
    expect(openableSteps(6, 2, { published: false, hasDraft: false })).toEqual([2]);
    expect(openableSteps(6, 4, { published: false, hasDraft: true })).toEqual([2, 3, 4, 5, 6]);
    expect(openableSteps(7, 7, { published: true, hasDraft: false })).toEqual([6, 7]);
    expect(openableSteps(7, 6, { published: true, hasDraft: false })).toEqual([6, 7]);
    expect(openableSteps(8, 7, { published: true, hasDraft: false })).toEqual([6, 7, 8]);
    expect(openableSteps(8, 8, { published: true, hasDraft: false })).toEqual([6, 7, 8]);
  });

  it('T21.2 previousOpenableStep returns step - 1 only when openable (none at step 2 or at step 6 after publication; 6 from step 7; 7 from step 8)', () => {
    const prePublish = openableSteps(6, 6, { published: false, hasDraft: true });
    expect(previousOpenableStep(2, prePublish)).toBeNull();
    expect(previousOpenableStep(3, prePublish)).toBe(2);
    expect(previousOpenableStep(4, prePublish)).toBe(3);
    expect(previousOpenableStep(5, prePublish)).toBe(4);
    expect(previousOpenableStep(6, prePublish)).toBe(5);

    const atStep7 = openableSteps(7, 7, { published: true, hasDraft: false });
    expect(previousOpenableStep(6, atStep7)).toBeNull();
    expect(previousOpenableStep(7, atStep7)).toBe(6);

    const atStep8 = openableSteps(8, 8, { published: true, hasDraft: false });
    expect(previousOpenableStep(6, atStep8)).toBeNull();
    expect(previousOpenableStep(7, atStep8)).toBe(6);
    expect(previousOpenableStep(8, atStep8)).toBe(7);
  });

  it('T21.20 reconcileStepOnPublish, openingStep and openableSteps enforce post-publication steps even if project.onboardingStep lags behind config.published', () => {
    expect(reconcileStepOnPublish(null, 7)).toBeNull();
    for (const closed of [2, 3, 4, 5]) {
      for (const staleReached of [2, 3, 4, 5, 6]) {
        expect(reconcileStepOnPublish(closed, staleReached), `step ${closed} at stale reached ${staleReached}`).toBe(7);
        expect(
          openingStep({ reached: staleReached, published: true, hasDraft: false, draftPublishable: false }),
          `openingStep at stale reached ${staleReached}`,
        ).toBe(7);
      }
      expect(reconcileStepOnPublish(closed, 7), `step ${closed} at reached 7`).toBe(7);
      expect(reconcileStepOnPublish(closed, 8), `step ${closed} at reached 8`).toBe(8);
    }
    expect(openableSteps(5, 7, { published: true, hasDraft: false })).toEqual([6, 7]);
    expect(openableSteps(5, 6, { published: true, hasDraft: false })).toEqual([6, 7]);
    expect(reconcileStepOnPublish(6, 5)).toBe(6);
    expect(reconcileStepOnPublish(6, 7)).toBe(6);
    expect(reconcileStepOnPublish(6, 8)).toBe(6);
    expect(reconcileStepOnPublish(7, 8)).toBe(7);
    expect(reconcileStepOnPublish(8, 8)).toBe(8);
  });
});
