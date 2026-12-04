import { EditOutlined, EyeInvisibleOutlined, LeftOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons';
import {
  type BulkActionView,
  type BulkRelaunchTarget,
  type ReviewFilter,
  type ReviewItem,
  type ReviewQueueView,
  roleAllows,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  Button,
  Checkbox,
  ConfigProvider,
  Drawer,
  Popconfirm,
  Skeleton,
  Table,
  type TableColumnsType,
  Tooltip,
} from 'antd';
import { useEffect, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { LinkButton } from '../../components/LinkButton.js';
import { pageShell, segmentGroup, segmentItem, segmentItemActive } from '../../components/ui.js';
import { bulkOutcome, bulkPoll } from '../../people/bulk.js';
import { fieldFindings } from '../../people/review.js';
import {
  relaunchAllTarget,
  reviewBulkAllowed,
  reviewBulkTargets,
  reviewPageChecked,
} from '../../people/review-bulk.js';
import { useProject } from '../../projects/context.js';
import { enrichmentCaseQuery, projectQueryKey, refreshProfilesReports, reviewQuery } from '../../projects/queries.js';
import { palette } from '../../theme/palette.js';
import { CaseDossier, useReasons } from './dossier.js';

const reasonNote = 'block rounded-selector border-[0.5px] border-solid px-2 py-1 text-caption leading-snug break-words';

import { RelaunchAllButton, ReviewSelectionBar } from './ReviewBulk.js';
import { card, h1, muted, Notice, Pager, small, tagBlue, tagGold, tagRed, useDates, useShown } from './ui.js';

type Decision = 'validate' | 'hide' | 'relaunch';
interface DecisionInput {
  enrichmentId: number;
  login: string;
  decision: Decision;
}

function relativeTime(iso: string, locale: string): string {
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
  const minutes = seconds / 60;
  if (Math.abs(minutes) < 60) return format.format(Math.round(minutes), 'minute');
  const hours = minutes / 60;
  if (Math.abs(hours) < 24) return format.format(Math.round(hours), 'hour');
  return format.format(Math.round(hours / 24), 'day');
}

export function ReviewPage({ focus }: { focus?: number }) {
  const { slug, about, isDemo, project } = useProject();
  const { t } = useLingui();
  const { locale, number } = useDates();
  const queryClient = useQueryClient();
  const me = useQuery(meQuery);
  const fixture = about === undefined || about.fixture !== null;
  const canReview = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'review');
  const canRelaunch = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'curate');
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<number | null>(focus ?? null);
  const asked = useQuery({ ...enrichmentCaseQuery(slug, focus ?? 0), enabled: focus !== undefined });
  const [decided, setDecided] = useState<ReadonlySet<number>>(new Set());
  const askedItem: ReviewItem | null =
    asked.data === undefined || asked.data.reviewState !== 'to_review' || decided.has(asked.data.enrichmentId)
      ? null
      : {
          enrichmentId: asked.data.enrichmentId,
          personId: asked.data.personId,
          login: asked.data.login,
          createdAt: asked.data.createdAt,
          modelDeclared: asked.data.modelDeclared,
          summary: asked.data.summary,
          agentReasons: asked.data.agentReasons,
          serverReasons: asked.data.serverReasons,
        };
  const [outdated, setOutdated] = useState<{ login: string; message: string } | null>(null);
  const queue = useQuery(reviewQuery(slug, filter, page));
  const reasons = useReasons();
  const decisionKey = ['v17', 'review-decision', slug];
  // « Relancer » (cases ticked) and « Relancer tout » (fiche 15, T15.23): the relaunch in bulk of the list.
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [allSelected, setAllSelected] = useState(false);
  const [run, setRun] = useState<{ runId: number; expected: number } | null>(null);
  const [bulkFeedback, setBulkFeedback] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selection belongs to one list (its filter and page)
  useEffect(() => {
    setSelected(new Set());
    setAllSelected(false);
  }, [filter, page]);
  const refreshQueue = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'review'] }),
      queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'enrichments'] }),
      queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people'] }),
      refreshProfilesReports(queryClient, slug),
    ]);
  };
  const relaunch = useMutation({
    mutationFn: async (targets: BulkRelaunchTarget[]): Promise<BulkActionView> => {
      let updated = 0;
      for (const target of targets) {
        const view = await api.bulkRelaunch(slug, target);
        if (view.mode === 'all') return view;
        updated += view.updated;
      }
      return { mode: 'page', updated };
    },
    onMutate: () => setBulkFeedback(null),
    onSuccess: (view) => {
      setSelected(new Set());
      setAllSelected(false);
      if (view.mode === 'page') setBulkFeedback({ kind: 'ok', text: t`Bulk action finished.` });
      else if (view.expected === 0) setBulkFeedback({ kind: 'info', text: t`No one to process.` });
      else setRun({ runId: view.runId, expected: view.expected });
    },
    onError: () => setBulkFeedback({ kind: 'err', text: t`The action failed.` }),
    onSettled: refreshQueue,
  });
  const bulkRun = useQuery({
    queryKey: [...projectQueryKey(slug), 'people', 'bulk', run?.runId],
    queryFn: () => api.bulkRun(slug, run?.runId ?? 0),
    enabled: run !== null,
    retry: false,
    refetchInterval: (current) => bulkPoll(current.state.data, current.state.error),
  });
  const outcome = run === null ? null : bulkOutcome(bulkRun.data, bulkRun.error);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshQueue reads the slug only
  useEffect(() => {
    if (outcome === null) return;
    setRun(null);
    setBulkFeedback(
      outcome === 'complete'
        ? { kind: 'ok', text: t`Bulk action finished.` }
        : { kind: 'err', text: t`The bulk action failed.` },
    );
    void refreshQueue();
  }, [outcome, t]);

  const withoutCase = (enrichmentId: number) => {
    queryClient.setQueriesData<ReviewQueueView>({ queryKey: [...projectQueryKey(slug), 'review'] }, (current) => {
      const item = current?.items.find((entry) => entry.enrichmentId === enrichmentId);
      if (current === undefined || item === undefined) return current;
      const sampled = item.serverReasons.includes('sampled');
      const server = item.serverReasons.some((reason) => reason !== 'sampled');
      const minus = (count: number, member: boolean) => (member ? Math.max(0, count - 1) : count);
      return {
        ...current,
        items: current.items.filter((entry) => entry.enrichmentId !== enrichmentId),
        counts: {
          all: minus(current.counts.all, true),
          agent: minus(current.counts.agent, item.agentReasons.length > 0),
          server: minus(current.counts.server, server),
          sampled: minus(current.counts.sampled, sampled),
        },
      };
    });
  };
  const decide = useMutation({
    mutationKey: decisionKey,
    mutationFn: ({ enrichmentId, decision }: DecisionInput) => api.reviewDecision(slug, enrichmentId, decision),
    onMutate: () => setOutdated(null),
    onSuccess: (view, input) => {
      setDecided((ids) => new Set(ids).add(input.enrichmentId));
      withoutCase(input.enrichmentId);
      queryClient.setQueryData(enrichmentCaseQuery(slug, input.enrichmentId).queryKey, (detail) =>
        detail === undefined ? detail : { ...detail, reviewState: view.reviewState },
      );
    },
    onError: (error, input) => {
      if (error instanceof ApiError && error.code === 'review_outdated') {
        setDecided((ids) => new Set(ids).add(input.enrichmentId));
        withoutCase(input.enrichmentId);
        queryClient.removeQueries({ queryKey: enrichmentCaseQuery(slug, input.enrichmentId).queryKey });
        setOutdated({ login: input.login, message: errorMessage(error, locale) ?? '' });
        decide.reset();
      }
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'review'] }),
        queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'enrichments'] }),
        queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people'] }),
        refreshProfilesReports(queryClient, slug),
      ]);
    },
  });
  const deciding = new Set(
    useMutationState({
      filters: { mutationKey: decisionKey, status: 'pending' },
      // The variables of the mutations of this key are DecisionInput (the mutation above).
      select: (mutation) => (mutation.state.variables as DecisionInput | undefined)?.enrichmentId,
    }),
  );
  const count = queue.data?.counts[filter];
  const pageSize = queue.data?.pageSize;
  const empty = queue.data !== undefined && queue.data.items.length === 0;
  useEffect(() => {
    if (!empty || page === 1 || count === undefined || pageSize === undefined) return;
    setPage(Math.max(1, Math.ceil(count / pageSize)));
  }, [empty, page, count, pageSize]);

  const chips: Array<{ filter: ReviewFilter; label: string }> = [
    { filter: 'all', label: t`All` },
    { filter: 'agent', label: t`Flagged by the agent` },
    { filter: 'server', label: t`Server check` },
    { filter: 'sampled', label: t`Random sample` },
  ];
  const failure = decide.error;
  const bulkAllowed = reviewBulkAllowed({ canRelaunch, isDemo, blocked: project.limit.blockedByLimit });
  const bulkBusy = run !== null || relaunch.isPending;
  const queueReady = queue.data !== undefined && !queue.isPlaceholderData;
  const total = queue.data?.counts[filter] ?? 0;
  const items: ReviewItem[] =
    queue.data === undefined
      ? []
      : [
          ...(askedItem === null ? [] : [askedItem]),
          ...queue.data.items.filter(
            (item) => item.enrichmentId !== askedItem?.enrichmentId && !decided.has(item.enrichmentId),
          ),
        ];

  const selection = { selected, all: allSelected };
  const bulkQueue = { ready: queueReady, busy: bulkBusy, filter, items };
  const selectedCount = allSelected ? items.length : items.filter((item) => selected.has(item.enrichmentId)).length;

  return (
    <main className={pageShell}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h1 className={h1}>
            <Trans>To review</Trans>
          </h1>
          <span className={muted}>
            <Trans>
              Each case shows two reasons: the one the agent gave, and the reason recorded by the server when it checked
              the JSON. The new enrichment stays out of the reports until you validate it; the previous one remains
              visible.
            </Trans>
          </span>
        </div>
        <RelaunchAllButton
          canRelaunch={canRelaunch}
          allowed={bulkAllowed}
          total={total}
          target={relaunchAllTarget({ ready: queueReady, busy: bulkBusy, filter, total })}
          onConfirm={(target) => relaunch.mutate([target])}
        />
      </div>

      <fieldset className={`m-0 w-fit flex-wrap border-0 ${segmentGroup}`} aria-label={t`Filter by reason`}>
        {chips.map((item) => {
          const active = item.filter === filter;
          return (
            <button
              key={item.filter}
              type="button"
              aria-pressed={active}
              className={active ? segmentItemActive : segmentItem}
              onClick={() => {
                setFilter(item.filter);
                setPage(1);
              }}
            >
              {item.label} · {queue.data === undefined ? '…' : number(queue.data.counts[item.filter])}
            </button>
          );
        })}
      </fieldset>

      {outdated === null ? null : <OutdatedNotice {...outdated} onClose={() => setOutdated(null)} />}
      {bulkFeedback === null ? null : (
        <Notice kind={bulkFeedback.kind} onClose={() => setBulkFeedback(null)}>
          <span className={small}>{bulkFeedback.text}</span>
        </Notice>
      )}
      {run === null ? null : (
        <Notice kind="info">
          <span className={small}>
            {t`Bulk action running (${number(bulkRun.data?.done ?? 0)} / ${number(run.expected)})`}
          </span>
        </Notice>
      )}
      {canRelaunch ? (
        <ReviewSelectionBar
          count={selectedCount}
          all={allSelected}
          total={total}
          shown={items.length}
          allowed={bulkAllowed}
          targets={reviewBulkTargets(selection, bulkQueue)}
          onSelectAll={() => setAllSelected(true)}
          onRelaunch={(targets) => relaunch.mutate(targets)}
        />
      ) : null}
      {failure === null || (failure instanceof ApiError && failure.code === 'review_outdated') ? null : (
        <Notice kind="err" onClose={() => decide.reset()}>
          <span className={small}>{errorMessage(failure, locale) ?? t`The action failed.`}</span>
        </Notice>
      )}

      {queue.data === undefined && queue.isError ? (
        <Notice kind="err">
          <span className={small}>
            <Trans>Check your connection, then try again.</Trans>
          </span>
          <Button className="self-start" onClick={() => void queue.refetch()}>
            <Trans>Try again</Trans>
          </Button>
        </Notice>
      ) : queue.data === undefined ? (
        <Skeleton active />
      ) : queue.data.counts[filter] === 0 ? (
        <section className={`${card} flex flex-col items-center gap-1.5 px-4 py-12 text-center`}>
          <span className="text-figure text-primary-text" aria-hidden="true">
            ✓
          </span>
          <span className="font-medium text-base-content">
            <Trans>Nothing to review.</Trans>
          </span>
          <span className={`${muted} ${small}`}>
            <Trans>Enrichments flagged by the agent, by a server check or drawn at random will appear here.</Trans>
          </span>
        </section>
      ) : (
        <ReviewTable
          slug={slug}
          items={items}
          locale={locale}
          reasons={reasons}
          canReview={canReview}
          canRelaunch={canRelaunch}
          isDemo={isDemo}
          open={open}
          onOpen={setOpen}
          deciding={deciding}
          onDecide={(item, decision) => decide.mutate({ enrichmentId: item.enrichmentId, login: item.login, decision })}
          page={page}
          pageSize={queue.data.pageSize}
          total={queue.data.counts[filter]}
          onPage={setPage}
          selection={
            canRelaunch
              ? {
                  selectable: bulkAllowed && queueReady && !bulkBusy,
                  isChecked: (item) => allSelected || selected.has(item.enrichmentId),
                  allChecked: reviewPageChecked(selection, items),
                  onToggleAll: () => {
                    const checked = reviewPageChecked(selection, items);
                    setAllSelected(false);
                    setSelected(checked ? new Set() : new Set(items.map((item) => item.enrichmentId)));
                  },
                  onToggleRow: (item) => {
                    const next = new Set(allSelected ? items.map((entry) => entry.enrichmentId) : selected);
                    if (next.has(item.enrichmentId)) next.delete(item.enrichmentId);
                    else next.add(item.enrichmentId);
                    setAllSelected(false);
                    setSelected(next);
                  },
                }
              : null
          }
        />
      )}

      <ReviewDrawer
        slug={slug}
        items={items}
        openId={open}
        fixture={fixture}
        isDemo={isDemo}
        canReview={canReview}
        canRelaunch={canRelaunch}
        deciding={deciding}
        onOpen={setOpen}
        onDecide={(item, decision) => decide.mutate({ enrichmentId: item.enrichmentId, login: item.login, decision })}
      />
    </main>
  );
}

function OutdatedNotice({ login, message, onClose }: { login: string; message: string; onClose: () => void }) {
  const { t } = useLingui();
  return (
    <Notice kind="err" onClose={onClose}>
      <span className={small}>
        <b className="font-semibold">{t`Case of @${login}`}</b> · {message}
      </span>
    </Notice>
  );
}

interface ReviewTableProps {
  slug: string;
  items: ReviewItem[];
  locale: string;
  reasons: ReturnType<typeof useReasons>;
  canReview: boolean;
  canRelaunch: boolean;
  isDemo: boolean;
  open: number | null;
  onOpen: (enrichmentId: number) => void;
  deciding: ReadonlySet<number | undefined>;
  onDecide: (item: ReviewItem, decision: Decision) => void;
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  /** The column of the boxes of « Relancer » (fiche 15, T15.23): only for the roles that relaunch. */
  selection: {
    selectable: boolean;
    isChecked: (item: ReviewItem) => boolean;
    allChecked: boolean;
    onToggleAll: () => void;
    onToggleRow: (item: ReviewItem) => void;
  } | null;
}

function ReviewTable({
  slug,
  items,
  locale,
  reasons,
  canReview,
  canRelaunch,
  isDemo,
  open,
  onOpen,
  deciding,
  onDecide,
  page,
  pageSize,
  total,
  onPage,
  selection,
}: ReviewTableProps) {
  const { t } = useLingui();
  const shown = useShown();

  const selectColumn: TableColumnsType<ReviewItem> =
    selection === null
      ? []
      : [
          {
            key: 'select',
            width: 44,
            className: 'align-top',
            title: (
              <Checkbox
                aria-label={t`Select all`}
                checked={selection.allChecked}
                disabled={items.length === 0 || !selection.selectable}
                onChange={selection.onToggleAll}
              />
            ),
            render: (_value, item) => {
              const { login } = item;
              return (
                <span data-row-actions="true">
                  <Checkbox
                    aria-label={isDemo ? t`Select case #${String(item.enrichmentId)}` : t`Select the case of @${login}`}
                    checked={selection.isChecked(item)}
                    disabled={!selection.selectable}
                    onChange={() => selection.onToggleRow(item)}
                  />
                </span>
              );
            },
          },
        ];

  const columns: TableColumnsType<ReviewItem> = [
    ...selectColumn,
    {
      key: 'person',
      title: <Trans>Person</Trans>,
      className: 'whitespace-nowrap align-top',
      render: (_value, item) => (
        <Link
          to="/p/$slug/people/$personId"
          params={{ slug, personId: String(item.personId) }}
          className="font-medium text-primary-text"
        >
          {isDemo ? t`Person #${String(item.personId)}` : `@${item.login}`}
        </Link>
      ),
    },
    {
      key: 'reasons',
      title: <Trans>Reasons</Trans>,
      width: 300,
      className: 'align-top',
      render: (_value, item) => {
        const agentReasons = item.agentReasons.map(reasons.agent).join(', ');
        const serverChecks = item.serverReasons.map(reasons.server).join(', ');
        const sampledOnly = item.serverReasons.length === 1 && item.serverReasons[0] === 'sampled';
        // Small alerts that wrap (a long reason no longer stretches the column).
        return (
          <div className="flex flex-col gap-1">
            {agentReasons === '' ? null : (
              <span className={`${reasonNote} border-warning-soft-border bg-warning-soft text-warning-content`}>
                <Trans>Agent: {agentReasons}</Trans>
              </span>
            )}
            {serverChecks === '' ? null : (
              <span
                className={`${reasonNote} ${
                  sampledOnly
                    ? 'border-info-soft-border bg-info-soft text-info-content'
                    : 'border-error-soft-border bg-error-soft text-error-content'
                }`}
              >
                <Trans>Server: {serverChecks}</Trans>
              </span>
            )}
          </div>
        );
      },
    },
    {
      key: 'summary',
      title: <Trans>Summary</Trans>,
      className: 'align-top',
      render: (_value, item) => {
        const sampledOnly = item.serverReasons.length === 1 && item.serverReasons[0] === 'sampled';
        return (
          <div className="flex flex-col gap-1">
            <span>{shown(item.summary)}</span>
            {sampledOnly && item.agentReasons.length === 0 ? (
              <span className={`${small} ${muted}`}>
                <Trans>
                  No reason: drawn at random among the enrichments without a problem, to check the work of the agent now
                  and then.
                </Trans>
              </span>
            ) : null}
          </div>
        );
      },
    },
    {
      key: 'date',
      title: <Trans>Date</Trans>,
      className: 'whitespace-nowrap align-top',
      render: (_value, item) => (
        <span className={`flex flex-col ${muted}`}>
          <span>{relativeTime(item.createdAt, locale)}</span>
          <span>{item.modelDeclared ?? '—'}</span>
        </span>
      ),
    },
    {
      key: 'actions',
      title: <Trans>Actions</Trans>,
      align: 'right',
      className: 'whitespace-nowrap align-top',
      render: (_value, item) => {
        const pending = deciding.has(item.enrichmentId);
        return (
          <div className="inline-flex items-center justify-end gap-1.5" data-row-actions="true">
            {canReview ? (
              <Tooltip title={t`Correct`}>
                <LinkButton
                  to="/p/$slug/people/$personId"
                  params={{ slug, personId: String(item.personId) }}
                  size="small"
                  color="default"
                  variant="text"
                  icon={<EditOutlined />}
                  aria-label={t`Correct`}
                />
              </Tooltip>
            ) : null}
            {canRelaunch ? (
              <Popconfirm
                placement="bottomRight"
                title={t`Relaunch the agent?`}
                description={t`The case will be queued again for enrichment.`}
                okText={t`Relaunch`}
                cancelText={t`Cancel`}
                disabled={pending}
                onConfirm={() => onDecide(item, 'relaunch')}
              >
                <Tooltip title={t`Relaunch the agent`}>
                  <Button
                    size="small"
                    type="text"
                    icon={<ReloadOutlined />}
                    aria-label={t`Relaunch the agent`}
                    disabled={pending}
                  />
                </Tooltip>
              </Popconfirm>
            ) : null}
            {canReview ? (
              <Popconfirm
                placement="bottomRight"
                title={t`Hide this enrichment?`}
                description={t`This enrichment will stay out of the reports.`}
                okText={t`Hide`}
                okButtonProps={{ danger: true }}
                cancelText={t`Cancel`}
                disabled={pending}
                onConfirm={() => onDecide(item, 'hide')}
              >
                <Tooltip title={t`Hide`}>
                  <Button
                    size="small"
                    type="text"
                    icon={<EyeInvisibleOutlined />}
                    aria-label={t`Hide`}
                    disabled={pending}
                  />
                </Tooltip>
              </Popconfirm>
            ) : null}
            {canReview ? (
              <Popconfirm
                placement="bottomRight"
                title={t`Validate this enrichment?`}
                description={t`This enrichment will become visible in the reports.`}
                okText={t`Validate`}
                cancelText={t`Cancel`}
                disabled={pending}
                onConfirm={() => onDecide(item, 'validate')}
              >
                <Button size="small" type="primary" disabled={pending}>
                  <Trans>Validate</Trans>
                </Button>
              </Popconfirm>
            ) : null}
          </div>
        );
      },
    },
  ];

  return (
    <section className={`${card} overflow-hidden !p-0`}>
      <Table<ReviewItem>
        size="middle"
        rowKey="enrichmentId"
        dataSource={items}
        columns={columns}
        pagination={false}
        scroll={{ x: 880 }}
        rowClassName={(item) => (item.enrichmentId === open ? 'bg-primary-soft' : '')}
        onRow={(item) => {
          const { login } = item;
          return {
            'aria-label': isDemo ? t`Case #${String(item.enrichmentId)}` : t`Case of @${login}`,
            className: 'cursor-pointer',
            // Reachable with the keyboard: Enter opens the case; the drawer gives the focus back here when it closes.
            tabIndex: 0,
            onKeyDown: (event) => {
              if (event.key !== 'Enter' || event.target !== event.currentTarget) return;
              event.preventDefault();
              onOpen(item.enrichmentId);
            },
            onClick: (event) => {
              if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
              if (
                event.target instanceof Element &&
                event.target.closest('a, button, input, label, [data-row-actions="true"]') !== null
              )
                return;
              if (window.getSelection()?.toString() !== '') return;
              onOpen(item.enrichmentId);
            },
          };
        }}
      />
      {total > pageSize ? (
        <div className="px-4 py-3">
          <Pager
            page={page}
            pageSize={pageSize}
            total={total}
            onPage={onPage}
            line={({ from, to, total: itemTotal }) => {
              const total = itemTotal;
              return t`${from}–${to} of ${total}`;
            }}
          />
        </div>
      ) : null}
    </section>
  );
}

const NO_MOTION = { motionAppear: false, motionEnter: false, motionLeave: false } as const;
const NO_MOTION_THEME = { token: { motion: false } } as const;

/**
 * The dossier of a case in a drawer (redesign of 2026-11-30): previous and next case of the list, the dossier read
 * by fact, and the decisions at the foot. « Validate and next » validates and opens the following case.
 */
/**
 * Case drawer of À revoir (fiche 15, #131), motion off. Its shell stays mounted so antd gives the focus back on close;
 * it closes as soon as the project becomes blocked by the limit (`identite-graphique.md` §4.10, #132).
 */
export function ReviewDrawer({
  slug,
  items,
  openId,
  fixture,
  isDemo,
  canReview,
  canRelaunch,
  deciding,
  onOpen,
  onDecide,
}: {
  slug: string;
  items: ReviewItem[];
  openId: number | null;
  fixture: boolean;
  isDemo: boolean;
  canReview: boolean;
  canRelaunch: boolean;
  deciding: ReadonlySet<number | undefined>;
  onOpen: (enrichmentId: number | null) => void;
  onDecide: (item: ReviewItem, decision: Decision) => void;
}) {
  const { t } = useLingui();
  const { project } = useProject();
  const blocked = project.limit.blockedByLimit;
  const reasons = useReasons();
  const index = items.findIndex((item) => item.enrichmentId === openId);
  const item = index === -1 || blocked ? null : (items[index] ?? null);
  useEffect(() => {
    if (openId !== null && blocked) onOpen(null);
  }, [openId, blocked, onOpen]);
  const detail = useQuery({ ...enrichmentCaseQuery(slug, openId ?? 0), enabled: item !== null });
  const previous = index > 0 ? items[index - 1] : undefined;
  const next = index !== -1 ? items[index + 1] : undefined;
  const pending = item !== null && deciding.has(item.enrichmentId);
  const summaryHits = detail.data === undefined ? [] : fieldFindings(detail.data, 'summary');
  const confidence = (level: 'high' | 'medium' | 'low') =>
    level === 'high' ? t`high confidence` : level === 'medium' ? t`medium confidence` : t`low confidence`;
  // After a decision the case leaves the list: open the following one, else the one before, else close.
  const decideAndMove = (decision: Decision) => {
    if (item === null) return;
    const after = next ?? previous;
    onDecide(item, decision);
    onOpen(after === undefined ? null : after.enrichmentId);
  };
  const position = index + 1;
  const total = items.length;
  // The case shown last, to give the focus back to its row when the drawer closes.
  const lastShown = useRef<number | null>(null);
  if (item !== null) lastShown.current = item.enrichmentId;
  const agentReasons = item === null ? '' : item.agentReasons.map(reasons.agent).join(', ');
  const serverChecks = item === null ? '' : item.serverReasons.map(reasons.server).join(', ');

  return (
    <ConfigProvider theme={NO_MOTION_THEME}>
      <Drawer
        open={item !== null}
        onClose={() => onOpen(null)}
        afterOpenChange={(opened) => {
          if (opened || lastShown.current === null) return;
          document.querySelector<HTMLElement>(`tr[data-row-key="${String(lastShown.current)}"]`)?.focus();
        }}
        size="min(720px, 92vw)"
        push={false}
        destroyOnHidden
        closable={{ 'aria-label': t`Close` }}
        motion={NO_MOTION}
        maskMotion={NO_MOTION}
        styles={{ body: { background: palette.base200 } }}
        title={
          item === null ? null : (
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-title font-semibold text-base-content">
                {isDemo ? t`Person #${String(item.personId)}` : `@${item.login}`}
              </span>
              <span className="flex flex-wrap items-center gap-1 font-normal">
                {item.agentReasons.length === 0 ? null : (
                  <span className={tagGold}>
                    <Trans>Agent: {agentReasons}</Trans>
                  </span>
                )}
                {item.serverReasons.length === 0 ? null : (
                  <span
                    className={
                      item.serverReasons.length === 1 && item.serverReasons[0] === 'sampled' ? tagBlue : tagRed
                    }
                  >
                    <Trans>Server: {serverChecks}</Trans>
                  </span>
                )}
              </span>
              {detail.data === undefined ? null : (
                <span className={`flex flex-wrap items-center gap-1.5 font-normal ${small} ${muted}`}>
                  {`${t`Configuration v${String(detail.data.configVersion)}`} · ${confidence(detail.data.confidence)} · ${detail.data.modelDeclared ?? t`model declared by the agent`}`}
                  {summaryHits.map((code) => (
                    <span key={code} className={tagRed}>
                      {reasons.server(code)}
                    </span>
                  ))}
                </span>
              )}
            </span>
          )
        }
        extra={
          item === null ? null : (
            <span className="inline-flex items-center gap-1">
              <Button
                size="small"
                type="text"
                icon={<LeftOutlined />}
                aria-label={t`Previous case`}
                disabled={previous === undefined}
                onClick={() => previous !== undefined && onOpen(previous.enrichmentId)}
              />
              <span
                className={`${small} ${muted} px-1 tabular-nums`}
              >{t`${String(position)} of ${String(total)}`}</span>
              <Button
                size="small"
                type="text"
                icon={<RightOutlined />}
                aria-label={t`Next case`}
                disabled={next === undefined}
                onClick={() => next !== undefined && onOpen(next.enrichmentId)}
              />
            </span>
          )
        }
        footer={
          item === null || (!canReview && !canRelaunch) ? null : (
            <div className="flex flex-wrap items-center justify-between gap-2 py-1">
              <span className="flex flex-wrap gap-2">
                {canReview ? (
                  <LinkButton
                    to="/p/$slug/people/$personId"
                    params={{ slug, personId: String(item.personId) }}
                    color="default"
                    variant="text"
                    icon={<EditOutlined />}
                  >
                    <Trans>Correct</Trans>
                  </LinkButton>
                ) : null}
                {canRelaunch ? (
                  <Popconfirm
                    placement="top"
                    title={t`Relaunch the agent?`}
                    description={t`The case will be queued again for enrichment.`}
                    okText={t`Relaunch`}
                    cancelText={t`Cancel`}
                    disabled={pending}
                    onConfirm={() => decideAndMove('relaunch')}
                  >
                    <Button type="text" icon={<ReloadOutlined />} disabled={pending}>
                      <Trans>Relaunch the agent</Trans>
                    </Button>
                  </Popconfirm>
                ) : null}
                {canReview ? (
                  <Popconfirm
                    placement="top"
                    title={t`Hide this enrichment?`}
                    description={t`This enrichment will stay out of the reports.`}
                    okText={t`Hide`}
                    okButtonProps={{ danger: true }}
                    cancelText={t`Cancel`}
                    disabled={pending}
                    onConfirm={() => decideAndMove('hide')}
                  >
                    <Button type="text" icon={<EyeInvisibleOutlined />} disabled={pending}>
                      <Trans>Hide</Trans>
                    </Button>
                  </Popconfirm>
                ) : null}
              </span>
              {canReview ? (
                <Button type="primary" disabled={pending} onClick={() => decideAndMove('validate')}>
                  {next === undefined && previous === undefined ? (
                    <Trans>Validate</Trans>
                  ) : (
                    <Trans>Validate and next</Trans>
                  )}
                </Button>
              ) : null}
            </div>
          )
        }
      >
        {item === null ? null : detail.data === undefined ? (
          detail.isError ? (
            <Notice kind="err">
              <span className={small}>{t`The action failed.`}</span>
            </Notice>
          ) : (
            <Skeleton active />
          )
        ) : (
          <CaseDossier key={item.enrichmentId} view={detail.data} fixture={fixture} />
        )}
      </Drawer>
    </ConfigProvider>
  );
}
