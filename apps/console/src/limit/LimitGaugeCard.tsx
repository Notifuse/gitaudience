import { type EntitlementStatusView, FREE_TIER_LIMIT, SPONSOR_CONTACT_URL } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from 'antd';
import { useState } from 'react';
import { errorMessage } from '../api/client.js';
import { api } from '../api/v17.js';
import {
  boxBorder,
  card,
  h3,
  muted,
  mutedSoft,
  nestedBlock,
  pillErr,
  pillOk,
  pillWarn,
  small,
} from '../components/ui.js';
import { normalizeConsoleLocale } from '../i18n/locale.js';
import { refreshProject } from '../projects/queries.js';
import { BadgePicker } from './BadgePicker.js';
import { canCheckEntitlement, limitGaugePercent, NEAR_LIMIT_THRESHOLD } from './limit.js';

/**
 * Enrichment limit card (fiche 25): status pill, free-tier 500 gauge, mismatch and unknown warnings, then
 * « Go unlimited » with two ways side by side: the README badge (style thumbnails, Markdown line, « Check the
 * badge ») and sponsoring. Neutral surface: the warning colour is carried by the gauge and the alerts.
 * Never displays or calls `POST …/entitlement/check` in `DEMO_MODE` (`T25.15`).
 */
export function LimitGaugeCard({
  slug,
  limit,
  isDemo,
  showBadgeWhenFree = true,
  nested = false,
}: {
  slug: string;
  limit: EntitlementStatusView;
  isDemo: boolean;
  showBadgeWhenFree?: boolean;
  nested?: boolean;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const queryClient = useQueryClient();
  const [checkedStatus, setCheckedStatus] = useState<EntitlementStatusView | null>(null);

  const check = useMutation({
    mutationFn: () => api.checkEntitlement(slug, true),
    onSuccess: (next) => {
      setCheckedStatus(next);
      void refreshProject(queryClient, slug);
    },
  });

  const active = checkedStatus ?? limit;
  const pct = limitGaugePercent(active.used, active.limit);
  const barTone =
    active.used > active.limit ? 'bg-error' : active.used >= NEAR_LIMIT_THRESHOLD ? 'bg-warning' : 'bg-primary';
  const checkAllowed = canCheckEntitlement(active, isDemo);

  const badgeLabel =
    active.state === 'unlimited'
      ? active.reason === 'demo'
        ? t`Unlimited (demo)`
        : active.reason === 'sponsor'
          ? t`Unlimited (sponsor)`
          : t`Unlimited (README badge)`
      : active.state === 'unknown'
        ? t`Verification unavailable`
        : t`Free tier`;

  const badgeClass =
    active.state === 'unlimited'
      ? pillOk
      : active.state === 'unknown'
        ? pillErr
        : active.used >= NEAR_LIMIT_THRESHOLD
          ? pillWarn
          : pillOk;

  const usedCount = active.used.toLocaleString(locale);
  const maxCount = FREE_TIER_LIMIT.toLocaleString(locale);
  const remainingCount = Math.max(0, active.limit - active.used).toLocaleString(locale);
  const surface = nested ? nestedBlock : card;
  const showUnlimitedWays = active.state !== 'unlimited' && showBadgeWhenFree;

  const checkNotes = (
    <>
      {checkedStatus !== null && checkedStatus.state === 'free' ? (
        <span role="status" className={`${small} ${muted}`}>
          <Trans>Badge not detected yet on your README.</Trans>
        </span>
      ) : null}
      {check.isError ? (
        <span role="alert" className={`${small} text-error-content`}>
          {errorMessage(check.error, locale) ?? t`Check failed. Try again later.`}
        </span>
      ) : null}
    </>
  );

  return (
    <section className={`${surface} flex flex-col gap-4`} data-testid="limit-gauge-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className={h3}>
            <Trans>Enrichment limit</Trans>
          </h2>
          <span className={badgeClass}>{badgeLabel}</span>
        </div>
        {checkAllowed && active.state === 'unlimited' ? (
          <Button size="small" loading={check.isPending} onClick={() => check.mutate()}>
            <Trans>Check now</Trans>
          </Button>
        ) : null}
      </div>

      {active.state === 'unlimited' ? (
        <>
          <span className={`${small} ${muted}`}>
            {active.reason === 'demo' ? (
              <Trans>This demonstration instance has no enrichment limit.</Trans>
            ) : active.reason === 'sponsor' ? (
              <Trans>Unlimited enrichments unlocked by your sponsorship.</Trans>
            ) : (
              <Trans>Unlimited enrichments unlocked by the GitAudience badge on your README.</Trans>
            )}
          </span>
          {checkNotes}
        </>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium tabular-nums">
                <Trans>
                  {usedCount} / {maxCount} enriched stargazers
                </Trans>
              </span>
              <span className={`${small} ${muted} tabular-nums`}>
                <Trans>
                  {remainingCount} left · the {maxCount} most recent
                </Trans>
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={t`Free enrichment limit`}
              aria-valuemin={0}
              aria-valuemax={active.limit}
              aria-valuenow={Math.min(active.used, active.limit)}
              className="h-2 w-full overflow-hidden rounded-xs bg-base-content/20"
            >
              <div className={`h-full transition-all ${barTone}`} style={{ width: `${pct}%` }} />
            </div>
          </div>

          {active.reason === 'mismatch' ? (
            <div
              role="alert"
              data-testid="limit-mismatch-warning"
              className="rounded-box border-[0.5px] border-solid border-warning-soft-border bg-warning-soft px-3 py-2 text-caption text-base-content"
            >
              <Trans>
                Stargazer count mismatch with GitHub: the README badge could not be validated. Re-sync your repository
                or check again.
              </Trans>
            </div>
          ) : null}

          {active.state === 'unknown' ? (
            <div
              role="status"
              className="rounded-box border-[0.5px] border-solid border-warning-soft-border bg-warning-soft px-3 py-2 text-caption text-base-content"
            >
              <Trans>
                Verification unavailable right now: the service is not responding. Free limit applies until the next
                successful check.
              </Trans>
            </div>
          ) : null}

          {showUnlimitedWays ? (
            <>
              <div className="h-px bg-base-300" aria-hidden="true" />
              <div className="flex flex-col gap-1" data-testid="limit-go-unlimited">
                <h3 className={h3}>
                  <Trans>Go unlimited</Trans>
                </h3>
                <p className={`m-0 ${small} ${mutedSoft}`}>
                  <Trans>
                    Two ways to lift the {maxCount} limit: the GitAudience badge in the repository README, or
                    sponsoring.
                  </Trans>
                </p>
              </div>
              <div className="flex flex-wrap items-stretch gap-4">
                <div
                  className={`flex min-w-0 flex-[999_1_560px] flex-col gap-3 rounded-box ${boxBorder} bg-base-100 p-4`}
                >
                  <span className="text-body font-semibold text-base-content">
                    <Trans>README badge</Trans>
                  </span>
                  <BadgePicker withSponsor={false} />
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <span className={`${small} ${muted}`}>
                      <Trans>Paste this line into the repository README, push it, then check.</Trans>
                    </span>
                    {checkAllowed ? (
                      <Button loading={check.isPending} onClick={() => check.mutate()}>
                        <Trans>Check the badge</Trans>
                      </Button>
                    ) : null}
                  </div>
                  {checkNotes}
                </div>
                <div className="flex min-w-0 flex-[1_1_260px] flex-col gap-2 rounded-box bg-primary-soft p-4">
                  <span className="text-body font-semibold text-base-content">
                    <Trans>Sponsoring</Trans>
                  </span>
                  <p className={`m-0 ${small} ${mutedSoft}`}>
                    <Trans>No badge in the README? Sponsor GitAudience: the limit is lifted for your projects.</Trans>
                  </p>
                  <a
                    href={SPONSOR_CONTACT_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-auto text-body font-medium text-primary-text hover:underline"
                  >
                    <Trans>Become a sponsor</Trans> →
                  </a>
                </div>
              </div>
            </>
          ) : (
            checkNotes
          )}
        </>
      )}
    </section>
  );
}
