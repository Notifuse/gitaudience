import { describe, expect, it } from 'vitest';
import { selectionSides } from './reports.service.js';

/**
 * The sides of a selected intersection of the overlap (fiche 18), added up
 * from the masks of the UpSet instead of a second read of the members
 * (review of the times of the reports): the people of the pivot in every
 * repository of the selection, and the rest of the pivot.
 */
describe('selectionSides', () => {
  // Bits: the pivot 1, repository B 2, repository C 4.
  const masks = new Map([
    [1, { count: 10, enriched: 4 }],
    [1 | 2, { count: 6, enriched: 3 }],
    [1 | 4, { count: 5, enriched: 1 }],
    [1 | 2 | 4, { count: 2, enriched: 2 }],
    [2, { count: 7, enriched: 7 }],
    [2 | 4, { count: 3, enriched: 0 }],
  ]);

  it('the pivot and B: the people of the pivot who starred B, against the rest of the pivot; outside the pivot nobody', () => {
    expect(selectionSides(masks, 1, 1 | 2)).toEqual({
      selected: { total: 8, enriched: 5 },
      rest: { total: 15, enriched: 5 },
    });
  });

  it('every repository (« all »): only the people in the pivot, B and C', () => {
    expect(selectionSides(masks, 1, 1 | 2 | 4)).toEqual({
      selected: { total: 2, enriched: 2 },
      rest: { total: 21, enriched: 8 },
    });
  });

  it('no mask: both sides empty', () => {
    expect(selectionSides(new Map(), 1, 1 | 2)).toEqual({
      selected: { total: 0, enriched: 0 },
      rest: { total: 0, enriched: 0 },
    });
  });
});
