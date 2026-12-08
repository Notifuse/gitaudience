import type {
  CompareRepoView,
  ConfigStateView,
  PeopleFilter,
  PeoplePageSize,
  PersonListItem,
  PersonListView,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button, Checkbox, Skeleton, Tooltip } from 'antd';
import { type MouseEvent, useContext, useEffect, useRef } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { CompetingRepoDots } from '../../components/CompetingRepoDots.js';
import { PersonAvatar } from '../../components/PersonAvatar.js';
import { invalidateProjectLimit } from '../../projects/queries.js';
import { palette } from '../../theme/palette.js';
import { useDataKind } from '../reports/ui.js';
import { type filterableFacts, useOptionLabel } from './list-filters.js';
import { OpenPersonContext, PersonLink } from './person-opener.js';
import { PersonSummaryPopover } from './person-summary.js';
import {
  card,
  groupRowSmall,
  LevelTag,
  muted,
  mutedSoft,
  Notice,
  Pager,
  StateTag,
  small,
  tableSmall,
  tag,
  tagBlue,
  tagGold,
  tagRed,
  tdSmall,
  thSmall,
  useDates,
  useShown,
} from './ui.js';

export const repoColors = [
  palette.info,
  palette.accent,
  palette.secondary,
  palette.primary,
  palette.warning,
  palette.success,
] as const;

export function buildRepoColorMap(compared: readonly CompareRepoView[]): Map<number, string> {
  return new Map(compared.map((repo, rank) => [repo.id, repoColors[rank % repoColors.length] ?? palette.info]));
}

export { invalidateProjectLimit };

export interface StargazersTableSelection {
  selected: ReadonlySet<number>;
  allSelected: boolean;
  ready: boolean;
  busy: boolean;
  allChecked: boolean;
  onToggleAll: () => void;
  onToggleRow: (personId: number) => void;
}

export interface StargazersTableProps {
  mode: 'full' | 'preview';
  slug: string;
  isDemo: boolean;
  data: PersonListView | undefined;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  page: number;
  onPage: (page: number) => void;
  /** Optional page-size selector (`10 | 25 | 50`), used on the dedicated profile page (#150). */
  pageSizeOptions?: readonly PeoplePageSize[];
  onPageSizeChange?: (pageSize: PeoplePageSize) => void;
  /** Render without the outer card shell (e.g. embedded inside a `ReportCard`). */
  bare?: boolean;
  /** Compact shortlist columns for `ProfilePage` (omits Roles, Followers and Enrichment columns). */
  compactProfile?: boolean;
  filter: PeopleFilter;
  config: ConfigStateView | undefined;
  compared: readonly CompareRepoView[];
  /** Full mode only: active target profile for score column. */
  sortedBy?: { id: number; name: string } | null;
  /** Full mode only: bulk selection column. */
  selection?: StargazersTableSelection;
  /** Full mode empty state ("Clear the filters"). */
  onClearFilters?: () => void;
  /** Full mode 400 validation notice ("Clear all"). */
  onClearAll?: () => void;
  /** Preview mode 400 validation notice ("Close and refresh"). */
  onCloseAndRefresh?: () => void;
}

/**
 * Shared Stargazers table + pagination + compared-repos legend (fiche 18 / 19, #130).
 * - `mode="full"`: used by `StargazersPage` (with bulk selection, optional score column, filter reset).
 * - `mode="preview"`: used by `StargazersDrawer` on Overlap (fixed `first_star` sort, no bulk column, dedicated empty/stale notices).
 */
export function StargazersTable({
  mode,
  slug,
  isDemo,
  data,
  isError,
  error,
  onRetry,
  page,
  onPage,
  pageSizeOptions,
  onPageSizeChange,
  bare = false,
  compactProfile = false,
  filter,
  config,
  compared,
  sortedBy = null,
  selection,
  onClearFilters,
  onClearAll,
  onCloseAndRefresh,
}: StargazersTableProps) {
  const { t, i18n } = useLingui();
  const { locale, day, number } = useDates();
  // Fictitious data (or not known yet): no avatar is requested (fiche 23, #140).
  const { fixture } = useDataKind();
  const queryClient = useQueryClient();
  const optionLabel = useOptionLabel(config);
  const repoColor = buildRepoColorMap(compared);
  const countryNames = (() => {
    try {
      return new Intl.DisplayNames([i18n.locale], { type: 'region' });
    } catch {
      return null;
    }
  })();
  const countryName = (code: string | null) =>
    code === null || code === 'unknown' ? '—' : (countryNames?.of(code) ?? code);

  const published = config?.published?.config.facts ?? [];
  const rolesFact = published.find((fact) => fact.key === 'roles' && fact.type === 'multi' && fact.scope === 'person');
  const seniorityFact = published.find(
    (fact) => fact.key === 'seniority' && fact.type === 'choice' && fact.scope === 'person',
  );
  const rolesHead = rolesFact === undefined ? t`Labels` : t`Roles`;

  const refused = isError && error instanceof ApiError && error.code === 'validation';
  const limitExceeded = isError && error instanceof ApiError && error.code === 'project_limit_exceeded';
  const invalidatedError = useRef<unknown>(null);
  useEffect(() => {
    if (!limitExceeded || invalidatedError.current === error) return;
    invalidatedError.current = error;
    void invalidateProjectLimit(queryClient, slug);
  }, [limitExceeded, error, queryClient, slug]);

  const otherError = isError && !refused && data === undefined;
  const items = refused || otherError ? [] : (data?.items ?? []);
  const total = refused || otherError ? 0 : (data?.total ?? 0);

  const hasSelection = mode === 'full' && selection !== undefined;
  const activeSortedBy = mode === 'full' ? sortedBy : null;
  const firstUnscored =
    activeSortedBy === null ? -1 : items.findIndex((item) => item.profiles[String(activeSortedBy.id)] === undefined);
  const baseColumns = compactProfile ? 5 : 8;
  const columns = baseColumns + (hasSelection ? 1 : 0) + (activeSortedBy === null ? 0 : 1);

  const tdSpan = 'border-0 border-b border-solid border-base-content/5 align-middle text-body text-base-content';
  const tableBlock = (
    <>
      <div className="overflow-x-auto">
        <table
          className={`${tableSmall} ${compactProfile ? 'min-w-[780px]' : mode === 'full' ? 'min-w-[920px]' : 'min-w-[800px]'}`}
        >
          <thead>
            <tr>
              {hasSelection ? (
                <th className={`${thSmall} w-7 pl-4`}>
                  <Checkbox
                    aria-label={t`Select all`}
                    checked={selection.allChecked}
                    disabled={items.length === 0 || !selection.ready || selection.busy}
                    onChange={selection.onToggleAll}
                  />
                </th>
              ) : null}
              <th className={thSmall}>
                <Trans>Person</Trans>
              </th>
              {activeSortedBy === null ? null : (
                <th className={thSmall}>
                  {compactProfile ? (
                    <Trans>Score & reason</Trans>
                  ) : (
                    (() => {
                      const profile = activeSortedBy.name;
                      return t`Score: ${profile}`;
                    })()
                  )}
                </th>
              )}
              {compactProfile ? null : <th className={thSmall}>{rolesHead}</th>}
              <th className={thSmall}>
                <Trans>Role · company</Trans>
              </th>
              <th className={thSmall}>
                <Trans>Country</Trans>
              </th>
              <th className={thSmall}>
                <Trans>Compared repos</Trans>
              </th>
              {compactProfile ? null : (
                <>
                  <th className={`${thSmall} text-right`}>
                    <Trans>Followers</Trans>
                  </th>
                  <th className={thSmall}>
                    <Trans>Enrichment</Trans>
                  </th>
                </>
              )}
              <th className={thSmall}>
                <Trans>First star</Trans>
              </th>
            </tr>
          </thead>
          <tbody>
            {otherError ? (
              <tr>
                <td className={`${tdSpan} px-5 py-8`} colSpan={columns}>
                  <div className="mx-auto max-w-[640px]">
                    <Notice kind="err">
                      <span>
                        {errorMessage(error, locale) ?? <Trans>Check your connection, then try again.</Trans>}
                      </span>
                      <Button className="self-start" onClick={onRetry}>
                        <Trans>Try again</Trans>
                      </Button>
                    </Notice>
                  </div>
                </td>
              </tr>
            ) : data === undefined && !refused ? (
              <tr>
                <td className={`${tdSpan} px-4 py-3`} colSpan={columns}>
                  <Skeleton active />
                </td>
              </tr>
            ) : null}
            {items.map((item, index) => (
              <PersonRow
                key={item.personId}
                slug={slug}
                isDemo={isDemo}
                fixture={fixture}
                item={item}
                group={index === firstUnscored}
                columns={columns}
                compactProfile={compactProfile}
                sortedBy={activeSortedBy?.id ?? null}
                selection={
                  hasSelection
                    ? {
                        checked: selection.allSelected || selection.selected.has(item.personId),
                        selectable: selection.ready && !selection.busy,
                        onToggle: () => selection.onToggleRow(item.personId),
                      }
                    : null
                }
                rolesFact={rolesFact}
                seniorityFact={seniorityFact}
                optionLabel={optionLabel}
                repoColor={repoColor}
                repoName={(id) => compared.find((repo) => repo.id === id)?.fullName ?? `#${id}`}
                countryName={countryName}
                day={day}
                number={number}
              />
            ))}
            {data !== undefined && !isError && items.length === 0 && total === 0 ? (
              <tr>
                <td className={`${tdSpan} px-5 py-12 text-center`} colSpan={columns}>
                  <span className="flex flex-col items-center gap-2.5">
                    {mode === 'preview' ? (
                      <span className={muted}>
                        <Trans>No stargazer matches this slice.</Trans>
                      </span>
                    ) : (
                      <>
                        <span className={muted}>
                          <Trans>No results for this search and these filters.</Trans>
                        </span>
                        {onClearFilters === undefined ? null : (
                          <Button onClick={onClearFilters}>
                            <Trans>Clear the filters</Trans>
                          </Button>
                        )}
                      </>
                    )}
                  </span>
                </td>
              </tr>
            ) : null}
            {refused ? (
              <tr>
                <td className={`${tdSpan} px-5 py-8`} colSpan={columns}>
                  <div className="mx-auto max-w-[640px]">
                    {mode === 'preview' ? (
                      <Notice kind="err">
                        <span className="font-medium">
                          <Trans>
                            This view is no longer up to date with the current configuration or comparison repositories.
                          </Trans>
                        </span>
                        <Button className="self-start" onClick={onCloseAndRefresh}>
                          <Trans>Close and refresh</Trans>
                        </Button>
                      </Notice>
                    ) : (
                      <Notice kind="err">
                        <span className="font-medium">
                          <Trans>The configuration has changed: this filter or sort is no longer valid.</Trans>
                        </span>
                        <span className={`${small} ${mutedSoft}`}>
                          <Trans>
                            A fact or target profile used here was removed at the last publication. A removed option can
                            still be used in a filter.
                          </Trans>
                        </span>
                        <Button className="self-start" onClick={onClearAll}>
                          <Trans>Clear all</Trans>
                        </Button>
                      </Notice>
                    )}
                  </div>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {total > 0 && !isError && data !== undefined ? (
        <div className={mode === 'full' && !bare ? 'px-5 py-3' : 'pt-3'}>
          <Pager
            page={page}
            pageSize={data.pageSize}
            total={total}
            onPage={onPage}
            pageSizeOptions={pageSizeOptions}
            onPageSizeChange={
              onPageSizeChange === undefined ? undefined : (next) => onPageSizeChange(next as PeoplePageSize)
            }
            line={({ from, to, total: all }) =>
              filter.suspects === 'only'
                ? t`${String(from)}–${String(to)} of ${String(all)} · suspects only`
                : t`${String(from)}–${String(to)} of ${String(all)} · suspects excluded`
            }
          />
        </div>
      ) : null}
    </>
  );

  return mode === 'full' && !bare ? (
    <section className={`${card} overflow-hidden !p-0`}>{tableBlock}</section>
  ) : (
    <div className="flex flex-col">{tableBlock}</div>
  );
}

function PersonRow({
  slug,
  isDemo,
  fixture,
  item,
  group,
  columns,
  compactProfile,
  sortedBy,
  selection,
  rolesFact,
  seniorityFact,
  optionLabel,
  repoColor,
  repoName,
  countryName,
  day,
  number,
}: {
  slug: string;
  isDemo: boolean;
  fixture: boolean;
  item: PersonListItem;
  group: boolean;
  columns: number;
  compactProfile: boolean;
  sortedBy: number | null;
  selection: { checked: boolean; selectable: boolean; onToggle: () => void } | null;
  rolesFact: ReturnType<typeof filterableFacts>[number] | undefined;
  seniorityFact: ReturnType<typeof filterableFacts>[number] | undefined;
  optionLabel: ReturnType<typeof useOptionLabel>;
  repoColor: ReadonlyMap<number, string>;
  repoName: (id: number) => string;
  countryName: (code: string | null) => string;
  day: (iso: string) => string;
  number: (value: number) => string;
}) {
  const { t } = useLingui();
  const navigate = useNavigate();
  const openPerson = useContext(OpenPersonContext);
  const shown = useShown();
  const displayName =
    item.name === null || item.name === '' ? (isDemo ? t`No name` : `@${item.login}`) : shown(item.name);
  const roles = rolesFact === undefined ? undefined : item.facts[rolesFact.key];
  const seniority = seniorityFact === undefined ? undefined : item.facts[seniorityFact.key];
  const score = sortedBy === null ? undefined : item.profiles[String(sortedBy)];
  const scoreReason = score?.reason != null && score.reason !== '' ? shown(score.reason) : null;
  const [firstEmail, ...otherEmails] = item.emails;
  const factValues = (fact: NonNullable<typeof rolesFact>, value: boolean | string | string[]) =>
    (Array.isArray(value) ? value : [String(value)]).map((key) => optionLabel(fact, fact.key, key));
  const checked = selection?.checked === true;
  const onRowClick = (event: MouseEvent<HTMLTableRowElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (
      event.target instanceof Element &&
      event.target.closest('a, button, input, label, .ant-checkbox-wrapper, [data-row-select-cell="true"]') !== null
    ) {
      return;
    }
    if (window.getSelection()?.toString() !== '') return;
    if (openPerson !== null) openPerson(item.personId);
    else void navigate({ to: '/p/$slug/people/$personId', params: { slug, personId: String(item.personId) } });
  };
  return (
    <>
      {group ? (
        <tr>
          <td className={groupRowSmall} colSpan={columns}>
            <Trans>Not scored · by first star, newest first</Trans>
          </td>
        </tr>
      ) : null}
      <tr
        onClick={onRowClick}
        className={
          checked ? 'cursor-pointer [&>td]:bg-base-content/5' : 'cursor-pointer hover:[&>td]:bg-base-content/5'
        }
      >
        {selection === null ? null : (
          <td className={`${tdSmall} pl-4`} data-row-select-cell="true">
            <Checkbox
              aria-label={t`Select ${displayName}`}
              checked={selection.checked}
              disabled={!selection.selectable}
              onChange={selection.onToggle}
            />
          </td>
        )}
        <td className={tdSmall}>
          <PersonSummaryPopover slug={slug} personId={item.personId}>
            <span className="flex items-center gap-2">
              <PersonAvatar
                name={item.name}
                login={isDemo ? '—' : item.login}
                email={firstEmail ?? null}
                githubId={item.githubId}
                remote={!isDemo && !fixture}
                size="row"
              />
              <span className="flex min-w-0 flex-col leading-snug">
                <PersonLink slug={slug} personId={item.personId} className="font-medium text-primary-text">
                  {displayName}
                </PersonLink>
                {isDemo || item.name === null || item.name === '' ? null : (
                  <span className={`${small} ${muted}`}>@{item.login}</span>
                )}
                {firstEmail === undefined ? null : (
                  <span className={`${small} whitespace-nowrap text-base-content`}>
                    {firstEmail}
                    {otherEmails.length === 0 ? null : (
                      <span className={muted} title={otherEmails.join(', ')}>
                        {' '}
                        +{otherEmails.length}
                      </span>
                    )}
                  </span>
                )}
              </span>
            </span>
          </PersonSummaryPopover>
        </td>
        {sortedBy === null ? null : (
          <td className={`${tdSmall} max-w-[300px]`}>
            <span className="flex flex-col items-start gap-1">
              <span className="inline-flex flex-wrap items-center gap-1 whitespace-nowrap">
                {score === undefined ? (
                  <span className={`${small} ${muted}`}>
                    <Trans>Not scored</Trans>
                  </span>
                ) : (
                  <LevelTag level={score.level} />
                )}
                {score?.stale === true ? (
                  <span className={tagGold}>
                    <Trans>to recompute</Trans>
                  </span>
                ) : null}
                {score?.source === 'override' ? (
                  <span className={tag}>
                    <Trans>Corrected</Trans>
                  </span>
                ) : null}
              </span>
              {scoreReason === null ? null : (
                <Tooltip title={<span className="block max-w-[360px]">{scoreReason}</span>}>
                  <span
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard trigger for truncated score reason tooltip
                    tabIndex={0}
                    className={`${small} ${muted} line-clamp-2 cursor-help focus-visible:outline-2 focus-visible:outline-primary-text`}
                  >
                    {scoreReason}
                  </span>
                </Tooltip>
              )}
            </span>
          </td>
        )}
        {compactProfile ? null : (
          <td className={tdSmall}>
            <span className="inline-flex max-w-[260px] flex-wrap gap-1">
              {rolesFact === undefined || roles === undefined ? null : roles.state === 'known' ? (
                factValues(rolesFact, roles.value).map((label) => (
                  <span key={label} className={tag}>
                    {label}
                  </span>
                ))
              ) : (
                <span className={`${small} ${muted}`}>
                  {roles.state === 'unknown' ? <Trans>Unknown</Trans> : <Trans>Not searched</Trans>}
                </span>
              )}
              {item.labels.map((label) => (
                <span key={label} className={tagBlue} title={t`Label`}>
                  {shown(label)}
                </span>
              ))}
            </span>
          </td>
        )}
        <td className={tdSmall}>
          <span className="flex flex-col leading-snug">
            {seniorityFact === undefined || seniority === undefined ? null : seniority.state === 'known' ? (
              <span>{factValues(seniorityFact, seniority.value).join(', ')}</span>
            ) : (
              <span className={muted}>
                {seniority.state === 'unknown' ? <Trans>Unknown</Trans> : <Trans>Not searched</Trans>}
              </span>
            )}
            <span className={`${small} ${muted}`}>{item.employerName === null ? '—' : shown(item.employerName)}</span>
          </span>
        </td>
        <td className={tdSmall}>{countryName(item.countryCode)}</td>
        <td className={tdSmall}>
          <CompetingRepoDots
            items={item.repos.map((id) => ({
              id,
              name: repoName(id),
              color: repoColor.get(id) ?? palette.info,
            }))}
          />
        </td>
        {compactProfile ? null : (
          <>
            <td className={`${tdSmall} text-right tabular-nums`}>{number(item.followers)}</td>
            <td className={tdSmall}>
              <span className="inline-flex flex-wrap gap-1">
                <StateTag state={item.enrichState} />
                {item.suspect ? (
                  <span className={tagRed}>
                    <Trans>Suspect</Trans>
                  </span>
                ) : null}
              </span>
            </td>
          </>
        )}
        <td className={`${tdSmall} ${small} ${muted}`}>{day(item.firstStarredAt)}</td>
      </tr>
    </>
  );
}
