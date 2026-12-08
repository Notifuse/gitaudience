import {
  type CompareRepoView,
  type DashboardFilter,
  OVERLAP_PEOPLE,
  type OverlapView,
  type PeopleFilter,
  type StarOrderKind,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button, Table, type TableColumnsType, Tooltip } from 'antd';
import { useEffect, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { LinkButton } from '../../components/LinkButton.js';
import { activeEntry, boxBorder, pillHi } from '../../components/ui.js';
import { useProject } from '../../projects/context.js';
import { refreshCompareRepos, topReposQuery } from '../../projects/queries.js';
import { shortName } from '../../reports/dashboard.js';
import { indexText } from '../../reports/distinguish.js';
import { type OverlapQuery, roleRows, starSequence } from '../../reports/overlap.js';
import { palette } from '../../theme/palette.js';
import { PersonSummaryPopover } from '../people/person-summary.js';
import { Notice, Pager, table, tagBlue, td, th, useDates } from '../people/ui.js';
import type { StargazersSlice } from './StargazersDrawer.js';
import {
  CardLoading,
  Empty,
  LoadFailure,
  muted,
  ReportCard,
  small,
  tag,
  useCountryName,
  useDataKind,
  useFactConfig,
  useNumbers,
  usePersonLabel,
} from './ui.js';

/** Palette pastel de l'ordre des étoiles : encre `base-content` sur les aplats clairs, `base-100` sur `neutral` (WCAG AA, spec §2.6, §2.7). */
const ORDER_COLORS = [
  [palette.primary, palette.primaryContent],
  [palette.info, palette.baseContent],
  [palette.accent, palette.baseContent],
  [palette.secondary, palette.baseContent],
  [palette.neutral, palette.base100],
] as const;

type Selected = number | 'all';

/**
 * Comparison repository IDs of an intersection for linking into `/p/:slug/stargazers`:
 * NEVER includes `view.pivot.id` because `GET /api/projects/:slug/people` validates
 * `filter.repos.ids` strictly against `compare_repos`.
 */
function isMeasurableCompare(
  repo: OverlapView['repos'][number],
): repo is OverlapView['repos'][number] & { mode: 'compare'; githubId: number; publicStars: number } {
  return repo.mode === 'compare' && repo.githubId !== null && repo.publicStars !== null && repo.publicStars > 0;
}
function intersectionCompareRepos(view: OverlapView, selected: Selected): number[] {
  if (selected === 'all') {
    return view.repos.filter((repo) => repo.mode === 'compare').map((repo) => repo.id);
  }
  return [selected];
}

export function useIntersectionLabel(
  view: OverlapView,
  options?: { compareCount?: number; comparisons?: readonly { id: number; fullName: string }[] },
): (selected: Selected) => string {
  const { t } = useLingui();
  const pivotName = shortName(view.pivot.fullName);
  return (selected) => {
    if (selected === 'all') {
      const count = options?.compareCount === undefined ? view.repos.length : 1 + options.compareCount;
      return t`All ${count}`;
    }
    const other =
      view.repos.find((repo) => repo.mode === 'compare' && repo.id === selected) ??
      options?.comparisons?.find((repo) => repo.id === selected);
    return `${pivotName} ∩ ${other === undefined ? '' : shortName(other.fullName)}`;
  };
}

export function Intersections({
  view,
  query,
  comparisons = [],
  busy = false,
  onSelect,
}: {
  view: OverlapView;
  query: OverlapQuery;
  comparisons?: readonly CompareRepoView[];
  busy?: boolean;
  onSelect: (selected: Selected) => void;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const { n, pct, pct1, locale } = useNumbers();
  const { marker } = useDataKind();
  const label = useIntersectionLabel(view, { compareCount: query.repos.length, comparisons });
  const pivotName = shortName(view.pivot.fullName);
  const selected = query.selected ?? view.selection?.with;
  const viewCompareSet = new Set(view.repos.filter((repo) => repo.mode === 'compare').map((repo) => repo.id));
  const sameCompareSet =
    viewCompareSet.size === query.repos.length && query.repos.every((id) => viewCompareSet.has(id));
  const loadedRow = (withId: Selected) => {
    if (withId === 'all' && !sameCompareSet) return undefined;
    return view.intersections.find((row) => row.with === withId);
  };
  const sortedRepoIds = [...query.repos].sort((a, b) => {
    const countA = loadedRow(a)?.count ?? -1;
    const countB = loadedRow(b)?.count ?? -1;
    if (countB !== countA) return countB - countA;
    return 0;
  });
  const optionIds: Selected[] = [...sortedRepoIds, ...(query.repos.length >= 2 ? (['all'] as const) : [])];
  const current = selected === undefined ? undefined : loadedRow(selected);
  const compareIds = selected === undefined ? [] : selected === 'all' ? [...query.repos] : [selected];
  const dashboardFilter: DashboardFilter | undefined =
    compareIds.length === 0 ? undefined : { repos: { mode: 'all', ids: compareIds } };
  const requestedSet = new Set(query.repos);
  const compared = view.repos
    .filter(
      (repo): repo is OverlapView['repos'][number] & { mode: 'compare'; githubId: number; publicStars: number } =>
        isMeasurableCompare(repo) && requestedSet.has(repo.id),
    )
    .map((repo) => shortName(repo.fullName));
  const compareCount = compared.length;
  const compareNames = new Intl.ListFormat(locale, { type: 'conjunction' }).format(compared);
  const capped = n(view.coverage.capped);
  const extrapolated = view.scale !== 1;
  const size = n(marker?.sample?.size ?? view.pivotBase);
  const nameOf = (id: number | null) => {
    const repo = view.repos.find((candidate) => candidate.mode === 'compare' && candidate.id === id);
    return repo === undefined ? '' : shortName(repo.fullName);
  };
  const orderLabel = (kind: StarOrderKind, other: number | null): string => {
    const otherName = nameOf(other);
    switch (kind) {
      case 'other_first':
        return t({ message: `${otherName} before ${pivotName}` });
      case 'pivot_first':
        return other === null
          ? t({ message: `${pivotName} first` })
          : t({ message: `${pivotName} before ${otherName}` });
      case 'same_week':
        return t({ message: `the same week` });
      case 'pivot_last':
        return t({ message: `${pivotName} last` });
      case 'pivot_middle':
        return t({ message: `${pivotName} in the middle` });
      case 'pivot_same_week': {
        const pivot = pivotName;
        return t`${pivot} the same week as one of the others`;
      }
      case 'all_same_week':
        return t({ message: `all the same week` });
    }
  };
  const currentLabel = selected === undefined ? '' : label(selected);
  const order = current?.order ?? [];
  const total = current?.count ?? 0;
  return (
    <ReportCard
      busy={busy}
      title={<Trans>Intersections with {pivotName}</Trans>}
      help={{
        question: (
          <Trans>
            Which compared repositories share the largest audience with {pivotName}, and did those people discover them
            before or after {pivotName}?
          </Trans>
        ),
        how: (
          <Trans>
            Sorted by common stargazers (highest first). Each row counts people who starred both {pivotName} and that
            repository, even if they starred others too. Click a row to inspect its roles, people, and star order below,
            or filter the dashboard.
          </Trans>
        ),
      }}
      subtitle={<Trans>Including the people present in a 3rd repository</Trans>}
      aside={
        dashboardFilter === undefined ? undefined : (
          <LinkButton
            size="small"
            color="primary"
            variant="link"
            to="/p/$slug"
            params={{ slug }}
            search={{ filter: dashboardFilter }}
          >
            <Trans>Filter dashboard</Trans>
          </LinkButton>
        )
      }
      footer={
        compareCount === 0 ? undefined : (
          <>
            {compareCount === 1 ? (
              <Trans>
                For {compareNames}, the denominator is its public star count, suspect accounts included; the capped
                starred lists ({capped}, at 3,000) may leave out old stars.
              </Trans>
            ) : (
              <Trans>
                For {compareNames}, the denominator is their public star count, suspect accounts included; the capped
                starred lists ({capped}, at 3,000) may leave out old stars.
              </Trans>
            )}
            {extrapolated ? (
              <>
                {' '}
                <Trans>The numerator is extrapolated from a fictitious sample of {size} stargazers.</Trans>
              </>
            ) : null}
          </>
        )
      }
    >
      <div className="flex flex-col gap-2">
        {optionIds.map((withId) => {
          const row = loadedRow(withId);
          const other = view.repos.find((repo) => repo.mode === 'compare' && repo.id === withId);
          const ofPivot = row === undefined ? null : pct1(row.count, view.pivotBase);
          const otherName = other === undefined ? '' : shortName(other.fullName);
          const otherBase =
            other === undefined
              ? null
              : other.mode === 'compare'
                ? isMeasurableCompare(other)
                  ? other.publicStars
                  : null
                : other.audience || null;
          const ofOther =
            row === undefined || other === undefined || otherBase === null
              ? null
              : pct1(other.mode === 'compare' ? Math.round(row.count * view.scale) : row.count, otherBase);
          const on = withId === selected;
          return (
            <button
              key={String(withId)}
              type="button"
              aria-pressed={on}
              onClick={() => onSelect(withId)}
              className={`flex cursor-pointer items-center justify-between gap-3 rounded-box px-3 py-2 text-left font-[inherit] transition-colors ${on ? `${boxBorder} ${activeEntry}` : `${boxBorder} bg-base-200 text-base-content hover:bg-base-content/10`}`}
            >
              <span className="flex flex-col gap-0.5">
                <span className={`font-semibold ${on ? 'text-primary-hover' : 'text-base-content'}`}>
                  {label(withId)}
                </span>
                {ofPivot === null ? null : (
                  <span className={`${small} ${muted}`}>
                    {ofOther === null ? (
                      <Trans>
                        {ofPivot} of {pivotName}
                      </Trans>
                    ) : (
                      <Trans>
                        {ofPivot} of {pivotName} · {ofOther} of {otherName}
                      </Trans>
                    )}
                    {ofOther !== null && other?.mode === 'compare' && view.scale !== 1 ? (
                      <>
                        {' '}
                        (<Trans>extrapolated from a fictitious sample</Trans>)
                      </>
                    ) : null}
                  </span>
                )}
              </span>
              <span
                className={`text-page leading-none font-medium tabular-nums ${on ? 'text-primary-hover' : 'text-base-content'}`}
              >
                {row === undefined ? '—' : n(row.count)}
              </span>
            </button>
          );
        })}
      </div>
      {current === undefined ? null : (
        <div className="mt-1.5 flex flex-col gap-2">
          <span className="font-medium text-base-content">
            <Trans>Order of the stars · {currentLabel}</Trans>
          </span>
          <div className="flex gap-0.5" role="img" aria-label={t({ message: `Order of the stars` })}>
            {order
              .filter((part) => part.count > 0)
              .map((part) => {
                const rank = order.indexOf(part);
                const [background, ink] = ORDER_COLORS[rank % ORDER_COLORS.length] ?? ORDER_COLORS[0];
                return (
                  <Tooltip key={part.kind} title={`${orderLabel(part.kind, part.other)}: ${n(part.count)}`}>
                    <div
                      className="box-border flex h-7 min-w-0 items-center overflow-hidden rounded-xs px-2 text-caption font-semibold"
                      style={{ flex: `${part.count} 1 0`, background, color: ink }}
                    >
                      {part.count / Math.max(1, total) >= 0.08 ? pct(part.count, total) : ''}
                    </div>
                  </Tooltip>
                );
              })}
          </div>
          <div className="flex flex-col gap-1.5">
            {order.map((part, rank) => (
              <span key={part.kind} className="flex items-center gap-2">
                <span
                  className="h-2.5 w-2.5 rounded-xs"
                  style={{ background: (ORDER_COLORS[rank % ORDER_COLORS.length] ?? ORDER_COLORS[0])[0] }}
                />
                <span className="flex-1 text-base-content">{orderLabel(part.kind, part.other)}</span>
                <span className={`${muted} tabular-nums`}>{n(part.count)}</span>
              </span>
            ))}
          </div>
          <span className={`${small} ${muted}`}>
            <Trans>
              Order observed (first known episode of each star), not a cause. Exclusive categories; « the same week »
              comes first.
            </Trans>
          </span>
        </div>
      )}
    </ReportCard>
  );
}

export function OverlapRoles({
  view,
  busy = false,
  onOpenSlice,
}: {
  view: OverlapView;
  busy?: boolean;
  onOpenSlice: (slice: StargazersSlice) => void;
}) {
  const { t } = useLingui();
  const { n, pct, locale } = useNumbers();
  const config = useFactConfig();
  const label = useIntersectionLabel(view);
  const selection = view.selection;
  if (selection === null || selection.roles === null) return null;
  const roles = selection.roles;
  const rest = selection.rest.roles;
  const intersection = label(selection.with);
  const pivot = shortName(view.pivot.fullName);
  const pivotName = pivot;
  const restLabel = t`${pivotName} without this intersection`;
  const fact = config.factLabel('roles');
  const enriched = n(roles.base);
  const total = n(selection.total);
  const restEnriched = n(rest?.base ?? 0);
  const restTotal = n(selection.rest.total);
  const compareIds = intersectionCompareRepos(view, selection.with);
  const optionOrder = (config.facts.find((candidate) => candidate.key === 'roles')?.options ?? []).map(
    (option) => option.key,
  );
  const rows = roleRows(roles, rest, optionOrder);
  const restBase = rest?.base ?? 0;
  const hidden = t`Index hidden: fewer than 30 people in one of the two groups`;
  const max = Math.max(
    0.01,
    ...rows.map((row) => row.count / Math.max(1, roles.base)),
    ...rows.map((row) => row.rest / Math.max(1, restBase)),
  );
  return (
    <ReportCard
      busy={busy}
      title={
        <Trans>
          Distribution: {fact}, {intersection} vs rest
        </Trans>
      }
      help={{
        question: (
          <Trans>
            Which roles are over- or under-represented among people who starred {intersection} versus the rest of your{' '}
            {pivot} audience?
          </Trans>
        ),
        how: (
          <Trans>
            The purple bar shows each role's share inside {intersection}; the blue bar shows its share in the rest of
            your audience. The index on the right compares the two (1.5× means 50 % more frequent here). Click any role
            to preview those stargazers.
          </Trans>
        ),
      }}
      subtitle={
        <Trans>
          Base: enriched people asked about this fact · {intersection}: {enriched} of {total} · rest of {pivot}:{' '}
          {restEnriched} of {restTotal} · a person can have several values · index 1.0 × = same proportion
        </Trans>
      }
      footer={
        <Trans>
          Click a role to open the list filtered on this role and on {intersection}. “—”: index hidden, one of the two
          groups has fewer than 30 people.
        </Trans>
      }
    >
      {selection.total === 0 ? (
        <Empty>
          <span>
            <Trans>No stargazer in common for {intersection}.</Trans>
          </span>
        </Empty>
      ) : roles.base === 0 ? (
        <Empty>
          <span>
            <Trans>No enriched stargazer asked about this fact in {intersection} yet.</Trans>
          </span>
        </Empty>
      ) : (
        <>
          <div className={`flex flex-wrap gap-4 ${small}`}>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-primary" />
              {intersection}
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-xs bg-info" />
              {restLabel}
            </span>
          </div>
          <div className="flex flex-col gap-2">
            {rows.map((row) => {
              const bar = row.bar;
              const key = row.id;
              const grey = bar.kind !== 'value';
              const name =
                bar.kind === 'value'
                  ? (config.optionLabel('roles', bar.key) ?? bar.key)
                  : bar.kind === 'removed'
                    ? t`Removed`
                    : t`Not determined`;
              const a = row.count / Math.max(1, roles.base);
              const b = row.rest / Math.max(1, restBase);
              const criterion =
                bar.kind === 'value'
                  ? { values: [bar.key] }
                  : bar.kind === 'unknown'
                    ? { unknown: true as const }
                    : null;
              const filter: PeopleFilter | null =
                criterion === null || row.count === 0 || compareIds.length === 0
                  ? null
                  : { facts: { roles: criterion }, repos: { mode: 'all', ids: compareIds } };
              const content = (
                <>
                  <span data-role-label="" className={grey ? muted : ''}>
                    {name}
                  </span>
                  <span className="flex flex-col gap-0.5">
                    <span
                      className="flex items-center gap-1.5"
                      title={`${name} · ${intersection}: ${pct(row.count, roles.base)}`}
                    >
                      <span
                        className="h-2.5 min-w-[2px] rounded-xs"
                        style={{
                          width: `${((a / max) * 100).toFixed(1)}%`,
                          background: grey ? palette.baseContent20 : palette.primary,
                        }}
                      />
                      <span className={`${small} ${muted} shrink-0 whitespace-nowrap tabular-nums`}>
                        <span className="sr-only">{intersection}: </span>
                        {pct(row.count, roles.base)}
                      </span>
                    </span>
                    <span
                      className="flex items-center gap-1.5"
                      title={`${name} · ${restLabel}: ${pct(row.rest, restBase)}`}
                    >
                      <span
                        className="h-2.5 min-w-[2px] rounded-xs"
                        style={{
                          width: `${((b / max) * 100).toFixed(1)}%`,
                          background: grey ? palette.baseContent10 : palette.info,
                        }}
                      />
                      <span className={`${small} ${muted} shrink-0 whitespace-nowrap tabular-nums`}>
                        <span className="sr-only">, {restLabel}: </span>
                        {pct(row.rest, restBase)}
                      </span>
                    </span>
                  </span>
                </>
              );
              const className =
                'grid grid-cols-[150px_minmax(0,1fr)] items-center gap-3 rounded-selector px-1.5 py-0.5 text-base-content no-underline';
              return (
                <div key={key} data-role-row={key} className="grid grid-cols-[minmax(0,1fr)_56px] items-center gap-2">
                  {filter === null ? (
                    <div className={className}>{content}</div>
                  ) : (
                    <button
                      type="button"
                      aria-haspopup="dialog"
                      disabled={busy}
                      onClick={() => {
                        if (!busy) onOpenSlice({ title: name, subtitle: intersection, filter });
                      }}
                      className={`${className} w-full border-0 bg-transparent text-left font-[inherit] ${busy ? 'cursor-default' : 'cursor-pointer hover:bg-base-content/10'}`}
                    >
                      {content}
                    </button>
                  )}
                  <span data-role-index="" className="flex justify-end">
                    {row.index.kind === 'none' ? null : row.index.kind === 'masked' ? (
                      <MaskedIndexTrigger roleName={name} label={hidden} />
                    ) : (
                      <span className={`whitespace-nowrap tabular-nums ${row.index.strong ? pillHi : tag}`}>
                        {indexText(row.index.rounded, locale)}
                      </span>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </>
      )}
    </ReportCard>
  );
}

function MaskedIndexTrigger({ roleName, label }: { roleName: string; label: string }) {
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
    <Tooltip title={label} open={open} onOpenChange={setOpen} trigger={['hover', 'focus']}>
      <button
        type="button"
        aria-label={`${roleName} · ${label}`}
        className={`${muted} cursor-help border-0 bg-transparent p-0 font-[inherit]`}
      >
        —
      </button>
    </Tooltip>
  );
}

type OverlapPerson = NonNullable<OverlapView['selection']>['people'][number];

const OVERLAP_PEOPLE_PAGE_SIZES = [10, 25, 50];

export function OverlapPeople({
  view,
  query,
  busy = false,
}: {
  view: OverlapView;
  query: OverlapQuery;
  busy?: boolean;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const { n } = useNumbers();
  const personLabel = usePersonLabel();
  const countryName = useCountryName();
  const { locale } = useDates();
  const { demo } = useDataKind();
  const navigate = useNavigate();
  const label = useIntersectionLabel(view);
  const selection = view.selection;
  const selectionKey = selection === null ? '' : String(selection.with);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset pagination to page 1 whenever the selected intersection changes
  useEffect(() => {
    setPage(1);
  }, [selectionKey]);
  if (selection === null) return null;
  const name = label(selection.with);
  const total = n(selection.total);
  const pivot = shortName(view.pivot.fullName);
  const selected = query.selected ?? selection.with;
  const compareIds = selected === 'all' ? [...query.repos] : [selected];
  const filter: PeopleFilter = compareIds.length === 0 ? {} : { repos: { mode: 'all', ids: compareIds } };
  const thisYear = new Date(view.computedAt).getFullYear();
  const when = (iso: string) => {
    const date = new Date(iso);
    return date.getFullYear() === thisYear
      ? new Intl.DateTimeFormat(locale, { month: 'short' }).format(date)
      : String(date.getFullYear());
  };
  const repoName = (id: number) => {
    const repo = view.repos.find((candidate) => candidate.id === id);
    return repo === undefined ? '' : shortName(repo.fullName);
  };
  const orderText = (stars: readonly { repo: number; at: string }[]) => {
    const sequence = starSequence(stars);
    if (sequence.sameWeek) {
      return sequence.repos.length > 2 ? t({ message: `all the same week` }) : t({ message: 'same week' });
    }
    return sequence.repos.map((star) => `${repoName(star.repo)} (${when(star.at)})`).join(' → ');
  };
  const columns: TableColumnsType<OverlapPerson> = [
    {
      key: 'person',
      title: <Trans>Person</Trans>,
      render: (_value, person) => (
        <PersonSummaryPopover slug={slug} personId={person.personId}>
          <span className="inline-flex">
            {demo ? (
              <span className={`font-medium ${person.name === null ? muted : ''}`}>{personLabel(person)}</span>
            ) : (
              <Link
                to="/p/$slug/people/$personId"
                params={{ slug, personId: String(person.personId) }}
                className="flex flex-col no-underline"
              >
                <span className="font-medium text-primary-text">{personLabel(person)}</span>
                <span className={`${small} ${muted}`}>@{person.login}</span>
              </Link>
            )}
          </span>
        </PersonSummaryPopover>
      ),
    },
    ...(demo
      ? []
      : ([
          {
            key: 'company',
            title: <Trans>Company</Trans>,
            render: (_value, person) => (
              <span className={person.employerName === null ? muted : ''}>{person.employerName ?? '—'}</span>
            ),
          },
          {
            key: 'country',
            title: <Trans>Country</Trans>,
            render: (_value, person) => (person.countryCode === null ? '—' : countryName(person.countryCode)),
          },
        ] satisfies TableColumnsType<OverlapPerson>)),
    {
      key: 'order',
      title: <Trans>Order of the stars</Trans>,
      render: (_value, person) => <span className={small}>{orderText(person.stars)}</span>,
    },
  ];
  return (
    <ReportCard
      busy={busy}
      title={
        <Trans>
          People · {name} ({total})
        </Trans>
      }
      help={{
        question: (
          <Trans>
            Who are the real people comparing {pivot} with this competitor, where do they work, and in what order did
            they star each project?
          </Trans>
        ),
        how: (
          <Trans>
            Lists up to 50 most recent stargazers in the selected intersection with their company, country, and star
            chronology. Click a person to open their dossier, or use “See all” to explore the whole segment in
            Stargazers.
          </Trans>
        ),
      }}
      aside={
        <LinkButton
          size="small"
          color="primary"
          variant="link"
          to="/p/$slug/stargazers"
          params={{ slug }}
          search={{ filter }}
        >
          <Trans>See all</Trans>
        </LinkButton>
      }
      footer={
        selection.total > OVERLAP_PEOPLE ? (
          <Trans>The 50 most recent on {pivot} are listed; “See all” to see them all.</Trans>
        ) : undefined
      }
    >
      <Table<OverlapPerson>
        size="small"
        rowKey="personId"
        dataSource={selection.people}
        columns={columns}
        scroll={{ x: 480 }}
        pagination={
          selection.people.length <= 10
            ? false
            : {
                current: page,
                pageSize,
                showSizeChanger: true,
                pageSizeOptions: OVERLAP_PEOPLE_PAGE_SIZES,
                onChange: (nextPage, nextSize) => {
                  if (nextSize !== pageSize) {
                    setPageSize(nextSize);
                    setPage(1);
                  } else {
                    setPage(nextPage);
                  }
                },
              }
        }
        onRow={
          demo
            ? undefined
            : (person) => ({
                className: 'cursor-pointer',
                onClick: (event) => {
                  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                    return;
                  if (event.target instanceof Element && event.target.closest('a, button') !== null) return;
                  if (window.getSelection()?.toString() !== '') return;
                  void navigate({
                    to: '/p/$slug/people/$personId',
                    params: { slug, personId: String(person.personId) },
                  });
                },
              })
        }
      />
    </ReportCard>
  );
}

const SHOWN_TOPICS = 3;
const TOP_REPOS_PAGE_SIZES = [20, 50, 100] as const;

export function TopRepos() {
  const { slug } = useProject();
  const { t } = useLingui();
  const { n, pct1, locale } = useNumbers();
  const { fullDay } = useDates();
  const queryClient = useQueryClient();
  const top = useQuery(topReposQuery(slug));
  const me = useQuery(meQuery);
  const { demo } = useDataKind();
  const canCompare = me.data?.role === 'owner' && !demo;
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(TOP_REPOS_PAGE_SIZES[0]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset pagination to page 1 when switching project
  useEffect(() => {
    setPage(1);
  }, [slug]);
  const compare = useMutation({
    mutationFn: (fullName: string) => api.addCompareRepo(slug, fullName),
    onSettled: () => {
      void refreshCompareRepos(queryClient, slug);
    },
  });
  const view = top.data;
  const lists = n(view?.listsRead ?? 0);
  const computed = view?.computedAt ?? null;
  const date = computed === null ? '' : fullDay(computed);
  const time =
    computed === null
      ? ''
      : new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(computed));
  const totalRepos = view?.repos.length ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalRepos / pageSize));
  const currentPage = Math.min(page, totalPages);
  const visibleRepos = view === undefined ? [] : view.repos.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  return (
    <ReportCard
      title={<Trans>Repositories most starred by your audience</Trans>}
      help={{
        question: (
          <Trans>
            Which tools, frameworks, or hidden competitors outside your watchlist are most popular among your
            stargazers?
          </Trans>
        ),
        how: (
          <Trans>
            Ranks up to 200 public repositories starred by at least 3 people in your audience. Spot adjacent ecosystems
            or new competitors, then click “Compare” to start tracking their overlap.
          </Trans>
        ),
      }}
      subtitle={
        view === undefined ? undefined : computed === null ? (
          <Trans>
            Read in the starred lists of your {lists} stargazers (lists read) · repositories starred by at least 3
            people · not computed yet
          </Trans>
        ) : (
          <Trans>
            Read in the starred lists of your {lists} stargazers (lists read) · repositories starred by at least 3
            people · computed on {date} at {time}
          </Trans>
        )
      }
    >
      {compare.isError ? (
        <Notice kind="err" onClose={() => compare.reset()}>
          <span className={small}>{errorMessage(compare.error, locale) ?? t`The action failed.`}</span>
        </Notice>
      ) : null}
      {view === undefined ? (
        top.isError ? (
          <LoadFailure error={top.error} onRetry={() => void top.refetch()} />
        ) : (
          <CardLoading />
        )
      ) : view.repos.length === 0 ? (
        <Empty>
          <span>
            <Trans>No repository is starred by at least 3 people of your audience yet.</Trans>
          </span>
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className={`${table} min-w-[760px]`}>
            <thead>
              <tr>
                <th className={th}>
                  <Trans>Repository</Trans>
                </th>
                <th className={th}>
                  <Trans>GitHub topics</Trans>
                </th>
                <th className={`${th} text-right`}>
                  <Trans>In your audience</Trans>
                </th>
                <th className={`${th} text-right`}>
                  <Trans>Share</Trans>
                </th>
                <th className={th} />
              </tr>
            </thead>
            <tbody>
              {visibleRepos.map((repo) => (
                <tr key={repo.githubId}>
                  <td className={`${td} font-medium`}>{repo.fullName}</td>
                  <td className={td}>
                    <ul aria-label={t`GitHub topics`} className="m-0 inline-flex list-none flex-wrap gap-1 p-0">
                      {repo.topics.slice(0, SHOWN_TOPICS).map((topic) => (
                        <li key={topic} className={tag}>
                          {topic}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td className={`${td} text-right tabular-nums`}>{n(repo.count)}</td>
                  <td className={`${td} ${muted} text-right tabular-nums`}>{pct1(repo.count, view.listsRead)}</td>
                  <td className={`${td} text-right`}>
                    {repo.followed !== null ? (
                      <span className={tagBlue}>
                        <Trans>Compared</Trans>
                      </span>
                    ) : canCompare ? (
                      <Button
                        size="small"
                        loading={compare.isPending && compare.variables === repo.fullName}
                        disabled={compare.isPending}
                        onClick={() => compare.mutate(repo.fullName)}
                      >
                        <Trans>Compare</Trans>
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {totalRepos > TOP_REPOS_PAGE_SIZES[0] ? (
            <div className="pt-3">
              <Pager
                page={currentPage}
                pageSize={pageSize}
                total={totalRepos}
                onPage={setPage}
                pageSizeOptions={TOP_REPOS_PAGE_SIZES}
                onPageSizeChange={(next) => {
                  setPageSize(next);
                  setPage(1);
                }}
                line={({ from, to, total }) => t`${from}–${to} of ${total}`}
              />
            </div>
          ) : null}
        </div>
      )}
    </ReportCard>
  );
}
