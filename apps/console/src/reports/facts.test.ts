import type { FactDistribution } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.js';
import { barListFilter, factBarRows, factCardForm, factSubtitle, isFactGone } from './facts.js';

const labels = {
  option: (key: string) => ({ founder: 'Founder', cto: 'CTO' })[key],
  yes: 'Yes',
  no: 'No',
  removed: 'Removed',
  unknown: 'Not determined',
  shown: (text: string) => text.replaceAll('[email removed]', '[adresse retirée]'),
};

const view = (over: Partial<FactDistribution>): FactDistribution => ({
  fact: 'roles',
  type: 'multi',
  scope: 'person',
  base: 40,
  not_searched: 0,
  bars: [{ kind: 'unknown', count: 0 }],
  computed_at: '2026-11-22T09:40:00.000Z',
  ...over,
});

describe('the card « Répartition : <fait> » (fiche 18)', () => {
  it('labels the options from the configuration, then « Retiré » and « Non déterminé », grey and last', () => {
    const rows = factBarRows(
      view({
        bars: [
          { kind: 'value', key: 'founder', count: 3 },
          { kind: 'value', key: 'gone', count: 1 },
          { kind: 'removed', count: 2 },
          { kind: 'unknown', count: 4 },
        ],
      }),
      labels,
    );
    expect(rows.map((row) => [row.label, row.count, row.grey])).toEqual([
      ['Founder', 3, false],
      ['gone', 1, false],
      ['Removed', 2, true],
      ['Not determined', 4, true],
    ]);
    expect(rows.map((row) => row.filter)).toEqual([
      { values: ['founder'] },
      { values: ['gone'] },
      null,
      { unknown: true },
    ]);
  });

  it('writes « Oui » and « Non » for a bool, even at 0', () => {
    const rows = factBarRows(
      view({
        type: 'bool',
        bars: [
          { kind: 'value', key: 'true', count: 0 },
          { kind: 'value', key: 'false', count: 0 },
          { kind: 'unknown', count: 0 },
        ],
      }),
      labels,
    );
    expect(rows.map((row) => row.label)).toEqual(['Yes', 'No', 'Not determined']);
  });

  it('shows a masked list value as « [adresse retirée] », two masked bars stay two, and neither is a link (E-RPO-7)', () => {
    const rows = factBarRows(
      view({
        type: 'list',
        distinct_values: 3,
        bars: [
          { kind: 'value', key: 'beta', label: 'Beta', count: 3 },
          { kind: 'value', key: '[email removed]', label: '[email removed]', count: 2 },
          { kind: 'value', key: '[email removed] (2)', label: '[email removed]', count: 1 },
          { kind: 'unknown', count: 1 },
        ],
      }),
      labels,
    );
    expect(rows.map((row) => [row.id, row.label])).toEqual([
      ['value:beta', 'Beta'],
      ['value:[email removed]', '[adresse retirée]'],
      ['value:[email removed] (2)', '[adresse retirée]'],
      ['unknown', 'Not determined'],
    ]);
    expect(rows.map((row) => row.filter)).toEqual([{ values: ['beta'] }, null, null, { unknown: true }]);
  });

  it('says « · {n} non cherchés » only when some, « plusieurs valeurs » for multi and list, the top of a list', () => {
    expect(factSubtitle(view({ type: 'choice' }))).toEqual({ notSearched: null, several: false, top: null });
    expect(factSubtitle(view({ not_searched: 5 }))).toEqual({ notSearched: 5, several: true, top: null });
    const list = view({
      type: 'list',
      distinct_values: 38,
      bars: [
        { kind: 'value', key: 'a', label: 'A', count: 2 },
        { kind: 'value', key: 'b', label: 'B', count: 1 },
        { kind: 'unknown', count: 1 },
      ],
    });
    expect(factSubtitle(list).top).toEqual({ count: 2, distinct: 38 });
    expect(factSubtitle({ ...list, distinct_values: 2 }).top).toBeNull();
  });

  it('T18.22 is « jamais cherché » with a base of 0 and people not searched, « empty » when filtered with base 0 and not_searched 0, a list under 30, bars from 30', () => {
    expect(factCardForm(view({ base: 0, not_searched: 12 }))).toBe('never');
    expect(factCardForm(view({ base: 0, not_searched: 12 }), true)).toBe('never');
    expect(factCardForm(view({ base: 0, not_searched: 0 }))).toBe('list');
    expect(factCardForm(view({ base: 0, not_searched: 0 }), false)).toBe('list');
    expect(factCardForm(view({ base: 0, not_searched: 0 }), true)).toBe('empty');
    expect(factCardForm(view({ base: 29 }), true)).toBe('list');
    expect(factCardForm(view({ base: 30 }), true)).toBe('bars');
  });

  it('opens the list filtered on the bar, limited to the repository of the card', () => {
    expect(barListFilter('roles', { values: ['cto'] }, undefined)).toEqual({ facts: { roles: { values: ['cto'] } } });
    expect(barListFilter('roles', { unknown: true }, 7)).toEqual({
      facts: { roles: { unknown: true } },
      repos: { mode: 'any', ids: [7] },
    });
  });

  it('knows a fact removed between two reads (`validation`, `fact_not_distributable`)', () => {
    expect(isFactGone(new ApiError(400, 'validation', 'fact_not_distributable'))).toBe(true);
    expect(isFactGone(new ApiError(400, 'validation', 'other'))).toBe(false);
    expect(isFactGone(new ApiError(404, 'not_found'))).toBe(false);
    expect(isFactGone(new Error('network'))).toBe(false);
  });
});
