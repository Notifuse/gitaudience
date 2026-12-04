import {
  type HighlightedReport,
  highlightedReportKinds,
  type OnboardingProgressView,
  PROJECT_ONBOARDING_CALIBRATION_DONE_STEP,
} from '@gitaudience/shared';

/** Progress row of step 7 « Calibrage »: the project's single repository pass (`own_repo`, fiche 21). */
export type ProgressRow =
  | {
      kind: 'own';
      name: string;
      percent: number;
      done: number;
      expected: number | null;
      running: boolean;
      failed: boolean;
    }
  | { kind: 'pending'; name: string; percent: 0 };

/** Calibration enrichment progress row of step 7 « Calibrage » (fiche 21, T21.29). */
export interface CalibrationProgress {
  total: number;
  processed: number;
  enriched: number;
  toReview: number;
  skipped: number;
  error: number;
  percent: number;
  /** Animated while waiting for the first person or while people remain to process; false once processed >= total. */
  running: boolean;
}

function percent(done: number, total: number | null, complete: boolean): number {
  if (complete && (total === null || total === 0)) return 100;
  if (total === null || total === 0) return 0;
  return Math.min(100, Math.round((done / total) * 100));
}

/** Single progress row for the project's own repository stargazer pass (step 7). */
export function ownRepoProgressRow(view: OnboardingProgressView): ProgressRow {
  const { ownRepo } = view;
  if (ownRepo.run === null) return { kind: 'pending', name: ownRepo.fullName, percent: 0 };
  const complete = ownRepo.run.status === 'complete';
  return {
    kind: 'own',
    name: ownRepo.fullName,
    percent: percent(ownRepo.run.done, ownRepo.run.expected, complete),
    done: ownRepo.run.done,
    expected: ownRepo.run.expected,
    running: ownRepo.run.status === 'running',
    failed: ownRepo.run.status === 'failed',
  };
}

/** Calibration progress row for step 7 once the sample is drawn (`calibrationDrawn && calibrationCount > 0`), else null. */
export function calibrationProgressRow(view: OnboardingProgressView): CalibrationProgress | null {
  if (!view.calibrationDrawn || view.calibrationCount <= 0) return null;
  const total = view.calibrationCount;
  const { processed, enriched, toReview, skipped, error } = view.calibrationProgress;
  const clamped = Math.min(processed, total);
  return {
    total,
    processed: clamped,
    enriched,
    toReview,
    skipped,
    error,
    percent: Math.min(100, Math.round((clamped / total) * 100)),
    running: clamped < total,
  };
}

/** True when step 7 « Continue » is enabled: at least 1 calibration person processed (or step >= 8 already reached). */
export function canContinueFromCalibration(view: OnboardingProgressView | undefined, onboardingStep: number): boolean {
  if (onboardingStep >= PROJECT_ONBOARDING_CALIBRATION_DONE_STEP) return true;
  if (view === undefined) return false;
  return view.calibrationProgress.processed >= 1;
}

/**
 * Step 7 calibration display state (fiche 21, T21.29):
 * - `'drawn'` takes precedence once the calibration sample is drawn;
 * - `'empty'` only when `own_repo` finished `complete` and no non-suspect stargazer is in the audience;
 * - `'waiting'` otherwise (running, incomplete, failed, or complete with eligible candidates awaiting async draw).
 */
export function calibrationWaitingState(view: OnboardingProgressView): 'drawn' | 'empty' | 'waiting' {
  if (view.calibrationDrawn) return 'drawn';
  if (view.ownRepo.run?.status === 'complete' && view.people.unique - view.people.suspects <= 0) {
    return 'empty';
  }
  return 'waiting';
}

export type HighlightedChoice = { key: HighlightedReport; fact?: string };

export function highlightedChoices(
  facts: readonly { key: string; label: string; type: string }[],
): HighlightedChoice[] {
  return [
    ...facts
      .filter((fact) => fact.type !== 'text')
      .map((fact): HighlightedChoice => ({ key: `fact:${fact.key}` as HighlightedReport, fact: fact.label })),
    ...highlightedReportKinds.map((key): HighlightedChoice => ({ key })),
  ];
}

export function toggleHighlighted(
  order: readonly HighlightedReport[],
  selected: readonly string[],
  key: HighlightedReport,
): HighlightedReport[] {
  const next = new Set(selected);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return order.filter((item) => next.has(item));
}

export function toolsBanner(project: {
  subagentMode: 'tools' | 'fallback' | null;
  subagentToolsMissingAt: string | null;
}): 'tools' | 'fallback' | 'missing' | null {
  if (project.subagentMode !== null) return project.subagentMode;
  return project.subagentToolsMissingAt === null ? null : 'missing';
}
