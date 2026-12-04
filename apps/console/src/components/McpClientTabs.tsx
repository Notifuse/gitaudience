import { CheckOutlined } from '@ant-design/icons';
import {
  AGENT_CLIENT_CATALOG,
  type AgentClient,
  agentClients,
  buildShellInstallCommand,
  claudeMcpRemoveCommands,
  deriveMcpServerName,
  enrichmentPrompt,
  type McpClientSetup,
  mcpClientSetup,
  readPrompt,
  type SubagentSettings,
  skillInstallPath,
  type TokenScope,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Modal } from 'antd';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { errorMessage } from '../api/client.js';
import { type ClientAgentFileLink, clientAgentFiles, ownClientAgentFileLinks } from '../config/agentFiles.js';
import { normalizeConsoleLocale } from '../i18n/locale.js';
import { validMcpServerName } from '../onboarding/mcp.js';
import { AgentFilesMenu } from './AgentFilesMenu.js';
import { CodeBlock } from './CodeBlock.js';
import { LaunchPromptBlock } from './LaunchPromptBlock.js';
import {
  boxBorder,
  errorText,
  h2,
  inlineCode,
  muted,
  mutedSoft,
  noteInfo,
  noteWarning,
  segmentGroup,
  segmentItemLarge,
  segmentItemLargeActive,
  small,
} from './ui.js';

const box = `flex flex-col gap-2.5 rounded-box ${boxBorder} bg-base-100 px-4 py-3.5`;

/**
 * Primary MCP registration block (`CodeBlock`), Claude Code `remove` help (#139) and
 * Codex/Antigravity `<details>` alternative, shared by `McpClientTabs` and the
 * Settings › MCP agent read-only token banner (fiche 22, T22.20).
 */
export function McpServerSetupBlocks({
  setup,
  copyDisabled = false,
  primaryCopyLabel,
  testId = 'mcp-command',
  removeHelpTestId = 'mcp-remove-help',
}: {
  setup: McpClientSetup;
  copyDisabled?: boolean;
  /** Label of the primary copy button when `primaryFormat` is a shell command (`Copy command` by default). */
  primaryCopyLabel?: ReactNode;
  testId?: string;
  removeHelpTestId?: string;
}) {
  const removeCommands = setup.client === 'claude' && !copyDisabled ? claudeMcpRemoveCommands(setup.serverName) : null;
  return (
    <>
      <CodeBlock
        code={setup.primary}
        testId={testId}
        shell={setup.primaryFormat === 'shell'}
        label={setup.primaryFormat === 'toml' ? <Trans>In ~/.codex/config.toml</Trans> : <Trans>Terminal</Trans>}
        copyLabel={
          setup.primaryFormat === 'toml' ? (
            <Trans>Copy config</Trans>
          ) : (
            (primaryCopyLabel ?? <Trans>Copy command</Trans>)
          )
        }
        copyDisabled={copyDisabled}
      />
      {removeCommands === null ? null : (
        <div data-testid={removeHelpTestId} role="status" className={noteInfo}>
          <span
            aria-hidden="true"
            className="mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-selector bg-info-light text-caption font-semibold text-info-content"
          >
            i
          </span>
          <span className={`${small} ${mutedSoft} min-w-0`}>
            <Trans>
              Already registered (new token or earlier setup)? First run{' '}
              <code className={inlineCode}>{removeCommands.user}</code>. An older entry of the same name in a folder
              hides this one there: <code className={inlineCode}>{removeCommands.local}</code>.
            </Trans>
          </span>
        </div>
      )}
      {setup.alternative !== null ? (
        <details className="rounded-box bg-base-200 px-3 py-2">
          <summary className={`cursor-pointer select-none ${small} font-medium text-base-content/80`}>
            {setup.client === 'codex' ? (
              <Trans>Alternative: store the token in an environment variable ({setup.envVar})</Trans>
            ) : (
              <Trans>Alternative: edit ~/.gemini/config/mcp_config.json manually</Trans>
            )}
          </summary>
          <div className="mt-2.5">
            <CodeBlock
              code={setup.alternative}
              shell={setup.alternativeFormat === 'shell'}
              label={
                setup.alternativeFormat === 'json' ? (
                  <Trans>In ~/.gemini/config/mcp_config.json</Trans>
                ) : (
                  <Trans>Terminal</Trans>
                )
              }
              copyLabel={<Trans>Copy alternative</Trans>}
              copyDisabled={copyDisabled}
            />
          </div>
        </details>
      ) : null}
    </>
  );
}

export interface McpClientTabsProps {
  agentClient: AgentClient;
  mcpServerName: string;
  projectSlug: string;
  publicUrl: string;
  token: string;
  scope?: TokenScope;
  subagentsConfig?: { subagents: { crawl: SubagentSettings; decision: SubagentSettings } } | null;
  serverNameValid?: boolean;
  canSwitchClient?: boolean;
  onChangeAgentClient?: (next: AgentClient) => Promise<void>;
  hasConfigToRecalibrate?: boolean;
  subagentsAction?: ReactNode;
  tokenSection?: ReactNode;
  /** Whether to show the MCP connection command/config block (hidden in onboarding step 6 until a token is created). */
  showSetup?: boolean;
  showFiles?: boolean;
  /** Numbered step headings used in onboarding step 6 (`2.` / `3.`), or flat headings in Settings. */
  numbered?: boolean;
  /** `steps`: the five numbered setup steps of Settings › MCP agent (Réglages v2); `tabs` (default): onboarding. */
  layout?: 'tabs' | 'steps';
  /** Progress of steps 2 to 4 in the `steps` layout, with the result shown next to a finished step. */
  progress?: SetupProgress;
}

export type SetupStepStatus = 'done' | 'current' | 'todo';

export interface SetupProgress {
  token: SetupStepStatus;
  connect: SetupStepStatus;
  files: SetupStepStatus;
  tokenResult?: ReactNode;
  connectResult?: ReactNode;
  filesResult?: ReactNode;
  /** Keep step 3 open even when ticked (a new agent token was just created: its command must be copied again). */
  connectOpen?: boolean;
}

const stepBadge: Record<SetupStepStatus, string> = {
  done: 'bg-success-light text-success-content',
  current: 'bg-primary text-primary-content ring-4 ring-primary-light',
  todo: 'bg-menu-hover text-base-content/70',
};

/** One numbered step: a finished step folds to its title and result, unless `keepOpen`. */
function SetupStep({
  number,
  status,
  title,
  result,
  help,
  keepOpen = false,
  last = false,
  children,
}: {
  number: number;
  status: SetupStepStatus;
  title: string;
  result?: ReactNode;
  help?: ReactNode;
  keepOpen?: boolean;
  last?: boolean;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const head = (
    <span className="flex flex-wrap items-baseline justify-between gap-2">
      <span className={`font-semibold ${status === 'todo' ? 'text-base-content/70' : 'text-base-content'}`}>
        {title}
      </span>
      {status === 'done' && result !== undefined ? (
        <span className="text-caption font-medium text-success-content">{result}</span>
      ) : status === 'current' ? (
        <span className="text-caption font-medium text-primary-text">{t`Next step`}</span>
      ) : null}
    </span>
  );
  const body = (
    <>
      {help === undefined ? null : <span className={`${small} ${muted}`}>{help}</span>}
      {children}
    </>
  );
  return (
    <li data-step-status={status} className="grid grid-cols-[28px_minmax(0,1fr)] gap-3">
      <span className="flex flex-col items-center">
        <span
          className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-caption font-semibold ${stepBadge[status]}`}
        >
          {status === 'done' ? <CheckOutlined aria-label={t`Done`} /> : number}
        </span>
        {last ? null : <span aria-hidden="true" className="my-1 min-h-4 w-px flex-1 bg-base-300" />}
      </span>
      <div className={`flex min-w-0 flex-col gap-2 ${last ? '' : 'pb-5'}`}>
        {keepOpen || status !== 'done' ? (
          <>
            {head}
            {body}
          </>
        ) : (
          <details className="group">
            <summary className="cursor-pointer list-none">{head}</summary>
            <div className="mt-2 flex flex-col gap-2">{body}</div>
          </details>
        )}
      </div>
    </li>
  );
}

/**
 * Multi-client MCP setup tabs (`claude`, `codex`, `agy`, model §4.7, fiches 21 & 22, #125):
 * - Persists `projects.agent_client` on confirmation when `canSwitchClient` is true
 *   (owner, non-demo), recalibrating draft sub-agent models/efforts atomically on the server.
 * - Falls back to local preview tabs for members or read-only views.
 * - Renders exact Streamable HTTP config per client, non-isolation warnings and network notes,
 *   one-click POSIX shell install command + « Download files ▾ » (one link per file).
 * - Copyable prompt: step 5 of the `steps` layout (Settings, project already published) and the
 *   read-only prompt of a `read` token. The `tabs` layout (onboarding step 6) never shows the
 *   enrichment prompt: the configuration is only published when step 6 ends, so the prompt waits
 *   for step 7 (fiche 21), where the agent gets a published configuration.
 */
export function McpClientTabs({
  agentClient,
  mcpServerName,
  projectSlug,
  publicUrl,
  token,
  scope = 'agent',
  subagentsConfig = null,
  serverNameValid = true,
  canSwitchClient = false,
  onChangeAgentClient,
  hasConfigToRecalibrate = true,
  subagentsAction,
  tokenSection,
  showSetup = true,
  showFiles = true,
  numbered = false,
  layout = 'tabs',
  progress = { token: 'todo', connect: 'todo', files: 'todo' },
}: McpClientTabsProps) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);

  const [previewClient, setPreviewClient] = useState<AgentClient>(agentClient);
  const [pendingClient, setPendingClient] = useState<AgentClient | null>(null);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<unknown>(null);

  const [copiedInstall, setCopiedInstall] = useState(false);
  const [links, setLinks] = useState<ClientAgentFileLink[]>([]);

  useEffect(() => {
    setPreviewClient(agentClient);
  }, [agentClient]);

  const activeClient = canSwitchClient && onChangeAgentClient !== undefined ? agentClient : previewClient;
  const spec = AGENT_CLIENT_CATALOG[activeClient];

  // Guard every @gitaudience/shared generator against an invalid mcpServerName prop: keep a safe fallback
  // for display and disable copy/download actions until the name is valid.
  const serverNameParsable = validMcpServerName(mcpServerName);
  const effectiveServerValid = serverNameValid && serverNameParsable;
  const safeServerName = serverNameParsable ? mcpServerName : deriveMcpServerName(projectSlug);

  const shouldBuildFiles = showFiles && scope === 'agent' && subagentsConfig !== null;
  const generatedFiles = useMemo(
    () =>
      shouldBuildFiles && subagentsConfig !== null
        ? clientAgentFiles(activeClient, subagentsConfig, { mcpServerName: safeServerName, projectSlug })
        : [],
    [shouldBuildFiles, activeClient, subagentsConfig, safeServerName, projectSlug],
  );
  useEffect(() => {
    if (!shouldBuildFiles || subagentsConfig === null) {
      setLinks([]);
      return;
    }
    return ownClientAgentFileLinks(
      activeClient,
      subagentsConfig,
      { mcpServerName: safeServerName, projectSlug },
      setLinks,
    );
  }, [shouldBuildFiles, activeClient, subagentsConfig, safeServerName, projectSlug]);

  const setup = mcpClientSetup(activeClient, {
    mcpServerName: safeServerName,
    publicUrl,
    token,
    projectSlug,
    scope,
  });
  const shellInstallCommand = buildShellInstallCommand(generatedFiles);
  const urlByPath = new Map(links.map((link) => [link.installPath, link.url]));
  const promptText =
    scope === 'read'
      ? readPrompt(safeServerName, projectSlug, locale)
      : enrichmentPrompt(projectSlug, locale, { client: activeClient, mcpServerName: safeServerName });

  const copyText = (text: string, mark: (value: boolean) => void) => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        mark(true);
        setTimeout(() => mark(false), 2_000);
      })
      .catch(() => mark(false));
  };

  const setupBlocks = <McpServerSetupBlocks setup={setup} copyDisabled={!effectiveServerValid} />;

  const handleSelectTab = (target: AgentClient) => {
    if (target === activeClient) return;
    if (canSwitchClient && onChangeAgentClient !== undefined) {
      setSwitchError(null);
      setPendingClient(target);
    } else {
      setPreviewClient(target);
    }
  };

  const confirmSwitch = async () => {
    if (pendingClient === null || onChangeAgentClient === undefined) return;
    setSwitching(true);
    setSwitchError(null);
    try {
      await onChangeAgentClient(pendingClient);
      setPendingClient(null);
    } catch (error) {
      setSwitchError(error);
    } finally {
      setSwitching(false);
    }
  };

  const pendingSpec = pendingClient === null ? null : AGENT_CLIENT_CATALOG[pendingClient];

  const switchModal = (
    <Modal
      open={pendingClient !== null}
      title={pendingSpec === null ? '' : t`Switch MCP client to ${pendingSpec.label}?`}
      okText={pendingSpec === null ? t`Confirm` : t`Switch to ${pendingSpec.label}`}
      cancelText={t`Cancel`}
      confirmLoading={switching}
      onOk={() => void confirmSwitch()}
      onCancel={() => {
        if (!switching) setPendingClient(null);
      }}
    >
      {pendingSpec !== null ? (
        <div className="flex flex-col gap-2.5">
          <p className="m-0 text-body text-base-content/80">
            {hasConfigToRecalibrate ? (
              <Trans>
                This saves {pendingSpec.label} for this project and resets the crawler and decider models and effort in
                your configuration draft to {pendingSpec.label}&apos;s defaults. Your facts, instructions, target
                profiles and parallelism stay unchanged.
              </Trans>
            ) : (
              <Trans>
                This saves {pendingSpec.label} for this project and updates the setup commands and generated agent files
                accordingly.
              </Trans>
            )}
          </p>
          {!pendingSpec.isolated ? (
            <p className={`m-0 ${small} text-error-content`}>
              <Trans>
                Note: {pendingSpec.label} sub-agents do not isolate tools as strictly as Claude Code. Launch{' '}
                {pendingSpec.label} from an empty dedicated folder.
              </Trans>
            </p>
          ) : null}
          {switchError !== null ? (
            <span role="alert" className={errorText}>
              {errorMessage(switchError, locale) ?? t`Could not switch MCP client.`}
            </span>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );

  if (layout === 'steps') {
    const filesHelp =
      activeClient === 'claude' ? (
        <Trans>One reads the public pages of each stargazer, the other scores them against your target profiles.</Trans>
      ) : (
        <Trans>
          Installs two custom sub-agents in <code className="font-mono">{spec.agentsDir}/</code> and the orchestrator
          skill in <code className="font-mono">{skillInstallPath(activeClient, safeServerName)}</code>.
        </Trans>
      );
    const connectHelp =
      activeClient === 'codex' ? (
        <Trans>
          Add this block to <code className="font-mono">~/.codex/config.toml</code>, then restart Codex.
        </Trans>
      ) : (
        <Trans>Run this command in a terminal. Once your token is created, it is already in it.</Trans>
      );
    const allDone = progress.token === 'done' && progress.connect === 'done' && progress.files === 'done';
    return (
      <>
        <ol className="m-0 flex list-none flex-col p-0">
          <SetupStep
            number={1}
            status="done"
            keepOpen
            title={t`Choose your agent`}
            help={<Trans>The AI agent that runs on your computer and does the enrichment.</Trans>}
          >
            <div className="flex flex-col gap-2">
              <div role="tablist" aria-label={t`MCP client`} className={`${segmentGroup} w-fit flex-wrap gap-0.5`}>
                {agentClients.map((clientId) => {
                  const clientSpec = AGENT_CLIENT_CATALOG[clientId];
                  const selected = activeClient === clientId;
                  return (
                    <button
                      key={clientId}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => handleSelectTab(clientId)}
                      className={selected ? `${segmentItemLargeActive} gap-1.5` : `${segmentItemLarge} gap-1.5`}
                    >
                      <span>{clientSpec.label}</span>
                    </button>
                  );
                })}
              </div>
              {!spec.isolated && scope === 'agent' ? (
                <div role="alert" className={noteWarning}>
                  <span
                    aria-hidden="true"
                    className="mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-selector bg-warning-light text-caption font-semibold text-warning-content"
                  >
                    !
                  </span>
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className={`${small} font-semibold text-warning-content`}>
                      <Trans>{spec.label}: sub-agents run without strict tool isolation.</Trans>
                    </span>
                    <span className={`${small} ${mutedSoft}`}>
                      <Trans>
                        Unlike Claude Code, {spec.label} sub-agents inherit the session&apos;s tools. Launch{' '}
                        {spec.label} from an empty dedicated folder with no source code or secrets.
                      </Trans>
                    </span>
                  </span>
                </div>
              ) : null}
            </div>
          </SetupStep>
          <SetupStep
            number={2}
            status={progress.token}
            title={t`Create an agent token`}
            result={progress.tokenResult}
            help={<Trans>The key your agent uses to reach this project. It is shown only once.</Trans>}
          >
            {tokenSection}
          </SetupStep>
          <SetupStep
            number={3}
            status={progress.connect}
            keepOpen={progress.connectOpen === true}
            title={t`Register the MCP server in ${spec.label}`}
            result={progress.connectResult}
            help={connectHelp}
          >
            {setupBlocks}

            {activeClient === 'codex' && scope === 'agent' ? (
              <span className={`${small} ${muted}`}>
                <Trans>
                  Public page reading uses <code className="font-mono">curl</code> in the Codex sandbox: allow network
                  access (<code className="font-mono">[sandbox_workspace_write] network_access = true</code> in{' '}
                  <code className="font-mono">~/.codex/config.toml</code>) or approve requests manually. By instruction
                  only, the research agent alone uses Codex web search (<code className="font-mono">web_search</code>):
                  Codex gives it to every agent unless <code className="font-mono">web_search = "disabled"</code> is set
                  in <code className="font-mono">~/.codex/config.toml</code>. Never LinkedIn.
                </Trans>
              </span>
            ) : null}
          </SetupStep>
          <SetupStep
            number={4}
            status={progress.files}
            title={t`Install the two sub-agents`}
            result={progress.filesResult}
            help={filesHelp}
          >
            {shouldBuildFiles ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="primary"
                    disabled={!effectiveServerValid || shellInstallCommand === ''}
                    onClick={() => copyText(shellInstallCommand, setCopiedInstall)}
                  >
                    {copiedInstall ? <Trans>Copied</Trans> : <Trans>Copy install command</Trans>}
                  </Button>
                  <AgentFilesMenu
                    files={generatedFiles.map((file) => ({ name: file.name, url: urlByPath.get(file.installPath) }))}
                    disabled={!effectiveServerValid}
                  />
                </div>

                <details className="rounded-box bg-base-200 px-3 py-2">
                  <summary className={`cursor-pointer select-none ${small} ${muted}`}>
                    <Trans>Inspect install command ({generatedFiles.length} files)</Trans>
                  </summary>
                  <CodeBlock
                    code={shellInstallCommand}
                    shell
                    className="mt-2"
                    preClassName="max-h-[240px] overflow-y-auto"
                  />
                </details>
              </>
            ) : (
              <span className={`${small} ${muted}`}>
                <Trans>Publish your agent instructions first: the files follow the published version.</Trans>
              </span>
            )}
          </SetupStep>
          <SetupStep
            number={5}
            status={allDone ? 'done' : 'todo'}
            keepOpen
            last
            title={t`Start the enrichment`}
            result={<Trans>Run it again for new stargazers</Trans>}
            help={<Trans>Paste this prompt into {spec.label}. Run it again whenever new stargazers arrive.</Trans>}
          >
            <LaunchPromptBlock prompt={promptText} client={activeClient} />
          </SetupStep>
        </ol>
        {switchModal}
      </>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Client switcher (segments pastel, §4.4) */}
      <div className="flex flex-col gap-2">
        <div role="tablist" aria-label={t`MCP client`} className={`${segmentGroup} w-fit flex-wrap gap-0.5`}>
          {agentClients.map((clientId) => {
            const clientSpec = AGENT_CLIENT_CATALOG[clientId];
            const selected = activeClient === clientId;
            return (
              <button
                key={clientId}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => handleSelectTab(clientId)}
                className={selected ? `${segmentItemLargeActive} gap-1.5` : `${segmentItemLarge} gap-1.5`}
              >
                <span>{clientSpec.label}</span>
              </button>
            );
          })}
        </div>
        {!spec.isolated && scope === 'agent' ? (
          <div role="alert" className={noteWarning}>
            <span
              aria-hidden="true"
              className="mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-selector bg-warning-light text-caption font-semibold text-warning-content"
            >
              !
            </span>
            <span className="flex min-w-0 flex-col gap-1">
              <span className={`${small} font-semibold text-warning-content`}>
                <Trans>{spec.label}: sub-agents run without strict tool isolation.</Trans>
              </span>
              <span className={`${small} ${mutedSoft}`}>
                <Trans>
                  Unlike Claude Code, {spec.label} sub-agents inherit the session&apos;s tools. Launch {spec.label} from
                  an empty dedicated folder with no source code or secrets.
                </Trans>
              </span>
            </span>
          </div>
        ) : null}
      </div>

      {/* Connection block */}
      <section className={`${box} gap-3.5`}>
        {tokenSection}
        {tokenSection === undefined ? (
          <div className="flex flex-col gap-0.5">
            <h3 className={h2}>
              {numbered ? <Trans>2. Add this project to {spec.label}</Trans> : <Trans>Connect {spec.label}</Trans>}
            </h3>
            <span className={`${small} ${muted}`}>
              {activeClient === 'codex' ? (
                <Trans>
                  Add this block to <code className="font-mono">~/.codex/config.toml</code>, then restart Codex.
                </Trans>
              ) : activeClient === 'agy' ? (
                <Trans>Run this command to register the MCP server in Antigravity CLI.</Trans>
              ) : (
                <Trans>Run this command to register the MCP server in Claude Code.</Trans>
              )}
            </span>
          </div>
        ) : showSetup && activeClient === 'codex' ? (
          <span className={`${small} ${muted}`}>
            <Trans>
              Add this block to <code className="font-mono">~/.codex/config.toml</code>, then restart Codex.
            </Trans>
          </span>
        ) : null}

        {showSetup ? (
          <>
            {setupBlocks}

            {activeClient === 'codex' && scope === 'agent' ? (
              <span className={`${small} ${muted}`}>
                <Trans>
                  Public page reading uses <code className="font-mono">curl</code> in the Codex sandbox: allow network
                  access (<code className="font-mono">[sandbox_workspace_write] network_access = true</code> in{' '}
                  <code className="font-mono">~/.codex/config.toml</code>) or approve requests manually. By instruction
                  only, the research agent alone uses Codex web search (<code className="font-mono">web_search</code>):
                  Codex gives it to every agent unless <code className="font-mono">web_search = "disabled"</code> is set
                  in <code className="font-mono">~/.codex/config.toml</code>. Never LinkedIn.
                </Trans>
              </span>
            ) : null}
          </>
        ) : null}
      </section>

      {/* Sub-agent & skill files */}
      {shouldBuildFiles ? (
        <section className={`${box} gap-3.5`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <h3 className={h2}>
                {numbered ? (
                  activeClient === 'claude' ? (
                    <Trans>3. Place the two sub-agent files in ~/.claude/agents/</Trans>
                  ) : (
                    <Trans>3. Install the sub-agent files and project skill for {spec.label}</Trans>
                  )
                ) : activeClient === 'claude' ? (
                  <Trans>Sub-agent files (~/.claude/agents/)</Trans>
                ) : (
                  <Trans>Sub-agent files and project skill ({spec.label})</Trans>
                )}
              </h3>
              <span className={`${small} ${muted}`}>
                {activeClient === 'claude' ? (
                  <Trans>
                    These files isolate public-page reading ({generatedFiles[0]?.name}) from scoring (
                    {generatedFiles[1]?.name}).
                  </Trans>
                ) : (
                  <Trans>
                    Installs two custom sub-agents in <code className="font-mono">{spec.agentsDir}/</code> and the
                    orchestrator skill in{' '}
                    <code className="font-mono">{skillInstallPath(activeClient, safeServerName)}</code>.
                  </Trans>
                )}
              </span>
            </div>
            {subagentsAction}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="primary"
              disabled={!effectiveServerValid || shellInstallCommand === ''}
              onClick={() => copyText(shellInstallCommand, setCopiedInstall)}
            >
              {copiedInstall ? <Trans>Copied</Trans> : <Trans>Copy install command</Trans>}
            </Button>
            <AgentFilesMenu
              files={generatedFiles.map((file) => ({ name: file.name, url: urlByPath.get(file.installPath) }))}
              disabled={!effectiveServerValid}
            />
          </div>

          <details className="rounded-box bg-base-200 px-3 py-2">
            <summary className={`cursor-pointer select-none ${small} ${muted}`}>
              <Trans>Inspect install command ({generatedFiles.length} files)</Trans>
            </summary>
            <CodeBlock code={shellInstallCommand} shell className="mt-2" preClassName="max-h-[240px] overflow-y-auto" />
          </details>
        </section>
      ) : scope === 'read' ? (
        <section className={`${box} gap-2`}>
          <span className={`${small} ${muted}`}>
            <Trans>No agent file is needed for a read-only token. Ask {spec.label}:</Trans>
          </span>
          <LaunchPromptBlock prompt={promptText} client={activeClient} readOnly />
        </section>
      ) : null}

      {switchModal}
    </div>
  );
}
