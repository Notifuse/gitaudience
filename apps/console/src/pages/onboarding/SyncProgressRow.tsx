import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Spinner } from '../../components/Spinner.js';
import { muted, small } from '../../components/ui.js';
import type { CalibrationProgress, ProgressRow } from '../../onboarding/sync.js';

/** Stargazer sync progress bar row of step 7 « Calibrage » (`own_repo`, fiche 21). */
export function SyncProgressRow({ row }: { row: ProgressRow }) {
  const { t } = useLingui();
  const title = row.name;
  const statusText =
    row.kind === 'pending'
      ? t`Pending…`
      : row.failed
        ? t`Interrupted`
        : row.expected === null
          ? t`${row.done} batches`
          : t`${row.done} / ${row.expected} batches`;
  const running = row.kind === 'own' && row.running;
  const failed = row.kind === 'own' && row.failed;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-body">
        <span className="inline-flex items-center gap-1.5 font-medium text-base-content">
          {running ? <Spinner size={12} /> : null}
          {title}
        </span>
        <span className={`${small} ${failed ? 'text-error-content' : muted} tabular-nums`}>{statusText}</span>
      </div>
      <div
        role="progressbar"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(row.percent)}
        className="h-2 w-full overflow-hidden rounded-xs bg-base-content/20"
      >
        {running && row.percent === 0 ? (
          <div className="ga-progress-indeterminate h-full rounded-xs bg-primary" />
        ) : (
          <div
            className={`h-full transition-all ${failed ? 'bg-error' : 'bg-primary'} ${running ? 'ga-progress-active' : ''}`}
            style={{ width: `${row.percent}%` }}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Calibration enrichment progress bar row of step 7 « Calibrage » (fiche 21, T21.29):
 * same bar styling as `SyncProgressRow` — sliding indeterminate animation while
 * `processed === 0`, animated stripes while `0 < processed < total`, solid 100%
 * bar without animation once `processed === total`, with breakdown underneath.
 */
export function CalibrationProgressRow({ row }: { row: CalibrationProgress }) {
  const { t } = useLingui();
  const label = t({ message: 'Calibration', context: 'getting started' });
  const { enriched, toReview, skipped, error } = row;

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 text-body">
        <span className="inline-flex items-center gap-1.5 font-medium text-base-content">
          {row.running ? <Spinner size={12} /> : null}
          {label}
        </span>
        <span className={`${small} ${muted} tabular-nums`}>
          <Trans>
            {row.processed} / <Plural value={row.total} one="# stargazer processed" other="# stargazers processed" />
          </Trans>
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={row.total}
        aria-valuenow={row.processed}
        className="h-2 w-full overflow-hidden rounded-xs bg-base-content/20"
      >
        {row.running && row.processed === 0 ? (
          <div className="ga-progress-indeterminate h-full rounded-xs bg-primary" />
        ) : (
          <div
            className={`h-full bg-primary transition-all ${row.running ? 'ga-progress-active' : ''}`}
            style={{ width: `${row.percent}%` }}
          />
        )}
      </div>
      <span className={`${small} ${muted} tabular-nums`}>
        <Trans>
          {enriched} enriched · {toReview} to review · {skipped} skipped · {error} in error
        </Trans>
      </span>
    </div>
  );
}
