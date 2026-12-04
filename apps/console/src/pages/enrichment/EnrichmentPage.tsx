import {
  AGENT_CLIENT_CATALOG,
  type ConfigStateView,
  type EnrichmentScreenView,
  type EntitlementStatusView,
  enrichmentPrompt,
  type ProjectView,
  roleAllows,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { LaunchPromptBlock } from '../../components/LaunchPromptBlock.js';
import { figure, pageShell } from '../../components/ui.js';
import {
  agentConnected,
  pendingDetail,
  profilesOutOfStep,
  type RequalifyCause,
  requalification,
} from '../../enrichment/screen.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { NEAR_LIMIT_THRESHOLD } from '../../limit/limit.js';
import { toolsBanner } from '../../onboarding/sync.js';
import { useProject } from '../../projects/context.js';
import {
  configQuery,
  enrichmentQuery,
  POLL_MS,
  projectQuery,
  projectQueryKey,
  tokensQuery,
} from '../../projects/queries.js';
import { palette } from '../../theme/palette.js';
import { card, h1, h2, muted, Notice, small, tagGold, useDates } from '../people/ui.js';
import { InfoTip, Spin } from '../reports/ui.js';
import { CalibrationCard } from './CalibrationCard.js';
import {
  type Columns,
  columnsOf,
  Head,
  PersonLink,
  TablePager,
  table,
  td,
  th,
  usePagedRows,
  ValueCells,
} from './rows.js';

export function EnrichmentPage() {
  const { slug, project: contextProject, isDemo } = useProject();
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const queryClient = useQueryClient();
  const me = useQuery(meQuery);
  const screen = useQuery(enrichmentQuery(slug));
  const config = useQuery(configQuery(slug));
  const tokens = useQuery({ ...tokensQuery(slug), refetchInterval: POLL_MS });
  const liveProject = useQuery({ ...projectQuery(slug), refetchInterval: POLL_MS });
  const project = liveProject.data ?? contextProject;
  const canEdit = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'configure');
  const [drawnZero, setDrawnZero] = useState(false);
  const [refused, setRefused] = useState(false);

  const reread = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: enrichmentQuery(slug).queryKey }),
      queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey }),
      queryClient.invalidateQueries({ queryKey: tokensQuery(slug).queryKey }),
      queryClient.invalidateQueries({ queryKey: projectQuery(slug).queryKey }),
      queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'reports'] }),
      queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people'] }),
    ]);

  const launch = useMutation({
    mutationFn: () => api.launchEnrichment(slug),
    onSuccess: () => reread(),
  });
  const redraw = useMutation({
    mutationFn: () => api.redrawCalibration(slug),
    onSuccess: async (answer) => {
      setDrawnZero(answer.drawn === 0);
      await reread();
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.code === 'invalid_transition') setRefused(true);
      await reread();
    },
  });
  const requalify = useMutation({
    mutationFn: () => api.requalify(slug, { all: true }),
    onSettled: () => reread(),
  });
  const busy = launch.isPending || redraw.isPending || requalify.isPending;
  const failureOf = (error: unknown) =>
    error === null || (error instanceof ApiError && error.code === 'invalid_transition')
      ? null
      : (errorMessage(error, locale) ?? t`Something went wrong. Try again.`);

  const failed = screen.isError || config.isError || tokens.isError;
  const view = screen.data;
  const state = config.data;
  const outOfStep = view !== undefined && state !== undefined && profilesOutOfStep(view, columnsOf(state).profile);
  const resynced = useRef<string | null>(null);
  useEffect(() => {
    if (!outOfStep) return;
    const pair = `${screen.dataUpdatedAt}:${config.dataUpdatedAt}`;
    if (resynced.current === pair) return;
    resynced.current = pair;
    void config.refetch();
    void screen.refetch();
  }, [outOfStep, screen.dataUpdatedAt, config.dataUpdatedAt, config.refetch, screen.refetch]);

  return (
    <main className={pageShell}>
      <div className="flex flex-col gap-0.5">
        <h1 className={h1}>
          <Trans>Enrichment</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            Your agent (Claude Code, Codex or Antigravity) enriches your stargazers through the MCP server of the
            project: the research agent reads their public pages, the evaluation agent checks the facts and scores the
            target profiles. It is set up in
          </Trans>{' '}
          <Link to="/p/$slug/settings/mcp" params={{ slug }} className="text-primary-text">
            {t({ message: 'Settings › MCP agent' })}
          </Link>
          .
        </span>
      </div>
      {failed ? (
        <Notice kind="err" role="alert">
          <span className="font-medium">
            <Trans>The enrichment state could not be read.</Trans>
          </span>
          <span className={small}>
            <Trans>Check your connection, then try again.</Trans>
          </span>
          <Button
            size="small"
            className="self-start"
            onClick={() => {
              for (const query of [screen, config, tokens]) if (query.isError) void query.refetch();
            }}
          >
            <Trans>Try again</Trans>
          </Button>
        </Notice>
      ) : view === undefined || state === undefined || tokens.data === undefined ? (
        <Loading />
      ) : (
        <Screen
          slug={slug}
          view={view}
          config={state}
          project={project}
          isDemo={isDemo}
          agentConnected={agentConnected(tokens.data.tokens)}
          columns={columnsOf(state)}
          canEdit={canEdit}
          busy={busy}
          requalifyFailure={failureOf(requalify.error)}
          onRequalify={() => requalify.mutate()}
          calibration={{
            canEdit,
            busy,
            drawnZero: drawnZero && !view.calibration.drawn,
            refused,
            failure: failureOf(launch.error ?? redraw.error),
            agentConnected: agentConnected(tokens.data.tokens),
            onLaunch: () => {
              redraw.reset();
              launch.mutate();
            },
            onRedraw: () => {
              launch.reset();
              redraw.mutate();
            },
          }}
        />
      )}
    </main>
  );
}

function Loading() {
  const { t } = useLingui();
  return (
    <>
      <section
        className={`${card} flex flex-col gap-3`}
        role="status"
        aria-label={t({ message: 'Loading the enrichment' })}
      >
        <span className={`${small} ${muted} flex items-center gap-2`}>
          <Spin size={10} />
          <Trans>Loading…</Trans>
        </span>
        <div className="grid grid-cols-5 gap-3">
          {[0, 1, 2, 3, 4].map((index) => (
            <div key={index} className="h-16 rounded-box bg-base-300" />
          ))}
        </div>
        <div className="h-2 w-full rounded-xs bg-base-content/20" />
      </section>
      <section className={`${card} flex flex-col gap-2.5`} aria-hidden="true">
        {[30, 90, 80, 85, 60].map((width) => (
          <div key={width} className="h-3 rounded-selector bg-base-300" style={{ width: `${width}%` }} />
        ))}
      </section>
    </>
  );
}

interface ScreenProps {
  slug: string;
  view: EnrichmentScreenView;
  config: ConfigStateView;
  project: ProjectView;
  isDemo: boolean;
  agentConnected: boolean;
  columns: Columns;
  canEdit: boolean;
  busy: boolean;
  requalifyFailure: string | null;
  onRequalify: () => void;
  calibration: Parameters<typeof CalibrationCard>[0]['actions'];
}

function Screen(props: ScreenProps) {
  const { slug, view, config, project, columns, canEdit } = props;
  return (
    <>
      <ProgressCard view={view} slug={slug} limit={project.limit} />
      <AgentLaunchCard slug={slug} project={project} agentConnected={props.agentConnected} />
      {view.phase === 'open' ? (
        <RequalificationCard
          view={view}
          canEdit={canEdit}
          busy={props.busy}
          failure={props.requalifyFailure}
          onRequalify={props.onRequalify}
        />
      ) : null}
      <CalibrationCard view={view} config={config} columns={columns} actions={props.calibration} />
      <RecentCard slug={slug} view={view} config={config} columns={columns} />
      {canEdit ? null : (
        <span className={`${small} ${muted}`}>
          <Trans>Launch on the whole audience, draw again and requalify: Owner</Trans>
        </span>
      )}
    </>
  );
}

/** Card « Launch the agent » of the Enrichment screen (fiche 14, T14.41); exported for its unit test. */
export function AgentLaunchCard({
  slug,
  project,
  agentConnected: connected,
}: {
  slug: string;
  project: ProjectView;
  agentConnected: boolean;
}) {
  const { i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const banner = toolsBanner(project);
  const clientSpec = AGENT_CLIENT_CATALOG[project.agentClient];
  const prompt = enrichmentPrompt(slug, locale, {
    client: project.agentClient,
    mcpServerName: project.mcpServerName,
  });
  return (
    <section className={`${card} flex flex-col gap-3`} aria-labelledby="enrichment-launch-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="enrichment-launch-title" className={h2}>
          <Trans>Launch the agent ({clientSpec.label})</Trans>
        </h2>
        <Link to="/p/$slug/settings/mcp" params={{ slug }} className={`${small} text-primary-text`}>
          <Trans>Settings › MCP agent</Trans>
        </Link>
      </div>
      {connected ? (
        <>
          <LaunchPromptBlock prompt={prompt} clientLabel={clientSpec.label} />
          {banner === 'tools' ? (
            <Notice kind="ok">
              <span>
                <Trans>
                  MCP tools verified: get_person, save_dossier and get_dossier were called on the same lock.
                </Trans>
              </span>
            </Notice>
          ) : banner === 'fallback' ? (
            <Notice kind="info">
              <span className="font-medium">
                <Trans>MCP tools: fallback mode</Trans>
              </span>
              <span className={small}>
                <Trans>
                  Your client does not give MCP tools to the sub-agents: the main agent passes them the profile and the
                  research dossier. The enrichment works.
                </Trans>
              </span>
            </Notice>
          ) : banner === 'missing' ? (
            <Notice kind="warn">
              <span className="font-medium">
                <Trans>The research agent does not have its MCP tools</Trans>
              </span>
              <span className={small}>
                <Trans>
                  No dossier arrived: the MCP server name must be the same in your client config and in the agent files.
                  Fix it in Settings › MCP agent, reinstall the files, then restart the agent.
                </Trans>
              </span>
            </Notice>
          ) : (
            <span className="flex items-center gap-2" role="status">
              <Spin size={10} />
              <span className={`${small} ${muted}`}>
                <Trans>
                  MCP tools: verified once get_person, save_dossier and get_dossier have been called on the same lock.
                </Trans>
              </span>
            </span>
          )}
        </>
      ) : (
        <Notice kind="info">
          <span>
            <Trans>
              Set up your agent in{' '}
              <Link to="/p/$slug/settings/mcp" params={{ slug }} className="text-primary-text">
                Settings › MCP agent
              </Link>{' '}
              to start the enrichment.
            </Trans>
          </span>
        </Notice>
      )}
    </section>
  );
}

function ProgressCard({
  view,
  slug,
  limit,
}: {
  view: EnrichmentScreenView;
  slug: string;
  limit: EntitlementStatusView;
}) {
  const { t } = useLingui();
  const { number } = useDates();
  const { progress } = view;
  const limitNear = limit.state !== 'unlimited' && limit.used >= NEAR_LIMIT_THRESHOLD;
  const limitLabel =
    limit.state === 'unlimited'
      ? limit.reason === 'demo'
        ? t`Unlimited (demo)`
        : limit.reason === 'sponsor'
          ? t`Unlimited (sponsor)`
          : t`Unlimited (README badge)`
      : limit.state === 'unknown'
        ? t`Verification unavailable`
        : t`Free tier`;
  const pending = pendingDetail(view);
  const count = pending.kind === 'drawn' ? pending.count : 0;
  const cases = [
    {
      key: 'enriched',
      label: t`Enriched`,
      color: palette.success,
      value: progress.enriched,
      detail: <Trans>current enrichment with no review reason</Trans>,
    },
    {
      key: 'pending',
      label: t`Pending`,
      color: palette.baseContent50,
      value: progress.pending,
      detail:
        pending.kind === 'open' ? (
          <Trans>new stargazers first</Trans>
        ) : pending.kind === 'drawn' ? (
          <Plural
            value={count}
            one="only the # person in the calibration sample is processed"
            other="only the # people in the calibration sample are processed"
          />
        ) : (
          <Trans>no one is processed before the calibration is drawn</Trans>
        ),
    },
    {
      key: 'toReview',
      label: t`To review`,
      color: palette.warning,
      value: progress.toReview,
      detail: <Trans>low confidence or flagged</Trans>,
    },
    {
      key: 'skipped',
      label: t({ message: 'Skipped', context: 'enrichment progress' }),
      color: palette.baseContent20,
      value: progress.skipped,
      detail: <Trans>no public information, not a person, unreachable, or hidden in review</Trans>,
    },
    {
      key: 'error',
      label: t`In error`,
      color: palette.error,
      value: progress.error,
      detail: <Trans>three agent answers rejected</Trans>,
    },
  ];
  return (
    <section className={`${card} flex flex-col gap-3`}>
      <h2 className={h2}>
        <Trans>Progress</Trans>
      </h2>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3">
        {cases.map((item) => (
          <fieldset
            key={item.key}
            aria-label={item.label}
            className="m-0 flex min-w-0 flex-col gap-0.5 rounded-box border-0 bg-base-200 px-3 py-2.5"
          >
            <span className={`${small} ${muted} flex items-center gap-1.5`}>
              <span
                aria-hidden="true"
                className="inline-block h-2 w-2 rounded-full"
                style={{ background: item.color }}
              />
              {item.label}
              <InfoTip>{item.detail}</InfoTip>
            </span>
            <span className={figure}>{number(item.value)}</span>
          </fieldset>
        ))}
        <fieldset
          aria-label={t`Enrichment limit`}
          data-testid="limit-kpi"
          className="m-0 flex min-w-0 flex-col gap-0.5 rounded-box border-0 bg-base-200 px-3 py-2.5"
        >
          <span className={`${small} ${muted}`}>
            <Trans>Enrichment limit</Trans>
          </span>
          <span className={`${figure} ${limitNear ? 'text-warning-content' : ''}`}>
            {limit.state === 'unlimited' ? t`Unlimited` : `${number(limit.used)} / ${number(limit.limit)}`}
          </span>
          <span className={`${small} ${muted}`}>
            {limitLabel}
            {limit.state === 'unlimited' ? null : (
              <>
                {' · '}
                <Link to="/p/$slug/settings/general" params={{ slug }} className="text-primary-text">
                  <Trans>Lift the limit</Trans>
                </Link>
              </>
            )}
          </span>
        </fieldset>
      </div>
    </section>
  );
}

function RequalificationCard({
  view,
  canEdit,
  busy,
  failure,
  onRequalify,
}: {
  view: EnrichmentScreenView;
  canEdit: boolean;
  busy: boolean;
  failure: string | null;
  onRequalify: () => void;
}) {
  const { t } = useLingui();
  const { fullDay, locale, number } = useDates();
  const state = requalification(view);
  const pass = state.pass;
  const at = (iso: string) => ({
    date: fullDay(iso),
    time: new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(new Date(iso)),
  });
  const count = view.requalify.total;
  const causeLabels: Record<RequalifyCause, { title: string; detail: string }> = {
    configOutdated: {
      title: t`Configuration published since their enrichment`,
      detail: (() => {
        const version = view.configVersion === null ? '—' : String(view.configVersion);
        return t`enriched with a version earlier than v${version}`;
      })(),
    },
    profileMissing: {
      title: t`Target profile added or reactivated`,
      detail: t`no agent score for an active target profile`,
    },
    profileOutdated: { title: t`Target profile changed`, detail: t`agent scores to be recomputed` },
  };
  const stoppedPass = pass !== null && (pass.kind === 'stopped' || pass.kind === 'failed');
  return (
    <section className={`${card} flex flex-col gap-3`}>
      {pass?.kind === 'empty' ? (
        <Notice kind="info">
          <span>
            <Trans>Nobody needed requalifying: nothing was put back in the queue.</Trans>
          </span>
        </Notice>
      ) : null}
      {pass?.kind === 'running'
        ? (() => {
            const { date, time } = at(pass.run.startedAt);
            const done = pass.run.done;
            const expected = pass.run.expected === null ? '—' : String(pass.run.expected);
            return (
              <>
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <h2 className={h2}>
                    <Trans>Requalification in progress</Trans>
                  </h2>
                  <span className={`${small} ${muted}`}>
                    <Trans>
                      started on {date} at {time}
                    </Trans>
                  </span>
                </div>
                <div className="flex flex-col gap-1.5">
                  <div
                    role="progressbar"
                    aria-label={t`Requalification`}
                    aria-valuemin={0}
                    aria-valuemax={pass.run.expected ?? undefined}
                    aria-valuenow={done}
                    className="flex h-2 w-full overflow-hidden rounded-xs bg-base-content/20"
                  >
                    <span
                      className="bg-primary"
                      style={{
                        width: `${pass.run.expected === null || pass.run.expected === 0 ? 0 : (done / pass.run.expected) * 100}%`,
                      }}
                    />
                  </div>
                  <span className={`${small} flex items-center gap-2 tabular-nums`}>
                    <Spin size={10} />
                    <Trans>
                      Batch {done} of {expected} · in batches of 1,000 people
                    </Trans>
                  </span>
                </div>
                <span className={`${small} ${muted}`}>
                  <Trans>
                    Requalified people come after the new stargazers; their current enrichments stay visible until they
                    are redone.
                  </Trans>
                </span>
              </>
            );
          })()
        : null}
      {pass?.kind === 'stopped'
        ? (() => {
            const { date, time } = at(pass.run.startedAt);
            const done = pass.run.done;
            const expected = pass.run.expected === null ? '—' : String(pass.run.expected);
            return (
              <Notice kind="warn" role="alert">
                <span className="font-medium">
                  <Trans>Requalification stopped. Run it again.</Trans>
                </span>
                <span className={small}>
                  <Trans>
                    Stopped after batch {done} of {expected} (started on {date} at {time}): the published configuration
                    or the target profiles changed during the run.
                  </Trans>
                </span>
              </Notice>
            );
          })()
        : null}
      {pass?.kind === 'failed'
        ? (() => {
            const { date, time } = at(pass.run.startedAt);
            const done = pass.run.done;
            const expected = pass.run.expected === null ? '—' : String(pass.run.expected);
            return (
              <Notice kind="err">
                <span className="font-medium">
                  <Trans>Requalification failed</Trans>
                </span>
                <span className={small}>
                  <Trans>
                    The run started on {date} at {time} stopped on an error after batch {done} of {expected}. Run it
                    again: people already put back in the queue are not included.
                  </Trans>
                </span>
              </Notice>
            );
          })()
        : null}
      {pass?.kind === 'running' ? null : state.proposed ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className={`${h2} flex items-center gap-2`}>
              <Plural value={count} one="# person to requalify" other="# people to requalify" />
              <InfoTip>
                <span className="flex flex-col gap-1">
                  <span>
                    {stoppedPass ? (
                      <>
                        <Trans>People the stopped run already put back in the queue are not included.</Trans>{' '}
                      </>
                    ) : null}
                    <Trans>A person with several causes is counted only once in the total.</Trans>
                  </span>
                  <span>
                    <Trans>
                      Requalifying puts these people back in the queue, after the new stargazers: the agent reads their
                      pages again. Their current enrichments stay visible until they are redone.
                    </Trans>
                  </span>
                </span>
              </InfoTip>
            </h2>
            <Button type="primary" disabled={!canEdit || busy} loading={busy} onClick={onRequalify}>
              <Trans>Requalify</Trans>
            </Button>
          </div>
          <div className="flex flex-col gap-1.5">
            {state.causes.map((cause) => (
              <div
                key={cause}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-box bg-base-200 px-3 py-2"
              >
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium text-base-content">{causeLabels[cause].title}</span>
                  <span className={`${small} ${muted}`}>{causeLabels[cause].detail}</span>
                </span>
                <span className="font-semibold tabular-nums text-base-content">{number(view.requalify[cause])}</span>
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          <h2 className={h2}>
            <Trans>Requalification</Trans>
          </h2>
          <span className={muted}>
            <Trans>
              Nobody to requalify: every current enrichment matches the published configuration and the current target
              profiles.
            </Trans>
          </span>
        </>
      )}
      {failure === null ? null : (
        <Notice kind="err">
          <span className={small}>{failure}</span>
        </Notice>
      )}
    </section>
  );
}

function RecentCard({
  slug,
  view,
  config,
  columns,
}: {
  slug: string;
  view: EnrichmentScreenView;
  config: ConfigStateView;
  columns: Columns;
}) {
  const { dateTime } = useDates();
  const paged = usePagedRows(view.recent);
  return (
    <section className={`${card} flex flex-col gap-3`} aria-labelledby="enrichment-recent">
      <h2 id="enrichment-recent" className={h2}>
        <Trans>Latest enrichments</Trans>
      </h2>
      {view.recent.length === 0 ? (
        <span className={muted}>
          <Trans>No enrichment yet.</Trans>
        </span>
      ) : (
        <div className="overflow-x-auto">
          <table className={`${table} min-w-[760px]`} aria-labelledby="enrichment-recent">
            <Head
              columns={columns}
              after={
                <th className={th}>
                  <Trans>Date</Trans>
                </th>
              }
            />
            <tbody>
              {paged.shown.map((row) => (
                <tr key={row.enrichmentId}>
                  <td className={td}>
                    <span className="inline-flex items-center gap-1.5">
                      <PersonLink row={row} />
                      {row.reviewState === 'to_review' ? (
                        <Link
                          to="/p/$slug/review"
                          params={{ slug }}
                          search={{ case: row.enrichmentId }}
                          className={`${tagGold} no-underline`}
                        >
                          <Trans>To review</Trans>
                        </Link>
                      ) : null}
                    </span>
                  </td>
                  <ValueCells row={row} columns={columns} config={config} />
                  <td className={`${td} whitespace-nowrap text-base-content/70 tabular-nums`}>
                    {dateTime(row.createdAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <TablePager page={paged.page} total={paged.total} onChange={paged.setPage} />
    </section>
  );
}
