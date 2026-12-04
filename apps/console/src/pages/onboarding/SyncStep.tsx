import { AGENT_CLIENT_CATALOG, enrichmentPrompt, type ProjectView } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Button, Skeleton } from 'antd';
import { errorMessage } from '../../api/client.js';
import { LaunchPromptBlock } from '../../components/LaunchPromptBlock.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import {
  calibrationProgressRow,
  calibrationWaitingState,
  canOpenDashboardFromCalibration,
  ownRepoProgressRow,
  toolsBanner,
} from '../../onboarding/sync.js';
import { alertsQuery, onboardingProgressQuery } from '../../projects/queries.js';
import { CalibrationProgressRow, SyncProgressRow } from './SyncProgressRow.js';
import { Banner, box, h1, h2, muted, small, tagGreen } from './ui.js';

/**
 * Step 7 « Calibrage » of project onboarding (v17, fiche 21):
 * - Progress bar for the project's own repository stargazer pass (`own_repo`),
 * - Calibration draw status + copyable launch prompt for the chosen MCP client once
 *   drawn (the console prompt block, as in Settings › MCP agent: the configuration is
 *   published since step 6, so the agent can start) + live calibration enrichment
 *   progress bar (`N / total stargazers processed` and state breakdown),
 * - « Continue » enabled only once at least one calibration person is processed.
 */
export function SyncStep({
  project,
  onPrevious,
  onFinish,
  finishing,
  finishError,
}: {
  project: ProjectView;
  onPrevious?: () => void;
  onFinish: () => void;
  finishing: boolean;
  finishError?: unknown;
}) {
  const { i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const progress = useQuery(onboardingProgressQuery(project.slug));
  const alerts = useQuery(alertsQuery(project.slug));

  const view = progress.data;
  const ownRow = view === undefined ? null : ownRepoProgressRow(view);
  const calibrationRow = view === undefined ? null : calibrationProgressRow(view);
  const waitingState = view === undefined ? null : calibrationWaitingState(view);
  const canOpenDashboard = canOpenDashboardFromCalibration(view, project.onboardingStep);
  const tools = toolsBanner(project);
  const prompt = enrichmentPrompt(project.slug, locale, {
    client: project.agentClient,
    mcpServerName: project.mcpServerName,
  });
  const clientLabel = AGENT_CLIENT_CATALOG[project.agentClient].label;
  const openAlerts = alerts.data?.alerts ?? [];

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Calibration</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            GitAudience reads the stargazers of {project.repoFullName}, then draws a calibration sample for your agent.
          </Trans>
        </span>
      </div>

      {openAlerts.some((alert) => alert.kind === 'sync_incomplete') ? (
        <Banner kind="warn">
          <span className={small}>
            <Trans>
              Sync incomplete: GitHub returned a partial list of stargazers. GitAudience will retry automatically.
            </Trans>
          </span>
        </Banner>
      ) : null}

      {openAlerts.some((alert) => alert.kind === 'repo_private') ? (
        <Banner kind="warn">
          <span className={small}>
            <Trans>This repository became private on GitHub. Sync is paused until it is public again.</Trans>
          </span>
        </Banner>
      ) : null}

      {view === undefined || ownRow === null ? (
        <Skeleton active />
      ) : (
        <section className={`${box} gap-4`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className={h2}>
              <Trans>Sync progress</Trans>
            </h2>
            <span className={`${small} ${muted} tabular-nums`}>
              <Plural value={view.people.unique} one="# stargazer found" other="# stargazers found" />
              {view.people.suspects > 0 ? (
                <>
                  {' · '}
                  <Plural value={view.people.suspects} one="# suspect" other="# suspects" />
                </>
              ) : null}
            </span>
          </div>

          <SyncProgressRow row={ownRow} />

          {waitingState === 'drawn' ? (
            <div className="mt-2 flex flex-col gap-3">
              <Banner kind="ok">
                <span className={`${small} font-medium`}>
                  <Plural
                    value={view.calibrationCount}
                    one="Calibration ready (# stargazer drawn)."
                    other="Calibration ready (# stargazers drawn)."
                  />
                </span>
                <div className="flex flex-col gap-1.5">
                  <span className={small}>
                    <Trans>Ask {clientLabel}:</Trans>
                  </span>
                  <LaunchPromptBlock prompt={prompt} client={project.agentClient} />
                </div>
                <span className={small}>
                  <Trans>The agent enriches these people first; starred lists keep syncing in the background.</Trans>
                </span>
              </Banner>
              {calibrationRow === null ? null : <CalibrationProgressRow row={calibrationRow} />}
            </div>
          ) : waitingState === 'empty' ? (
            <Banner kind="info">
              <span className={small}>
                <Trans>
                  No eligible stargazer found yet. After a future sync, GitAudience can draw the calibration sample if
                  someone is eligible. You can continue once your agent has processed the first person in the sample.
                </Trans>
              </span>
            </Banner>
          ) : (
            <span className={`${small} ${muted}`}>
              <Trans>Calibration will be drawn automatically once the first stargazer pass finishes.</Trans>
            </span>
          )}
        </section>
      )}

      {tools === 'tools' ? (
        <Banner kind="ok">
          <span className={`${small} font-medium`}>
            <span className={tagGreen}>
              <Trans>Sub-agent tools verified</Trans>
            </span>{' '}
            <Trans>Your agent is connected with isolated sub-agent tools.</Trans>
          </span>
        </Banner>
      ) : tools === 'fallback' ? (
        <Banner kind="info">
          <span className={small}>
            <Trans>Your agent is connected in fallback mode.</Trans>
          </span>
        </Banner>
      ) : tools === 'missing' ? (
        <Banner kind="warn">
          <span className={small}>
            <Trans>
              Your sub-agents could not find their MCP tools. Check the server name and download the two files again at
              step 6.
            </Trans>
          </span>
          {onPrevious === undefined ? null : (
            <Button size="small" className="self-start" onClick={onPrevious}>
              <Trans>Go back to step 6</Trans>
            </Button>
          )}
        </Banner>
      ) : null}

      {finishError === undefined || finishError === null ? null : (
        <Banner kind="warn">
          <span className={small}>
            {errorMessage(finishError, locale) ?? <Trans>Something went wrong. Try again.</Trans>}
          </span>
        </Banner>
      )}

      <div className="flex flex-col gap-2 pt-1">
        {!canOpenDashboard && view?.calibrationDrawn ? (
          <span className={`${small} ${muted} text-right`}>
            <Trans>
              Launch your agent with the prompt above; you can continue as soon as it has processed a first person.
            </Trans>
          </span>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          {onPrevious === undefined ? (
            <span />
          ) : (
            <Button onClick={onPrevious}>
              <Trans>Previous</Trans>
            </Button>
          )}
          <Button type="primary" disabled={!canOpenDashboard} loading={finishing} onClick={onFinish}>
            <Trans>Open the dashboard</Trans>
          </Button>
        </div>
      </div>
    </div>
  );
}
