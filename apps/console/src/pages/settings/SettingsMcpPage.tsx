import {
  AGENT_CLIENT_CATALOG,
  type AgentClient,
  agentFileNamesForClient,
  buildShellInstallCommand,
  mcpClientSetup,
  PROJECT_MCP_SERVER_NAME_MAX,
  readPrompt,
  type TokenScope,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Input } from 'antd';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { CodeBlock } from '../../components/CodeBlock.js';
import { McpClientTabs, McpServerSetupBlocks, type SetupProgress } from '../../components/McpClientTabs.js';
import { SubagentsDraftBanner, SubagentsReinstallBanner } from '../../components/SubagentsBanners.js';
import {
  cardHighlightPrimary,
  cardHighlightWarning,
  errorText,
  muted,
  pillNeutral,
  pillWarn,
  small,
} from '../../components/ui.js';
import { clientAgentFiles } from '../../config/agentFiles.js';
import { editableConfig, filesOutdated } from '../../config/instructions.js';
import { useReinstallNotice } from '../../config/useReinstallNotice.js';
import { type ConsoleLocale, normalizeConsoleLocale } from '../../i18n/locale.js';
import { validMcpServerName } from '../../onboarding/mcp.js';
import { useProject } from '../../projects/context.js';
import { configQuery, projectQuery, projectsQuery, refreshProject, tokensQuery } from '../../projects/queries.js';
import { mcpStateMayChange, writeCachedView } from '../../settings/requests.js';
import { mcpSetupState, relativeTime } from '../../settings/settings.js';
import { Banner } from '../onboarding/ui.js';
import {
  ConfirmDialog,
  SettingsBoxTitle,
  SettingsLayout,
  SettingsPageHeader,
  settingsCard,
  settingsShell,
  table,
  td,
  useRefusal,
} from './ui.js';

type CreatedToken = { name: string; secret: string; scope: TokenScope };

/**
 * Confirmation banner shown once right after creating an `agent` or `read` token
 * (fiche 22, #139, T22.20): for a `read` token, renders the full client registration
 * setup (TOML config / shell command, Claude Code remove help, Codex env-var or
 * Antigravity `mcp_config.json` alternative) and the read-only prompt, without agent files.
 */
export function CreatedTokenBanner({
  token,
  agentClient,
  mcpServerName,
  publicUrl,
  projectSlug,
  locale,
}: {
  token: CreatedToken;
  agentClient: AgentClient;
  mcpServerName: string;
  publicUrl: string;
  projectSlug: string;
  locale: ConsoleLocale;
}) {
  const clientLabel = AGENT_CLIENT_CATALOG[agentClient].label;
  const readSetup =
    token.scope === 'read' && validMcpServerName(mcpServerName)
      ? mcpClientSetup(agentClient, {
          mcpServerName,
          publicUrl,
          token: token.secret,
          projectSlug,
          scope: 'read',
        })
      : null;
  return (
    <Banner kind="ok">
      <span className="font-medium">
        <Trans>Token “{token.name}” created — copy it now, it will not be shown again.</Trans>
      </span>
      <CodeBlock
        code={token.secret}
        testId="created-token-secret"
        label={token.scope === 'read' ? <Trans>Read-only token</Trans> : <Trans>Agent token</Trans>}
        copyLabel={<Trans>Copy token</Trans>}
      />
      {readSetup !== null ? (
        <>
          <McpServerSetupBlocks
            setup={readSetup}
            testId="read-mcp-command"
            removeHelpTestId="read-mcp-remove-help"
            primaryCopyLabel={<Trans>Copy connection command</Trans>}
          />
          <CodeBlock
            code={readPrompt(mcpServerName, projectSlug, locale)}
            testId="read-mcp-prompt"
            label={<Trans>Prompt to paste into {clientLabel}</Trans>}
            copyLabel={<Trans>Copy read-only prompt</Trans>}
          />
        </>
      ) : null}
    </Banner>
  );
}

/**
 * Settings › MCP agent (`/p/:slug/settings/mcp`, Réglages v2, fiches 14 & 22): the state of the connection in one
 * sentence, then the five setup steps (agent, token, server, sub-agents, prompt), each ticked as soon as GitAudience
 * sees it, then the project tokens and, folded, the MCP server name. Sub-agent settings live in Agent instructions.
 */
export function SettingsMcpPage() {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const refusal = useRefusal();
  const queryClient = useQueryClient();
  const { slug, project, isDemo } = useProject();
  const me = useQuery(meQuery);
  const isOwner = me.data?.role === 'owner';

  const configRead = useQuery(configQuery(slug));
  const tokensRead = useQuery({
    ...tokensQuery(slug),
    refetchInterval: (query) => (mcpStateMayChange(project, query.state.data?.tokens ?? []) ? 5_000 : false),
  });
  const tokens = tokensRead.data?.tokens ?? [];
  const mcpPolling = !isDemo && mcpStateMayChange(project, tokens);
  useEffect(() => {
    if (!mcpPolling) return;
    const timer = setInterval(() => void refreshProject(queryClient, slug), 5_000);
    return () => clearInterval(timer);
  }, [mcpPolling, queryClient, slug]);

  const [serverName, setServerName] = useState(project.mcpServerName);
  useEffect(() => setServerName(project.mcpServerName), [project.mcpServerName]);
  const renameServer = useMutation({
    mutationFn: (nextName: string) => api.changeMcpServerName(slug, nextName),
    onSuccess: (updated) => writeCachedView(queryClient, projectQuery(slug).queryKey, updated),
  });

  const [agentTokenName, setAgentTokenName] = useState('');
  const [readTokenName, setReadTokenName] = useState('');
  const [readFormOpen, setReadFormOpen] = useState(false);
  const [createdToken, setCreatedToken] = useState<CreatedToken | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<{ id: number; name: string } | null>(null);

  const createToken = useMutation({
    mutationFn: ({ name, scope }: { name: string; scope: TokenScope }) => api.createToken(slug, name, scope),
    onSuccess: (created) => {
      setCreatedToken({ name: created.name, secret: created.token, scope: created.scope });
      if (created.scope === 'agent') setAgentTokenName('');
      else {
        setReadTokenName('');
        setReadFormOpen(false);
      }
      void queryClient.invalidateQueries({ queryKey: tokensQuery(slug).queryKey });
    },
  });
  const revokeToken = useMutation({
    mutationFn: (id: number) => api.revokeToken(slug, id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: tokensQuery(slug).queryKey }),
  });

  const publishedVersion = configRead.data?.published ?? null;
  const published = publishedVersion?.config ?? null;
  const nextVersion = (publishedVersion?.version ?? 0) + 1;
  const reinstall = useReinstallNotice(slug, publishedVersion, project.agentClient);
  const draftSubagentsOutdated =
    published !== null && configRead.data?.draft !== null && configRead.data?.draft !== undefined
      ? filesOutdated(published, editableConfig(configRead.data.draft), project.agentClient)
      : false;

  const handleChangeAgentClient = async (nextClient: AgentClient) => {
    const updated = await api.changeAgentClient(slug, nextClient);
    writeCachedView(queryClient, projectQuery(slug).queryKey, updated);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey }),
      queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey }),
    ]);
  };

  const submitToken = (scope: TokenScope) => (event: FormEvent) => {
    event.preventDefault();
    const name = (scope === 'agent' ? agentTokenName : readTokenName).trim();
    if (name === '' || createToken.isPending) return;
    createToken.mutate({ name, scope });
  };

  const reinstallCommand =
    published !== null && reinstall.show && validMcpServerName(project.mcpServerName)
      ? buildShellInstallCommand(
          clientAgentFiles(project.agentClient, published, { mcpServerName: project.mcpServerName, projectSlug: slug }),
        )
      : '';

  const now = Date.now();
  const clientSpec = AGENT_CLIENT_CATALOG[project.agentClient];
  const fileNames = agentFileNamesForClient(project.agentClient, project.mcpServerName);
  const serverNameValid = validMcpServerName(serverName.trim());
  const serverNameDirty = serverName.trim() !== project.mcpServerName;
  const publicUrl = typeof window === 'undefined' ? 'https://audience.example.com' : window.location.origin;

  // Steps and header from the active tokens and the tools proof (mcpSetupState, fiche 22).
  const setup = mcpSetupState(project, tokens, createdToken?.scope === 'agent');
  const agentTokens = tokens.filter((token) => token.scope === 'agent');
  const latestAgentToken = createdToken?.scope === 'agent' ? createdToken.name : agentTokens.at(-1)?.name;
  const lastUseText = setup.lastUse === null ? '' : relativeTime(setup.lastUse, locale, now);
  const checkedText =
    project.subagentToolsCheckedAt === null ? '' : relativeTime(project.subagentToolsCheckedAt, locale, now);
  const progress: SetupProgress = {
    token: setup.token,
    connect: setup.connect,
    files: setup.files,
    tokenResult: latestAgentToken,
    connectResult: <Trans>Connected · used {lastUseText}</Trans>,
    filesResult: <Trans>MCP tools verified {checkedText}</Trans>,
    connectOpen: createdToken?.scope === 'agent',
  };
  const stepsLeft = setup.stepsLeft;

  const createdBanner = (token: CreatedToken) => (
    <CreatedTokenBanner
      token={token}
      agentClient={project.agentClient}
      mcpServerName={project.mcpServerName}
      publicUrl={publicUrl}
      projectSlug={slug}
      locale={locale}
    />
  );

  const tokenSection = (
    <div className="flex flex-col gap-2.5">
      {createdToken?.scope === 'agent' ? createdBanner(createdToken) : null}
      {isOwner ? (
        <form onSubmit={submitToken('agent')} className="flex max-w-[520px] flex-wrap items-center gap-2">
          <Input
            className="min-w-[200px] flex-1"
            maxLength={60}
            placeholder={t`Token name (e.g. Enrichment laptop)`}
            aria-label={t`Agent token name`}
            value={agentTokenName}
            onChange={(event) => {
              setAgentTokenName(event.target.value);
              createToken.reset();
            }}
          />
          <Button
            type={setup.token === 'done' ? 'default' : 'primary'}
            htmlType="submit"
            disabled={agentTokenName.trim() === '' || createToken.isPending}
            loading={createToken.isPending && createToken.variables?.scope === 'agent'}
          >
            {setup.token === 'done' ? <Trans>Create another agent token</Trans> : <Trans>Create agent token</Trans>}
          </Button>
        </form>
      ) : (
        <span className={`${small} ${muted}`}>
          <Trans>Only an owner can create an agent token.</Trans>
        </span>
      )}
      {createToken.isError && createToken.variables?.scope === 'agent' ? (
        <span role="alert" className={errorText}>
          {refusal(createToken.error)}
        </span>
      ) : null}
    </div>
  );

  const heroBox = {
    ok: 'box-border flex items-center gap-3.5 rounded-box border-[0.5px] border-solid border-success-soft-border bg-success-soft p-4',
    todo: `${cardHighlightPrimary} flex items-center gap-3.5`,
    warn: `${cardHighlightWarning} flex items-center gap-3.5`,
    err: 'box-border flex items-center gap-3.5 rounded-box border-[0.5px] border-solid border-error-soft-border bg-error-soft p-4',
  } as const;
  const heroParts: { tone: keyof typeof heroBox; title: ReactNode; text: ReactNode } =
    setup.header === 'tools'
      ? {
          tone: 'ok',
          title: <Trans>Your agent is connected</Trans>,
          text: (
            <Trans>
              {clientSpec.label} used the MCP server {lastUseText}; its MCP tools were verified {checkedText}. To enrich
              new stargazers, run the prompt of step 5 again.
            </Trans>
          ),
        }
      : setup.header === 'waiting'
        ? {
            tone: 'ok',
            title: <Trans>Your agent is connected, waiting for its first stargazer</Trans>,
            text: (
              <Trans>
                {clientSpec.label} used the MCP server {lastUseText}. Start the enrichment (step 5): the two sub-agents
                are checked on the first stargazer.
              </Trans>
            ),
          }
        : setup.header === 'fallback'
          ? {
              tone: 'warn',
              title: <Trans>Your agent enriches in fallback mode</Trans>,
              text: (
                <Trans>
                  One agent reads the pages and scores. Install the two sub-agents (step 4) to keep these two jobs
                  apart.
                </Trans>
              ),
            }
          : setup.header === 'missing'
            ? {
                tone: 'err',
                title: <Trans>The sub-agents cannot reach their tools</Trans>,
                text: (
                  <Trans>
                    Check the sub-agent files (step 4) and the MCP server name in Advanced, then run the prompt of step
                    5 again.
                  </Trans>
                ),
              }
            : {
                tone: 'todo',
                title: <Trans>Not connected yet</Trans>,
                text: (
                  <Plural
                    value={stepsLeft}
                    one="# step left. Each step is ticked as soon as GitAudience sees your agent do it."
                    other="# steps left. Each step is ticked as soon as GitAudience sees your agent do it."
                  />
                ),
              };
  const hero = (
    <section className={heroBox[heroParts.tone]}>
      <StateDot tone={heroParts.tone} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-title font-semibold text-base-content">{heroParts.title}</span>
        <span className={`${small} text-base-content/80`}>{heroParts.text}</span>
      </div>
    </section>
  );

  return (
    <SettingsLayout active="mcp">
      <main className={settingsShell}>
        <SettingsPageHeader title={<Trans>MCP agent</Trans>} />

        {isDemo ? (
          <section className={settingsCard}>
            <span className={`${small} ${muted}`}>
              <Trans>MCP is disabled on this demonstration instance.</Trans>
            </span>
          </section>
        ) : (
          <>
            {hero}

            {reinstall.show ? (
              <SubagentsReinstallBanner
                version={reinstall.version}
                installCommand={reinstallCommand}
                onDone={reinstall.done}
              />
            ) : null}

            {draftSubagentsOutdated ? (
              <SubagentsDraftBanner
                version={nextVersion}
                action={
                  <Link
                    to="/p/$slug/settings/instructions"
                    params={{ slug }}
                    hash="subagents"
                    className={`${small} font-medium text-primary-text`}
                  >
                    <Trans>Publish in Agent instructions</Trans>
                  </Link>
                }
              />
            ) : null}

            <section className={`${settingsCard} flex flex-col gap-4`}>
              <SettingsBoxTitle
                title={
                  setup.header === 'not_connected' ? (
                    <Trans>Set up your agent</Trans>
                  ) : (
                    <Trans>How your agent is set up</Trans>
                  )
                }
              />
              <McpClientTabs
                layout="steps"
                progress={progress}
                agentClient={project.agentClient}
                mcpServerName={project.mcpServerName}
                projectSlug={slug}
                publicUrl={publicUrl}
                token={createdToken?.scope === 'agent' ? createdToken.secret : '<YOUR_TOKEN>'}
                scope="agent"
                subagentsConfig={published}
                serverNameValid={validMcpServerName(project.mcpServerName)}
                canSwitchClient={isOwner}
                onChangeAgentClient={handleChangeAgentClient}
                hasConfigToRecalibrate={published !== null || configRead.data?.draft !== null}
                tokenSection={tokenSection}
              />
            </section>

            <section className={`${settingsCard} flex flex-col gap-3`}>
              <SettingsBoxTitle
                title={<Trans>Tokens</Trans>}
                description={
                  <Trans>
                    A token lets one agent or tool use the MCP server of {project.repoFullName}, and this project only.
                    Agent tokens enrich; read-only tokens only read the reports. A token is shown once, when it is
                    created.
                  </Trans>
                }
                aside={
                  isOwner && !readFormOpen ? (
                    <Button
                      onClick={() => {
                        setReadFormOpen(true);
                        createToken.reset();
                      }}
                    >
                      <Trans>New read-only token</Trans>
                    </Button>
                  ) : undefined
                }
              />

              {readFormOpen ? (
                <form onSubmit={submitToken('read')} className="flex max-w-[600px] flex-wrap items-center gap-2">
                  <Input
                    className="min-w-[200px] flex-1"
                    maxLength={60}
                    autoFocus
                    placeholder={t`Token name (e.g. Weekly report)`}
                    aria-label={t`Read-only token name`}
                    value={readTokenName}
                    onChange={(event) => {
                      setReadTokenName(event.target.value);
                      createToken.reset();
                    }}
                  />
                  <Button
                    type="primary"
                    htmlType="submit"
                    disabled={readTokenName.trim() === '' || createToken.isPending}
                    loading={createToken.isPending && createToken.variables?.scope === 'read'}
                  >
                    <Trans>Create read-only token</Trans>
                  </Button>
                  <Button onClick={() => setReadFormOpen(false)}>
                    <Trans>Cancel</Trans>
                  </Button>
                </form>
              ) : null}
              {createToken.isError && createToken.variables?.scope === 'read' ? (
                <span role="alert" className={errorText}>
                  {refusal(createToken.error)}
                </span>
              ) : null}
              {createdToken?.scope === 'read' ? createdBanner(createdToken) : null}

              {tokens.length === 0 ? (
                <span className={`${small} ${muted}`}>
                  <Trans>No active token for this project.</Trans>
                </span>
              ) : (
                <div className="overflow-x-auto">
                  <table className={table}>
                    <tbody>
                      {tokens.map((tok) => (
                        <tr key={tok.id}>
                          <td className={td}>
                            <span className="font-medium">{tok.name}</span>{' '}
                            <code className={`ml-1 font-mono text-caption ${muted}`}>{tok.prefix}…</code>
                          </td>
                          <td className={td}>
                            <span className={tok.scope === 'agent' ? pillWarn : pillNeutral}>
                              {tok.scope === 'agent' ? <Trans>Agent</Trans> : <Trans>Read only</Trans>}
                            </span>
                          </td>
                          <td className={`${td} ${small} ${muted}`}>
                            {tok.lastUsedAt === null ? (
                              <Trans>Never used</Trans>
                            ) : (
                              <Trans>Used {relativeTime(tok.lastUsedAt, locale, now)}</Trans>
                            )}
                          </td>
                          <td className={`${td} text-right`}>
                            {isOwner ? (
                              <Button
                                size="small"
                                type="text"
                                danger
                                onClick={() => setRevokeTarget({ id: tok.id, name: tok.name })}
                              >
                                <Trans>Revoke</Trans>
                              </Button>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <details className={`${settingsCard} group`} open={setup.header === 'missing' ? true : undefined}>
              <summary className="cursor-pointer font-semibold text-base-content">
                <Trans>Advanced</Trans>
              </summary>
              <div className="flex flex-col gap-2 pt-3">
                <label htmlFor="settings-mcp-server-name" className="font-medium text-base-content">
                  <Trans>MCP server name</Trans>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    id="settings-mcp-server-name"
                    className="max-w-[320px] font-mono"
                    disabled={!isOwner}
                    maxLength={PROJECT_MCP_SERVER_NAME_MAX}
                    status={serverNameValid ? undefined : 'error'}
                    value={serverName}
                    onChange={(event) => {
                      setServerName(event.target.value);
                      renameServer.reset();
                    }}
                  />
                  {isOwner && serverNameDirty ? (
                    <Button
                      type="primary"
                      disabled={!serverNameValid || renameServer.isPending}
                      loading={renameServer.isPending}
                      onClick={() => renameServer.mutate(serverName.trim())}
                    >
                      <Trans>Save</Trans>
                    </Button>
                  ) : null}
                </div>
                <span className={`${small} ${muted}`}>
                  {fileNames.skill === null ? (
                    <Trans>
                      The name your agent knows the server by. If you rename it, redo steps 3 and 4: re-download{' '}
                      {fileNames.crawl} and {fileNames.decision} and update {clientSpec.label}.
                    </Trans>
                  ) : (
                    <Trans>
                      The name your agent knows the server by. If you rename it, redo steps 3 and 4: reinstall{' '}
                      {fileNames.crawl}, {fileNames.decision} and {fileNames.skill} and update {clientSpec.label}.
                    </Trans>
                  )}
                </span>
                {renameServer.isError ? (
                  <span role="alert" className={errorText}>
                    {refusal(renameServer.error)}
                  </span>
                ) : null}
              </div>
            </details>
          </>
        )}

        {revokeTarget === null ? null : (
          <ConfirmDialog
            title={t`Revoke token “${revokeTarget.name}”?`}
            lines={[t`Any agent using this token will lose access immediately.`]}
            action={t`Revoke`}
            onConfirm={() => revokeToken.mutateAsync(revokeTarget.id)}
            onClose={() => setRevokeTarget(null)}
          />
        )}
      </main>
    </SettingsLayout>
  );
}

const stateDot = {
  ok: ['bg-success-light', 'bg-success-content'],
  warn: ['bg-warning-light', 'bg-warning-content'],
  err: ['bg-error-light', 'bg-error-content'],
  todo: ['bg-primary-light', 'bg-primary'],
} as const;

function StateDot({ tone }: { tone: keyof typeof stateDot }) {
  const [outer, inner] = stateDot[tone];
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${outer}`}
    >
      <span className={`h-3 w-3 rounded-full ${inner}`} />
    </span>
  );
}
