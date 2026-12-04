import { describe, expect, it } from 'vitest';
import { relaunchAllTarget, reviewBulkAllowed, reviewBulkTargets, reviewPageChecked } from './review-bulk.js';

const page = (count: number, first = 1) =>
  Array.from({ length: count }, (_, n) => ({ enrichmentId: 100 + first + n, personId: first + n }));

describe('T15.23 relaunch from « À revoir » (fiche 15): the selection and its target', () => {
  it('T15.23 the cases ticked on the list shown give their people; « tous les résultats » the queue of the filter', () => {
    const queue = { ready: true, busy: false, filter: 'agent' as const, items: page(3) };
    // A case ticked on an older page (id 999) is not sent.
    expect(reviewBulkTargets({ selected: new Set([101, 103, 999]), all: false }, queue)).toEqual([
      { person_ids: [1, 3] },
    ]);
    expect(reviewBulkTargets({ selected: new Set([999]), all: false }, queue)).toBeNull();
    expect(reviewBulkTargets({ selected: new Set(), all: false }, queue)).toBeNull();
    expect(reviewBulkTargets({ selected: new Set(), all: true }, queue)).toEqual([{ review: 'agent' }]);
  });

  it('T15.23 a page of 51 cases (the case of ?case= on top of 50) is sent in requests of at most 50 people', () => {
    const items = page(51);
    const targets = reviewBulkTargets(
      { selected: new Set(items.map((item) => item.enrichmentId)), all: false },
      { ready: true, busy: false, filter: 'all', items },
    );
    expect(targets?.map((target) => ('person_ids' in target ? target.person_ids.length : 0))).toEqual([50, 1]);
  });

  it('T15.23 nothing is launched while the queue shown is the previous one, or while a relaunch runs', () => {
    const items = page(2);
    for (const state of [
      { ready: false, busy: false },
      { ready: true, busy: true },
    ]) {
      const queue = { ...state, filter: 'all' as const, items };
      expect(reviewBulkTargets({ selected: new Set([101]), all: false }, queue)).toBeNull();
      expect(reviewBulkTargets({ selected: new Set(), all: true }, queue)).toBeNull();
      expect(relaunchAllTarget({ ...queue, total: 2 })).toBeNull();
    }
  });

  it('T15.23 « Relancer tout » aims at the whole queue of the filter shown, never an empty one', () => {
    expect(relaunchAllTarget({ ready: true, busy: false, filter: 'sampled', total: 120 })).toEqual({
      review: 'sampled',
    });
    expect(relaunchAllTarget({ ready: true, busy: false, filter: 'all', total: 0 })).toBeNull();
  });

  it('T15.23 the box of the header: checked when every case shown is ticked, or « tous les résultats »', () => {
    const items = page(2);
    expect(reviewPageChecked({ selected: new Set([101, 102]), all: false }, items)).toBe(true);
    expect(reviewPageChecked({ selected: new Set([101]), all: false }, items)).toBe(false);
    expect(reviewPageChecked({ selected: new Set(), all: true }, items)).toBe(true);
    expect(reviewPageChecked({ selected: new Set(), all: true }, [])).toBe(false);
  });

  it('T15.23 rights: an owner who may relaunch (curate) only; never in the demo, nor once the project is blocked by the limit', () => {
    expect(reviewBulkAllowed({ canRelaunch: true, isDemo: false, blocked: false })).toBe(true);
    expect(reviewBulkAllowed({ canRelaunch: false, isDemo: false, blocked: false })).toBe(false);
    expect(reviewBulkAllowed({ canRelaunch: true, isDemo: true, blocked: false })).toBe(false);
    expect(reviewBulkAllowed({ canRelaunch: true, isDemo: false, blocked: true })).toBe(false);
  });
});
