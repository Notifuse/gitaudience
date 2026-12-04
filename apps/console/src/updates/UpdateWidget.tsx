import { safeUpdateUrl, type UpdateCheckResponse, type UpdateRelease } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Button, Popconfirm, Popover } from 'antd';
import { ArrowUpCircle, ChevronRight, ExternalLink, ShieldAlert, TriangleAlert, X } from 'lucide-react';
import { useState } from 'react';
import { noteError, noteWarning, pillErr, pillWarn } from '../components/ui.js';
import { normalizeConsoleLocale } from '../i18n/locale.js';
import { useUpdateCheck } from './useUpdateCheck.js';

function formatReleaseDate(isoDate: string, locale: string): string {
  const date = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return isoDate;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  } catch {
    return isoDate;
  }
}

function ReleaseSection({ release, locale }: { release: UpdateRelease; locale: string }) {
  const changelogUrl = safeUpdateUrl(release.changelog_url);
  const warnings = release.before_upgrade.length;

  return (
    <section
      aria-label={`v${release.version}`}
      className="flex flex-col gap-2 border-0 border-t border-solid border-btn-border/60 py-3 first:border-t-0 first:pt-1"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-title font-semibold text-base-content tabular-nums">v{release.version}</span>
        <span className="text-caption text-base-content/70 tabular-nums">
          {formatReleaseDate(release.released_at, locale)}
        </span>
        {release.security ? (
          <span className={pillErr}>
            <Trans>Security</Trans>
          </span>
        ) : null}
        {warnings > 0 ? (
          <span className={pillWarn}>
            <Plural value={warnings} one="# warning" other="# warnings" />
          </span>
        ) : null}
      </div>

      <p className="m-0 text-body text-base-content/80">{release.summary}</p>

      {release.highlights.length > 0 ? (
        <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-caption text-base-content/80">
          {release.highlights.map((highlight) => (
            <li key={highlight}>{highlight}</li>
          ))}
        </ul>
      ) : null}

      {release.security && release.security_note !== '' ? (
        <div className={noteError}>
          <ShieldAlert size={14} strokeWidth={1.5} aria-hidden="true" className="mt-0.5 shrink-0 text-error-content" />
          <span className="text-caption text-base-content">
            <strong className="text-error-content">
              <Trans>Security:</Trans>
            </strong>{' '}
            {release.security_note}
          </span>
        </div>
      ) : null}

      {release.before_upgrade.map((warning) => (
        <div key={warning} className={noteWarning}>
          <TriangleAlert
            size={14}
            strokeWidth={1.5}
            aria-hidden="true"
            className="mt-0.5 shrink-0 text-warning-content"
          />
          <span className="text-caption text-base-content">
            <strong className="text-warning-content">
              <Trans>Before you upgrade:</Trans>
            </strong>{' '}
            {warning}
          </span>
        </div>
      ))}

      {changelogUrl !== null ? (
        <a
          href={changelogUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 self-start text-caption font-medium text-primary-text hover:text-primary-hover hover:underline"
        >
          <Trans>Full changelog</Trans>
          <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
        </a>
      ) : null}
    </section>
  );
}

export function UpdatesPopoverContent({ data, onClose }: { data: UpdateCheckResponse; onClose: () => void }) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const upgradeUrl = safeUpdateUrl(data.upgrade_url);

  return (
    <div data-testid="updates-popover" className="flex w-[420px] max-w-[calc(100vw-280px)] flex-col">
      <div className="flex items-start justify-between gap-3 border-0 border-b border-solid border-btn-border/60 pb-3">
        <div className="min-w-0">
          <div className="text-title font-semibold text-base-content">
            <Trans>What's new since v{data.current}</Trans>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 text-caption text-base-content/70 tabular-nums">
            <span>
              v{data.current} → v{data.latest}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              <Plural value={data.behind} one="# version" other="# versions" />
            </span>
          </div>
        </div>
        <Button
          type="text"
          size="small"
          icon={<X size={14} strokeWidth={1.5} aria-hidden="true" />}
          aria-label={t`Close`}
          onClick={onClose}
        />
      </div>

      <div className="flex max-h-[min(500px,calc(100vh-180px))] flex-col gap-2 overflow-y-auto py-3 pr-1">
        {upgradeUrl !== null ? (
          <a
            href={upgradeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 self-start text-caption font-medium text-primary-text hover:text-primary-hover hover:underline"
          >
            <Trans>How to upgrade</Trans>
            <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
          </a>
        ) : null}

        <div className="flex flex-col">
          {data.releases.map((release) => (
            <ReleaseSection key={release.version} release={release} locale={locale} />
          ))}
        </div>

        {data.behind > data.releases.length ? (
          <p className="m-0 pt-1 text-caption text-base-content/70">
            <Trans>
              Showing the {data.releases.length} most recent releases out of {data.behind}.
            </Trans>
          </p>
        ) : null}
      </div>

      <div className="flex justify-end border-0 border-t border-solid border-btn-border/60 pt-2.5">
        <Button onClick={onClose}>
          <Trans>Close</Trans>
        </Button>
      </div>
    </div>
  );
}

/**
 * Compact sidebar update widget + Popover (Option A, fiche 22 & 26, decision 153):
 * - Quiet `v<version>` row when up to date, disabled, member, demo or on error.
 * - Compact violet box when updates are available (dismissible via Popconfirm).
 * - Compact red box when a security fix is included (never dismissible).
 * - Amber indicator when missing releases contain `before_upgrade` warnings.
 * - After dismissing a non-security release, collapses to `v<version> · ● v<latest> available`.
 */
export function UpdateWidget({ version, checkForUpdates }: { version: string | undefined; checkForUpdates: boolean }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const { data, available, dismissed, ignore } = useUpdateCheck({ version, enabled: checkForUpdates });

  if (!available || data === null) {
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-caption text-base-content/70 tabular-nums">
        <span>v{version ?? '…'}</span>
      </div>
    );
  }

  const popoverContent = <UpdatesPopoverContent data={data} onClose={() => setOpen(false)} />;

  if (dismissed) {
    return (
      <div
        data-testid="update-footer-dismissed"
        className="flex flex-wrap items-center justify-between gap-2 text-caption text-base-content/70 tabular-nums"
      >
        <span>v{data.current}</span>
        <Popover open={open} onOpenChange={setOpen} trigger="click" placement="rightBottom" content={popoverContent}>
          <button
            type="button"
            data-testid="update-reopen-trigger"
            className="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-[inherit] text-caption font-medium text-primary-text hover:text-primary-hover hover:underline"
          >
            <span aria-hidden="true" className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
            <span>
              <Trans>v{data.latest} available</Trans>
            </span>
          </button>
        </Popover>
      </div>
    );
  }

  const warnings = data.releases.reduce((sum, release) => sum + release.before_upgrade.length, 0);
  const securityRelease = data.releases.find((release) => release.security);

  const boxTone = data.security
    ? 'border-error bg-error-soft hover:border-error-content hover:bg-error-light'
    : 'border-btn-border bg-primary-soft hover:border-primary hover:bg-primary-light';

  return (
    <section
      aria-label={t`Update available`}
      data-testid={data.security ? 'update-widget-security' : 'update-widget'}
      className={`relative flex flex-col rounded-box border-[0.5px] border-solid transition-colors ${boxTone}`}
    >
      <Popover open={open} onOpenChange={setOpen} trigger="click" placement="rightBottom" content={popoverContent}>
        <button
          type="button"
          data-testid="update-widget-trigger"
          aria-expanded={open}
          className="flex w-full cursor-pointer flex-col gap-1 rounded-box border-0 bg-transparent px-2.5 py-2 text-left font-[inherit] text-base-content"
        >
          <span className={`flex min-w-0 items-center gap-1.5 ${data.security ? '' : 'pr-6'}`}>
            {data.security ? (
              <ShieldAlert size={14} strokeWidth={1.5} aria-hidden="true" className="shrink-0 text-error-content" />
            ) : (
              <ArrowUpCircle size={14} strokeWidth={1.5} aria-hidden="true" className="shrink-0 text-primary-text" />
            )}
            <span className="min-w-0 flex-1 truncate text-caption font-semibold text-base-content">
              {data.security ? <Trans>Security update</Trans> : <Trans>v{data.latest} available</Trans>}
            </span>
            {data.security ? <span className={`${pillErr} tabular-nums`}>v{data.latest}</span> : null}
          </span>

          {data.security ? (
            <span className="flex items-center justify-between gap-1.5 pl-5 text-caption font-medium text-error-content tabular-nums">
              <span className="truncate">
                {securityRelease !== undefined ? (
                  <>
                    <Trans>Fix in v{securityRelease.version}</Trans> ·{' '}
                    <Plural value={data.behind} one="# version behind" other="# versions behind" />
                  </>
                ) : (
                  <Plural value={data.behind} one="# version behind" other="# versions behind" />
                )}
              </span>
              <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" className="shrink-0 text-error-content" />
            </span>
          ) : (
            <span className="flex items-center justify-between gap-1.5 pl-5 text-caption text-base-content/70 tabular-nums">
              <span className="truncate">
                v{data.current} · <Plural value={data.behind} one="# version behind" other="# versions behind" />
              </span>
              <ChevronRight size={14} strokeWidth={1.5} aria-hidden="true" className="shrink-0 text-primary-text" />
            </span>
          )}

          {warnings > 0 ? (
            <span className="flex items-center gap-1 pl-5 text-caption font-medium text-warning-content">
              <TriangleAlert size={12} strokeWidth={1.5} aria-hidden="true" className="shrink-0" />
              <span className="truncate">
                <Plural value={warnings} one="# note before upgrading" other="# notes before upgrading" />
              </span>
            </span>
          ) : null}
        </button>
      </Popover>

      {!data.security ? (
        <div className="absolute top-1.5 right-1.5">
          <Popconfirm
            title={t`Ignore v${data.latest}?`}
            description={t`The notice will come back with the next version. This choice applies to this browser.`}
            okText={t`Ignore`}
            cancelText={t`Cancel`}
            onConfirm={() => {
              setOpen(false);
              ignore(data.latest);
            }}
          >
            <Button
              type="text"
              size="small"
              data-testid="update-widget-dismiss"
              icon={<X size={13} strokeWidth={1.5} aria-hidden="true" />}
              aria-label={t`Ignore this version`}
              onClick={(event) => {
                event.stopPropagation();
                setOpen(false);
              }}
            />
          </Popconfirm>
        </div>
      ) : null}
    </section>
  );
}
