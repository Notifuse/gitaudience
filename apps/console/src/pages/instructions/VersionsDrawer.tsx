import type { ConfigVersionSummaryView, StoredConfig, SubagentSettings } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Drawer } from 'antd';
import { type ReactNode, useState } from 'react';
import { CodeBlock } from '../../components/CodeBlock.js';
import { activeEntry, boxBorder } from '../../components/ui.js';
import { useProject } from '../../projects/context.js';
import { configVersionQuery } from '../../projects/queries.js';
import { muted, small } from '../onboarding/ui.js';
import { useDates } from '../people/ui.js';
import { CardLoading, LoadFailure } from '../reports/ui.js';

const versionItem = `box-border flex w-full cursor-pointer flex-col gap-0.5 rounded-box ${boxBorder} bg-base-200 px-3 py-2.5 text-left font-[inherit] text-base-content hover:bg-base-content/10 focus-visible:outline-2 focus-visible:outline-primary-text`;
// Version choisie : entrée active violette douce, comme la barre latérale (#132).
const versionItemOn = `box-border flex w-full cursor-pointer flex-col gap-0.5 rounded-box ${boxBorder} ${activeEntry} px-3 py-2.5 text-left font-[inherit] focus-visible:outline-2 focus-visible:outline-primary-text`;

/**
 * The shell stays mounted (`open` + `destroyOnHidden`) so antd gives the keyboard focus back to the button that opened
 * it (identite-graphique §4.10, #132); the list is mounted at each opening, on the latest previous version.
 */
export function VersionsDrawer({
  open,
  versions,
  onClose,
}: {
  open: boolean;
  versions: readonly ConfigVersionSummaryView[];
  onClose: () => void;
}) {
  const { t } = useLingui();
  return (
    <Drawer
      open={open}
      destroyOnHidden
      onClose={onClose}
      title={t`Previous versions`}
      size="large"
      closable={{ 'aria-label': t`Close` }}
    >
      {open ? <VersionsList versions={versions} /> : null}
    </Drawer>
  );
}

function VersionsList({ versions }: { versions: readonly ConfigVersionSummaryView[] }) {
  const { slug } = useProject();
  const dates = useDates();
  const [selected, setSelected] = useState<number | null>(versions[0]?.version ?? null);
  const shown = versions.find((item) => item.version === selected) ?? null;
  const version = useQuery({ ...configVersionQuery(slug, selected ?? 0), enabled: selected !== null });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        {versions.map((item) => {
          const number = item.version;
          const day = dates.fullDay(item.publishedAt);
          const email = item.publishedBy.email;
          const active = item.version === selected;
          return (
            <button
              type="button"
              key={item.version}
              className={active ? versionItemOn : versionItem}
              aria-pressed={active}
              onClick={() => setSelected(item.version)}
            >
              <span className={active ? 'font-semibold text-primary-hover' : 'font-medium text-base-content'}>
                <Trans>Version {number}</Trans>
              </span>
              <span className={`${small} ${muted}`}>
                <Trans>
                  published on {day} by {email}
                </Trans>
              </span>
            </button>
          );
        })}
      </div>
      {shown === null ? null : (
        <div className="flex flex-col gap-2.5 rounded-box bg-base-200 p-4" data-testid="version-detail">
          <VersionTitle version={shown} />
          {version.data !== undefined && version.data.version === shown.version ? (
            <VersionView config={version.data.config} />
          ) : version.isError ? (
            <LoadFailure error={version.error} onRetry={() => void version.refetch()} />
          ) : (
            <CardLoading />
          )}
        </div>
      )}
    </div>
  );
}

function VersionTitle({ version }: { version: ConfigVersionSummaryView }) {
  const dates = useDates();
  const number = version.version;
  const day = dates.fullDay(version.publishedAt);
  const email = version.publishedBy.email;
  return (
    <span className="font-medium text-base-content">
      <Trans>Version {number}</Trans>{' '}
      <span className={`${small} ${muted} font-normal`}>
        {'· '}
        <Trans>
          published on {day} by {email}
        </Trans>
      </span>
    </span>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className={`${small} grid grid-cols-[150px_minmax(0,1fr)] gap-2.5`}>
      <span className={muted}>{label}</span>
      <span className="min-w-0 whitespace-pre-wrap text-base-content">{children}</span>
    </span>
  );
}

function VersionView({ config }: { config: StoredConfig }) {
  const { t } = useLingui();
  const factCount = config.facts.length;
  const alternatives = config.alternatives;
  const alternativeCount = alternatives.length;
  const settings = (agent: SubagentSettings) =>
    agent.effort === undefined ? agent.model : `${agent.model}, ${agent.effort}`;
  const crawl = settings(config.subagents.crawl);
  const decision = settings(config.subagents.decision);
  const parallel = config.subagents.parallel;
  return (
    <>
      <Row label={t({ message: 'Product' })}>{config.project.summary}</Row>
      <Row label={t({ message: `Facts (${factCount})` })}>{config.facts.map((fact) => fact.label).join(', ')}</Row>
      <Row label={t({ message: `Alternatives (${alternativeCount})` })}>{alternatives.join(', ')}</Row>
      <Row label={t`Sub-agent settings`}>
        <Trans>
          Research agent: {crawl} · Evaluation agent: {decision} · {parallel} people in parallel
        </Trans>
      </Row>
      <span className={`${small} ${muted}`}>
        <Trans context="evaluation agent">Instructions</Trans>
      </span>
      <CodeBlock code={config.instructions} preClassName="max-h-[260px] overflow-y-auto" />
    </>
  );
}
