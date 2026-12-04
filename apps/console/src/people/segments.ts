import type { SavedFilterProblem } from '@gitaudience/shared';

/**
 * Why a saved segment is « Invalide » (fiche 19, E-SGS-1, Q-SGS-4): its
 * problems of `GET /api/saved-filters` named with the labels of `GET
 * /api/config` (`removedFacts`, `removedOptions`, the archived profiles).
 */
export type SegmentReason =
  | { kind: 'unreadable' }
  | { kind: 'removed_email' }
  | { kind: 'removed'; items: RemovedItem[] };

/** An element the filter cites and that no longer exists, in the order of `problems`. */
export type RemovedItem =
  | { kind: 'fact'; label: string }
  | { kind: 'option'; factLabel: string; label: string }
  | { kind: 'profile'; name: string }
  | { kind: 'repo' };

export interface SegmentLabels {
  facts: ReadonlyArray<{ key: string; label: string }>;
  removedFacts: ReadonlyArray<{ key: string; label: string }>;
  removedOptions: ReadonlyArray<{ factKey: string; key: string; label: string }>;
  profiles: ReadonlyArray<{ id: number; name: string }>;
}

/** The reason of a segment, or null when it has no problem. `unreadable` and `removed_email` win over the others. */
export function segmentReason(problems: readonly SavedFilterProblem[], labels: SegmentLabels): SegmentReason | null {
  if (problems.length === 0) return null;
  if (problems.some((problem) => problem.kind === 'unreadable')) return { kind: 'unreadable' };
  if (problems.some((problem) => problem.kind === 'removed_email')) return { kind: 'removed_email' };
  const factLabel = (key: string) =>
    labels.facts.find((fact) => fact.key === key)?.label ??
    labels.removedFacts.find((fact) => fact.key === key)?.label ??
    key;
  const items: RemovedItem[] = [];
  let repo = false;
  for (const problem of problems) {
    switch (problem.kind) {
      case 'fact':
        items.push({ kind: 'fact', label: factLabel(problem.key) });
        break;
      case 'option': {
        const dot = problem.key.indexOf('.');
        const factKey = dot < 0 ? problem.key : problem.key.slice(0, dot);
        const optionKey = dot < 0 ? '' : problem.key.slice(dot + 1);
        const label =
          labels.removedOptions.find((option) => option.factKey === factKey && option.key === optionKey)?.label ??
          optionKey;
        items.push({ kind: 'option', factLabel: factLabel(factKey), label });
        break;
      }
      case 'profile':
        items.push({
          kind: 'profile',
          name: labels.profiles.find((profile) => String(profile.id) === problem.key)?.name ?? problem.key,
        });
        break;
      case 'repo':
        // « un repo qui n'est plus suivi », once whatever their number.
        if (!repo) items.push({ kind: 'repo' });
        repo = true;
        break;
      default:
        break;
    }
  }
  return { kind: 'removed', items };
}
