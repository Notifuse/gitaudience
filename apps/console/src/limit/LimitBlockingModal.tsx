import { type EntitlementStatusView, FREE_TIER_LIMIT, type MemberRole } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input } from 'antd';
import { useEffect, useState } from 'react';
import { errorMessage } from '../api/client.js';
import { api } from '../api/v17.js';
import { boxBorder, h1, h3, muted, nestedBlock, pillErr, pillWarn, small } from '../components/ui.js';
import { normalizeConsoleLocale } from '../i18n/locale.js';
import { projectQueryKey, refreshProject } from '../projects/queries.js';
import { modalBoxShadow } from '../theme/antd.js';
import { palette } from '../theme/palette.js';
import { BadgePicker } from './BadgePicker.js';
import {
  canCheckEntitlement,
  canTriggerTrim,
  trimConfirmationValid,
  trimExcessCount,
  trimOutcome,
  trimPollInterval,
} from './limit.js';

/**
 * Unclosable blocking modal over the active project area only when
 * `project.limit.blockedByLimit === true` (fiche 25, maquette `E-Blocage`,
 * T25.10–T25.12):
 * - Sidebar (including Settings → `/settings/github`) and project tab bar remain accessible.
 * - State `free` (`used > 500`):
 *   - Choice 1 (owner & member): 4 README badge variants + sponsor + "Check now".
 *   - Choice 2 (owner only, hidden for member): E22 irreversible trim of excess
 *     enrichments with exact slug confirmation and live polling.
 * - State `unknown` (`used > 500`):
 *   - Shows "Verification unavailable right now: the service is not responding"
 *     with "Check now" ONLY and NO trim option.
 */
export function LimitBlockingModal({
  slug,
  repoFullName,
  limit,
  memberRole,
  isDemo,
}: {
  slug: string;
  repoFullName: string;
  limit: EntitlementStatusView;
  memberRole: MemberRole;
  isDemo: boolean;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const queryClient = useQueryClient();
  const [confirmation, setConfirmation] = useState('');
  const [checkNote, setCheckNote] = useState<string | null>(null);
  const [trimRun, setTrimRun] = useState<{ runId: number; expected: number } | null>(null);

  const isUnknown = limit.state === 'unknown';
  const showTrim = canTriggerTrim(limit, memberRole);
  const checkAllowed = canCheckEntitlement(limit, isDemo);
  const excess = trimExcessCount(limit.used, limit.limit);
  const usedCount = limit.used.toLocaleString(locale);
  const maxCount = FREE_TIER_LIMIT.toLocaleString(locale);
  const excessCount = excess.toLocaleString(locale);

  const check = useMutation({
    mutationFn: () => api.checkEntitlement(slug, true),
    onMutate: () => setCheckNote(null),
    onSuccess: (next) => {
      void refreshProject(queryClient, slug);
      if (next.state === 'free') {
        setCheckNote(t`Badge not detected yet on your README.`);
      } else if (next.state === 'unknown') {
        setCheckNote(t`Verification unavailable right now: the service is not responding.`);
      }
    },
  });

  const trim = useMutation({
    mutationFn: () => api.startTrim(slug, confirmation.trim()),
    onSuccess: (started) => {
      setTrimRun({ runId: started.runId, expected: started.expected });
    },
  });

  const trimProgress = useQuery({
    queryKey: [...projectQueryKey(slug), 'trim', trimRun?.runId],
    queryFn: ({ signal }) => api.trimRun(slug, trimRun?.runId ?? 0, signal),
    enabled: trimRun !== null,
    retry: false,
    refetchInterval: (query) => trimPollInterval(query.state.data, query.state.error),
  });

  const outcome = trimRun === null ? null : trimOutcome(trimProgress.data, trimProgress.error);
  useEffect(() => {
    if (outcome === null) return;
    setTrimRun(null);
    if (outcome === 'complete') {
      void Promise.all([
        refreshProject(queryClient, slug),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(slug) }),
      ]);
    }
  }, [outcome, queryClient, slug]);

  const trimValid = trimConfirmationValid(confirmation, slug);

  return (
    <div
      data-testid="limit-blocking-overlay"
      className="absolute inset-0 z-40 flex items-start justify-center overflow-y-auto p-6 backdrop-blur-[1px]"
      style={{ backgroundColor: palette.mask }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="limit-blocking-title"
        className={`my-4 flex w-full max-w-[760px] flex-col gap-4 rounded-box ${boxBorder} bg-base-100 p-6`}
        style={{ boxShadow: modalBoxShadow }}
      >
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className={isUnknown ? pillErr : pillWarn}>
              {isUnknown ? <Trans>Verification unavailable</Trans> : <Trans>Free limit reached</Trans>}
            </span>
            <span className={`${small} ${muted}`}>{repoFullName}</span>
          </div>
          <h2 id="limit-blocking-title" className={h1}>
            {isUnknown ? (
              <Trans>Verification unavailable right now: the service is not responding</Trans>
            ) : (
              <Trans>
                Free limit reached ({usedCount} / {maxCount} enriched people)
              </Trans>
            )}
          </h2>
          <p className={`m-0 ${muted}`}>
            {isUnknown ? (
              <Trans>
                GitAudience could not verify whether this repository qualifies for unlimited enrichments. This project
                remains paused until verification succeeds. Other projects and Instance settings remain accessible.
              </Trans>
            ) : (
              <Trans>
                This project has more than {maxCount} processed stargazers. Access to its reports, lists and MCP server
                is paused until you unlock unlimited enrichments or trim excess enrichments. Other projects and Instance
                settings remain accessible.
              </Trans>
            )}
          </p>
        </div>

        {isUnknown ? (
          <div className={`${nestedBlock} flex flex-col gap-3`} data-testid="limit-unknown-panel">
            <div className="flex flex-wrap items-center gap-2.5">
              {checkAllowed ? (
                <Button type="primary" loading={check.isPending} onClick={() => check.mutate()}>
                  <Trans>Check now</Trans>
                </Button>
              ) : null}
              <span className={`${small} ${muted}`}>
                <Trans>No data is deleted while the verification service is unreachable.</Trans>
              </span>
            </div>
            {checkNote === null ? null : (
              <span role="status" className={`${small} text-warning-content`}>
                {checkNote}
              </span>
            )}
            {check.isError ? (
              <span role="alert" className={`${small} text-error-content`}>
                {errorMessage(check.error, locale) ?? t`Check failed. Try again later.`}
              </span>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {/* Choice 1: open to owner and member (T25.11) */}
            <section className={`${nestedBlock} flex flex-col gap-3`} data-testid="limit-choice-unlock">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className={h3}>
                  <Trans>Option 1 — Unlock unlimited enrichments</Trans>
                </h3>
                {checkAllowed ? (
                  <Button type="primary" loading={check.isPending} onClick={() => check.mutate()}>
                    <Trans>Check now</Trans>
                  </Button>
                ) : null}
              </div>
              {limit.reason === 'mismatch' ? (
                <div
                  role="alert"
                  className="rounded-box border-[0.5px] border-solid border-warning-soft-border bg-warning-soft px-3 py-2 text-caption text-base-content"
                >
                  <Trans>
                    Stargazer count mismatch with GitHub: the README badge could not be validated. Re-sync your
                    repository or check again.
                  </Trans>
                </div>
              ) : null}
              <BadgePicker />
              {checkNote === null ? null : (
                <span role="status" className={`${small} text-warning-content`}>
                  {checkNote}
                </span>
              )}
              {check.isError ? (
                <span role="alert" className={`${small} text-error-content`}>
                  {errorMessage(check.error, locale) ?? t`Check failed. Try again later.`}
                </span>
              ) : null}
            </section>

            {/* Choice 2: owner only, hidden for members and never in unknown state (T25.11, T25.12) */}
            {showTrim ? (
              <section className={`${nestedBlock} flex flex-col gap-3`} data-testid="limit-choice-trim">
                <div className="flex flex-col gap-1">
                  <h3 className={h3}>
                    <Trans>Option 2 — Stay on the free limit (500)</Trans>
                  </h3>
                  <span className={`${small} ${muted}`}>
                    <Trans>
                      Permanently delete enrichments of the {excessCount} oldest processed stargazers (keeping the{' '}
                      {maxCount} most recent). Their manual notes and labels are preserved, and they return to pending.
                    </Trans>
                  </span>
                </div>
                {trimRun !== null ? (
                  <div
                    role="status"
                    data-testid="trim-progress"
                    className="rounded-box border-[0.5px] border-solid border-info-soft-border bg-info-soft px-3 py-2 text-body font-medium text-base-content"
                  >
                    <Trans>
                      Trimming excess enrichments ({(trimProgress.data?.done ?? 0).toLocaleString(locale)} /{' '}
                      {trimRun.expected.toLocaleString(locale)})…
                    </Trans>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-end gap-2.5">
                    <div className="flex min-w-[220px] flex-1 flex-col gap-1">
                      <label htmlFor="trim-slug-confirmation" className={`${small} font-medium text-base-content`}>
                        <Trans>Type the project slug “{slug}” to confirm</Trans>
                      </label>
                      <Input
                        id="trim-slug-confirmation"
                        value={confirmation}
                        placeholder={slug}
                        onChange={(event) => setConfirmation(event.target.value)}
                      />
                    </div>
                    <Button
                      type="primary"
                      danger
                      disabled={!trimValid || trim.isPending}
                      loading={trim.isPending}
                      onClick={() => trim.mutate()}
                    >
                      <Trans>Trim {excessCount} oldest enrichments</Trans>
                    </Button>
                  </div>
                )}
                {trim.isError ? (
                  <span role="alert" className={`${small} text-error-content`}>
                    {errorMessage(trim.error, locale) ?? t`Trim could not start. Try again.`}
                  </span>
                ) : null}
                {outcome === 'failed' ? (
                  <span role="alert" className={`${small} text-error-content`}>
                    <Trans>The trim failed. Try again.</Trans>
                  </span>
                ) : null}
              </section>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
