import type { CompareRepoListView, CompareRepoView, OverlapView } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Popover } from 'antd';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { pageShell } from '../../components/ui.js';
import { useProject } from '../../projects/context.js';
import { compareReposQuery, compareReposQueryKey, overlapQuery as overlapReportQuery } from '../../projects/queries.js';
import { shortName } from '../../reports/dashboard.js';
import {
  OVERLAP_COMPARE_MAX,
  type OverlapQuery,
  type OverlapSearch,
  overlapQuery,
  toggledCompareRepos,
} from '../../reports/overlap.js';
import { reportState } from '../../reports/repo.js';
import { chip, chipOn, h1 } from '../people/ui.js';
import { Intersections, OverlapPeople, OverlapRoles, TopRepos } from './overlap-sections.js';
import { COMPARE_REPO_COLOR, OWN_REPO_COLOR } from './RepoPage.js';
import { StargazersDrawer, type StargazersSlice } from './StargazersDrawer.js';
import {
  CardLoading,
  card,
  DescriptionsAsTips,
  Empty,
  LoadFailure,
  muted,
  ReportCard,
  small,
  useNumbers,
} from './ui.js';

/**
 * Overlap between repositories (fiche 18, v17, #149):
 * The pivot is always the project's own repository; the user toggles up to 11
 * comparison repositories (`OVERLAP_REPOS_MAX - 1`, 12 repositories total).
 */
export function OverlapPage({ search, onSearch }: { search: OverlapSearch; onSearch: (next: OverlapSearch) => void }) {
  const { slug, project } = useProject();
  const { n } = useNumbers();
  const queryClient = useQueryClient();
  const compareRepos = useQuery(compareReposQuery(slug, project.githubAppConnected));
  const comparisons = compareRepos.data?.items ?? [];
  const compareIds = comparisons.map((repo) => repo.id);
  const query = compareRepos.data === undefined ? null : overlapQuery(search, compareIds);
  const report = useQuery({
    ...overlapReportQuery(slug, query?.repos ?? [], query?.selected),
    enabled: query !== null,
  });
  const state = query === null ? 'loading' : reportState(report);
  const gone = state === 'gone';
  const reportKey = overlapReportQuery(slug, query?.repos ?? [], query?.selected).queryKey;
  const reread = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: compareReposQueryKey(slug) });
    const fresh = queryClient.getQueryData<CompareRepoListView>(compareReposQueryKey(slug));
    const next =
      fresh === undefined
        ? null
        : overlapQuery(
            search,
            fresh.items.map((item) => item.id),
          );
    if (
      next !== null &&
      overlapReportQuery(slug, next.repos, next.selected).queryKey.join('|') === reportKey.join('|')
    ) {
      await queryClient.refetchQueries({ queryKey: reportKey, exact: true });
    }
  }, [queryClient, reportKey, search, slug]);
  const rereadFor = useRef<string | null>(null);
  const key = reportKey.join('|');
  useEffect(() => {
    if (!gone || rereadFor.current === key) return;
    rereadFor.current = key;
    void reread();
  }, [gone, key, reread]);
  const [slice, setSlice] = useState<StargazersSlice | null>(null);
  const closeSlice = useCallback(() => setSlice(null), []);
  const selectionResetKey = `${slug}|${query?.repos.join(',') ?? ''}|${query?.selected ?? ''}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: close the preview drawer when the project or overlap selection changes
  useEffect(() => {
    setSlice(null);
  }, [selectionResetKey]);
  const view = state === 'report' && query !== null ? report.data : undefined;

  const write = (next: OverlapQuery) =>
    onSearch({
      repos: next.repos,
      ...(next.selected === undefined ? {} : { selected: next.selected }),
    });

  return (
    <DescriptionsAsTips.Provider value={true}>
      <main className={pageShell}>
        <div className="flex flex-col gap-0.5">
          <h1 className={h1}>
            <Trans>Audience overlap</Trans>
          </h1>
          <span className={muted}>
            <Trans>
              Which share of the audience of your repository also stars the others, in which order, and who these people
              are
            </Trans>
          </span>
        </div>

        {compareRepos.data === undefined ? (
          compareRepos.isError ? (
            <LoadFailure error={compareRepos.error} onRetry={() => void compareRepos.refetch()} />
          ) : (
            <section className={card}>
              <CardLoading />
            </section>
          )
        ) : comparisons.length === 0 ? (
          <section className={card}>
            <Empty>
              <span>
                <Trans>
                  No comparison repository yet: add one in{' '}
                  <Link to="/p/$slug/settings/competitors" params={{ slug }} className="text-primary-text">
                    Settings › Compared repos
                  </Link>{' '}
                  or click “Compare” below.
                </Trans>
              </span>
            </Empty>
          </section>
        ) : query === null ? null : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className={`${muted} mr-1`}>
                <Trans>Compared repositories</Trans>
              </span>
              {comparisons.map((repo) => {
                const on = query.repos.includes(repo.id);
                const full = !on && query.repos.length >= OVERLAP_COMPARE_MAX;
                return (
                  <button
                    key={repo.id}
                    type="button"
                    className={`${on ? chipOn : chip} ${full ? 'cursor-not-allowed opacity-45' : ''}`}
                    aria-pressed={on}
                    aria-disabled={full}
                    onClick={() => {
                      const nextRepos = toggledCompareRepos(query.repos, repo.id);
                      if (nextRepos !== null) onSearch({ repos: nextRepos });
                    }}
                  >
                    {!repo.lookupPending && repo.overlap === null ? (
                      (() => {
                        const name = shortName(repo.fullName);
                        return <NotFoundYet repo={name} />;
                      })()
                    ) : (
                      <>
                        {shortName(repo.fullName)}
                        {repo.stargazerCount === null ? null : (
                          <span className={`${small} ${on ? 'text-primary-content' : muted} tabular-nums`}>
                            {n(repo.stargazerCount)}
                          </span>
                        )}
                      </>
                    )}
                  </button>
                );
              })}
              {query.repos.length >= OVERLAP_COMPARE_MAX ? (
                <span className={`${small} ${muted}`}>
                  <Trans>{OVERLAP_COMPARE_MAX} comparison repositories at most.</Trans>
                </span>
              ) : null}
            </div>

            {view === undefined ? (
              state === 'gone' || state === 'failure' ? (
                <LoadFailure error={report.error} onRetry={() => void reread()} />
              ) : (
                <section className={card}>
                  <CardLoading />
                </section>
              )
            ) : (
              <OverlapBody
                view={view}
                query={query}
                comparisons={comparisons}
                busy={report.isPlaceholderData}
                onQuery={write}
                onOpenSlice={setSlice}
              />
            )}
          </>
        )}
        <TopRepos />
        <StargazersDrawer slice={slice} onClose={closeSlice} />
      </main>
    </DescriptionsAsTips.Provider>
  );
}

function OverlapBody(props: {
  view: OverlapView;
  query: OverlapQuery;
  comparisons: readonly CompareRepoView[];
  busy: boolean;
  onQuery: (query: OverlapQuery) => void;
  onOpenSlice: (slice: StargazersSlice) => void;
}) {
  const { view, query } = props;
  const hasQuerySelection = query.selected !== undefined;
  const hasLoadedSelection = hasQuerySelection && view.selection !== null;
  return (
    <>
      {hasQuerySelection ? (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(440px,100%),1fr))] gap-6">
          <Intersections
            view={view}
            query={query}
            comparisons={props.comparisons}
            busy={props.busy}
            onSelect={(selected) => props.onQuery({ ...query, selected })}
          />
          {hasLoadedSelection ? <OverlapRoles view={view} busy={props.busy} onOpenSlice={props.onOpenSlice} /> : null}
        </div>
      ) : null}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(440px,100%),1fr))] gap-6">
        <Upset view={view} />
        {hasLoadedSelection ? <OverlapPeople view={view} query={query} busy={props.busy} /> : null}
      </div>
    </>
  );
}

/** Number of combinations shown in « Repo combinations ». */
const UPSET_TOP = 10;

function Upset({ view }: { view: OverlapView }) {
  const { t } = useLingui();
  const { n, pct1 } = useNumbers();
  const pivotName = shortName(view.pivot.fullName);
  const listsOnly = view.repos.some((repo) => repo.mode === 'compare');
  const pivotBase = n(view.pivotBase);
  // The 10 most frequent combinations only.
  const top = [...view.upset].sort((a, b) => b.count - a.count).slice(0, UPSET_TOP);
  const max = Math.max(1, ...top.map((row) => row.count));
  const complete = n(view.coverage.complete);
  const capped = n(view.coverage.capped);
  const hidden = n(view.coverage.hidden);
  const pending = n(view.coverage.pending);
  const base = n(view.coverage.complete + view.coverage.capped);
  const combinationLabel = useCombinationLabel();
  const colorOf = (repo: OverlapView['repos'][number]) =>
    repo.mode === 'compare' ? COMPARE_REPO_COLOR : OWN_REPO_COLOR;
  return (
    <ReportCard
      title={<Trans>Combinations of repositories</Trans>}
      help={{
        question: (
          <Trans>
            Are your stargazers only starring {pivotName}, comparing two specific tools, or exploring an entire
            ecosystem at once?
          </Trans>
        ),
        how: (
          <Trans>
            Unlike intersections, each stargazer is counted in one exact combination only (top 10 shown). Hover a row to
            see which selected repositories were starred together and which were not.
          </Trans>
        ),
      }}
      subtitle={
        listsOnly ? (
          <Trans>
            As a share of the {pivotBase} stargazers of {pivotName} whose starred list is read
          </Trans>
        ) : (
          <Trans>
            As a share of the {pivotBase} stargazers of {pivotName} in the base
          </Trans>
        )
      }
      footer={
        <>
          <Trans>
            Each row names the chosen repositories starred together; only the combinations observed in your audience are
            listed. Base: your stargazers, suspects excluded.
          </Trans>{' '}
          {listsOnly ? (
            <Trans>
              Coverage of the starred lists: {complete} complete, {capped} capped (at 3,000), {hidden} hidden by their
              owner, {pending} pending · base of the shares: {base} (complete + capped).
            </Trans>
          ) : (
            <Trans>
              Coverage of the starred lists: {complete} complete, {capped} capped (at 3,000), {hidden} hidden by their
              owner, {pending} pending · base of the shares: {pivotBase} stargazers in the base.
            </Trans>
          )}
        </>
      }
    >
      <div className={`flex items-center justify-between gap-3 ${small} ${muted}`}>
        <span>
          <Trans>People in exactly this combination</Trans>
        </span>
        <span className="text-right">
          <Trans>people · share</Trans>
        </span>
      </div>
      {top.map((row) => {
        const count = n(row.count);
        const share = pct1(row.count, view.pivotBase);
        const value = `${count} · ${share}`;
        const starred = view.repos.filter((repo) => row.repos.includes(repo.id));
        const label = combinationLabel(starred);
        const fullLabel = starred.map((repo) => repo.fullName).join(' + ');
        const notStarred = view.repos.filter((repo) => !row.repos.includes(repo.id));
        const details = (
          <div className="flex max-w-[320px] flex-col gap-2 text-body">
            <span className="font-semibold text-base-content">
              <Plural
                value={row.count}
                one="# person in exactly this combination"
                other="# people in exactly this combination"
              />
            </span>
            <span className={muted}>
              {listsOnly ? (
                <Trans>
                  {share} of the {pivotBase} stargazers of {pivotName} whose starred list is read
                </Trans>
              ) : (
                <Trans>
                  {share} of the {pivotBase} stargazers of {pivotName} in the base
                </Trans>
              )}
            </span>
            <div className="flex flex-col gap-1">
              <span className={`${small} ${muted}`}>
                <Trans>Starred</Trans>
              </span>
              {starred.map((repo) => (
                <span key={`${repo.mode}:${repo.id}`} className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full"
                    style={{ background: colorOf(repo) }}
                  />
                  <span className="min-w-0 truncate">{repo.fullName}</span>
                </span>
              ))}
            </div>
            {notStarred.length === 0 ? null : (
              <div className="flex flex-col gap-1">
                <span className={`${small} ${muted}`}>
                  <Trans>Not starred</Trans>
                </span>
                {notStarred.map((repo) => (
                  <span key={`${repo.mode}:${repo.id}`} className={`flex items-center gap-2 ${muted}`}>
                    <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-base-content/20" />
                    <span className="min-w-0 truncate">{repo.fullName}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        );
        return (
          <UpsetRow
            key={row.repos.join(',')}
            label={label}
            fullLabel={fullLabel}
            ariaLabel={t`${label} · ${count} people · ${share}`}
            value={value}
            widthPct={((row.count / max) * 100).toFixed(2)}
            details={details}
          />
        );
      })}
    </ReportCard>
  );
}

function UpsetRow({
  label,
  fullLabel,
  ariaLabel,
  value,
  widthPct,
  details,
}: {
  label: string;
  fullLabel: string;
  ariaLabel: string;
  value: string;
  widthPct: string;
  details: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [open]);
  return (
    <Popover
      content={details}
      open={open}
      onOpenChange={setOpen}
      trigger={['hover', 'focus']}
      placement="left"
      mouseEnterDelay={0.15}
    >
      <button
        type="button"
        aria-label={ariaLabel}
        data-upset-row={label}
        className="-mx-2 grid w-[calc(100%+1rem)] cursor-default grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-field border-0 bg-transparent px-2 py-1 text-left font-[inherit] text-body hover:bg-base-200 focus-visible:bg-base-200"
      >
        <span className="min-w-0 truncate text-base-content" title={fullLabel} data-upset-label="">
          {label}
        </span>
        <span className="row-span-2 self-center whitespace-nowrap text-right tabular-nums text-base-content">
          {value}
        </span>
        <span className="flex">
          <span
            className="h-2 min-w-[3px] rounded-r-full bg-primary"
            data-upset-bar=""
            style={{ width: `${widthPct}%` }}
          />
        </span>
      </button>
    </Popover>
  );
}

/** Name of a combination: the short names of its repositories joined by « + »; one repository alone reads « Only X ». */
function useCombinationLabel(): (repos: readonly { fullName: string }[]) => string {
  const { t } = useLingui();
  return (repos) => {
    const names = repos.map((repo) => shortName(repo.fullName));
    const only = names[0];
    if (names.length === 1 && only !== undefined) return t`Only ${only}`;
    return names.join(' + ');
  };
}

function NotFoundYet({ repo }: { repo: string }) {
  return <Trans>{repo} · not found on GitHub yet</Trans>;
}
