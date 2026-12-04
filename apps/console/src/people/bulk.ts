import type { BulkRunView, BulkTarget, PeopleFilter } from '@gitaudience/shared';
import { ApiError } from '../api/client.js';

/**
 * The actions in bulk of the list (fiche 19): whom they aim at, when they
 * may be launched, how long a pass is followed. No React here.
 */

export interface Selection {
  /** The ids ticked on the page shown. */
  selected: ReadonlySet<number>;
  /** « Sélectionner les {n} résultats »: every result of the filter and the search. */
  all: boolean;
}

export interface ListState {
  /** The answer of the query of the address has arrived (not the previous one kept while it loads). */
  ready: boolean;
  /** The people of that answer. */
  pageIds: readonly number[];
  filter: PeopleFilter;
  q: string | undefined;
  /** A pass `bulk` is followed, or an action is on its way: one at a time. */
  busy: boolean;
}

/**
 * The target of an action, or null when none may be launched: the list
 * shown is not the one of the address yet (the ids would be those of
 * another page, « tous les résultats » those of another filter), an action
 * runs, or nobody is selected. The ids are those of the page shown only.
 */
export function bulkTarget(selection: Selection, list: ListState): BulkTarget | null {
  if (!list.ready || list.busy) return null;
  if (selection.all) {
    const q = list.q?.trim() ?? '';
    return { all: true, filter: list.filter, ...(q === '' ? {} : { q }) };
  }
  const ids = list.pageIds.filter((id) => selection.selected.has(id));
  return ids.length === 0 ? null : { person_ids: ids };
}

/**
 * A read of a pass that failed for good: the api answered a refusal (the
 * pass is unknown, `not_found`, or refused). A network error, an error of
 * the server, a 408 or a 429 say nothing of the pass: its state stays unknown.
 */
function definitive(error: unknown): boolean {
  // 408 and 429 are refusals of the moment (a delay, a limit): the pass may still run.
  return error instanceof ApiError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
}

/**
 * The follow-up of a pass: every second while it runs; every 3 s after a
 * read that failed without telling anything (network, server), the pass
 * may still run; never again once it ended, or once the api refused it.
 */
export function bulkPoll(run: BulkRunView | undefined, error: unknown): number | false {
  if (error !== null && error !== undefined) return definitive(error) ? false : 3000;
  return run === undefined || run.status === 'running' ? 1000 : false;
}

/**
 * How a pass ended, or null while it runs or while its state is unknown (a
 * read failed on the network): only then is a new action blocked no more.
 */
export function bulkOutcome(run: BulkRunView | undefined, error: unknown): 'complete' | 'failed' | null {
  if (error !== null && error !== undefined) return definitive(error) ? 'failed' : null;
  if (run === undefined || run.status === 'running') return null;
  return run.status === 'complete' ? 'complete' : 'failed';
}
