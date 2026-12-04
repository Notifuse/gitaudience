import {
  type BulkActionView,
  type BulkTarget,
  errorCatalog,
  type PeopleFilter,
  peopleFilterSchema,
  roleAllows,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, type SelectProps } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { pageShell } from '../../components/ui.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { bulkOutcome, bulkPoll, bulkTarget } from '../../people/bulk.js';
import {
  builtInSegments,
  cleared,
  exportHref,
  isEmptyFilter,
  type ListSearch,
  listQuery,
  sameFilter,
  scoresUnlocked,
  sortProfileId,
  withFilter,
} from '../../people/list.js';
import { segmentReason } from '../../people/segments.js';
import { useProject } from '../../projects/context.js';
import {
  compareReposQuery,
  configQuery,
  enrichmentProgressQuery,
  labelsQuery,
  peopleQuery,
  profilesNavQuery,
  projectQueryKey,
  refreshProfilesReports,
  savedFiltersQuery,
} from '../../projects/queries.js';
import { modalBoxShadow } from '../../theme/antd.js';
import { activeProfiles } from './list-filters.js';
import { BulkLabelModal, ExportModal, SaveSegmentModal } from './list-modals.js';
import { StargazersFilterBar } from './StargazersFilterBar.js';
import { StargazersTable } from './StargazersTable.js';
import { badge, chip, chipBad, chipOn, h1, muted, Notice, small, useDates, useShown } from './ui.js';

type Feedback =
  | { kind: 'ok'; text: string }
  | { kind: 'warn'; text: string }
  | { kind: 'err'; text: string }
  | { kind: 'info'; text: string };

export function StargazersPage({ search, onSearch }: { search: ListSearch; onSearch: (next: ListSearch) => void }) {
  const { slug, project, isDemo } = useProject();
  const { t, i18n } = useLingui();
  const { number } = useDates();
  const shown = useShown();
  const client = useQueryClient();
  const filter: PeopleFilter = search.filter ?? {};
  const query = listQuery(search);
  const list = useQuery(peopleQuery(slug, query));
  const me = useQuery(meQuery);
  const config = useQuery(configQuery(slug));
  const repos = useQuery(compareReposQuery(slug, project.githubAppConnected));
  const labels = useQuery(labelsQuery(slug));
  const saved = useQuery(savedFiltersQuery(slug));
  const progress = useQuery(enrichmentProgressQuery(slug));
  const profilesNav = useQuery({
    ...profilesNavQuery(slug),
    enabled: !project.limit.blockedByLimit,
  });
  const curator = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'curate');
  const unlocked = scoresUnlocked(progress.data);
  const projectHasEnriched = (progress.data?.enriched ?? 0) > 0;
  const scoredProfileIds = new Set(
    (profilesNav.data?.profiles ?? [])
      .filter((item) => item.high + item.medium + item.low + item.unknown + item.stale > 0)
      .map((item) => item.profileId),
  );
  const profilesUnlocked = unlocked || scoredProfileIds.size > 0;

  const [q, setQ] = useState(search.q ?? '');
  const [tip, setTip] = useState<number | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [allSelected, setAllSelected] = useState(false);
  const [modal, setModal] = useState<'' | 'export' | 'save' | 'label'>('');
  const [saveChips, setSaveChips] = useState<readonly string[]>([]);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [run, setRun] = useState<{ runId: number; expected: number } | null>(null);
  const [labelTarget, setLabelTarget] = useState<BulkTarget | null>(null);

  useEffect(() => setQ(search.q ?? ''), [search.q]);
  useEffect(() => {
    if (q === (search.q ?? '')) return;
    const timer = setTimeout(() => {
      const { q: _q, page: _page, ...rest } = search;
      onSearch(q.trim() === '' ? rest : { ...rest, q });
    }, 300);
    return () => clearTimeout(timer);
  }, [q, search, onSearch]);
  const listKey = query.toString();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selection belongs to one list (its query)
  useEffect(() => {
    setSelected(new Set());
    setAllSelected(false);
  }, [listKey]);
  const data = list.data;
  useEffect(() => {
    if (data === undefined || data.items.length > 0 || data.total === 0 || data.pages === 0) return;
    if ((search.page ?? 1) > data.pages) onSearch({ ...search, page: data.pages });
  }, [data, search, onSearch]);
  const deleted = search.deleted;
  useEffect(() => {
    if (deleted !== undefined) {
      const login = deleted;
      setFeedback({ kind: 'ok', text: t`Profile of @${login} deleted.` });
    }
  }, [deleted, t]);

  const bulkRun = useQuery({
    queryKey: [...projectQueryKey(slug), 'people', 'bulk', run?.runId],
    queryFn: () => api.bulkRun(slug, run?.runId ?? 0),
    enabled: run !== null,
    retry: false,
    refetchInterval: (current) => bulkPoll(current.state.data, current.state.error),
  });
  const outcome = run === null ? null : bulkOutcome(bulkRun.data, bulkRun.error);
  useEffect(() => {
    if (outcome === null) return;
    setRun(null);
    setFeedback(
      outcome === 'complete'
        ? { kind: 'ok', text: t`Bulk action finished.` }
        : { kind: 'err', text: t`The bulk action failed.` },
    );
    void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people'] });
    void refreshProfilesReports(client, slug);
  }, [outcome, client, slug, t]);

  const profiles = activeProfiles(config.data);
  const compared = repos.data?.items ?? [];
  const published = config.data?.published?.config.facts ?? [];
  const sortProfile = sortProfileId(search.sort);
  const sortedBy = sortProfile === null ? null : (profiles.find((profile) => profile.id === sortProfile) ?? null);

  const change = (next: PeopleFilter) => onSearch(withFilter(search, next));
  const refused = list.error instanceof ApiError && list.error.code === 'validation';
  const total = data?.total ?? 0;
  const page = search.page ?? 1;
  const items = refused ? [] : (data?.items ?? []);

  const bulk = useMutation({
    mutationFn: ({
      action,
      target,
      label,
    }: {
      action: 'label' | 'relaunch' | 'suspect';
      target: BulkTarget;
      label?: string;
    }) =>
      action === 'label'
        ? api.bulkLabel(slug, { target, label: label ?? '' })
        : action === 'relaunch'
          ? api.bulkRelaunch(slug, target)
          : api.bulkSuspect(slug, target),
    onSuccess: (view: BulkActionView) => {
      setModal('');
      setSelected(new Set());
      setAllSelected(false);
      if (view.mode === 'page') {
        setFeedback({ kind: 'ok', text: t`Bulk action finished.` });
        void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people'] });
        void refreshProfilesReports(client, slug);
      } else if (view.expected === 0) {
        setFeedback({ kind: 'info', text: t`No one to process.` });
      } else {
        setFeedback(null);
        setRun({ runId: view.runId, expected: view.expected });
      }
    },
  });
  const save = useMutation({
    mutationFn: (name: string) => api.createSavedFilter(slug, { name, filter }),
    onSuccess: (view) => {
      setModal('');
      void client.invalidateQueries({ queryKey: savedFiltersQuery(slug).queryKey });
      setFeedback(
        view.problems.length > 0
          ? { kind: 'warn', text: t`Segment saved, but it refers to removed items: it will not be applied.` }
          : { kind: 'ok', text: t`Segment saved.` },
      );
    },
  });
  const exporting = useRef<AbortController | null>(null);
  const exportRun = useMutation({
    mutationFn: ({ emails, signal }: { emails: boolean; signal: AbortSignal }) =>
      api.exportCsv(exportHref(slug, search, emails), signal),
    onSuccess: (file, { signal }) => {
      if (signal.aborted) return;
      exporting.current = null;
      const url = URL.createObjectURL(file);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `gitaudience-${slug}-stargazers.csv`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setModal('');
    },
  });
  useEffect(() => () => exporting.current?.abort(), []);
  const closeExport = () => {
    exporting.current?.abort();
    exporting.current = null;
    exportRun.reset();
    setModal('');
  };
  const startExport = (emails: boolean) => {
    exporting.current?.abort();
    const controller = new AbortController();
    exporting.current = controller;
    exportRun.mutate({ emails, signal: controller.signal });
  };
  const ready = data !== undefined && !list.isPlaceholderData && !refused;
  const busy = run !== null || bulk.isPending;
  const target = bulkTarget(
    { selected, all: allSelected },
    { ready, pageIds: items.map((item) => item.personId), filter, q: search.q, busy },
  );

  // ---------- segments ----------
  const counts = saved.data?.builtinCounts;
  const builtinLabel = (key: (typeof builtInSegments)[number]['key']) =>
    key === 'all' ? t`All` : key === 'toReview' ? t`To review` : t`Pending`;
  const segmentLabels = {
    facts: published,
    removedFacts: config.data?.removedFacts ?? [],
    removedOptions: config.data?.removedOptions ?? [],
    profiles: config.data?.profiles ?? [],
  };
  const reasonText = (problems: Parameters<typeof segmentReason>[0]): string => {
    const reason = segmentReason(problems, segmentLabels);
    if (reason === null) return '';
    if (reason.kind === 'unreadable') return t`This segment can no longer be read.`;
    if (reason.kind === 'removed_email') return t`The segment refers to a removed address.`;
    const detail = reason.items
      .map((item) => {
        switch (item.kind) {
          case 'fact':
            return t`${shown(item.label)} (removed)`;
          case 'option': {
            const factLabel = shown(item.factLabel);
            const option = t`${shown(item.label)} (removed)`;
            return t`${factLabel}: ${option}`;
          }
          case 'profile': {
            const name = item.name;
            return t`target profile ${name} (archived)`;
          }
          case 'repo':
            return t`a repository that is no longer followed`;
        }
        return '';
      })
      .join(' ; ');
    return t`The filter refers to removed items (${detail})`;
  };

  const hasStructuredFilter = !isEmptyFilter(filter);
  const matchesExistingSegment =
    builtInSegments.some((segment) => sameFilter(filter, segment.filter)) ||
    (saved.data?.items ?? []).some(
      (segment) => segment.problems.length === 0 && segment.filter !== null && sameFilter(filter, segment.filter),
    );
  const canSaveSegment = hasStructuredFilter && !refused && saved.data !== undefined && !matchesExistingSegment;

  // ---------- selection ----------
  const pageIds = items.map((item) => item.personId);
  const selectedCount = allSelected ? pageIds.length : pageIds.filter((id) => selected.has(id)).length;
  const allChecked = pageIds.length > 0 && selectedCount === pageIds.length;
  const toggleRow = (id: number) => {
    setAllSelected(false);
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  const profileSortOptions = profiles.map((item) => {
    const profile = item.name;
    const allowed = unlocked || scoredProfileIds.has(item.id);
    return {
      value: `profile:${item.id}`,
      label: t`Sort: score for ${profile}`,
      title: allowed ? undefined : t`After the enrichment`,
      disabled: !allowed,
    };
  });
  const sortOptions: SelectProps['options'] = [
    { value: 'first_star', label: t`Sort: first star, newest first` },
    ...(!profilesUnlocked && progress.data?.enriched === 0 && profiles.length > 0
      ? [{ label: t`Sort by score: after the enrichment`, options: profileSortOptions }]
      : profileSortOptions),
  ];

  const profileName = sortedBy?.name ?? '';
  const countLine =
    sortedBy === null ? (
      <Plural
        value={total}
        one="# person in this segment · sort: first star, newest first"
        other="# people in this segment · sort: first star, newest first"
      />
    ) : (
      <Plural
        value={total}
        one={`# person in this segment · sort: score for ${profileName}`}
        other={`# people in this segment · sort: score for ${profileName}`}
      />
    );

  return (
    <main className={pageShell}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h1 className={h1}>
            <Trans>Stargazers</Trans>
          </h1>
          <span className={muted}>{data === undefined || refused ? '\u00A0' : countLine}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="primary"
            ghost
            onClick={() => {
              exportRun.reset();
              setModal('export');
            }}
          >
            <Trans>Export CSV</Trans>
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className={`${muted} mr-1`}>
          <Trans>Segments</Trans>
        </span>
        {builtInSegments.map((segment) => {
          const on = sameFilter(filter, segment.filter) && (search.q ?? '') === '';
          return (
            <button
              key={segment.key}
              type="button"
              className={on ? chipOn : chip}
              aria-pressed={on}
              onClick={() => onSearch(withFilter({ ...search, q: undefined }, segment.filter))}
            >
              {builtinLabel(segment.key)}
              <span className={`${small} ${on ? 'text-primary-content' : muted} tabular-nums`}>
                {counts === undefined ? '…' : number(counts[segment.key])}
              </span>
            </button>
          );
        })}
        {(saved.data?.items ?? []).map((segment) => {
          const bad = segment.problems.length > 0;
          const applicable = segment.filter === null ? null : peopleFilterSchema.safeParse(segment.filter);
          const on = !bad && segment.filter !== null && sameFilter(filter, segment.filter);
          return (
            <span key={segment.id} className="relative inline-flex">
              <button
                type="button"
                className={bad ? chipBad : on ? chipOn : chip}
                aria-pressed={on}
                aria-describedby={bad && tip === segment.id ? `segment-reason-${segment.id}` : undefined}
                onClick={() => {
                  if (bad || applicable === null || !applicable.success) setTip(tip === segment.id ? null : segment.id);
                  else onSearch(withFilter({ ...search, q: undefined }, applicable.data));
                }}
              >
                {shown(segment.name)}
                {bad ? (
                  <span className={badge}>
                    <Trans>Invalid</Trans>
                  </span>
                ) : (
                  <span className={`${small} ${on ? 'text-primary-content' : muted} tabular-nums`}>
                    {segment.count === null ? '—' : number(segment.count)}
                  </span>
                )}
              </button>
              {bad && tip === segment.id ? (
                <span
                  role="tooltip"
                  id={`segment-reason-${segment.id}`}
                  className="absolute top-[calc(100%+6px)] left-0 z-30 box-border w-max max-w-[280px] rounded-box bg-neutral px-2 py-1.5 text-body text-base-100"
                  style={{ boxShadow: modalBoxShadow }}
                >
                  {reasonText(segment.problems)}
                </span>
              ) : null}
            </span>
          );
        })}
      </div>

      <StargazersFilterBar
        q={q}
        onQChange={setQ}
        filter={filter}
        onFilterChange={change}
        onClearAll={() => {
          setQ('');
          onSearch(cleared(search));
        }}
        canSaveSegment={canSaveSegment}
        onSaveSegment={(chipLabels) => {
          if (isDemo) {
            const loc = normalizeConsoleLocale(i18n.locale);
            setFeedback({ kind: 'warn', text: errorCatalog.demo_read_only.message[loc] });
            return;
          }
          setSaveChips(chipLabels);
          save.reset();
          setModal('save');
        }}
        config={config.data}
        compareRepos={compared}
        labels={labels.data?.items ?? []}
        projectHasEnriched={projectHasEnriched}
        profilesUnlocked={profilesUnlocked}
        sortOptions={sortOptions}
        sortSelectedKey={sortedBy === null ? 'first_star' : `profile:${sortedBy.id}`}
        onSortSelect={(key) => {
          const { sort: _sort, page: _page, ...rest } = search;
          onSearch(key === 'first_star' ? rest : { ...rest, sort: key });
        }}
      />

      {feedback === null ? null : (
        <Notice
          kind={feedback.kind}
          onClose={() => {
            setFeedback(null);
            if (search.deleted !== undefined) {
              const { deleted: _deleted, ...rest } = search;
              onSearch(rest);
            }
          }}
        >
          <span>{feedback.text}</span>
        </Notice>
      )}
      {run === null ? null : (
        <Notice kind="info">
          <span>{t`Bulk action running (${number(bulkRun.data?.done ?? 0)} / ${number(run.expected)})`}</span>
        </Notice>
      )}
      {bulk.error === null || modal === 'label' ? null : (
        <Notice kind="err" onClose={() => bulk.reset()}>
          <span>{t`The action failed.`}</span>
        </Notice>
      )}

      {selectedCount > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-box bg-neutral px-4 py-2.5 text-base-100">
          <span className="font-medium">
            {allSelected ? (
              t`All ${number(total)} results selected`
            ) : (
              <Plural value={selectedCount} one="# selected on this page" other="# selected on this page" />
            )}
          </span>
          {allSelected || total <= items.length ? null : (
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-caption font-medium text-base-100 underline hover:text-base-100"
              disabled={!ready || busy}
              onClick={() => setAllSelected(true)}
            >
              {t`Select all ${number(total)} results`}
            </button>
          )}
          <Button
            size="small"
            ghost
            disabled={target === null}
            onClick={() => {
              bulk.reset();
              setLabelTarget(target);
              setModal('label');
            }}
          >
            <Trans>Add a label</Trans>
          </Button>
          {curator ? (
            <>
              <Button
                size="small"
                ghost
                disabled={target === null}
                onClick={() => target !== null && bulk.mutate({ action: 'relaunch', target })}
              >
                <Trans>Relaunch enrichment</Trans>
              </Button>
              <Button
                size="small"
                ghost
                disabled={target === null}
                onClick={() => target !== null && bulk.mutate({ action: 'suspect', target })}
              >
                <Trans>Mark as suspect</Trans>
              </Button>
              <span className={`${small} text-base-100`}>
                <Trans>Relaunch and mark as suspect: owner</Trans>
              </span>
            </>
          ) : null}
        </div>
      ) : null}

      <StargazersTable
        mode="full"
        slug={slug}
        isDemo={isDemo}
        data={data}
        isError={list.isError}
        error={list.error}
        onRetry={() => void list.refetch()}
        page={page}
        onPage={(next) => onSearch({ ...search, page: next })}
        filter={filter}
        config={config.data}
        compared={compared}
        sortedBy={sortedBy}
        selection={{
          selected,
          allSelected,
          ready,
          busy,
          allChecked,
          onToggleAll: () => {
            setAllSelected(false);
            setSelected(allChecked ? new Set() : new Set(pageIds));
          },
          onToggleRow: toggleRow,
        }}
        onClearFilters={() => onSearch(cleared(search))}
        onClearAll={() => onSearch({})}
      />

      {modal === 'export' ? (
        <ExportModal
          slug={slug}
          limit={project.limit}
          checking={exportRun.isPending}
          error={exportRun.error}
          onCancel={closeExport}
          onDownload={startExport}
        />
      ) : null}
      {modal === 'save' ? (
        <SaveSegmentModal
          chips={saveChips}
          saving={save.isPending}
          error={save.error}
          onCancel={() => setModal('')}
          onSave={(name) => save.mutate(name)}
        />
      ) : null}
      {modal === 'label' ? (
        <BulkLabelModal
          saving={bulk.isPending}
          error={bulk.error}
          onCancel={() => setModal('')}
          onApply={(label) => labelTarget !== null && bulk.mutate({ action: 'label', target: labelTarget, label })}
        />
      ) : null}
    </main>
  );
}
