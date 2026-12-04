import { type EntitlementStatusView, FREE_TIER_LIMIT, SPONSOR_CONTACT_URL } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { Checkbox, Input, Modal } from 'antd';
import { useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { type ConsoleLocale, normalizeConsoleLocale } from '../../i18n/locale.js';
import { filterTag, muted, Notice, small } from './ui.js';

function useLocale(): ConsoleLocale {
  const { i18n } = useLingui();
  return normalizeConsoleLocale(i18n.locale);
}

/**
 * « Export CSV » modal (fiche 19, v17 `E-Export`):
 * In free mode, warns that CSV export is capped at 500 enriched people (done)
 * and links to the README badge settings and sponsorship page. The « Include
 * emails » checkbox, unticked by default and open to every member (model §7,
 * #109), adds the `Emails` column (`emails=true`).
 */
export function ExportModal({
  slug,
  limit,
  checking,
  error,
  onCancel,
  onDownload,
}: {
  slug: string;
  limit: EntitlementStatusView;
  checking: boolean;
  error: unknown;
  onCancel: () => void;
  onDownload: (emails: boolean) => void;
}) {
  const { t } = useLingui();
  const locale = useLocale();
  const [emails, setEmails] = useState(false);
  const refused = error instanceof ApiError && error.code === 'validation';
  const freeMode = limit.state !== 'unlimited';
  return (
    <Modal
      open
      title={t`Export CSV`}
      width={560}
      onCancel={onCancel}
      onOk={() => onDownload(emails)}
      okText={t`Download CSV`}
      cancelText={t`Cancel`}
      okButtonProps={{ loading: checking }}
    >
      <div className="flex flex-col gap-3.5">
        <span className={muted}>
          <Trans>
            Exports all people matching the current filters. Headers and fixed values are always in English.
          </Trans>
        </span>
        {freeMode ? (
          <Notice kind="info">
            <span className={small}>
              <Trans>
                In free mode, CSV export is limited to {FREE_TIER_LIMIT} enriched people (done). Add the{' '}
                <Link to="/p/$slug/settings/general" params={{ slug }} className="text-primary-text underline">
                  README badge
                </Link>{' '}
                or{' '}
                <a
                  href={SPONSOR_CONTACT_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-primary-text underline"
                >
                  become a sponsor
                </a>{' '}
                for unlimited exports.
              </Trans>
            </span>
          </Notice>
        ) : null}
        <Checkbox checked={emails} onChange={(event) => setEmails(event.target.checked)}>
          <Trans>Include emails</Trans>
        </Checkbox>
        {error === null || error === undefined ? null : (
          <Notice kind="err">
            <span className={small}>
              {refused ? (
                <Trans>
                  Export rejected: the configuration has changed and this filter or sort is no longer valid. Close this
                  window and fix the filters.
                </Trans>
              ) : (
                (errorMessage(error, locale) ?? t`The action failed.`)
              )}
            </span>
          </Notice>
        )}
      </div>
    </Modal>
  );
}

export function SaveSegmentModal({
  chips,
  saving,
  error,
  onCancel,
  onSave,
}: {
  chips: readonly string[];
  saving: boolean;
  error: unknown;
  onCancel: () => void;
  onSave: (name: string) => void;
}) {
  const { t } = useLingui();
  const locale = useLocale();
  const [name, setName] = useState('');
  return (
    <Modal
      open
      title={t`Save segment`}
      width={480}
      onCancel={onCancel}
      onOk={() => onSave(name.trim())}
      okText={t`Save`}
      cancelText={t`Cancel`}
      okButtonProps={{ disabled: name.trim() === '', loading: saving }}
    >
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-1">
          <label htmlFor="segment-name" className={`${small} ${muted} font-medium`}>
            <Trans>Segment name</Trans>
          </label>
          <Input
            id="segment-name"
            maxLength={60}
            value={name}
            autoFocus
            placeholder={t`e.g. Founders in France`}
            onChange={(event) => setName(event.target.value)}
            onPressEnter={() => name.trim() !== '' && onSave(name.trim())}
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {chips.map((chip) => (
            <span key={chip} className={`${filterTag} pr-2`}>
              {chip}
            </span>
          ))}
        </div>
        {error === null || error === undefined ? null : (
          <Notice kind="err">
            <span className={small}>
              {t`The segment was not saved.`} {errorMessage(error, locale) ?? ''}
            </span>
          </Notice>
        )}
      </div>
    </Modal>
  );
}

export function BulkLabelModal({
  saving,
  error,
  onCancel,
  onApply,
}: {
  saving: boolean;
  error: unknown;
  onCancel: () => void;
  onApply: (label: string) => void;
}) {
  const { t } = useLingui();
  const locale = useLocale();
  const [label, setLabel] = useState('');
  return (
    <Modal
      open
      title={t`Add a label`}
      width={440}
      onCancel={onCancel}
      onOk={() => onApply(label.trim())}
      okText={t`Apply`}
      cancelText={t`Cancel`}
      okButtonProps={{ disabled: label.trim() === '', loading: saving }}
    >
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-1">
          <label htmlFor="bulk-label" className={`${small} ${muted} font-medium`}>
            <Trans>Label</Trans>
          </label>
          <Input
            id="bulk-label"
            maxLength={40}
            value={label}
            autoFocus
            placeholder={t`e.g. to contact`}
            onChange={(event) => setLabel(event.target.value)}
            onPressEnter={() => label.trim() !== '' && onApply(label.trim())}
          />
        </div>
        {error === null || error === undefined ? null : (
          <Notice kind="err">
            <span className={small}>
              {t`The label was not added.`} {errorMessage(error, locale) ?? ''}
            </span>
          </Notice>
        )}
      </div>
    </Modal>
  );
}
