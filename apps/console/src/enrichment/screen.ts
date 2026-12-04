import type { ApiTokenView, EnrichmentScreenView, ListFact } from '@gitaudience/shared';

/**
 * The screen Enrichissement (fiche 14, « Écran Enrichissement », maquettes
 * `V2-Enrichment*`) as pure functions: everything is deduced from
 * `GET /api/enrichment` (and, for « agent connecté », `GET /api/tokens`).
 */

export type EnrichmentRow = EnrichmentScreenView['calibration']['people'][number];
type Progress = EnrichmentScreenView['progress'];
type Pass = NonNullable<EnrichmentScreenView['lastRequalification']>;

/** How often the screen reads itself again while the agent or a pass of requalification works. */
export const ENRICHMENT_POLL_MS = 10_000;

/**
 * The calibration card: before the draw (phase `calibration`, no seed),
 * drawn (phase `calibration`), then in phase `open` with the people drawn,
 * or launched without any draw (« …, sans calibrage », no table).
 */
export type CalibrationStage =
  | { kind: 'notDrawn' }
  | { kind: 'drawn'; count: number; done: number }
  | { kind: 'openDrawn'; count: number; done: number }
  | { kind: 'openWithout' };

export function calibrationStage(view: Pick<EnrichmentScreenView, 'phase' | 'calibration'>): CalibrationStage {
  const { drawn, count, people } = view.calibration;
  if (!drawn) return view.phase === 'open' ? { kind: 'openWithout' } : { kind: 'notDrawn' };
  const done = calibrationCounts(people).done;
  return { kind: view.phase === 'open' ? 'openDrawn' : 'drawn', count, done };
}

/** « {k} / {n} traitées · {enriched} enrichies, … »: `done` counts the people no longer `pending`. */
export function calibrationCounts(people: readonly Pick<EnrichmentRow, 'enrichState'>[]) {
  const count = (state: EnrichmentRow['enrichState']) => people.filter((person) => person.enrichState === state).length;
  return {
    done: people.length - count('pending'),
    enriched: count('done'),
    toReview: count('to_review'),
    skipped: count('skipped'),
    error: count('error'),
  };
}

/** The sub-text of « En attente »: it follows the phase (open, calibration drawn, before the draw). */
export function pendingDetail(
  view: Pick<EnrichmentScreenView, 'phase' | 'calibration'>,
): { kind: 'open' } | { kind: 'drawn'; count: number } | { kind: 'notDrawn' } {
  if (view.phase === 'open') return { kind: 'open' };
  return view.calibration.drawn ? { kind: 'drawn', count: view.calibration.count } : { kind: 'notDrawn' };
}

/** The widths of the bar of the progress, in % of the audience (0 everywhere on an empty audience). */
export function progressShares(progress: Progress): Omit<Progress, 'audience'> {
  const share = (value: number) => (progress.audience === 0 ? 0 : (value / progress.audience) * 100);
  return {
    enriched: share(progress.enriched),
    pending: share(progress.pending),
    toReview: share(progress.toReview),
    skipped: share(progress.skipped),
    error: share(progress.error),
  };
}

export type RequalifyCause = 'configOutdated' | 'profileMissing' | 'profileOutdated';
const causes: RequalifyCause[] = ['configOutdated', 'profileMissing', 'profileOutdated'];

/**
 * The block « Requalification » (phase `open`, Q-ENR-4): the last pass
 * when it says something (running: shown alone; stopped « à relancer » or
 * failed: above the total; without any target: « Aucune personne
 * n'était à requalifier… »), then the total and its causes not null when
 * there is somebody to requalify, « Aucune personne à requalifier »
 * otherwise.
 */
export function requalification(view: Pick<EnrichmentScreenView, 'requalify' | 'lastRequalification'>): {
  pass:
    | { kind: 'running'; run: Pass }
    | { kind: 'stopped'; run: Pass }
    | { kind: 'failed'; run: Pass }
    | { kind: 'empty' }
    | null;
  proposed: boolean;
  causes: RequalifyCause[];
} {
  const last = view.lastRequalification;
  if (last?.status === 'running') return { pass: { kind: 'running', run: last }, proposed: false, causes: [] };
  const pass =
    last === null
      ? null
      : last.status === 'incomplete' && last.stopped === 'outdated'
        ? { kind: 'stopped' as const, run: last }
        : last.status === 'failed'
          ? { kind: 'failed' as const, run: last }
          : last.status === 'complete' && last.expected === 0
            ? { kind: 'empty' as const }
            : null;
  const proposed = view.requalify.total > 0;
  return { pass, proposed, causes: proposed ? causes.filter((cause) => view.requalify[cause] > 0) : [] };
}

/** The cell « Rôles » of a row: nothing without an enrichment, « Inconnu », « Non cherché », or the option keys. */
export function roleValues(
  fact: ListFact | null,
): { kind: 'none' } | { kind: 'unknown' } | { kind: 'not_searched' } | { kind: 'values'; keys: string[] } {
  if (fact === null) return { kind: 'none' };
  if (fact.state !== 'known') return { kind: fact.state };
  const value = fact.value;
  return { kind: 'values', keys: Array.isArray(value) ? value : typeof value === 'string' ? [value] : [] };
}

/** « Agent connecté » (fiche 21, as « Mise en route »): an `agent` token used on /mcp. */
export function agentConnected(tokens: readonly ApiTokenView[]): boolean {
  return tokens.some((token) => token.scope === 'agent' && token.lastUsedAt !== null);
}

/** Read again while somebody waits for the agent (calibration drawn, or phase `open`) or a pass runs. */
export function pollInterval(
  view: Pick<EnrichmentScreenView, 'phase' | 'calibration' | 'progress' | 'lastRequalification'>,
): number | false {
  if (view.lastRequalification?.status === 'running') return ENRICHMENT_POLL_MS;
  const served = view.phase === 'open' || view.calibration.drawn;
  return served && view.progress.pending > 0 ? ENRICHMENT_POLL_MS : false;
}

type RowScore = NonNullable<EnrichmentScreenView['recent'][number]['profile']>;

/**
 * The score of a row under the column « Note : {profil} » (revue du lot 4,
 * point 7): the column comes from `GET /api/config`, the score from
 * `GET /api/enrichment`, two reads; a score is shown only under the
 * profile it was given for, never under another one.
 */
export function profileScore(row: Pick<EnrichmentRow, 'profile'>, column: { id: number } | null): RowScore | null {
  if (column === null || row.profile === null) return null;
  return row.profile.profileId === column.id ? row.profile : null;
}

/** A row scored for another profile than the one of the column: the two reads are out of step, both are read again. */
export function profilesOutOfStep(
  view: Pick<EnrichmentScreenView, 'calibration' | 'recent'>,
  column: { id: number } | null,
): boolean {
  return [...view.calibration.people, ...view.recent].some(
    (row) => row.profile !== null && (column === null || row.profile.profileId !== column.id),
  );
}
