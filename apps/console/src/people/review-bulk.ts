import { type BulkRelaunchTarget, PEOPLE_PAGE_SIZE, type ReviewFilter } from '@gitaudience/shared';

/**
 * « Relancer » (the cases ticked) and « Relancer tout » of the screen « À revoir » (fiche 15, T15.23): whom they
 * aim at and when they may be launched. They reuse the relaunch in bulk of the list (`people.bulk`, E14). No React.
 */

export interface ReviewSelection {
  /** The cases ticked (`enrichmentId`), on the list shown. */
  selected: ReadonlySet<number>;
  /** « Sélectionner les {n} cas »: every case of the queue of the filter shown. */
  all: boolean;
}

export interface ReviewQueueState {
  /** The answer of the queue of the filter and the page shown has arrived (not the previous one kept while it loads). */
  ready: boolean;
  /** A relaunch is on its way, or its pass `bulk` is followed: one at a time. */
  busy: boolean;
  filter: ReviewFilter;
  /** The cases shown: a person has at most one case to review (model §4.3). */
  items: ReadonlyArray<{ enrichmentId: number; personId: number }>;
}

/**
 * The requests of « Relancer », or null when none may be launched. The people of the cases ticked go by pages of at
 * most `PEOPLE_PAGE_SIZE` (the case of `?case=` can make a list of 51); « tous les résultats » is the queue of the
 * filter, read by the server without a filter of audience, as the screen counts it.
 */
export function reviewBulkTargets(selection: ReviewSelection, queue: ReviewQueueState): BulkRelaunchTarget[] | null {
  if (!queue.ready || queue.busy) return null;
  if (selection.all) return [{ review: queue.filter }];
  const ids = queue.items.filter((item) => selection.selected.has(item.enrichmentId)).map((item) => item.personId);
  if (ids.length === 0) return null;
  const targets: BulkRelaunchTarget[] = [];
  for (let start = 0; start < ids.length; start += PEOPLE_PAGE_SIZE) {
    targets.push({ person_ids: ids.slice(start, start + PEOPLE_PAGE_SIZE) });
  }
  return targets;
}

/** The target of « Relancer tout »: the whole queue of the filter shown, or null when it is empty or not ready. */
export function relaunchAllTarget(
  queue: Omit<ReviewQueueState, 'items'> & { total: number },
): BulkRelaunchTarget | null {
  if (!queue.ready || queue.busy || queue.total === 0) return null;
  return { review: queue.filter };
}

/** The box of the header is checked when every case shown is ticked, or once « tous les résultats » is chosen. */
export function reviewPageChecked(selection: ReviewSelection, items: ReadonlyArray<{ enrichmentId: number }>): boolean {
  if (items.length === 0) return false;
  return selection.all || items.every((item) => selection.selected.has(item.enrichmentId));
}

/**
 * Who may relaunch from « À revoir »: the roles that relaunch one case (`curate`), never in the demo (read only), and
 * not once the project is blocked by the limit (its routes answer `project_limit_exceeded`). The rule of the relaunch
 * of one person (`freeLimitBlocksRelaunch`, fiche of a person) blocks only a person not processed yet: every person of
 * the queue is processed (E7), so it never blocks here.
 */
export function reviewBulkAllowed(rights: { canRelaunch: boolean; isDemo: boolean; blocked: boolean }): boolean {
  return rights.canRelaunch && !rights.isDemo && !rights.blocked;
}
