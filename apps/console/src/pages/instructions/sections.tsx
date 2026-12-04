import {
  AGENT_CLIENT_CATALOG,
  type AgentClient,
  buildShellInstallCommand,
  type ConfigChange,
  type ConfigStateView,
  configBounds,
  DEFAULT_AGENT_CLIENT,
  type StoredConfig,
  type SubagentRole,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { Button, Input } from 'antd';
import { useEffect, useState } from 'react';
import { AgentFilesMenu } from '../../components/AgentFilesMenu.js';
import { AlternativesField } from '../../components/AlternativesField.js';
import { ParallelCounter, SubagentFields } from '../../components/SubagentFields.js';
import { SubagentsDraftBanner, SubagentsReinstallBanner } from '../../components/SubagentsBanners.js';
import { type ClientAgentFileLink, clientAgentFiles, ownClientAgentFileLinks } from '../../config/agentFiles.js';
import { revertSubagentFiles } from '../../config/reinstall.js';
import { useReinstallNotice } from '../../config/useReinstallNotice.js';
import { alternativeFacts, type Draft } from '../../onboarding/draft.js';
import { useProject } from '../../projects/context.js';
import { Banner, Counter, errorText, h3, muted, Required, small } from '../onboarding/ui.js';
import { card } from '../people/ui.js';
import { InfoTip } from '../reports/ui.js';

export const section = card;

export function PublishedTitle({ version, day, email }: { version: number; day: string; email: string }) {
  const number = version;
  return (
    <Trans>
      Version {number} · published on {day} by {email}
    </Trans>
  );
}

export function useChangeText(): (change: ConfigChange) => string {
  const { t } = useLingui();
  return (change) => {
    switch (change.kind) {
      case 'fact_added': {
        const label = change.label;
        return t({ message: `fact “${label}” added` });
      }
      case 'fact_removed': {
        const label = change.label;
        return t({ message: `fact “${label}” removed` });
      }
      case 'fact_changed': {
        const label = change.label;
        return t({ message: `fact “${label}” changed` });
      }
      case 'facts_reordered':
        return t`facts reordered`;
      case 'project':
        return t({ message: 'product description changed' });
      case 'alternatives':
        return t({ message: 'alternatives changed' });
      case 'instructions':
        return t`instructions changed`;
      case 'subagents':
        return t`sub-agents changed`;
      case 'profile_added': {
        const name = change.name;
        return t({ message: `target profile “${name}” added` });
      }
      case 'profile_changed': {
        const name = change.name;
        return t({ message: `target profile “${name}” changed` });
      }
      case 'profile_reactivated': {
        const name = change.name;
        return t({ message: `target profile “${name}” reactivated` });
      }
      case 'profile_archived': {
        const name = change.name;
        return t({ message: `target profile “${name}” removed` });
      }
      case 'compare_repo_added': {
        const name = change.name;
        return t({ message: `compared repo ${name} added` });
      }
      case 'compare_repo_removed': {
        const name = change.name;
        return t({ message: `compared repo ${name} removed` });
      }
      case 'highlighted_report_added': {
        const key = change.key;
        return t({ message: `highlighted report ${key} added` });
      }
      case 'highlighted_report_removed': {
        const key = change.key;
        return t({ message: `highlighted report ${key} removed` });
      }
      case 'highlighted_reports_reordered':
        return t`highlighted reports reordered`;
    }
  };
}

export function DraftSummary({ changes }: { changes: readonly ConfigChange[] }) {
  const text = useChangeText();
  if (changes.length === 0) return <Trans>No draft in progress</Trans>;
  const list = changes.map(text).join(', ');
  const count = changes.length;
  return (
    <Trans>
      Draft in progress: <Plural value={count} one="# change" other="# changes" /> ({list})
    </Trans>
  );
}

export function ProductDescriptionSection({
  edited,
  canEdit,
  onChange,
}: {
  edited: Draft;
  canEdit: boolean;
  onChange: (next: Draft) => void;
}) {
  const { t } = useLingui();
  const empty = edited.project.summary.trim() === '';
  return (
    <div className="flex w-full flex-col gap-2">
      <span className="flex items-center gap-1.5">
        <label htmlFor="instructions-summary" className={h3}>
          <Trans>Describe your product</Trans>
          <Required />
        </label>
        <ProductInfo />
      </span>
      <Input.TextArea
        id="instructions-summary"
        rows={10}
        required
        aria-required="true"
        aria-invalid={empty}
        aria-describedby={empty ? 'instructions-summary-err' : undefined}
        status={empty ? 'error' : undefined}
        disabled={!canEdit}
        maxLength={configBounds.summaryMax}
        placeholder={t({ message: 'What your product does, for whom, and what sets it apart' })}
        value={edited.project.summary}
        onChange={(event) => onChange({ ...edited, project: { summary: event.target.value } })}
      />
      <span className="flex items-start justify-between gap-2">
        {empty ? (
          <span id="instructions-summary-err" className={errorText} role="alert">
            <Trans>Required to publish.</Trans>
          </span>
        ) : (
          <span />
        )}
        <Counter value={edited.project.summary.length} limit={configBounds.summaryMax} />
      </span>
    </div>
  );
}

export function AlternativesSection({
  edited,
  canEdit,
  onChange,
}: {
  edited: Draft;
  canEdit: boolean;
  onChange: (next: Draft) => void;
}) {
  const relying = alternativeFacts(edited);
  const fact = relying[0] ?? '';
  const fact1 = fact;
  const fact2 = relying[1] ?? '';
  return (
    <div className="flex flex-col gap-2">
      <span className="flex items-center gap-1.5">
        <h3 className={h3}>
          <Trans>Alternatives</Trans>
        </h3>
        <InfoTip>
          <Trans>
            Direct competitors your stargazers could use instead (SaaS products or open-source tools); the agent checks
            whether their company uses them.
          </Trans>
        </InfoTip>
      </span>
      {relying.length > 0 ? (
        <div className="box-border w-full">
          <Banner kind="warn">
            <span className={small}>
              {relying.length === 1 ? (
                <Trans>
                  “{fact}” relies on your alternatives: without an alternative, the research agent does not know which
                  tools to look for.
                </Trans>
              ) : (
                <Trans>
                  “{fact1}” and “{fact2}” rely on your alternatives: without an alternative, the research agent does not
                  know which tools to look for.
                </Trans>
              )}
            </span>
          </Banner>
        </div>
      ) : null}
      <AlternativesField
        alternatives={edited.alternatives}
        canEdit={canEdit}
        onChange={(alternatives) => onChange({ ...edited, alternatives })}
      />
    </div>
  );
}

/** What the product description is for (title of the card, or header of its section). */
export function ProductInfo() {
  return (
    <InfoTip>
      <Trans>
        The context of the evaluation agent: it judges each stargazer against your product. The research agent does not
        receive it.
      </Trans>
    </InfoTip>
  );
}

/** The files of the published version: « Download files ▾ » and « Copy install command » (maquette « Sous-agents »). */
function AgentFileButtons({
  published,
  slug,
  agentClient,
  serverName,
}: {
  published: StoredConfig;
  slug: string;
  agentClient: AgentClient;
  serverName: string;
}) {
  const [links, setLinks] = useState<ClientAgentFileLink[]>([]);
  const [copiedInstall, setCopiedInstall] = useState(false);
  useEffect(
    () => ownClientAgentFileLinks(agentClient, published, { mcpServerName: serverName, projectSlug: slug }, setLinks),
    [agentClient, published, serverName, slug],
  );
  const installCmd = buildShellInstallCommand(links);
  const copyInstall = () => {
    void navigator.clipboard
      .writeText(installCmd)
      .then(() => {
        setCopiedInstall(true);
        setTimeout(() => setCopiedInstall(false), 2_000);
      })
      .catch(() => setCopiedInstall(false));
  };
  return (
    <>
      <AgentFilesMenu files={links} />
      {installCmd !== '' ? (
        <Button type="primary" onClick={copyInstall}>
          {copiedInstall ? <Trans>Copied</Trans> : <Trans>Copy install command</Trans>}
        </Button>
      ) : null}
    </>
  );
}

/**
 * « Sub-agents · <client> » of Agent instructions (maquette « Sous-agents » : Main, Modifie, Reinstaller): model and
 * effort by segments, people in parallel, the files of the published version; a draft that changes a model or an
 * effort says it is not in the files yet (publish or cancel from here); a publication that changed one asks to
 * reinstall the files, until « Done ».
 */
export function SubagentsCard({
  edited,
  canEdit,
  state,
  slug,
  agentClient = DEFAULT_AGENT_CLIENT,
  serverName,
  filesOutdated,
  nextVersion,
  onPublish,
  publishDisabled = false,
  publishing = false,
  onChange,
  bare = false,
}: {
  edited: Draft;
  canEdit: boolean;
  state: ConfigStateView;
  slug: string;
  agentClient?: AgentClient;
  serverName: string;
  filesOutdated: boolean;
  nextVersion: number;
  onPublish?: () => void;
  publishDisabled?: boolean;
  publishing?: boolean;
  onChange: (next: Draft) => void;
  /** Without the card surface nor its title: inside a section of Agent instructions that carries them. */
  bare?: boolean;
}) {
  const { subagents } = edited;
  const spec = AGENT_CLIENT_CATALOG[agentClient];
  const published = state.published;
  const reinstall = useReinstallNotice(slug, published, agentClient);
  const setAgent = (agent: SubagentRole, field: 'model' | 'effort', value: string) => {
    const current = subagents[agent];
    const next =
      field === 'model'
        ? { ...current, model: value }
        : value === ''
          ? { model: current.model }
          : { ...current, effort: value };
    onChange({ ...edited, subagents: { ...subagents, [agent]: next } });
  };
  const clientLabel = spec.label;
  const publishedNumber = published?.version ?? 0;
  return (
    <section id="subagents" className={`${bare ? '' : section} flex flex-col gap-3.5`}>
      <span className={`flex flex-wrap items-center gap-2 ${bare ? 'justify-end' : 'justify-between'}`}>
        {bare ? null : (
          <span className="flex items-center gap-1.5">
            <span className={h3}>
              <Trans>Sub-agents · {clientLabel}</Trans>
            </span>
            <SubagentsInfo />
          </span>
        )}
        <Link to="/p/$slug/settings/mcp" params={{ slug }} className={`${small} text-primary-text`}>
          <Trans>Change MCP client</Trans>
        </Link>
      </span>
      {reinstall.show ? (
        <SubagentsReinstallBanner
          version={reinstall.version}
          installCommand={
            published === null
              ? ''
              : buildShellInstallCommand(
                  clientAgentFiles(agentClient, published.config, { mcpServerName: serverName, projectSlug: slug }),
                )
          }
          onDone={reinstall.done}
        />
      ) : null}
      {filesOutdated && published !== null ? (
        <SubagentsDraftBanner
          version={nextVersion}
          {...(canEdit && onPublish !== undefined ? { onPublish, publishDisabled, publishing } : {})}
          {...(canEdit
            ? {
                onRevert: () =>
                  onChange({ ...edited, subagents: revertSubagentFiles(subagents, published.config.subagents) }),
              }
            : {})}
        />
      ) : null}
      <SubagentFields
        agentClient={agentClient}
        crawl={{ model: subagents.crawl.model, effort: subagents.crawl.effort ?? '' }}
        decision={{ model: subagents.decision.model, effort: subagents.decision.effort ?? '' }}
        published={published?.config.subagents ?? null}
        onChange={setAgent}
        disabled={!canEdit}
        layout="grid"
      />
      <div className="flex flex-wrap items-center justify-between gap-3 border-0 border-t-[0.5px] border-dashed border-btn-border pt-3">
        <ParallelCounter
          value={subagents.parallel}
          disabled={!canEdit}
          onChange={(value) => onChange({ ...edited, subagents: { ...subagents, parallel: value } })}
        />
        {published === null ? null : (
          <span className="flex flex-wrap items-center gap-2">
            <span className={`${small} ${muted}`}>
              {filesOutdated ? (
                <Trans>Published version {publishedNumber} · draft</Trans>
              ) : (
                <Trans>Published version {publishedNumber}</Trans>
              )}
            </span>
            <AgentFileButtons
              published={published.config}
              slug={slug}
              agentClient={agentClient}
              serverName={serverName}
            />
          </span>
        )}
      </div>
    </section>
  );
}

export function SubagentsInfo() {
  return (
    <InfoTip>
      <Trans>
        The model and the effort are written in the files of the sub-agents: a change applies only after publication,
        reinstallation of the files and a restart of the session.
      </Trans>
    </InfoTip>
  );
}

export function InstructionsCard({
  edited,
  canEdit,
  onChange,
  bare = false,
}: {
  edited: Draft;
  canEdit: boolean;
  onChange: (next: Draft) => void;
  /** Without the card surface nor its title: inside a section of Agent instructions that carries them. */
  bare?: boolean;
}) {
  const { t } = useLingui();
  return (
    <section className={`${bare ? '' : section} flex flex-col gap-4`}>
      {bare ? null : (
        <span className="flex items-center gap-1.5">
          <span className={h3}>
            <Trans>Instructions of the evaluation agent</Trans>
          </span>
          <InstructionsInfo />
        </span>
      )}
      <Input.TextArea
        aria-label={t({ message: 'Instructions of the evaluation agent' })}
        rows={22}
        disabled={!canEdit}
        maxLength={configBounds.instructionsMax}
        className="!font-mono"
        value={edited.instructions}
        onChange={(event) => onChange({ ...edited, instructions: event.target.value })}
      />
      <Counter value={edited.instructions.length} limit={configBounds.instructionsMax} />
    </section>
  );
}

export function InstructionsInfo() {
  return (
    <InfoTip>
      <Trans>The common scale of the target profiles. The research agent does not receive it.</Trans>
    </InfoTip>
  );
}

export function AfterPublicationBanner() {
  const { slug } = useProject();
  return (
    <Banner kind="info">
      <span className="font-medium">
        <Trans>After publication</Trans>
      </span>
      <span className={small}>
        <Trans>
          Existing enrichments keep their version and stay displayed. To redo them with the new instructions:{' '}
          <Link to="/p/$slug/enrichment" params={{ slug }} className="text-primary-text">
            Enrichment › Requalify
          </Link>
          .
        </Trans>
      </span>
    </Banner>
  );
}
