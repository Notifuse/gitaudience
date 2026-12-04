import type { ConfigStateView, EnrichmentScreenView } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { Button } from 'antd';
import { useId, useState } from 'react';
import { calibrationCounts, calibrationStage } from '../../enrichment/screen.js';
import { useProject } from '../../projects/context.js';
import { card, h2, muted, Notice, Popover, StateTag, small, tagBlue, tagGreen, useDates } from '../people/ui.js';
import { InfoTip } from '../reports/ui.js';
import { type Columns, Head, PersonLink, TablePager, table, td, th, usePagedRows, ValueCells } from './rows.js';

export interface CalibrationActions {
  canEdit: boolean;
  busy: boolean;
  drawnZero: boolean;
  refused: boolean;
  failure: string | null;
  agentConnected: boolean;
  onLaunch: () => void;
  onRedraw: () => void;
}

export function CalibrationCard({
  view,
  config,
  columns,
  actions,
}: {
  view: EnrichmentScreenView;
  config: ConfigStateView;
  columns: Columns;
  actions: CalibrationActions;
}) {
  const { slug } = useProject();
  const { fullDay } = useDates();
  const titleId = useId();
  const stage = calibrationStage(view);
  const drawn = stage.kind === 'drawn' || stage.kind === 'openDrawn';
  const paged = usePagedRows(view.calibration.people);
  const count = view.calibration.count;
  const counts = calibrationCounts(view.calibration.people);
  const { done, enriched, toReview, skipped, error } = counts;
  const date = view.openedAt === null ? '—' : fullDay(view.openedAt);
  const open = view.phase === 'open';

  return (
    <section className={`${card} flex flex-col gap-3`} aria-labelledby={titleId}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id={titleId} className={h2}>
          {drawn ? (
            <Plural value={count} one="Calibration: # recent stargazer" other="Calibration: # recent stargazers" />
          ) : (
            <Trans context="getting started">Calibration</Trans>
          )}
        </h2>
        {drawn ? (
          <span className={done === count ? tagGreen : tagBlue}>
            <Trans>
              {done} / {count} processed
            </Trans>
            {open ? ` · ${date}` : null}
          </span>
        ) : null}
      </div>
      {actions.refused ? (
        <Notice kind="warn" role="alert">
          <span>
            <Trans>The calibration has already been launched: the page is reloading.</Trans>
          </span>
        </Notice>
      ) : null}
      {open ? (
        <Notice kind="ok">
          <span className="font-medium">
            {drawn ? (
              <Trans>Launched on the whole audience on {date}</Trans>
            ) : (
              <Trans>Launched on the whole audience on {date}, without calibration</Trans>
            )}
          </span>
        </Notice>
      ) : null}
      {stage.kind === 'drawn' && stage.done === 0 ? (
        actions.agentConnected ? (
          <Notice kind="ok">
            <span>
              <Trans>
                <Plural
                  value={count}
                  one="The calibration stargazer has been drawn"
                  other="The # calibration stargazers have been drawn"
                />
                : run the prompt of the “Launch the agent” card above.
              </Trans>
            </span>
          </Notice>
        ) : (
          <Notice kind="info">
            <span>
              <Trans>
                <Plural
                  value={count}
                  one="The calibration stargazer has been drawn"
                  other="The # calibration stargazers have been drawn"
                />
                . Set up your agent in{' '}
                <Link to="/p/$slug/settings/mcp" params={{ slug }} className="text-primary-text">
                  Settings › MCP agent
                </Link>{' '}
                to start the enrichment.
              </Trans>
            </span>
          </Notice>
        )
      ) : null}
      {stage.kind === 'notDrawn' ? (
        <Notice kind="info">
          <span>
            <Trans>
              The calibration has not been drawn yet: it will be at the end of the first sync of your repository.
            </Trans>
          </span>
        </Notice>
      ) : null}
      {stage.kind === 'notDrawn' && actions.drawnZero ? (
        <Notice kind="warn" role="status">
          <span>
            <Trans>No stargazer to draw yet.</Trans>
          </span>
        </Notice>
      ) : null}
      <Notice kind="info">
        <span className={small}>
          {stage.kind === 'openWithout' ? (
            <Trans>No calibration was drawn: the agent processes the whole audience, the new stargazers first.</Trans>
          ) : stage.kind === 'notDrawn' ? (
            <Trans>
              The calibration picks stargazers from the last 6 months at random: on an old repository, the first
              stargazers no longer look like today's audience. “Draw again” draws it right away from the stargazers
              already read; “Launch on the whole audience” opens the enrichment without calibration.
            </Trans>
          ) : (
            <>
              <Trans>
                <Plural value={count} _0="People drawn" one="# person drawn" other="# people drawn" /> at random from
                the stargazers of the last 6 months: on an old repository, the first stargazers no longer look like
                today's audience.
              </Trans>{' '}
              {open ? (
                <Trans>The calibration stays readable; the agent now processes the whole audience.</Trans>
              ) : (
                <Trans>
                  During the calibration, the agent only processes these {count} people: review their results, then
                  launch on the whole audience.
                </Trans>
              )}
            </>
          )}
        </span>
      </Notice>
      {drawn ? (
        <div className="flex flex-col gap-1.5">
          {done < count ? <CalibrationBar done={done} count={count} /> : null}
          <span className={`${small} ${muted} tabular-nums`}>
            <Trans>
              {done} / {count} processed · {enriched} enriched, {toReview} to review, {skipped} skipped
              <Plural value={error} _0="" other=", # in error" />
            </Trans>
          </span>
        </div>
      ) : null}
      {!open && actions.canEdit && !actions.refused ? <Commands drawn={drawn} actions={actions} /> : null}
      {actions.failure === null ? null : (
        <Notice kind="err">
          <span className={small}>{actions.failure}</span>
        </Notice>
      )}
      {drawn ? (
        <div className="overflow-x-auto">
          <table className={`${table} min-w-[760px]`} aria-labelledby={titleId}>
            <Head
              columns={columns}
              before={
                <th className={th}>
                  <Trans>State</Trans>
                </th>
              }
            />
            <tbody>
              {paged.shown.map((row) => (
                <tr key={row.personId}>
                  <td className={td}>
                    <PersonLink row={row} />
                  </td>
                  <td className={td}>
                    <StateTag state={row.enrichState} />
                  </td>
                  <ValueCells row={row} columns={columns} config={config} />
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {drawn ? <TablePager page={paged.page} total={paged.total} onChange={paged.setPage} /> : null}
    </section>
  );
}

function CalibrationBar({ done, count }: { done: number; count: number }) {
  const { t } = useLingui();
  return (
    <div
      role="progressbar"
      aria-label={t({ message: 'Calibration', context: 'getting started' })}
      aria-valuemin={0}
      aria-valuemax={count}
      aria-valuenow={done}
      className="flex h-2 w-full overflow-hidden rounded-xs bg-base-content/20"
    >
      <span className="bg-primary" style={{ width: `${count === 0 ? 0 : (done / count) * 100}%` }} />
    </div>
  );
}

function Commands({ drawn, actions }: { drawn: boolean; actions: CalibrationActions }) {
  const { t } = useLingui();
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="relative inline-flex">
        <Button
          type="primary"
          aria-expanded={confirming}
          disabled={actions.busy}
          onClick={() => setConfirming(!confirming)}
        >
          <Trans>Launch on the whole audience</Trans>
        </Button>
        <Popover label={t`Launch on the whole audience?`} open={confirming} onClose={() => setConfirming(false)}>
          <span className="font-medium text-base-content">
            <Trans>Launch on the whole audience?</Trans>
          </span>
          <span className={`${small} ${muted}`}>
            <Trans>
              The agent will then process all pending stargazers, the new ones first. The calibration stays readable,
              but there is no going back to this phase.
            </Trans>
          </span>
          <span className="flex justify-end gap-2">
            <Button size="small" onClick={() => setConfirming(false)}>
              <Trans>Cancel</Trans>
            </Button>
            <Button
              size="small"
              type="primary"
              disabled={actions.busy}
              onClick={() => {
                setConfirming(false);
                actions.onLaunch();
              }}
            >
              <Trans>Launch</Trans>
            </Button>
          </span>
        </Popover>
      </span>
      <Button disabled={actions.busy} onClick={actions.onRedraw}>
        <Trans>Draw again</Trans>
      </Button>
      <InfoTip>
        {drawn ? (
          <Trans>
            Owner · drawing again replaces only the people not processed yet and whose processing has not started
          </Trans>
        ) : (
          <Trans>Owner</Trans>
        )}
      </InfoTip>
    </div>
  );
}
