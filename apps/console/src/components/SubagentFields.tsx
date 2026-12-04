import { AGENT_CLIENT_CATALOG, type AgentClient, configBounds, type SubagentRole } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { boxBorder, muted, segmentGroup, segmentItem, segmentItemActive, small } from './ui.js';

const box = `flex min-w-0 flex-col gap-3.5 rounded-box ${boxBorder} bg-base-200 px-4 py-3.5`;
const counterButton =
  'inline-flex h-7 w-7 cursor-pointer items-center justify-center border-0 bg-base-100 p-0 font-[inherit] text-body text-menu-ink hover:text-base-content disabled:cursor-not-allowed disabled:opacity-50';

export interface SubagentValue {
  model: string;
  /** Empty when the stored setting has no effort. */
  effort: string;
}

interface StoredSetting {
  model: string;
  effort?: string | undefined;
}

export interface SubagentFieldsProps {
  agentClient: AgentClient;
  crawl: SubagentValue;
  decision: SubagentValue;
  /** The published settings: a value that differs is outlined and marked « modified ». None in the onboarding. */
  published?: { crawl: StoredSetting; decision: StoredSetting } | null;
  onChange: (role: SubagentRole, field: 'model' | 'effort', value: string) => void;
  disabled?: boolean;
  layout?: 'stack' | 'grid';
}

interface Option {
  id: string;
  label: string;
}

/** The words of the reasoning efforts of the catalog (the identifiers stay in the files). */
function useEffortLabel(): (effort: string) => string {
  const { t } = useLingui();
  return (effort) => {
    switch (effort) {
      case 'low':
        return t({ message: 'Low', context: 'reasoning effort' });
      case 'medium':
        return t({ message: 'Medium', context: 'reasoning effort' });
      case 'high':
        return t({ message: 'High', context: 'reasoning effort' });
      case 'xhigh':
        return t({ message: 'Very high', context: 'reasoning effort' });
      case 'max':
        return t({ message: 'Max', context: 'reasoning effort' });
      default:
        return effort;
    }
  };
}

/** One exclusive choice by segments (pressed buttons in a named group, as the badge styles); a stored value outside the options stays visible as one more segment. */
function Segments({
  label,
  name,
  options,
  value,
  recommended,
  modified,
  disabled,
  onPick,
}: {
  label: string;
  name: string;
  options: readonly Option[];
  value: string;
  recommended: string | undefined;
  modified: boolean;
  disabled: boolean;
  onPick: (id: string) => void;
}) {
  const { t } = useLingui();
  const current = value.trim();
  const shown =
    current === '' || options.some((option) => option.id === current)
      ? options
      : [...options, { id: current, label: current }];
  return (
    <div className="flex flex-col gap-1.5">
      <span className={`flex items-center gap-1.5 ${small} font-medium ${muted}`}>
        {label}
        {modified ? (
          <span className="rounded-selector bg-primary-light px-1.5 text-caption font-medium text-primary-text">
            <Trans>modified</Trans>
          </span>
        ) : null}
      </span>
      <fieldset
        aria-label={name}
        disabled={disabled}
        data-modified={modified ? 'true' : undefined}
        className={`m-0 border-0 ${segmentGroup} w-fit max-w-full flex-wrap gap-0.5 ${modified ? 'outline-[1.5px] outline-offset-1 outline-primary outline-solid' : ''}`}
      >
        {shown.map((option) => {
          const on = option.id === current;
          const isRecommended = option.id === recommended;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={on}
              data-value={option.id}
              data-recommended={isRecommended ? 'true' : undefined}
              disabled={disabled}
              onClick={() => onPick(option.id)}
              className={`${on ? segmentItemActive : segmentItem} gap-1.5 disabled:cursor-not-allowed disabled:opacity-60`}
            >
              {option.label}
              {isRecommended ? (
                <>
                  <span aria-hidden="true" title={t`Recommended`} className="h-1.5 w-1.5 rounded-full bg-primary" />
                  <span className="sr-only"> {t`(recommended)`}</span>
                </>
              ) : null}
            </button>
          );
        })}
      </fieldset>
    </div>
  );
}

/**
 * The model and the effort of the two sub-agents, chosen by segments from the catalog of the project's MCP client
 * (`claude`, `codex`, `agy`, model §4.8, fiches 16, 21 & 22, #125, maquette « Sous-agents »):
 * - the light models are not offered (#142); the default of each role is marked by a dot and named on the line
 *   « Recommended: … »;
 * - no effort for Antigravity (`agy`), whose sub-agent files take none (`agy --effort` sets it for the session);
 * - with `published`, a value that differs from the published version is outlined and marked « modified ».
 */
export function SubagentFields({
  agentClient,
  crawl,
  decision,
  published = null,
  onChange,
  disabled = false,
  layout = 'stack',
}: SubagentFieldsProps) {
  const { t } = useLingui();
  const effortLabel = useEffortLabel();
  const spec = AGENT_CLIENT_CATALOG[agentClient];
  const clientName = spec.label;
  const models: Option[] = spec.models.map((model) =>
    model.id === 'inherit' ? { id: model.id, label: t({ message: 'Inherit', context: 'sub-agent model' }) } : model,
  );
  const efforts: Option[] = spec.efforts.map((effort) => ({ id: effort, label: effortLabel(effort) }));
  const modelLabel = (id: string) => models.find((model) => model.id === id)?.label ?? id;
  const differs = (a: string | undefined, b: string | undefined) => (a ?? '').trim() !== (b ?? '').trim();

  const agent = (role: SubagentRole, value: SubagentValue) => {
    const defaults = spec.defaults[role];
    const before = published?.[role] ?? null;
    const recommendation =
      defaults.effort === undefined || !spec.supportsSubagentEffort
        ? modelLabel(defaults.model)
        : `${modelLabel(defaults.model)} · ${effortLabel(defaults.effort).toLowerCase()}`;
    const recommendedLine = (
      <span className={`${small} ${muted}`}>
        <Trans>Recommended: {recommendation}</Trans>
      </span>
    );
    return (
      <div className={box}>
        <div className="flex flex-col gap-0.5">
          {role === 'crawl' ? (
            <>
              <span className="font-semibold text-base-content">
                <Trans>Research agent</Trans>
              </span>
              <span className={`${small} ${muted}`}>
                <Trans>Reads the public pages and searches the web</Trans>
              </span>
            </>
          ) : (
            <>
              <span className="font-semibold text-base-content">
                <Trans>Evaluation agent</Trans>
              </span>
              <span className={`${small} ${muted}`}>
                <Trans>Checks the facts and scores the target profiles</Trans>
              </span>
            </>
          )}
        </div>
        <Segments
          label={t`Model`}
          name={role === 'crawl' ? t`Model of the crawl sub-agent` : t`Model of the decision sub-agent`}
          options={models}
          value={value.model}
          recommended={defaults.model}
          modified={before !== null && differs(before.model, value.model)}
          disabled={disabled}
          onPick={(id) => onChange(role, 'model', id)}
        />
        {spec.supportsSubagentEffort ? (
          <div className="flex flex-col gap-1.5">
            <Segments
              label={t`Effort`}
              name={role === 'crawl' ? t`Effort of the crawl sub-agent` : t`Effort of the decision sub-agent`}
              options={efforts}
              value={value.effort}
              recommended={defaults.effort}
              modified={before !== null && differs(before.effort, value.effort)}
              disabled={disabled}
              onPick={(id) => onChange(role, 'effort', id)}
            />
            {recommendedLine}
          </div>
        ) : (
          recommendedLine
        )}
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-2.5">
      <div className={layout === 'grid' ? 'grid grid-cols-1 gap-3 md:grid-cols-2' : 'flex flex-col gap-3'}>
        {agent('crawl', crawl)}
        {agent('decision', decision)}
      </div>
      {spec.supportsSubagentEffort ? null : (
        <span className={`${small} ${muted}`}>
          <Trans>
            {clientName} sub-agent files take no effort: pass <code className="font-mono">agy --effort</code> when
            starting a session.
          </Trans>
        </span>
      )}
    </div>
  );
}

/** « People in parallel »: a counter − n + bounded by `configBounds` (1 to 10). */
export function ParallelCounter({
  value,
  onChange,
  disabled = false,
}: {
  value: number;
  onChange: (next: number) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  const min = configBounds.parallelMin;
  const max = configBounds.parallelMax;
  const minText = min;
  const maxText = max;
  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <span className="text-body text-base-content">
        <Trans>People in parallel</Trans>
      </span>
      <fieldset
        aria-label={t`People in parallel`}
        className={`m-0 inline-flex h-7 items-center overflow-hidden rounded-field ${boxBorder} p-0`}
      >
        <button
          type="button"
          aria-label={t`Fewer people in parallel`}
          disabled={disabled || value <= min}
          onClick={() => onChange(Math.max(min, value - 1))}
          className={counterButton}
        >
          −
        </button>
        <output aria-live="polite" className="min-w-7 text-center text-body font-semibold tabular-nums">
          {value}
        </output>
        <button
          type="button"
          aria-label={t`More people in parallel`}
          disabled={disabled || value >= max}
          onClick={() => onChange(Math.min(max, value + 1))}
          className={counterButton}
        >
          +
        </button>
      </fieldset>
      <span className={`${small} ${muted}`}>
        <Trans>
          {minText} to {maxText}
        </Trans>
      </span>
    </div>
  );
}
