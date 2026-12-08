import { FilterOutlined } from '@ant-design/icons';
import {
  AGENT_CLIENT_CATALOG,
  type DashboardFilter,
  type DashboardView,
  enrichmentPrompt,
  type HighlightedReport,
  isEmptyDashboardFilter,
  type ReportPeriod,
  roleAllows,
  type StarCurve,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Popover as AntPopover, Button, Tooltip } from 'antd';
import { type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { PersonAvatar } from '../../components/PersonAvatar.js';
import {
  cardHighlightInfoBorder,
  pageShell,
  segmentGroupSmall,
  segmentItemSmall,
  segmentItemSmallActive,
} from '../../components/ui.js';
import { highlightedChoices, toggleHighlighted } from '../../onboarding/sync.js';
import { useProject } from '../../projects/context.js';
import {
  companiesSummaryQuery,
  configQuery,
  dashboardQuery,
  enrichmentQuery,
  geoQuery,
  onboardingProgressQuery,
  projectQuery,
  projectQueryKey,
  tokensQuery,
} from '../../projects/queries.js';
import {
  type DashboardSearch,
  dashboardFilterTooLong,
  employerKpi,
  enrichedDetail,
  type GettingStarted,
  gettingStarted,
  invalidFilterPaths,
  isDayOne,
  keepPolling,
  listsRead,
  overlapRows,
  pauseResumeTime,
  profilesScored,
  pruneFilterPaths,
  type StepState,
  scrollToDashboardTop,
  shortName,
  toggleCountry,
  toggleFactUnknown,
  toggleFactValue,
  toggleProfile,
} from '../../reports/dashboard.js';
import type { FactBarRow } from '../../reports/facts.js';
import { palette } from '../../theme/palette.js';
import { CompanyDrawer } from '../companies/panel.js';
import { PersonDrawerHost } from '../people/PersonDrawerHost.js';
import { OpenPersonContext, PersonLink } from '../people/person-opener.js';
import { PersonSummaryPopover } from '../people/person-summary.js';
import {
  check,
  h1,
  Notice,
  Popover,
  StateTag,
  table,
  tagBlue,
  tagGold,
  tagGreen,
  td,
  th,
  useDates,
  useShown,
} from '../people/ui.js';
import { DashboardFilterBar } from './DashboardFilterBar.js';
import { AudienceRegions, GeoSection } from './GeoPage.js';
import { Cohorts } from './RepoPage.js';
import {
  AlertsBanner,
  Bars,
  CardLoading,
  card,
  DescriptionsAsTips,
  Empty,
  FactCard,
  Kpi,
  LoadFailure,
  muted,
  ReportCard,
  Spin,
  small,
  useCountryName,
  useDataKind,
  useFactConfig,
  useNumbers,
  usePersonLabel,
} from './ui.js';

/** While « Getting started » is under way, refresh its inputs at this cadence. */
export const GETTING_STARTED_POLL_MS = 10_000;

/** Couleurs pastel des niveaux de profils visés : Forte → Non évalué (§2.5, §2.6). */
export const levelColors = [
  palette.primary,
  palette.accent,
  palette.neutral,
  palette.baseContent50,
  palette.warning,
  palette.baseContent20,
] as const;

export function DashboardPage({
  search = {},
  onSearch,
}: {
  search?: DashboardSearch;
  onSearch?: (next: DashboardSearch, options?: { replace?: boolean }) => void;
}) {
  const { slug, project, isDemo } = useProject();
  const queryClient = useQueryClient();
  const period: ReportPeriod = search.period ?? '12m';
  const filter = search.filter;
  const filtered = !isEmptyDashboardFilter(filter);
  const [polling, setPolling] = useState(true);
  const [obsoleteForSlug, setObsoleteForSlug] = useState<string | null>(null);
  const [tooLongForSlug, setTooLongForSlug] = useState<string | null>(null);
  const obsoleteNotice = obsoleteForSlug === slug;
  const tooLongNotice = tooLongForSlug === slug;
  const poll = polling ? GETTING_STARTED_POLL_MS : false;
  const dashboard = useQuery({
    ...dashboardQuery(slug, period, filter),
    refetchInterval: poll,
  });
  const me = useQuery(meQuery);
  const enrichment = useQuery({ ...enrichmentQuery(slug), refetchInterval: poll });
  const tokens = useQuery({ ...tokensQuery(slug), refetchInterval: poll });
  const progress = useQuery({ ...onboardingProgressQuery(slug), refetchInterval: poll });
  const config = useFactConfig();
  const view = dashboard.data;
  const geo = useQuery({ ...geoQuery(slug, filter), enabled: view !== undefined });

  const commitSearch = useCallback(
    (nextFilter: DashboardFilter | undefined, nextPeriod: ReportPeriod, options?: { replace?: boolean }) => {
      const next: DashboardSearch = {
        ...(nextFilter === undefined || isEmptyDashboardFilter(nextFilter) ? {} : { filter: nextFilter }),
        ...(nextPeriod === '12m' ? {} : { period: nextPeriod }),
      };
      onSearch?.(next, options);
    },
    [onSearch],
  );

  const setPeriod = useCallback(
    (nextPeriod: ReportPeriod) => {
      commitSearch(filter, nextPeriod);
    },
    [commitSearch, filter],
  );

  const updateFilter = useCallback(
    (nextFilter: DashboardFilter | undefined, options?: { replace?: boolean; scrollTop?: boolean }) => {
      if (dashboardFilterTooLong(nextFilter)) {
        setTooLongForSlug(slug);
        return;
      }
      setTooLongForSlug(null);
      commitSearch(nextFilter, period, options);
      if (options?.scrollTop === true) scrollToDashboardTop();
    },
    [commitSearch, period, slug],
  );

  const handleToggleBar = useCallback(
    (factKey: string, criterion: NonNullable<FactBarRow['filter']>) => {
      const isList = config.facts.find((fact) => fact.key === factKey)?.type === 'list';
      const result =
        'unknown' in criterion
          ? toggleFactUnknown(filter, factKey)
          : toggleFactValue(filter, factKey, criterion.values[0], { list: isList });
      updateFilter(result.next, { scrollTop: result.added });
    },
    [config.facts, filter, updateFilter],
  );

  const handleToggleCountry = useCallback(
    (code: string) => {
      const result = toggleCountry(filter, code);
      updateFilter(result.next, { scrollTop: result.added });
    },
    [filter, updateFilter],
  );

  // Purge chirurgicale d'un ou plusieurs critères obsolètes dans l'URL partagée (`details.paths`, fiche 18 #129).
  const invalidPaths = useMemo(
    () => (filtered && dashboard.isError ? invalidFilterPaths(dashboard.error) : null),
    [filtered, dashboard.isError, dashboard.error],
  );
  useEffect(() => {
    if (invalidPaths === null) return;
    const pruned = pruneFilterPaths(filter, invalidPaths);
    setObsoleteForSlug(slug);
    commitSearch(pruned, period, { replace: true });
  }, [invalidPaths, filter, period, slug, commitSearch]);

  const steps =
    tokens.data === undefined || progress.data === undefined || enrichment.data === undefined
      ? null
      : gettingStarted(tokens.data.tokens, progress.data, enrichment.data);
  const enrichedYet = view?.projectHasEnriched === true;
  useEffect(() => {
    if (enrichedYet) void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports', 'fact'] });
  }, [enrichedYet, queryClient, slug]);
  useEffect(() => {
    if (steps !== null) setPolling(keepPolling(steps.visible, enrichedYet));
  }, [steps, enrichedYet]);
  const owner = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'administer');

  const onGone = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports', 'dashboard'] });
    void queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey });
  }, [queryClient, slug]);

  if (view === undefined) {
    if (dashboard.isError && dashboard.error instanceof ApiError && dashboard.error.code === 'demo_preparing') {
      return <DemoPreparing error={dashboard.error} />;
    }
    return (
      <main className={pageShell}>
        <h1 className={h1}>
          <Trans>Dashboard</Trans>
        </h1>
        {dashboard.isError && invalidPaths === null ? (
          <LoadFailure error={dashboard.error} onRetry={() => void dashboard.refetch()} />
        ) : (
          <section className={card}>
            <CardLoading />
          </section>
        )}
      </main>
    );
  }

  const dayOne = isDayOne(view.kpis, view.projectHasEnriched);
  const distributable = config.facts.filter((fact) => fact.type !== 'text');
  const repoFullName = view.scope.own[0]?.fullName ?? project.repoFullName;
  return (
    <DescriptionsAsTips.Provider value={true}>
      <PersonDrawerHost>
        <main className={pageShell}>
          <h1 className={h1}>
            <Trans>Dashboard</Trans>
          </h1>

          <DashboardFilterBar
            filter={filter}
            projectHasEnriched={view.projectHasEnriched}
            profilesUnlocked={view.projectHasEnriched || profilesScored(view.profiles)}
            compareRepos={view.scope.compare}
            onChange={(next) => updateFilter(next)}
            actions={owner || isDemo ? <CustomizeCards view={view} ready={config.loaded} /> : null}
          />

          {obsoleteNotice ? (
            <Notice kind="info" onClose={() => setObsoleteForSlug(null)}>
              <span>
                <Trans>One or more filters in the URL are no longer in the configuration and were removed.</Trans>
              </span>
            </Notice>
          ) : null}

          {tooLongNotice ? (
            <Notice kind="warn" onClose={() => setTooLongForSlug(null)}>
              <span>
                <Trans>Too many active filters at once.</Trans>
              </span>
            </Notice>
          ) : null}

          <AlertsBanner />
          {steps === null || !steps.visible ? null : <GettingStartedCard steps={steps} owner={owner} />}
          <CurveCard
            curve={view.curve}
            repoFullName={repoFullName}
            filtered={filtered}
            loading={dashboard.isPlaceholderData}
            period={period}
            onPeriodChange={setPeriod}
            hideHeader
            side={<Kpis stacked view={view} filtered={filtered} enrichment={enrichment.data} />}
            bottom={<AudienceRegions view={geo.data} />}
          />
          <LatestStargazers view={view} filtered={filtered} />
          <ProfilesCard
            view={view}
            dayOne={dayOne}
            filtered={filtered}
            filter={filter}
            onFilterProfile={(profileId) =>
              updateFilter(toggleProfile(filter, profileId, 'medium', true), { scrollTop: true })
            }
          />

          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(340px,100%),1fr))] gap-6">
            {view.cards.map((key) => (
              <DashboardCard
                key={key}
                report={key}
                view={view}
                filter={filter}
                dayOne={dayOne}
                filtered={filtered}
                onToggleBar={handleToggleBar}
                onGone={onGone}
              />
            ))}
            {config.loaded && distributable.length === 0 ? (
              <section className={`${card} col-span-full flex flex-col gap-3`}>
                <Empty>
                  <span>
                    <Trans>
                      No fact to break down: yes / no, choice, multiple choice or list facts are created in{' '}
                      <Link to="/p/$slug/settings/instructions" params={{ slug }} className="text-primary-text">
                        Agent instructions
                      </Link>
                      .
                    </Trans>
                  </span>
                </Empty>
              </section>
            ) : null}
          </div>
          <GeoSection
            key={slug}
            filter={filter}
            repoFullName={repoFullName}
            onToggleCountry={handleToggleCountry}
            showRegions={false}
          />
          {view.cohorts.byRole === null ? null : <Cohorts view={view} filtered={filtered} />}
        </main>
      </PersonDrawerHost>
    </DescriptionsAsTips.Provider>
  );
}

function DemoPreparing({ error }: { error: ApiError }) {
  const { locale } = useDates();
  return (
    <main className="flex min-h-[600px] flex-1 items-center justify-center px-8 pt-6 pb-10">
      <section role="status" className={`${card} flex max-w-[420px] flex-col items-center gap-2.5 p-7 text-center`}>
        <Spin size={22} />
        <h1 className={h1}>
          <Trans>The demo is being prepared</Trans>
        </h1>
        <span className={muted}>{errorMessage(error, locale)}</span>
      </section>
    </main>
  );
}

/** A duration left in hours and minutes: the total minutes rounded first (never « 1 h 60 »), at least 1 minute. */
export function durationParts(seconds: number): { hours: number; minutes: number } {
  const total = Math.max(1, Math.round(seconds / 60));
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}

/** The text of a duration left, in the language of the console (AGENTS.md §8). */
function useFormatDuration(): (seconds: number) => string {
  const { t } = useLingui();
  return (seconds) => {
    const { hours, minutes } = durationParts(seconds);
    if (hours === 0) return t`${minutes} min`;
    const padded = String(minutes).padStart(2, '0');
    return minutes === 0 ? t`${hours} h` : t`${hours} h ${padded}`;
  };
}

function IconHorizontalToggles() {
  return (
    <svg
      viewBox="0 0 16 16"
      width={16}
      height={16}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 3.5h1.75M7.25 3.5h6.75" />
      <circle cx="5.5" cy="3.5" r="1.75" />
      <path d="M2 8h7M12.5 8h1.5" />
      <circle cx="10.75" cy="8" r="1.75" />
      <path d="M2 12.5h3.75M9.25 12.5h4.75" />
      <circle cx="7.5" cy="12.5" r="1.75" />
    </svg>
  );
}

function CustomizeCards({ view, ready }: { view: DashboardView; ready: boolean }) {
  const { slug } = useProject();
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const config = useFactConfig();
  const { locale } = useDates();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<HighlightedReport[]>([]);
  const choices = highlightedChoices(config.facts);
  const order = choices.map((choice) => choice.key);
  const save = useMutation({
    mutationFn: (reports: HighlightedReport[]) => api.changeHighlightedReports(slug, reports),
    onSuccess: (updatedProject) => {
      queryClient.setQueryData(projectQuery(slug).queryKey, updatedProject);
      void queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports', 'dashboard'] });
    },
  });
  const close = useCallback(() => {
    setOpen(false);
    save.reset();
  }, [save]);
  const label = (choice: (typeof choices)[number]) => {
    if (choice.fact !== undefined) {
      const factName = choice.fact;
      return t`Distribution: ${factName}`;
    }
    switch (choice.key) {
      case 'overlap':
        return t`Overlap with compared repos`;
      case 'companies':
        return t`Top companies`;
      default:
        return choice.key;
    }
  };
  const title = t({ message: 'Customize' });
  return (
    <span className="relative inline-flex">
      <Button
        type="primary"
        ghost
        icon={<IconHorizontalToggles />}
        aria-expanded={open}
        disabled={!ready}
        onClick={() => {
          if (open) close();
          else {
            setDraft(order.filter((key) => view.highlighted.includes(key)));
            setOpen(true);
          }
        }}
      >
        {title}
      </Button>
      <Popover label={title} open={open} onClose={close} align="right" width={360}>
        <span className="font-medium text-base-content">
          <Trans>Highlighted reports</Trans>
        </span>
        <span className={`${small} ${muted}`}>
          <Trans>Checked cards come first on the dashboard, in the order of this list; the others follow.</Trans>
        </span>
        <div className="flex flex-col gap-1">
          {choices.map((choice) => (
            <label
              key={choice.key}
              className={`${check} rounded-box bg-base-200 px-2.5 py-1.5 hover:bg-base-content/10`}
            >
              <input
                type="checkbox"
                className="m-0"
                checked={draft.includes(choice.key)}
                onChange={() => setDraft(toggleHighlighted(order, draft, choice.key))}
              />
              <span className="flex-1">{label(choice)}</span>
            </label>
          ))}
        </div>
        {save.isError ? (
          <span role="alert" className={`${small} text-error-content`}>
            {errorMessage(save.error, locale) ?? t`The action failed.`}
          </span>
        ) : null}
        <span className="flex justify-end gap-2">
          <Button size="small" onClick={close}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            size="small"
            type="primary"
            loading={save.isPending}
            onClick={() => save.mutate(draft, { onSuccess: () => setOpen(false) })}
          >
            <Trans>Save</Trans>
          </Button>
        </span>
      </Popover>
    </span>
  );
}

function GettingStartedCard({ steps, owner }: { steps: GettingStarted; owner: boolean }) {
  const { slug } = useProject();
  return (
    <section className={`${cardHighlightInfoBorder} flex flex-col gap-3`}>
      <span className="-mx-4 block border-0 border-b border-dashed border-btn-border px-4 pb-4 font-semibold text-base-content">
        <Trans>Getting started</Trans>
      </span>
      {/* Chaque étape est une carte cliquable numérotée qui mène à l'écran où la faire avancer. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-2.5">
        <Link to="/p/$slug/settings/mcp" params={{ slug }} className={stepLink}>
          <AgentStep number={1} step={steps.agent} />
        </Link>
        <Link to="/p/$slug/settings/general" params={{ slug }} className={stepLink}>
          <SyncStepLine number={2} step={steps.sync} />
        </Link>
        {steps.agent.state === 'done' || !owner ? (
          <Link to="/p/$slug/enrichment" params={{ slug }} className={stepLink}>
            <CalibrationStep
              number={3}
              step={steps.calibration}
              owner={owner}
              agentDone={steps.agent.state === 'done'}
            />
          </Link>
        ) : (
          <Link to="/p/$slug/settings/mcp" params={{ slug }} className={stepLink}>
            <CalibrationStep number={3} step={steps.calibration} owner={owner} agentDone={false} />
          </Link>
        )}
      </div>
    </section>
  );
}

/** Carte d'étape cliquable de « Mise en route » : la carte entière est le lien, survol plus foncé. */
const stepLink =
  'block h-full rounded-box text-base-content no-underline hover:text-base-content hover:no-underline [&>div]:h-full [&>div]:transition-colors [&:hover>div]:bg-base-300';

function Step({
  number,
  state,
  label,
  children,
}: {
  number?: number;
  state: StepState;
  label: ReactNode;
  children: ReactNode;
}) {
  const pill = state === 'done' ? tagGreen : state === 'running' ? tagBlue : tagGold;
  return (
    <div className="flex items-start gap-2.5 rounded-box bg-base-200 px-3 py-2.5">
      <span className={`${pill} flex-none`}>
        {state === 'done' ? (
          <Trans context="getting started">Done</Trans>
        ) : state === 'running' ? (
          <Trans context="getting started">In progress</Trans>
        ) : state === 'paused' ? (
          <Trans context="getting started">Paused</Trans>
        ) : (
          <Trans context="getting started">To do</Trans>
        )}
      </span>
      <span className="flex flex-col gap-0.5">
        <span className="font-medium text-base-content">
          {number === undefined ? (
            label
          ) : (
            <>
              <span className="tabular-nums">{number}. </span>
              {label}
            </>
          )}
        </span>
        <span className={`${small} ${muted}`}>{children}</span>
      </span>
    </div>
  );
}

function AgentStep({ number, step }: { number?: number; step: GettingStarted['agent'] }) {
  const { fullDay, locale } = useDates();
  const label = <Trans context="getting started">Agent connected</Trans>;
  if (step.state !== 'done' || step.token?.lastUsedAt == null) {
    return (
      <Step number={number} state="todo" label={label}>
        <Trans>no agent token used yet</Trans>
      </Step>
    );
  }
  const name = step.token.name;
  const date = fullDay(step.token.lastUsedAt);
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(
    new Date(step.token.lastUsedAt),
  );
  return (
    <Step number={number} state="done" label={label}>
      <Trans>
        token “{name}” · last call on {date} at {time}
      </Trans>
    </Step>
  );
}

export function SyncStepLine({
  number,
  step,
  timeZone,
}: {
  number?: number;
  step: GettingStarted['sync'];
  timeZone?: string;
}) {
  const { locale } = useDates();
  const formatDuration = useFormatDuration();
  const label = <Trans context="getting started">GitHub sync</Trans>;
  if (step.state === 'done') {
    return (
      <Step number={number} state="done" label={label}>
        <Trans>your repository and starred lists: done</Trans>
      </Step>
    );
  }
  if (step.stage === 'repos') {
    return (
      <Step number={number} state="running" label={label}>
        <Trans>your repository: in progress · starred lists: after your repository</Trans>
      </Step>
    );
  }
  const percent = step.percent;
  const left = step.estimatedSeconds === null ? null : formatDuration(step.estimatedSeconds);
  const resumeTime = step.state === 'paused' ? pauseResumeTime(step.pausedUntil, locale, timeZone) : null;
  return (
    <Step number={number} state={step.state} label={label}>
      {left === null ? (
        <Trans>your repository: done · starred lists: {percent} %</Trans>
      ) : (
        <Trans>
          your repository: done · starred lists: {percent} %, ≈ {left} left
        </Trans>
      )}
      {resumeTime === null ? null : (
        <span className="mt-1 block tabular-nums">
          <Trans>Paused: GitHub hourly quota reached. Resumes automatically at {resumeTime}.</Trans>
        </span>
      )}
    </Step>
  );
}

function CalibrationStep({
  number,
  step,
  owner,
  agentDone,
}: {
  number?: number;
  step: GettingStarted['calibration'];
  owner: boolean;
  agentDone: boolean;
}) {
  const { slug, project } = useProject();
  const { fullDay, locale } = useDates();
  const label = <Trans context="getting started">Calibration</Trans>;
  if (step.state === 'done') {
    const date = step.openedAt === null ? '—' : fullDay(step.openedAt);
    return (
      <Step number={number} state="done" label={label}>
        <Trans>launched on the whole audience on {date}</Trans>
      </Step>
    );
  }
  if (step.state === 'running') {
    const { processed, count } = step;
    return (
      <Step number={number} state="running" label={label}>
        <Trans>
          {processed} / {count} processed · to validate before launching on the whole audience
        </Trans>
      </Step>
    );
  }
  if (!step.drawn) {
    return (
      <Step number={number} state="todo" label={label}>
        <Trans>The calibration will be drawn at the end of the sync of your repository.</Trans>
      </Step>
    );
  }
  const count = step.count;
  const clientLabel = AGENT_CLIENT_CATALOG[project.agentClient].label;
  const prompt = enrichmentPrompt(slug, locale, {
    client: project.agentClient,
    mcpServerName: project.mcpServerName,
  });
  return (
    <Step number={number} state="todo" label={label}>
      {!owner ? (
        <Plural
          value={count}
          one="The calibration stargazer has been drawn: it will be enriched first."
          other="The # calibration stargazers have been drawn: they will be enriched first."
        />
      ) : agentDone ? (
        <Trans>
          <Plural
            value={count}
            one="The calibration stargazer has been drawn"
            other="The # calibration stargazers have been drawn"
          />
          : ask {clientLabel} “{prompt}”
        </Trans>
      ) : (
        <Trans>
          <Plural
            value={count}
            one="The calibration stargazer has been drawn"
            other="The # calibration stargazers have been drawn"
          />
          . Set up your agent in <span className="font-medium text-primary-text">Settings › MCP agent</span> to start
          the enrichment.
        </Trans>
      )}
    </Step>
  );
}

export function Kpis({
  view,
  filtered,
  enrichment,
  stacked = false,
}: {
  view: DashboardView;
  filtered: boolean;
  enrichment: Parameters<typeof enrichedDetail>[1];
  stacked?: boolean;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const { n, pct, pct1 } = useNumbers();
  const k = view.kpis;
  const stargazers = n(k.stargazers);
  const suspects = n(k.suspects);
  const audience = n(k.audience);
  const newStargazers = n(k.new30Days);
  const pending = n(k.pending);
  const employer = employerKpi(k, view.projectHasEnriched);
  const detail = enrichedDetail(k, enrichment, view.projectHasEnriched);
  const enrichedShare = pct(k.enriched, k.audience);
  const toReview = n(k.toReview);
  const skipped = k.skipped;
  const error = n(k.error);
  const drawnCount = enrichment?.calibration.count ?? 0;
  const employerShare = pct(k.withEmployer, k.audience);
  const companies = n(k.companies);
  const suspectShare = pct1(k.suspects, k.stargazers);
  const reviewCount = k.toReview;
  return (
    <div className={stacked ? 'flex flex-col' : 'grid grid-cols-[repeat(auto-fit,minmax(min(240px,100%),1fr))] gap-6'}>
      <Kpi
        row={stacked}
        detailInPopover
        label={t({ message: `Unique stargazers` })}
        value={stargazers}
        detail={
          <Trans>
            including {suspects} suspects, i.e. {audience} excluding suspects · +{newStargazers} over 30 days
          </Trans>
        }
      />
      <Kpi
        row={stacked}
        detailInPopover
        label={t`Enriched`}
        value={n(k.enriched)}
        detail={
          detail === 'notDrawn' ? (
            <Trans>{pending} pending · the calibration has not been drawn yet</Trans>
          ) : detail === 'drawn' ? (
            <Trans>
              {pending} pending · the calibration comes first: {drawnCount} stargazers drawn
            </Trans>
          ) : (
            <Trans>
              {enrichedShare} of the {audience} excluding suspects · {pending} pending · {toReview} to review ·{' '}
              <Plural value={skipped} other="# skipped" /> · {error} in error
            </Trans>
          )
        }
        corner={
          reviewCount === 0 ? undefined : (
            <Link to="/p/$slug/review" params={{ slug }} className={`${small} font-medium text-primary-text`}>
              <Plural value={reviewCount} one="# to review" other="# to review" />
            </Link>
          )
        }
      />
      {employer.kind === 'declared' ? (
        <Kpi
          row={stacked}
          detailInPopover
          label={t({ message: 'Declared companies' })}
          value={n(employer.value)}
          detail={<Trans>from the “company” field of the GitHub profiles · confirmed later by the enrichment</Trans>}
        />
      ) : (
        <Kpi
          row={stacked}
          detailInPopover
          label={t`People with an identified employer`}
          value={n(employer.value)}
          detail={
            <Trans>
              {employerShare} of the {audience} excluding suspects · {companies} distinct companies
            </Trans>
          }
        />
      )}
      <Kpi
        row={stacked}
        detailInPopover
        label={t`Suspect accounts`}
        value={suspects}
        detail={
          filtered ? (
            <Trans>Suspect accounts are excluded from filtered views</Trans>
          ) : (
            <Trans>
              {suspectShare} of the {stargazers} · excluded from every other figure
            </Trans>
          )
        }
      />
    </div>
  );
}

function ProfilesCard({
  view,
  dayOne,
  filtered,
  filter,
  onFilterProfile,
}: {
  view: DashboardView;
  dayOne: boolean;
  filtered: boolean;
  filter: DashboardFilter | undefined;
  onFilterProfile: (profileId: number) => void;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const shown = useShown();
  const { n } = useNumbers();
  const profiles = view.profiles.profiles;
  const audience = n(view.profiles.base);
  const levels = [
    t({ message: 'High', context: 'profile level' }),
    t({ message: 'Medium', context: 'profile level' }),
    t({ message: 'Low', context: 'profile level' }),
    t({ message: 'Unknown', context: 'profile level' }),
    t`To recompute`,
    t`Not scored`,
  ];
  const sliceByIndex: Readonly<Record<number, 'high' | 'medium' | 'stale'>> = {
    0: 'high',
    1: 'medium',
    4: 'stale',
  };
  const scored = profiles.length > 0 && (!dayOne || profilesScored(view.profiles));
  const profileCount = profiles.length;
  const names = profiles.map((profile) => shown(profile.name)).join(', ');
  return (
    <ReportCard label={t`Target profiles`} title={<Trans>Target profiles</Trans>}>
      {profiles.length === 0 ? (
        <Empty>
          <span>
            <Trans>
              No target profile: create them in{' '}
              <Link to="/p/$slug/settings/profiles" params={{ slug }} className="text-primary-text">
                Settings › Target profiles
              </Link>
              .
            </Trans>
          </span>
        </Empty>
      ) : filtered && view.profiles.base === 0 ? (
        <Empty>
          <span>
            <Trans>No stargazer matches these filters.</Trans>
          </span>
        </Empty>
      ) : !scored ? (
        <Empty>
          <span className="font-medium text-base-content">
            <Trans>No one is enriched yet.</Trans>
          </span>
          <span className={`${small} ${muted}`}>
            <Trans>
              The {audience} people of the audience are “Not scored” for the{' '}
              <Plural value={profileCount} one="target profile" other="# target profiles" />: {names}.
            </Trans>
          </span>
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className={`${table} min-w-[900px]`}>
            <thead>
              <tr>
                <th className={th}>
                  <span className="sr-only">
                    <Trans>Profile</Trans>
                  </span>
                </th>
                <th className={`${th} w-[34%]`} />
                {levels.map((level) => (
                  <th key={level} className={`${th} text-right`}>
                    {level}
                  </th>
                ))}
                <th className={`${th} w-10 text-right`}>
                  <span className="sr-only">
                    <Trans>Filter</Trans>
                  </span>
                </th>
              </tr>
            </thead>
            <tbody>
              {profiles.map((profile) => {
                const profileName = shown(profile.name);
                const cells = [
                  profile.high,
                  profile.medium,
                  profile.low,
                  profile.unknown,
                  profile.stale,
                  profile.unscored,
                ];
                const criterion = filter?.profiles?.[String(profile.profileId)];
                const activeOnDashboard =
                  criterion !== undefined &&
                  criterion.min === 'medium' &&
                  criterion.fresh_only === true &&
                  criterion.levels === undefined &&
                  criterion.stale_only !== true;
                return (
                  <tr key={profile.profileId}>
                    <td className={`${td} font-medium`}>
                      <Link
                        to="/p/$slug/profiles/$profileId"
                        params={{ slug, profileId: String(profile.profileId) }}
                        className="text-base-content no-underline hover:text-primary-hover hover:underline"
                      >
                        {profileName}
                      </Link>
                    </td>
                    <td className={td}>
                      <AntPopover
                        trigger={['hover', 'focus']}
                        placement="bottom"
                        content={
                          <div className="flex min-w-[200px] flex-col gap-1.5 text-caption">
                            {cells.map((value, index) => (
                              <span key={levels[index]} className="flex items-center justify-between gap-4">
                                <span className="inline-flex items-center gap-1.5">
                                  <span
                                    className="h-2.5 w-2.5 rounded-xs"
                                    style={{
                                      background: levelColors[index],
                                      boxShadow: `inset 0 0 0 1px ${index === 5 ? palette.baseContent10 : levelColors[index]}`,
                                    }}
                                  />
                                  {levels[index]}
                                </span>
                                <span className="tabular-nums">{n(value)}</span>
                              </span>
                            ))}
                          </div>
                        }
                      >
                        <button
                          type="button"
                          className="flex w-full cursor-help gap-0.5 rounded-xs border-0 bg-transparent p-0"
                          aria-label={`${profileName}: ${cells.map((value, index) => `${levels[index]} ${n(value)}`).join(', ')}`}
                        >
                          {cells.map((value, index) =>
                            value === 0 ? null : (
                              <span
                                key={levels[index]}
                                className="h-3.5 min-w-0 rounded-xs"
                                style={{
                                  flex: `${value} 1 0`,
                                  background: levelColors[index],
                                  boxShadow: `inset 0 0 0 1px ${index === 5 ? palette.baseContent10 : levelColors[index]}`,
                                }}
                              />
                            ),
                          )}
                        </button>
                      </AntPopover>
                    </td>
                    {cells.map((value, index) => {
                      const slice = sliceByIndex[index];
                      return (
                        <td key={levels[index]} className={`${td} text-right tabular-nums`}>
                          {slice !== undefined && value > 0 ? (
                            <Link
                              to="/p/$slug/profiles/$profileId"
                              params={{ slug, profileId: String(profile.profileId) }}
                              search={{ slice }}
                              className="text-primary-text no-underline hover:underline"
                            >
                              {n(value)}
                            </Link>
                          ) : (
                            n(value)
                          )}
                        </td>
                      );
                    })}
                    <td className={`${td} text-right`}>
                      <Tooltip title={t`Filter dashboard by this profile`}>
                        <Button
                          size="small"
                          color={activeOnDashboard ? 'primary' : 'default'}
                          variant={activeOnDashboard ? 'filled' : 'text'}
                          icon={<FilterOutlined aria-hidden="true" />}
                          aria-label={t`Filter dashboard by ${profileName}`}
                          aria-pressed={activeOnDashboard}
                          onClick={() => onFilterProfile(profile.profileId)}
                        />
                      </Tooltip>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </ReportCard>
  );
}

function DashboardCard(props: {
  report: HighlightedReport;
  view: DashboardView;
  filter: DashboardFilter | undefined;
  dayOne: boolean;
  filtered: boolean;
  onToggleBar: (factKey: string, criterion: NonNullable<FactBarRow['filter']>) => void;
  onGone: () => void;
}) {
  const { report, view } = props;
  if (report.startsWith('fact:')) {
    return (
      <FactCard
        factKey={report.slice('fact:'.length)}
        filter={props.filter}
        noneEnriched={props.dayOne}
        onToggleBar={props.onToggleBar}
        onGone={props.onGone}
      />
    );
  }
  switch (report) {
    case 'overlap':
      return <OverlapCard view={view} />;
    case 'companies':
      return <TopCompanies view={view} dayOne={props.dayOne} filtered={props.filtered} />;
    default:
      return null;
  }
}

export function CurveCard({
  curve,
  repoFullName,
  filtered,
  loading,
  period,
  onPeriodChange,
  side,
  hideHeader = false,
  bottom,
}: {
  curve: StarCurve | null;
  repoFullName: string;
  filtered: boolean;
  loading: boolean;
  period: ReportPeriod;
  onPeriodChange: (period: ReportPeriod) => void;
  /** Colonne de droite (1/3), à côté du graphique (2/3) : les chiffres clés du tableau de bord. */
  side?: ReactNode;
  /** Masque l'en-tête « Audience · repo (i) » et place le sélecteur de période au-dessus de la colonne de droite. */
  hideHeader?: boolean;
  /** Contenu fusionné sous la courbe et les compteurs (ex. répartition par région). */
  bottom?: ReactNode;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const { n, locale } = useNumbers();
  const { marker } = useDataKind();
  // Mesure la largeur réelle du conteneur pour remplir 100 % sans bandes vides ni déformation du texte SVG.
  const chartBoxRef = useRef<HTMLDivElement | null>(null);
  const [chartWidth, setChartWidth] = useState(680);
  useEffect(() => {
    const node = chartBoxRef.current;
    if (node === null || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const next = Math.round(node.getBoundingClientRect().width);
      if (next > 0) setChartWidth(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // Short label on the button; the full label is its accessible name and its tooltip.
  const periodOptions: ReadonlyArray<{ value: ReportPeriod; short: string; label: string }> = [
    { value: '30d', short: t({ message: '30D', context: 'period' }), label: t({ message: `Last 30 days` }) },
    { value: '90d', short: t({ message: '90D', context: 'period' }), label: t({ message: `Last 90 days` }) },
    { value: '12m', short: t({ message: '12M', context: 'period' }), label: t`Last 12 months` },
    { value: 'all', short: t({ message: 'All', context: 'period' }), label: t`Since the start` },
  ];
  const periodSelect = (
    <fieldset aria-label={t`Period`} className={`m-0 flex-wrap border-0 ${segmentGroupSmall}`}>
      {periodOptions.map((option) => {
        const active = period === option.value;
        return (
          <Tooltip key={option.value} title={option.label}>
            <button
              type="button"
              aria-pressed={active}
              aria-label={option.label}
              onClick={() => onPeriodChange(option.value)}
              className={active ? segmentItemSmallActive : segmentItemSmall}
            >
              {option.short}
            </button>
          </Tooltip>
        );
      })}
    </fieldset>
  );
  const withSide = (content: ReactNode, showPeriod: boolean) =>
    side === undefined ? (
      <>
        {hideHeader && showPeriod ? <div className="flex justify-end">{periodSelect}</div> : null}
        {content}
      </>
    ) : (
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div ref={chartBoxRef} className="min-w-0 lg:col-span-2 lg:self-end">
          {content}
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          {hideHeader && showPeriod ? <div className="flex justify-end">{periodSelect}</div> : null}
          {side}
        </div>
      </div>
    );
  const wrapCard = (body: ReactNode, header: { title: ReactNode; aside?: ReactNode; subtitle?: ReactNode }) =>
    hideHeader ? (
      <section aria-label={t`Audience`} className={`${card} flex flex-col gap-4`}>
        {body}
        {bottom}
      </section>
    ) : (
      <ReportCard label={t`Audience`} title={header.title} aside={header.aside} subtitle={header.subtitle}>
        {body}
        {bottom}
      </ReportCard>
    );
  if (curve === null) {
    const repoName = repoFullName;
    const emptyTitle = filtered && repoName !== '' ? <Trans>Audience · {repoName}</Trans> : <Trans>Audience</Trans>;
    return wrapCard(
      withSide(
        filtered ? (
          <Empty>
            <span>
              <Trans>No stargazer matches these filters.</Trans>
            </span>
          </Empty>
        ) : (
          <Empty>
            <span>
              <Trans>No star history available for this repository yet.</Trans>
            </span>
            <Link to="/p/$slug/settings/general" params={{ slug }} className={`${small} text-primary-text`}>
              <Trans>See project settings</Trans>
            </Link>
          </Empty>
        ),
        filtered,
      ),
      { title: emptyTitle, aside: filtered ? periodSelect : undefined },
    );
  }
  const repoName = curve.repo.fullName;
  const title = <Trans>Audience · {repoName}</Trans>;
  if (loading) {
    return wrapCard(withSide(<CardLoading />, true), { title, aside: periodSelect });
  }
  const points = curve.points;
  const top = Math.max(10, ...points.map((point) => point.value));
  const step = 10 ** Math.floor(Math.log10(top));
  const max = Math.ceil(top / step) * step;
  const width = Math.max(320, chartWidth);
  const yLabelRight = Math.max(20, n(max).length * 7);
  const plotLeft = yLabelRight + 8;
  const plotRight = width - 6;
  const x = (index: number) => plotLeft + (index * Math.max(1, plotRight - plotLeft)) / Math.max(1, points.length - 1);
  const y = (value: number) => 136 - (value / max) * 124;
  const path = points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${x(index).toFixed(1)} ${y(point.value).toFixed(1)}`)
    .join(' ');
  const area = `${path} L${x(points.length - 1).toFixed(1)} 136 L${x(0).toFixed(1)} 136 Z`;
  const month = new Intl.DateTimeFormat(locale, { month: 'short' });
  const day = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });
  const every = Math.max(1, Math.ceil(points.length / 12));
  const labelOf = (iso: string, index: number) =>
    points.length > 14
      ? index % every === 0
        ? day.format(new Date(iso))
        : ''
      : month.format(new Date(new Date(iso).getTime() - 1));
  const last = points.at(-1);
  const firstValue = n(points[0]?.value ?? 0);
  const lastValue = n(last?.value ?? 0);
  const trackedSince = day.format(new Date(curve.trackedSince));
  const periodText =
    period === '12m'
      ? t`over 12 months`
      : period === '90d'
        ? t`over 90 days`
        : period === '30d'
          ? t`over 30 days`
          : t`since the start`;
  const sampleSize = marker?.sample === undefined ? null : n(marker.sample.size);
  return wrapCard(
    withSide(
      <svg
        viewBox={`0 0 ${width} 160`}
        className="block h-[160px] w-full"
        role="img"
        aria-label={`${t`Cumulative stars of ${repoName} ${periodText}, from ${firstValue} to ${lastValue}`}${
          curve.scale === 1 ? '' : t`, simulated curve, extrapolated from a fictitious sample`
        }`}
      >
        {[0, 1, 2].map((k) => {
          const value = (k * max) / 2;
          return (
            <g key={k}>
              <line
                x1={plotLeft}
                x2={plotRight}
                y1={y(value)}
                y2={y(value)}
                stroke={k === 0 ? palette.baseContent50 : palette.baseContent10}
              />
              <text
                x={yLabelRight}
                y={y(value) + 4}
                textAnchor="end"
                className="text-caption"
                fill={palette.baseContent70}
              >
                {n(Math.round(value))}
              </text>
            </g>
          );
        })}
        <path d={area} fill={palette.primary} fillOpacity="0.2" />
        <path
          d={path}
          fill="none"
          stroke={palette.primaryText}
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        {points.map((point, index) => (
          <g key={point.at}>
            <circle cx={x(index)} cy={y(point.value)} r="10" fill="transparent">
              <title>{`${day.format(new Date(point.at))}: ${n(point.value)}`}</title>
            </circle>
            <text
              x={x(index)}
              y="154"
              textAnchor={index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'}
              className="text-caption"
              fill={palette.baseContent70}
            >
              {labelOf(point.at, index)}
            </text>
          </g>
        ))}
        {last === undefined ? null : (
          <>
            <circle
              cx={x(points.length - 1)}
              cy={y(last.value)}
              r="5"
              fill={palette.primaryText}
              stroke={palette.base100}
              strokeWidth="2"
            />
            <text
              x={x(points.length - 1)}
              y={Math.max(14, y(last.value) - 12)}
              textAnchor="end"
              className="text-caption"
              fontWeight="600"
              fill={palette.baseContent}
            >
              {lastValue}
            </text>
          </>
        )}
      </svg>,
      true,
    ),
    {
      title,
      aside: periodSelect,
      subtitle: (
        <span className="flex flex-col gap-1">
          {curve.scale === 1 ? (
            <span>
              <Trans>Before the start of the tracking ({trackedSince}): rebuilt from the current stars</Trans>
            </span>
          ) : (
            <span>
              {sampleSize === null ? (
                <Trans>Simulated curve · extrapolated from a fictitious sample</Trans>
              ) : (
                <Trans>Simulated curve · extrapolated from a fictitious sample of {sampleSize} stargazers</Trans>
              )}
            </span>
          )}
          {curve.tooFew.length === 0 ? null : (
            <span>
              {curve.tooFew.map((row) => `${shortName(row.repo.fullName)}: ${n(row.stars)} ★`).join(' · ')}{' '}
              <Trans>(too few for a curve)</Trans>
            </span>
          )}
        </span>
      ),
    },
  );
}

export function OverlapCard({ view }: { view: DashboardView }) {
  const { slug } = useProject();
  const { t } = useLingui();
  const { n, pct, pct1 } = useNumbers();
  const formatDuration = useFormatDuration();
  const progress = useQuery({ ...onboardingProgressQuery(slug), refetchInterval: false });
  const title = t`Overlap with compared repos`;
  if (view.scope.compare.length === 0) {
    return (
      <ReportCard label={title} title={title}>
        <Empty>
          <span>
            <Trans>
              No comparison repository: add some in{' '}
              <Link to="/p/$slug/settings/competitors" params={{ slug }} className="text-primary-text">
                Settings › Compared repos
              </Link>
              .
            </Trans>
          </span>
        </Empty>
      </ReportCard>
    );
  }
  const shares = overlapRows(view);
  const share = pct(Math.round(shares.readShare * 1000), 1000);
  const base = n(view.overlap.listsRead);
  const starred = progress.data?.starred ?? null;
  const reading = progress.data !== undefined && !listsRead(progress.data);
  const left = starred?.estimatedSeconds ?? null;
  const duration = left === null ? null : formatDuration(left);
  return (
    <ReportCard
      label={title}
      title={title}
      subtitle={
        <>
          <Trans>
            Lists read: {share}, base of the shares: {base} people
          </Trans>
          {reading ? (
            <>
              {' · '}
              <Trans>the shares are recomputed as the reading goes</Trans>
            </>
          ) : null}
        </>
      }
      footer={
        view.overlap.listsRead === 0 && reading ? undefined : (
          <>
            <Trans>Share of the {base} stargazers whose starred list is read who also starred the repository</Trans>.
            {reading && duration !== null ? (
              <>
                {' '}
                <Trans>Left to read: about {duration}.</Trans>
              </>
            ) : null}
          </>
        )
      }
    >
      <Bars
        base={null}
        columns={[110, 110]}
        rows={shares.rows
          .filter((row) => row.found)
          .map((row) => ({
            id: String(row.id),
            label: row.name,
            count: row.count,
            width: row.width,
            value: `${n(row.count)} · ${pct1(row.count, view.overlap.listsRead)}`,
            link: { to: 'overlap' as const },
          }))}
      />
      {shares.rows
        .filter((row) => !row.found)
        .map((row) => {
          const repo = row.name;
          return (
            <span key={row.id} className={muted}>
              <Trans>{repo} · not found on GitHub yet</Trans>
            </span>
          );
        })}
      {view.overlap.listsRead === 0 && reading ? (
        <span className={`${small} ${muted}`}>
          <Trans>
            Starred lists are read after your repository; the remaining time appears once the first batch is read.
          </Trans>
        </span>
      ) : null}
    </ReportCard>
  );
}

function TopCompanies({ view, dayOne, filtered }: { view: DashboardView; dayOne: boolean; filtered: boolean }) {
  const { slug } = useProject();
  const { t } = useLingui();
  const { n } = useNumbers();
  const shown = useShown();
  // The company opens in its drawer over the dashboard, without leaving it; the summary is fetched on first opening.
  const [openKey, setOpenKey] = useState<string | null>(null);
  const summary = useQuery({ ...companiesSummaryQuery(slug), enabled: openKey !== null });
  const closeCompany = useCallback(() => setOpenKey(null), []);
  const people = n(view.companies.people);
  const total = n(view.companies.total);
  const title = t`Top companies`;
  return (
    <ReportCard
      label={title}
      title={title}
      aside={
        <Link to="/p/$slug/companies" params={{ slug }} className={`${small} text-primary-text`}>
          <Trans context="companies">All</Trans>
        </Link>
      }
      subtitle={
        view.companies.people === 0 ? (
          <Trans>Base: 0 people with an identified employer (excluding suspects)</Trans>
        ) : (
          <Trans>
            Base: {people} people with an identified employer (excluding suspects) · {total} distinct companies
          </Trans>
        )
      }
    >
      {view.companies.top.length === 0 ? (
        <Empty>
          <span>
            {dayOne ? (
              <Trans>No one is enriched yet.</Trans>
            ) : filtered ? (
              <Trans>No identified company for these filters.</Trans>
            ) : (
              <Trans>No person with an identified employer yet.</Trans>
            )}
          </span>
        </Empty>
      ) : (
        <table className={table}>
          <thead>
            <tr>
              <th className={th}>
                <Trans>Company</Trans>
              </th>
              <th className={`${th} text-right`}>
                <Trans>People</Trans>
              </th>
            </tr>
          </thead>
          <tbody>
            {view.companies.top.map((company) => (
              <tr key={company.key}>
                <td className={`${td} font-medium`}>
                  {company.hasPage ? (
                    <Link
                      to="/p/$slug/companies/$companyKey"
                      params={{ slug, companyKey: company.key }}
                      onClick={(event) => {
                        // Plain click: the drawer over the dashboard; Cmd/Ctrl-click still opens the Companies page.
                        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                          return;
                        event.preventDefault();
                        setOpenKey(company.key);
                      }}
                      className="font-medium text-primary-text no-underline hover:underline"
                    >
                      {shown(company.name)}
                    </Link>
                  ) : (
                    <span>{shown(company.name)}</span>
                  )}
                </td>
                <td className={`${td} text-right tabular-nums`}>{n(company.count)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <CompanyDrawer companyKey={openKey} repo={undefined} summary={summary.data} onClose={closeCompany} />
    </ReportCard>
  );
}

/** Table compacte, comme la taille « small » des tables antd. */
const thSmall = `${th} px-2! py-1.5!`;
const tdSmall = `${td} px-2! py-1.5!`;

export function LatestStargazers({
  view,
  filtered = false,
  bare = false,
}: {
  view: DashboardView;
  filtered?: boolean;
  bare?: boolean;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const { day } = useDates();
  const shown = useShown();
  const countryName = useCountryName();
  const personLabel = usePersonLabel();
  const { demo, fixture } = useDataKind();
  const navigate = useNavigate();
  const openPerson = useContext(OpenPersonContext);
  const title = t({ message: `Latest stargazers` });
  const onRowClick = (personId: number) => (event: MouseEvent<HTMLTableRowElement>) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (event.target instanceof Element && event.target.closest('a, button') !== null) return;
    if (window.getSelection()?.toString() !== '') return;
    if (openPerson !== null) openPerson(personId);
    else void navigate({ to: '/p/$slug/people/$personId', params: { slug, personId: String(personId) } });
  };
  return (
    <ReportCard
      bare={bare}
      label={title}
      title={title}
      aside={
        <Link to="/p/$slug/stargazers" params={{ slug }} className={`${small} text-primary-text`}>
          <Trans>All stargazers</Trans>
        </Link>
      }
    >
      {view.recent.length === 0 ? (
        <Empty>
          <span>
            {filtered ? <Trans>No stargazer matches these filters.</Trans> : <Trans>No stargazers yet.</Trans>}
          </span>
        </Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className={`${table} min-w-[820px]`}>
            <thead>
              <tr>
                {demo ? (
                  <th className={thSmall}>
                    <Trans>Person</Trans>
                  </th>
                ) : (
                  <>
                    <th className={thSmall}>
                      <Trans context="latest stargazers column">GitHub</Trans>
                    </th>
                    <th className={thSmall}>
                      <Trans context="latest stargazers column">Name</Trans>
                    </th>
                  </>
                )}
                {demo ? null : (
                  <>
                    <th className={thSmall}>
                      <Trans>Company</Trans>
                    </th>
                    <th className={thSmall}>
                      <Trans>Country</Trans>
                    </th>
                  </>
                )}
                <th className={thSmall}>
                  <Trans>Star</Trans>
                </th>
                <th className={thSmall}>
                  <Trans>Enrichment</Trans>
                </th>
              </tr>
            </thead>
            <tbody>
              {view.recent.slice(0, 5).map((person) => (
                <tr
                  key={person.personId}
                  onClick={onRowClick(person.personId)}
                  className="cursor-pointer hover:[&>td]:bg-base-content/5"
                >
                  {demo ? (
                    <td className={tdSmall}>
                      <PersonSummaryPopover personId={person.personId}>
                        <span className="flex items-center gap-2">
                          <PersonAvatar
                            name={person.name}
                            login="—"
                            email={null}
                            githubId={person.githubId}
                            remote={false}
                            size="row"
                          />
                          <PersonLink
                            personId={person.personId}
                            className={`font-medium no-underline ${person.name === null ? muted : 'text-base-content'}`}
                          >
                            {personLabel(person)}
                          </PersonLink>
                        </span>
                      </PersonSummaryPopover>
                    </td>
                  ) : (
                    <>
                      <td className={tdSmall}>
                        <PersonSummaryPopover personId={person.personId}>
                          <span className="flex items-center gap-2">
                            <PersonAvatar
                              name={person.name}
                              login={person.login}
                              email={null}
                              githubId={person.githubId}
                              remote={!fixture}
                              size="row"
                            />
                            <PersonLink
                              personId={person.personId}
                              className="font-medium text-primary-text no-underline hover:underline"
                            >
                              @{person.login}
                            </PersonLink>
                          </span>
                        </PersonSummaryPopover>
                      </td>
                      <td className={`${tdSmall} ${person.name === null ? muted : ''}`}>
                        <PersonSummaryPopover personId={person.personId}>
                          <span>{personLabel(person)}</span>
                        </PersonSummaryPopover>
                      </td>
                    </>
                  )}
                  {demo ? null : (
                    <>
                      <td className={`${tdSmall} ${person.employerName === null ? muted : ''}`}>
                        {person.employerName === null ? '—' : shown(person.employerName)}
                      </td>
                      <td className={tdSmall}>{person.countryCode === null ? '—' : countryName(person.countryCode)}</td>
                    </>
                  )}
                  <td className={`${tdSmall} ${muted} tabular-nums`}>{day(person.starredAt)}</td>
                  <td className={tdSmall}>
                    <StateTag state={person.enrichState} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </ReportCard>
  );
}
