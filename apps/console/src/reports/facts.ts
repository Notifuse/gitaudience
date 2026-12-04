import {
  FACT_NOT_DISTRIBUTABLE,
  type FactDistribution,
  type PeopleFilter,
  REPORT_MIN_GROUP,
} from '@gitaudience/shared';
import { ApiError } from '../api/client.js';

/**
 * The card « Répartition : <fait> » of the dashboard and of Audience par
 * repo (fiche 18, #106), as pure functions: the rows of the bars from a
 * `FactDistribution` and the labels of the published configuration, the
 * segments of the subtitle, and the form of the card.
 */

/** The marker the api puts in place of a removed address (E21, fiche 18; text in the Lingui catalogs). */
export const EMAIL_REMOVED_MARK = '[email removed]';

export interface FactLabels {
  /** The label of an option of the published configuration (or of an earlier one), by its key. */
  option: (key: string) => string | undefined;
  yes: string;
  no: string;
  removed: string;
  unknown: string;
  /** The text of a label that holds the marker of a removed address, in the language of the interface. */
  shown: (text: string) => string;
}

export interface FactBarRow {
  /** Distinct among the rows (the `key` of a value bar, `removed`, `unknown`). */
  id: string;
  label: string;
  count: number;
  /** « Retiré » and « Non déterminé »: grey (`docs/identite-graphique.md`). */
  grey: boolean;
  /**
   * The criterion of the list filtered on this bar (fiche 19): a value, or
   * `unknown`; none for « Retiré » and for a `list` bar whose value was
   * masked (its key is no value of a filter, E-RPO-7).
   */
  filter: { values: [string] } | { unknown: true } | null;
}

/** The rows of the bars, in the order of the api (the order of display, « Non déterminé » last). */
export function factBarRows(view: FactDistribution, labels: FactLabels): FactBarRow[] {
  return view.bars.map((bar): FactBarRow => {
    if (bar.kind === 'removed')
      return { id: 'removed', label: labels.removed, count: bar.count, grey: true, filter: null };
    if (bar.kind === 'unknown') {
      return { id: 'unknown', label: labels.unknown, count: bar.count, grey: true, filter: { unknown: true } };
    }
    if (view.type === 'bool') {
      const label = bar.key === 'true' ? labels.yes : bar.key === 'false' ? labels.no : bar.key;
      return { id: `value:${bar.key}`, label, count: bar.count, grey: false, filter: { values: [bar.key] } };
    }
    if (view.type === 'list') {
      const raw = bar.label ?? bar.key;
      const masked = raw.includes(EMAIL_REMOVED_MARK) || bar.key.includes(EMAIL_REMOVED_MARK);
      return {
        id: `value:${bar.key}`,
        label: labels.shown(raw),
        count: bar.count,
        grey: false,
        filter: masked ? null : { values: [bar.key] },
      };
    }
    return {
      id: `value:${bar.key}`,
      label: labels.option(bar.key) ?? bar.key,
      count: bar.count,
      grey: false,
      filter: { values: [bar.key] },
    };
  });
}

/** The value bars shown (a `list` shows its most cited values: the « {count} » of the subtitle). */
export function valueBarCount(view: FactDistribution): number {
  return view.bars.filter((bar) => bar.kind === 'value').length;
}

/**
 * What the subtitle says after the base (rule: fiche 18; text: Lingui catalogs): the people not searched
 * when there are some, « une personne peut avoir plusieurs valeurs » for a
 * `multi` and a `list`, and « les {count} valeurs les plus citées sur
 * {distinct} » when a `list` has more values than it shows.
 */
export function factSubtitle(view: FactDistribution): {
  notSearched: number | null;
  several: boolean;
  top: { count: number; distinct: number } | null;
} {
  const shown = valueBarCount(view);
  return {
    notSearched: view.not_searched > 0 ? view.not_searched : null,
    several: view.type === 'multi' || view.type === 'list',
    top:
      view.type === 'list' && view.distinct_values !== undefined && view.distinct_values > shown
        ? { count: shown, distinct: view.distinct_values }
        : null,
  };
}

/**
 * The form of the card: `never` (a fact searched for nobody yet: base 0,
 * people not searched, « Ce fait n'a encore été cherché pour personne »),
 * `empty` (a filtered dashboard with 0 enriched people matching), `list`
 * (fewer than 30 people in the base, T18.3), `bars`.
 */
export function factCardForm(view: FactDistribution, filtered = false): 'never' | 'empty' | 'list' | 'bars' {
  if (view.base === 0 && view.not_searched > 0) return 'never';
  if (filtered && view.base === 0 && view.not_searched === 0) return 'empty';
  return view.base < REPORT_MIN_GROUP ? 'list' : 'bars';
}

/** The filter of the list (fiche 19) on a bar, limited to a repository when the card is the one of a repository. */
export function barListFilter(
  factKey: string,
  criterion: NonNullable<FactBarRow['filter']>,
  repo: number | undefined,
): PeopleFilter {
  return {
    facts: { [factKey]: criterion },
    ...(repo === undefined ? {} : { repos: { mode: 'any' as const, ids: [repo] } }),
  };
}

/**
 * A refusal of `GET /api/reports/fact` that means the fact left the
 * published configuration, or became `text`, between two reads (Q-DSH-7,
 * E-RPO-16): the card disappears without a message and the screen is read
 * again.
 */
export function isFactGone(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'validation' && error.check === FACT_NOT_DISTRIBUTABLE;
}
