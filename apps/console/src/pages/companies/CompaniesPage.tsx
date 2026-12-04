import type {
  CompaniesSummaryView,
  CompanyFactFilterView,
  CompanyItem,
  CompanyListView,
  ProfileSlice,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button } from 'antd';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  bestCell,
  type CompaniesSearch,
  clearedFilters,
  companiesQuery,
  flushPendingQ,
  isAtLeastTwo,
  refusedFilter,
  withPage,
  withQ,
} from '../../companies/search.js';
import { CompanyCountries } from '../../components/CompanyCountries.js';
import { CompetingRepoDots } from '../../components/CompetingRepoDots.js';
import { pageShell } from '../../components/ui.js';
import { useProject } from '../../projects/context.js';
import { companiesListQuery, companiesSummaryQuery } from '../../projects/queries.js';
import { PersonDrawerHost } from '../people/PersonDrawerHost.js';
import { h1, LevelTag, muted, Pager, small, table, tagGold, td, th, useDates } from '../people/ui.js';
import { CardLoading, card, cardTitle, LoadFailure, usePersonLabel } from '../reports/ui.js';
import { CompaniesFilterBar } from './CompaniesFilterBar.js';
import { CompanyCards, CompanyDrawer } from './panel.js';
import { useCompanyTexts, useCompareRepos } from './texts.js';

const SEARCH_DELAY_MS = 300;
const COMPANIES_PAGE_SIZES = [10, 25, 50] as const;

export function CompaniesPage({ search, companyKey }: { search: CompaniesSearch; companyKey?: string }) {
  const { t } = useLingui();
  const { slug } = useProject();
  const navigate = useNavigate();
  const { number } = useDates();
  const summary = useQuery(companiesSummaryQuery(slug));
  const [pageSize, setPageSize] = useState<number>(COMPANIES_PAGE_SIZES[0]);
  const query = companiesQuery(search);
  query.set('page_size', String(pageSize));
  const list = useQuery(companiesListQuery(slug, query));
  const [typed, setTyped] = useState(search.q ?? '');

  const go = useCallback(
    (next: CompaniesSearch, key?: string) =>
      void (key === undefined
        ? navigate({ to: '/p/$slug/companies', params: { slug }, search: next, replace: true, resetScroll: false })
        : navigate({
            to: '/p/$slug/companies/$companyKey',
            params: { slug, companyKey: key },
            search: next,
            resetScroll: false,
          })),
    [navigate, slug],
  );

  const addressQ = search.q ?? '';
  const lastSent = useRef(addressQ);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelSearchTimer = useCallback(() => {
    if (searchTimer.current !== null) {
      clearTimeout(searchTimer.current);
      searchTimer.current = null;
    }
  }, []);
  useEffect(() => {
    if (addressQ !== lastSent.current) {
      lastSent.current = addressQ;
      setTyped(addressQ);
    }
  }, [addressQ]);
  useEffect(() => {
    if (typed === lastSent.current) return;
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      lastSent.current = typed;
      go(withQ(search, typed));
    }, SEARCH_DELAY_MS);
    return cancelSearchTimer;
  }, [typed, search, go, cancelSearchTimer]);

  const navigateWithTyped = useCallback(
    (next: CompaniesSearch, key?: string) => {
      cancelSearchTimer();
      const merged = flushPendingQ(next, typed, lastSent.current);
      if (typed !== lastSent.current) lastSent.current = typed;
      go(merged, key);
    },
    [cancelSearchTimer, go, typed],
  );

  const view = summary.data;
  const refused = list.isError ? refusedFilter(list.error, search) : null;
  const fresh = list.data !== undefined && !list.isPlaceholderData && !list.isError ? list.data : undefined;
  const companies = view === undefined ? '…' : number(view.companies);
  const people = view === undefined ? '…' : number(view.people);
  const clearAll = () => {
    cancelSearchTimer();
    lastSent.current = '';
    setTyped('');
    go(clearedFilters(search));
  };
  const closeDrawer = useCallback(() => {
    navigateWithTyped(search);
  }, [navigateWithTyped, search]);

  return (
    <PersonDrawerHost>
      <main className={pageShell}>
        <div className="flex flex-col gap-0.5">
          <h1 className={h1}>
            <Trans>Companies</Trans>
          </h1>
          <span className={muted}>
            {view !== undefined && view.companies === 0 ? (
              <Trans>Employers of the stargazers of your repository, normalised by domain.</Trans>
            ) : (
              <Trans>
                {companies} distinct companies, employers of {people} people (suspects excluded) among the stargazers of
                your repository · normalised by domain
              </Trans>
            )}
          </span>
        </div>

        {summary.isError ? <LoadFailure error={summary.error} onRetry={() => void summary.refetch()} /> : null}

        <CompaniesFilterBar
          typed={typed}
          onTypedChange={setTyped}
          search={search}
          summary={view}
          refused={refused}
          onSearchChange={(next) => navigateWithTyped(next)}
          onClearAll={clearAll}
        />

        <section className={`${card} flex min-w-0 flex-col gap-3 !px-0 !pt-5 !pb-2`}>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-6">
            <h2 className={cardTitle}>
              <CountLine view={view} list={fresh} all={!isAtLeastTwo(search)} />
            </h2>
          </div>
          <CompaniesTable
            view={view}
            list={list.isError ? undefined : list.data}
            profileMode={search.profile !== undefined}
            profileSlice={search.profile_slice ?? 'high_medium'}
            stale={list.isPlaceholderData}
            error={list.isError && refused === null ? list.error : null}
            refused={refused !== null}
            onRetry={() => void list.refetch()}
            selected={companyKey}
            onSelect={(key) => navigateWithTyped(search, key)}
            onClear={clearAll}
          />
          {fresh === undefined || fresh.items.length === 0 || fresh.total <= COMPANIES_PAGE_SIZES[0] ? null : (
            <div className="px-6 py-2">
              <Pager
                page={fresh.page}
                pageSize={fresh.pageSize}
                total={fresh.total}
                onPage={(page) => navigateWithTyped(withPage(search, page))}
                pageSizeOptions={COMPANIES_PAGE_SIZES}
                onPageSizeChange={(next) => {
                  setPageSize(next);
                  if (search.page !== undefined) go(withPage(search, 1));
                }}
                line={({ from, to, total }) => t`${from}–${to} of ${total}`}
              />
            </div>
          )}
        </section>

        {view === undefined ? null : <CompanyCards summary={view} />}

        <CompanyDrawer companyKey={companyKey ?? null} repo={search.repo} summary={view} onClose={closeDrawer} />
      </main>
    </PersonDrawerHost>
  );
}

function CountLine({ view, list, all }: { view?: CompaniesSummaryView; list?: CompanyListView; all: boolean }) {
  if (view !== undefined && view.companies === 0) return <Trans>No company yet</Trans>;
  if (list === undefined) return <>…</>;
  const total = list.total;
  return all ? (
    <Plural value={total} one="# company" other="# companies" />
  ) : (
    <Plural value={total} one="# company with 2 stargazers or more" other="# companies with 2 stargazers or more" />
  );
}

function CompaniesTable(props: {
  view?: CompaniesSummaryView;
  list?: CompanyListView;
  profileMode: boolean;
  profileSlice: ProfileSlice;
  stale: boolean;
  error: unknown;
  refused: boolean;
  onRetry: () => void;
  selected?: string;
  onSelect: (key: string) => void;
  onClear: () => void;
}) {
  const { view, list, profileMode, profileSlice } = props;
  const facts = view?.filters ?? [];
  const showMatching = profileMode && (profileSlice === 'stale' || profileSlice === 'all');
  const columns = facts.length + 5 + (profileMode ? (showMatching ? 3 : 2) : 0);
  let body: ReactNode;
  if (view !== undefined && view.companies === 0) {
    body = (
      <EmptyRow columns={columns}>
        <span className="font-medium text-base-content">
          <Trans>No company computed yet.</Trans>
        </span>
        <span className={`${small} ${muted}`}>
          <Trans>The list fills in when companies are first computed, from your stargazers' employers.</Trans>
        </span>
      </EmptyRow>
    );
  } else if (props.refused) {
    body = null;
  } else if (props.error !== null) {
    body = (
      <tr>
        <td colSpan={columns} className="px-6 py-4">
          <LoadFailure error={props.error} onRetry={props.onRetry} />
        </td>
      </tr>
    );
  } else if (list === undefined || view === undefined) {
    body = (
      <tr>
        <td colSpan={columns} className="px-6 py-4">
          <CardLoading />
        </td>
      </tr>
    );
  } else if (list.items.length === 0) {
    body = (
      <EmptyRow columns={columns}>
        <span className="font-medium text-base-content">
          <Trans>No results for this search and these filters.</Trans>
        </span>
        <Button className="mt-1.5" onClick={props.onClear} disabled={props.stale}>
          <Trans>Clear the filters</Trans>
        </Button>
      </EmptyRow>
    );
  } else {
    body = list.items.map((item) => (
      <CompanyRow
        key={item.key}
        item={item}
        facts={facts}
        profileMode={profileMode}
        showMatching={showMatching}
        selected={item.key === props.selected}
        stale={props.stale}
        onSelect={() => props.onSelect(item.key)}
      />
    ));
  }
  return (
    <div className="overflow-x-auto">
      <table className={`${table} min-w-[800px] ${props.stale ? 'opacity-60' : ''}`} aria-busy={props.stale}>
        <thead>
          <tr>
            <th className={`${th} !pl-6 align-bottom`}>
              <Trans>Company</Trans>
            </th>
            <th className={`${th} align-bottom`}>
              <Trans>Country</Trans>
            </th>
            {facts.map((fact) => (
              <th key={fact.key} className={`${th} !whitespace-normal align-bottom`}>
                {fact.label}
              </th>
            ))}
            <th className={`${th} align-bottom`}>
              <Trans>Repos</Trans>
            </th>
            {profileMode ? (
              <>
                <th className={`${th} text-right align-bottom`}>
                  <Trans context="profile level">High</Trans>
                </th>
                <th className={`${th} text-right align-bottom`}>
                  <Trans context="profile level">Medium</Trans>
                </th>
                {showMatching ? (
                  <th className={`${th} text-right align-bottom`}>
                    <Trans>Matching</Trans>
                  </th>
                ) : null}
              </>
            ) : null}
            <th className={`${th} text-right align-bottom`}>
              {profileMode ? <Trans>Total stargazers</Trans> : <Trans>Stargazers</Trans>}
            </th>
            <th className={`${th} w-[170px] !whitespace-normal align-bottom`}>
              {profileMode ? (
                <Trans>Best stargazer (filtered group)</Trans>
              ) : (
                <Trans>Best stargazer (audience shown)</Trans>
              )}
            </th>
          </tr>
        </thead>
        <tbody>{body}</tbody>
      </table>
    </div>
  );
}

function EmptyRow({ columns, children }: { columns: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={columns} className="px-6 py-10 text-center">
        <span className="flex flex-col items-center gap-1">{children}</span>
      </td>
    </tr>
  );
}

function CompanyRow(props: {
  item: CompanyItem;
  facts: CompanyFactFilterView[];
  profileMode: boolean;
  showMatching: boolean;
  selected: boolean;
  stale: boolean;
  onSelect: () => void;
}) {
  const { item } = props;
  const texts = useCompanyTexts();
  const repos = useCompareRepos();
  const personLabel = usePersonLabel();
  const { number } = useDates();
  const best = bestCell(item.best, personLabel);
  const cell = `${td} px-1.5`;
  return (
    <tr
      onClick={props.stale ? undefined : props.onSelect}
      className={
        props.selected ? 'cursor-pointer [&>td]:bg-base-content/5' : 'cursor-pointer hover:[&>td]:bg-base-content/5'
      }
    >
      <td className={`${td} pl-6`}>
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={(event) => {
            event.stopPropagation();
            props.onSelect();
          }}
          disabled={props.stale}
          className="flex cursor-pointer flex-col border-0 bg-transparent p-0 text-left font-[inherit] font-medium text-primary-text focus-visible:outline-2 focus-visible:outline-primary-text disabled:cursor-default"
        >
          <span className="[overflow-wrap:anywhere]">{texts.shown(item.name)}</span>
          {item.domain === null ? null : <span className={`${small} ${muted} font-normal`}>{item.domain}</span>}
        </button>
      </td>
      <td className={cell}>
        <CompanyCountries countries={item.countries} />
      </td>
      {props.facts.map((fact) => {
        const entry = item.facts.find((candidate) => candidate.key === fact.key);
        const value = entry?.value ?? null;
        const text = texts.fact(value);
        const long = fact.type === 'text' || fact.type === 'list' || fact.type === 'multi';
        return (
          <td
            key={fact.key}
            className={`${cell} ${long ? `${small} max-w-[150px]` : ''} ${value === null ? muted : ''}`}
          >
            {long ? (
              <span className="line-clamp-2" title={text}>
                {text}
              </span>
            ) : (
              text
            )}
          </td>
        );
      })}
      <td className={cell}>
        <CompetingRepoDots
          items={item.repos.map((repo) => ({
            id: repo,
            name: repos.name(repo),
            color: repos.color(repo),
          }))}
        />
      </td>
      {props.profileMode ? (
        <>
          <td className={`${cell} text-right tabular-nums`}>{number(item.profileCounts?.high ?? 0)}</td>
          <td className={`${cell} text-right tabular-nums`}>{number(item.profileCounts?.medium ?? 0)}</td>
          {props.showMatching ? (
            <td className={`${cell} text-right tabular-nums`}>{number(item.profileCounts?.matching ?? 0)}</td>
          ) : null}
        </>
      ) : null}
      <td className={`${cell} text-right tabular-nums`}>{number(item.stargazers)}</td>
      <td className={`${cell} ${small} leading-relaxed`}>
        {best === null ? (
          <span className={muted}>—</span>
        ) : (
          <span className="flex w-[170px] flex-col">
            <span className="truncate">{best.name}</span>
            {best.profile === null ? null : (
              <span className="flex min-w-0 flex-wrap items-baseline gap-1">
                <span
                  className={`${muted} min-w-0 flex-[0_1_auto] overflow-hidden text-ellipsis whitespace-nowrap`}
                  title={texts.shown(best.profile.name)}
                >
                  {texts.shown(best.profile.name)}
                </span>
                <span className={`${muted} flex-none`}>:</span>
                <span className="flex-none">
                  <LevelTag level={best.profile.level} />
                </span>
                {best.profile.stale ? (
                  <span className={tagGold}>
                    <Trans>to recompute</Trans>
                  </span>
                ) : null}
              </span>
            )}
          </span>
        )}
      </td>
    </tr>
  );
}
