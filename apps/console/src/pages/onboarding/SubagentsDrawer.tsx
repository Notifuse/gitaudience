import {
  AGENT_CLIENT_CATALOG,
  type AgentClient,
  configBounds,
  DEFAULT_AGENT_CLIENT,
  DEFAULT_SUBAGENTS,
  type StoredConfig,
  type Subagents,
  subagentsSchemaFor,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Drawer } from 'antd';
import { useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { useStateWhileOpen } from '../../components/drawer-state.js';
import { ParallelCounter, SubagentFields } from '../../components/SubagentFields.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { errorText, h2, muted, OutdatedBanner, small } from './ui.js';

interface SubagentsForm {
  crawlModel: string;
  crawlEffort: string;
  decisionModel: string;
  decisionEffort: string;
  parallel: string;
  failure: unknown;
}

/**
 * The sub-agents of the form, checked first, then a retired light model saved as
 * the default of its role for the client of the project (#142, R5).
 */
export function subagentsOfForm(form: Omit<SubagentsForm, 'failure'>, agentClient: AgentClient) {
  const supportsEffort = AGENT_CLIENT_CATALOG[agentClient].supportsSubagentEffort;
  const settings = (model: string, effort: string) => ({
    model: model.trim(),
    ...(supportsEffort && effort.trim() !== '' ? { effort: effort.trim() } : {}),
  });
  return subagentsSchemaFor(agentClient).safeParse({
    crawl: settings(form.crawlModel, form.crawlEffort),
    decision: settings(form.decisionModel, form.decisionEffort),
    parallel: Number(form.parallel),
    web_search: false,
  });
}

function formOf(subagents: StoredConfig['subagents']): SubagentsForm {
  return {
    crawlModel: subagents.crawl.model,
    crawlEffort: subagents.crawl.effort ?? '',
    decisionModel: subagents.decision.model,
    decisionEffort: subagents.decision.effort ?? '',
    parallel: String(subagents.parallel),
    failure: null,
  };
}

/**
 * The shell stays mounted (`open` + `destroyOnHidden`) so antd gives the keyboard focus back to the button that opened
 * it (identite-graphique §4.10, #132); the form is filled from the draft at each opening.
 */
export function SubagentsDrawer({
  open,
  agentClient = DEFAULT_AGENT_CLIENT,
  draft,
  outdated,
  onClose,
  onSave,
}: {
  open: boolean;
  agentClient?: AgentClient;
  draft: Pick<StoredConfig, 'subagents'> | null;
  outdated: boolean;
  onClose: () => void;
  onSave: (subagents: Subagents) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const shown = open && draft !== null;
  const [form, setForm] = useStateWhileOpen(shown, () => formOf(draft?.subagents ?? DEFAULT_SUBAGENTS));
  const change = (field: keyof Omit<SubagentsForm, 'failure'>) => (value: string) =>
    setForm((current) => ({ ...current, [field]: value }));
  const parallel = form?.parallel ?? '';
  const parallelValue = Number(parallel);
  const parallelValid =
    /^\d+$/.test(parallel.trim()) &&
    parallelValue >= configBounds.parallelMin &&
    parallelValue <= configBounds.parallelMax;
  const next = form === null ? null : subagentsOfForm(form, agentClient);
  const [saving, setSaving] = useState(false);
  const canSave = parallelValid && next?.success === true && !outdated;
  const save = async () => {
    if (next?.success !== true) return;
    setSaving(true);
    setForm((current) => ({ ...current, failure: null }));
    try {
      await onSave(next.data);
    } catch (error) {
      setForm((current) => ({ ...current, failure: error }));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Drawer
      open={shown}
      destroyOnHidden
      size={480}
      onClose={onClose}
      title={
        <h2 className={h2}>
          <Trans>Sub-agent settings</Trans>
        </h2>
      }
      footer={
        form === null ? null : (
          <span className="flex justify-end gap-2">
            <Button onClick={onClose}>
              <Trans>Cancel</Trans>
            </Button>
            <Button type="primary" disabled={!canSave} loading={saving} onClick={() => void save()}>
              <Trans>Save</Trans>
            </Button>
          </span>
        )
      }
    >
      {form === null ? null : (
        <div className="flex flex-col gap-3.5">
          {outdated ? <OutdatedBanner /> : null}
          {form.failure !== null && !outdated ? (
            <span className={errorText} role="alert">
              {errorMessage(form.failure, locale) ?? t`Something went wrong. Try again.`}
            </span>
          ) : null}
          <SubagentFields
            agentClient={agentClient}
            crawl={{ model: form.crawlModel, effort: form.crawlEffort }}
            decision={{ model: form.decisionModel, effort: form.decisionEffort }}
            onChange={(role, field, value) =>
              change(
                role === 'crawl'
                  ? field === 'model'
                    ? 'crawlModel'
                    : 'crawlEffort'
                  : field === 'model'
                    ? 'decisionModel'
                    : 'decisionEffort',
              )(value)
            }
          />
          <ParallelCounter
            value={parallelValid ? parallelValue : configBounds.parallelMin}
            onChange={(value) => change('parallel')(String(value))}
          />
          <span className={`${small} ${muted}`}>
            <Trans>After saving, reinstall or download the agent files again: they change with these settings.</Trans>
          </span>
        </div>
      )}
    </Drawer>
  );
}
