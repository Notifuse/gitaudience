import {
  AGENT_CLIENT_CATALOG,
  type AgentClient,
  PROJECT_MCP_SERVER_NAME_MAX,
  type ProjectView,
  type StoredConfig,
  type Subagents,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input } from 'antd';
import { useEffect, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { McpClientTabs } from '../../components/McpClientTabs.js';
import { publishRefusalOf } from '../../config/instructions.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import type { Draft } from '../../onboarding/draft.js';
import { agentTokenFollowed, tokenToReplace, validMcpServerName } from '../../onboarding/mcp.js';
import { refreshProject, tokensQuery } from '../../projects/queries.js';
import { InfoTip } from '../reports/ui.js';
import { SubagentsDrawer } from './SubagentsDrawer.js';
import {
  Banner,
  box,
  errorText,
  h1,
  h2,
  link,
  muted,
  mutedSoft,
  OutdatedBanner,
  quoted,
  ReloadButton,
  small,
  tagGreen,
} from './ui.js';

/**
 * Step 6 of project onboarding (fiche 21, #108, #117, #125):
 * - Configure project `mcp_server_name` (<= 56 chars, no `__`),
 * - Choose project MCP client (`claude`, `codex`, `agy`) persisted via `PUT /api/projects/:slug/agent-client`,
 * - Create or regenerate project MCP agent token,
 * - Copy client-specific MCP connection config and install sub-agent (+ skill) files,
 * - Adjust sub-agent models/effort/parallel via `SubagentsDrawer`,
 * - Publish configuration v1 and advance to step 7 (`POST /api/projects/:slug/onboarding/publish`).
 */
export function McpStep({
  project,
  draft,
  subagentsConfig,
  published,
  outdated,
  onSaveSubagents,
  onChangeAgentClient,
  onPrevious,
  onBackToSummary,
  onPublish,
  onContinue,
  publishing,
  publishError,
}: {
  project: ProjectView;
  draft: Draft | null;
  subagentsConfig: Pick<StoredConfig, 'subagents'> | null;
  published: boolean;
  outdated: boolean;
  onSaveSubagents: (subagents: Subagents) => Promise<void>;
  onChangeAgentClient: (client: AgentClient) => Promise<void>;
  onPrevious?: () => void;
  onBackToSummary: () => void;
  onPublish: () => void;
  onContinue: () => void;
  publishing: boolean;
  publishError: unknown;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const queryClient = useQueryClient();
  const tokens = useQuery({
    ...tokensQuery(project.slug),
    refetchInterval: (query) => {
      const list = query.state.data?.tokens ?? [];
      const agent = agentTokenFollowed(list);
      return agent !== null && agent.lastUsedAt === null ? 2_000 : false;
    },
  });

  const [serverName, setServerName] = useState(project.mcpServerName);
  const [createdToken, setCreatedToken] = useState<{ id: number; secret: string } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [summaryEmptyRefusal, setSummaryEmptyRefusal] = useState(false);

  useEffect(() => {
    setServerName(project.mcpServerName);
  }, [project.mcpServerName]);

  useEffect(() => {
    if (draft !== null && draft.project.summary.trim() !== '') setSummaryEmptyRefusal(false);
  }, [draft]);

  const effectiveServerName = validMcpServerName(project.mcpServerName)
    ? project.mcpServerName
    : `gitaudience-${project.slug}`;

  const renameServer = useMutation({
    mutationFn: (nextName: string) => api.changeMcpServerName(project.slug, nextName),
    onSuccess: () => refreshProject(queryClient, project.slug),
  });

  const createToken = useMutation({
    mutationFn: async (replaceId: number | null) => {
      if (replaceId !== null) await api.revokeToken(project.slug, replaceId);
      return api.createToken(project.slug, t`Enrichment agent`, 'agent');
    },
    onSuccess: (created) => {
      setCreatedToken({ id: created.id, secret: created.token });
      void queryClient.invalidateQueries({ queryKey: tokensQuery(project.slug).queryKey });
    },
  });

  const serverNameValid = validMcpServerName(serverName.trim());
  const serverNameDirty = serverName.trim() !== project.mcpServerName;
  const activeTokens = tokens.data?.tokens ?? [];
  const followed = agentTokenFollowed(activeTokens);
  const agentConnected = followed !== null && followed.lastUsedAt !== null;
  const publicUrl = typeof window === 'undefined' ? 'https://audience.example.com' : window.location.origin;
  const clientSpec = AGENT_CLIENT_CATALOG[project.agentClient];
  const publishRefusal = publishError !== null && publishError !== undefined ? publishRefusalOf(publishError) : null;

  const handlePublish = () => {
    if (published) {
      onContinue();
      return;
    }
    if (draft !== null && draft.project.summary.trim() === '') {
      setSummaryEmptyRefusal(true);
      return;
    }
    setSummaryEmptyRefusal(false);
    onPublish();
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Connect your MCP agent</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            Your MCP agent (Claude Code, Codex or Antigravity) connects to this project to enrich stargazers locally.
            The launch prompt comes at step 7, once the configuration is published.
          </Trans>
        </span>
      </div>

      {outdated && publishRefusal === null ? <OutdatedBanner /> : null}

      {/* 1. MCP server name */}
      <section className={`${box} gap-4`}>
        <span className="flex items-center gap-1.5">
          <label htmlFor="onb-mcp-server-name" className={h2}>
            <Trans>1. MCP server name for this project</Trans>
          </label>
          <InfoTip>
            <Trans>
              Letters, digits, _ or - (up to {PROJECT_MCP_SERVER_NAME_MAX} characters, never __). Each project has its
              own MCP server name so several projects can coexist in your MCP client.
            </Trans>
          </InfoTip>
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            id="onb-mcp-server-name"
            className="max-w-[320px] font-mono"
            aria-invalid={!serverNameValid}
            status={serverNameValid ? undefined : 'error'}
            value={serverName}
            onChange={(event) => {
              setServerName(event.target.value);
              renameServer.reset();
            }}
          />
          {serverNameDirty ? (
            <Button
              size="small"
              disabled={!serverNameValid || renameServer.isPending}
              loading={renameServer.isPending}
              onClick={() => renameServer.mutate(serverName.trim())}
            >
              <Trans>Save name</Trans>
            </Button>
          ) : null}
        </div>
        {!serverNameValid ? (
          <span role="alert" className={errorText}>
            <Trans>Must start with a letter or digit, contain only letters, digits, _ or -, and never “__”.</Trans>
          </span>
        ) : null}
        {renameServer.isError ? (
          <span role="alert" className={errorText}>
            {errorMessage(renameServer.error, locale) ?? t`Could not save the MCP server name.`}
          </span>
        ) : null}
      </section>

      {/* 2 & 3. Client tabs, token creation, connection config, sub-agent/skill files */}
      <McpClientTabs
        agentClient={project.agentClient}
        mcpServerName={effectiveServerName}
        projectSlug={project.slug}
        publicUrl={publicUrl}
        token={createdToken?.secret ?? '<YOUR_TOKEN>'}
        scope="agent"
        showSetup={createdToken !== null || followed !== null}
        subagentsConfig={subagentsConfig}
        serverNameValid={serverNameValid && !serverNameDirty}
        canSwitchClient={!outdated}
        onChangeAgentClient={onChangeAgentClient}
        hasConfigToRecalibrate={subagentsConfig !== null}
        numbered
        subagentsAction={
          published || draft === null ? undefined : (
            <button type="button" className={`${link} ${small}`} onClick={() => setDrawerOpen(true)}>
              <Trans>Sub-agent settings</Trans>
            </button>
          )
        }
        tokenSection={
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <h2 className={h2}>
                  <Trans>2. Add this project to {clientSpec.label}</Trans>
                </h2>
                <span className={`${small} ${muted}`}>
                  <Trans>
                    Create an agent token scoped to {project.repoFullName}, then configure {clientSpec.label}.
                  </Trans>
                </span>
              </div>
              {followed === null && createdToken === null ? (
                <Button
                  type="primary"
                  size="small"
                  loading={createToken.isPending}
                  onClick={() => createToken.mutate(null)}
                >
                  <Trans>Create an agent token</Trans>
                </Button>
              ) : (
                <Button
                  size="small"
                  loading={createToken.isPending}
                  onClick={() => createToken.mutate(tokenToReplace(createdToken?.id ?? null, activeTokens))}
                >
                  <Trans>Regenerate token</Trans>
                </Button>
              )}
            </div>

            {agentConnected ? (
              <Banner kind="ok">
                <span className={`${small} font-medium`}>
                  <span className={tagGreen}>
                    <Trans>✓ Connected</Trans>
                  </span>{' '}
                  <Trans>Agent connected: your agent reached GitAudience.</Trans>
                </span>
              </Banner>
            ) : createdToken !== null ? (
              <Banner kind="ok">
                <span className={`${small} font-medium`}>
                  <Trans>Token created — copy the configuration now; the full secret is only shown once.</Trans>
                </span>
                <span className={`${small} ${mutedSoft}`}>
                  <Trans>Waiting for the agent</Trans>
                </span>
              </Banner>
            ) : followed !== null ? (
              <span className={`${small} ${muted}`}>
                <span className={tagGreen}>
                  <Trans>Waiting for the agent</Trans>
                </span>{' '}
                <code className="font-mono">{followed.prefix}…</code>
              </span>
            ) : null}

            {createToken.isError ? (
              <span role="alert" className={errorText}>
                {errorMessage(createToken.error, locale) ?? t`Could not create token.`}
              </span>
            ) : null}
          </>
        }
      />

      {!published && summaryEmptyRefusal ? (
        <Banner kind="warn">
          <span className={small}>
            <Trans>The product description is empty: complete it at step 5.</Trans>
          </span>
          <Button size="small" className="self-start" onClick={onBackToSummary}>
            <Trans>Go back to step 5</Trans>
          </Button>
        </Banner>
      ) : !published && publishRefusal?.kind === 'profiles' ? (
        <Banner kind="warn">
          {publishRefusal.names.map((profileName) => (
            <span key={profileName} className={small}>
              <Trans>
                The target profile {quoted(locale, profileName)} would have no fact left. Edit or remove it first.
              </Trans>
            </span>
          ))}
          {onPrevious === undefined ? null : (
            <Button size="small" className="self-start" onClick={onPrevious}>
              <Trans>Go back to step 5</Trans>
            </Button>
          )}
        </Banner>
      ) : !published && publishRefusal !== null ? (
        <Banner kind="warn">
          <span className="font-medium">
            <Trans>The configuration was not published.</Trans>
          </span>
          <span className={small}>
            {errorMessage(publishError, locale) ?? t`Could not publish the configuration. Try again.`}
          </span>
          <ReloadButton />
        </Banner>
      ) : null}

      <div className="flex items-center justify-between gap-2 pt-1">
        {onPrevious === undefined ? (
          <span />
        ) : (
          <Button onClick={onPrevious}>
            <Trans>Previous</Trans>
          </Button>
        )}
        {published ? (
          <Button type="primary" onClick={onContinue}>
            <Trans>Continue</Trans>
          </Button>
        ) : (
          <Button type="primary" disabled={outdated || publishing} loading={publishing} onClick={handlePublish}>
            <Trans>Publish configuration and start sync</Trans>
          </Button>
        )}
      </div>

      <SubagentsDrawer
        open={drawerOpen && !published}
        agentClient={project.agentClient}
        draft={draft}
        outdated={outdated}
        onClose={() => setDrawerOpen(false)}
        onSave={async (subagents) => {
          await onSaveSubagents(subagents);
          setDrawerOpen(false);
        }}
      />
    </div>
  );
}
