import { REPORT_MIN_GROUP, type RepoAudienceView } from '@gitaudience/shared';
import { ApiError } from '../api/client.js';

/**
 * Audience par repo (fiche 18, maquettes V2-Repo), as pure functions: the
 * form of the screen, the rows of the cohorts and the alerts of the
 * repository.
 */

export type RepoForm =
  /** A comparison repository not found on GitHub yet (E-RPO-8): its audience only. */
  'not_found' | 'compare' | 'own';

export function repoForm(view: Pick<RepoAudienceView, 'repo'>): RepoForm {
  if (view.repo.mode === 'own') return 'own';
  return view.repo.githubId === null ? 'not_found' : 'compare';
}

/** Fewer than 30 stargazers excluding suspects: the warning and the people instead of the charts. */
export function isSmallRepo(view: Pick<RepoAudienceView, 'audience' | 'people'>): boolean {
  return view.people !== null || view.audience < REPORT_MIN_GROUP;
}

export interface CohortRow {
  /** An option key of `roles`, or null for « Autres ». */
  key: string | null;
  /** The share of the enriched people of each quarter, null when the quarter has none. */
  shares: (number | null)[];
}

/**
 * The rows of the cohorts: the 4 values of `roles` chosen by the server,
 * then « Autres »; each a share of the enriched people of its quarter (a
 * person counts in each of its values: the shares can exceed 100 %).
 */
export function cohortRows(cohorts: RepoAudienceView['cohorts']): CohortRow[] {
  const byRole = cohorts.byRole;
  if (byRole === null) return [];
  const shares = (counts: readonly number[]) =>
    cohorts.quarters.map((quarter, index) => (quarter.enriched === 0 ? null : (counts[index] ?? 0) / quarter.enriched));
  return [
    ...byRole.roles.map((role) => ({ key: role.key, shares: shares(role.counts) })),
    { key: null, shares: shares(byRole.others) },
  ];
}

/** The quarter of a cohort: its number and year, and whether it is the current one. */
export function quarterOf(start: string, now: Date): { number: number; year: number; current: boolean } {
  const date = new Date(start);
  const number = Math.floor(date.getUTCMonth() / 3) + 1;
  const year = date.getUTCFullYear();
  const current = year === now.getUTCFullYear() && number === Math.floor(now.getUTCMonth() / 3) + 1;
  return { number, year, current };
}

/** The repository named by an alert (`detail.full_name`, otherwise its key), case ignored. */
export function alertOfRepo(alert: { key: string; detail: Record<string, unknown> }, fullName: string): boolean {
  const name = typeof alert.detail.full_name === 'string' ? alert.detail.full_name : alert.key;
  return name.toLowerCase() === fullName.toLowerCase();
}

/** A month of a curve: the points are the ends of their buckets, the month is the one just before. */
export function bucketMonth(at: string): Date {
  return new Date(Date.parse(at) - 1);
}

/**
 * What a screen of a report shows (revue du lot 3): a `not_found` (the
 * repository no longer followed) wins over a report read before, even when
 * TanStack Query keeps its data after a failed read again; another failure
 * keeps the report shown, or, without one, the failure and « Réessayer ».
 */
export function reportState(query: {
  data: unknown;
  error: unknown;
  isError: boolean;
}): 'report' | 'gone' | 'failure' | 'loading' {
  if (query.isError && query.error instanceof ApiError && query.error.code === 'not_found') return 'gone';
  if (query.data !== undefined) return 'report';
  return query.isError ? 'failure' : 'loading';
}
