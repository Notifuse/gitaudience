import { Trans } from '@lingui/react/macro';
import { Button } from 'antd';
import { type ReactNode, useState } from 'react';
import { noteInfo, noteWarning } from './ui.js';

const tile =
  'mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-selector text-caption font-semibold';

/**
 * « Brouillon modifié » (maquette « Sous-agents », Modifie): the models or efforts of the draft are not in the files
 * yet. With `onPublish`, the next version is published from here; with `onRevert`, the settings of the published
 * version come back; `action` gives another way (a link to Agent instructions).
 */
export function SubagentsDraftBanner({
  version,
  onPublish,
  publishDisabled = false,
  publishing = false,
  onRevert,
  action,
}: {
  version: number;
  onPublish?: () => void;
  publishDisabled?: boolean;
  publishing?: boolean;
  onRevert?: () => void;
  action?: ReactNode;
}) {
  const number = version;
  const buttons = onPublish !== undefined || onRevert !== undefined || action !== undefined;
  return (
    <div role="status" className={noteInfo}>
      <span aria-hidden="true" className={`${tile} bg-info-light text-info-content`}>
        i
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-2">
        <span>
          <Trans>
            Draft modified: these settings are not in the files yet. Publish version {number}, then reinstall the files.
          </Trans>
        </span>
        {buttons ? (
          <span className="flex flex-wrap items-center gap-2">
            {onPublish === undefined ? null : (
              <Button type="primary" disabled={publishDisabled} loading={publishing} onClick={onPublish}>
                <Trans>Publish version {number}</Trans>
              </Button>
            )}
            {onRevert === undefined ? null : (
              <Button onClick={onRevert}>
                <Trans>Cancel the changes</Trans>
              </Button>
            )}
            {action}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/**
 * « Les modèles ont changé » (maquette « Sous-agents », Reinstaller): the published version changed a model or an
 * effort; the installed files keep the old ones until they are reinstalled and the session restarted. « Done »
 * hides it for this version (`dismissReinstall`).
 */
export function SubagentsReinstallBanner({
  version,
  installCommand,
  onDone,
}: {
  version: number;
  installCommand: string;
  onDone: () => void;
}) {
  const number = version;
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard
      .writeText(installCommand)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      })
      .catch(() => setCopied(false));
  };
  return (
    <div role="alert" className={noteWarning}>
      <span aria-hidden="true" className={`${tile} bg-warning-light text-warning-content`}>
        !
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-2">
        <span>
          <strong className="font-semibold">
            <Trans>The models changed in version {number}.</Trans>
          </strong>{' '}
          <Trans>
            Your installed sub-agent files still use the old settings: reinstall them, then restart your enrichment
            session.
          </Trans>
        </span>
        <span className="flex flex-wrap items-center gap-2">
          {installCommand === '' ? null : (
            <Button type="primary" onClick={copy}>
              {copied ? <Trans>Copied</Trans> : <Trans>Copy install command</Trans>}
            </Button>
          )}
          <Button onClick={onDone}>
            <Trans context="sub-agent files reinstalled">Done</Trans>
          </Button>
        </span>
      </span>
    </div>
  );
}
