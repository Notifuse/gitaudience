import { ReloadOutlined } from '@ant-design/icons';
import type { BulkRelaunchTarget } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Button, Popconfirm } from 'antd';

/**
 * « Relancer tout » and the bar of the cases ticked of « À revoir » (fiche 15, T15.23). Both ask first, under their
 * button; they relaunch through the relaunch in bulk of the list (`people.bulk`, E14).
 */

export function RelaunchAllButton({
  canRelaunch,
  allowed,
  total,
  target,
  onConfirm,
}: {
  /** The role may relaunch (`curate`): otherwise the button is absent, as the relaunch of one case. */
  canRelaunch: boolean;
  /** Not in the demo, nor once the project is blocked by the limit (`reviewBulkAllowed`). */
  allowed: boolean;
  /** The cases of the queue of the filter shown. */
  total: number;
  target: BulkRelaunchTarget | null;
  onConfirm: (target: BulkRelaunchTarget) => void;
}) {
  const { t } = useLingui();
  if (!canRelaunch) return null;
  const disabled = !allowed || target === null;
  return (
    <Popconfirm
      placement="bottom"
      title={
        <Plural value={total} one="Relaunch the # case of this list?" other="Relaunch the # cases of this list?" />
      }
      description={t`Each case is hidden and its person goes back in the queue of the agent.`}
      okText={t`Relaunch`}
      cancelText={t`Cancel`}
      disabled={disabled}
      onConfirm={() => target !== null && onConfirm(target)}
    >
      <Button type="primary" ghost icon={<ReloadOutlined />} disabled={disabled}>
        <Trans>Relaunch all</Trans>
      </Button>
    </Popconfirm>
  );
}

export function ReviewSelectionBar({
  count,
  all,
  total,
  shown,
  allowed,
  targets,
  onSelectAll,
  onRelaunch,
}: {
  /** The cases ticked on the list shown. */
  count: number;
  /** « tous les résultats »: every case of the queue of the filter. */
  all: boolean;
  total: number;
  /** The cases of the list shown. */
  shown: number;
  allowed: boolean;
  targets: BulkRelaunchTarget[] | null;
  onSelectAll: () => void;
  onRelaunch: (targets: BulkRelaunchTarget[]) => void;
}) {
  const { t, i18n } = useLingui();
  if (count === 0 && !all) return null;
  const n = new Intl.NumberFormat(i18n.locale).format(total);
  const chosen = all ? total : count;
  const disabled = !allowed || targets === null;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-box bg-neutral px-4 py-2.5 text-base-100">
      <span className="font-medium">
        {all ? (
          t`All ${n} cases selected`
        ) : (
          <Plural value={count} one="# selected on this page" other="# selected on this page" />
        )}
      </span>
      {all || total <= shown ? null : (
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-caption font-medium text-base-100 underline hover:text-base-100"
          disabled={disabled}
          onClick={onSelectAll}
        >
          {t`Select all ${n} cases`}
        </button>
      )}
      <Popconfirm
        placement="bottom"
        title={<Plural value={chosen} one="Relaunch the # selected case?" other="Relaunch the # selected cases?" />}
        description={t`Each case is hidden and its person goes back in the queue of the agent.`}
        okText={t`Relaunch`}
        cancelText={t`Cancel`}
        disabled={disabled}
        onConfirm={() => targets !== null && onRelaunch(targets)}
      >
        <Button size="small" ghost icon={<ReloadOutlined />} disabled={disabled}>
          <Trans>Relaunch</Trans>
        </Button>
      </Popconfirm>
    </div>
  );
}
