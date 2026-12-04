import { REPORT_MIN_GROUP, type RepoAudienceView } from '@gitaudience/shared';

/**
 * « Ce qui distingue » (fiche 18, E-RPO-3 to E-RPO-5, second avis 63): the
 * server gives the raw counts (`withBase`, `withoutBase`, and `with`,
 * `without` per value of the fact `roles`); the console computes the raw
 * index of each row (`with / withBase` over `without / withoutBase`), sorts
 * every row by raw index, the highest first, the undefined indices (a share
 * « sans » of 0) last, ties in the order of the published options, and
 * masks the index of a row that counts fewer than 30 people in one of the
 * two groups (the row keeps its place).
 */

export interface DistinguishLine {
  key: string;
  with: number;
  without: number;
  /** The share of each group carrying the value (0 when the group is empty). */
  withShare: number;
  withoutShare: number;
  /** The raw index; null when it is undefined (no one of the group « sans » carries the value). */
  raw: number | null;
  /** « — » and its tooltip: fewer than 30 people of the row in one of the two groups, or an undefined index. */
  masked: boolean;
}

type Distinguish = NonNullable<RepoAudienceView['distinguish']>;

export function distinguishLines(view: Distinguish, optionOrder: readonly string[]): DistinguishLine[] {
  const rank = (key: string) => {
    const index = optionOrder.indexOf(key);
    return index < 0 ? optionOrder.length : index;
  };
  return view.rows
    .map((row): DistinguishLine => {
      const withShare = view.withBase === 0 ? 0 : row.with / view.withBase;
      const withoutShare = view.withoutBase === 0 ? 0 : row.without / view.withoutBase;
      const raw = withoutShare === 0 ? null : withShare / withoutShare;
      return {
        key: row.key,
        with: row.with,
        without: row.without,
        withShare,
        withoutShare,
        raw,
        masked: raw === null || row.with < REPORT_MIN_GROUP || row.without < REPORT_MIN_GROUP,
      };
    })
    .sort((a, b) => {
      if ((a.raw === null) !== (b.raw === null)) return a.raw === null ? 1 : -1;
      if (a.raw !== null && b.raw !== null && a.raw !== b.raw) return b.raw - a.raw;
      return rank(a.key) - rank(b.key);
    });
}

/** The index as the maquette writes it: one decimal and « × » (« 1,9 × »). */
export function indexText(raw: number, locale: string): string {
  return `${(Math.round(raw * 10) / 10).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} ×`;
}

/** An index shown at 1.2 or more is highlighted (maquette: `.tag.blue`). */
export const STRONG_INDEX = 1.2;
