import { AGENT_CLIENT_CATALOG, type AgentClient, replaceRetiredModels } from './agent-clients.js';
import { type SubagentSettings, storedSubagentSettingsSchema } from './config.js';
import { projectMcpServerNameSchema, projectSlugSchema, readMcpServerName } from './projects.js';
import type { TokenScope } from './tokens.js';

/**
 * Project-scoped agent files and MCP client setup generators (model §4.7,
 * fiches 04, 14, 21, 22, #72, #108, #117, #125):
 * - Claude Code (`claude`): isolated `<mcp_server_name>-crawler.md` and
 *   `<mcp_server_name>-decider.md` for `~/.claude/agents/` with strict `tools:`
 *   (`WebFetch` and `WebSearch` for the crawler only, #142).
 * - Codex CLI (`codex`): `<mcp_server_name>-crawler.toml` and
 *   `<mcp_server_name>-decider.toml` for `~/.codex/agents/` (`name`,
 *   `description`, `model`, `model_reasoning_effort`, `developer_instructions`)
 *   plus orchestrator `SKILL.md` for `~/.agents/skills/<mcp_server_name>/`.
 * - Antigravity CLI (`agy`): `<mcp_server_name>-crawler.md` and
 *   `<mcp_server_name>-decider.md` for `~/.gemini/config/agents/` (YAML
 *   frontmatter without `tools:` and without `effort:`) plus orchestrator
 *   `SKILL.md` for `~/.gemini/config/skills/<mcp_server_name>/`.
 *
 * Security discipline (fiche 04, threats 1, 19 and 28): no secret (never a
 * Bearer token) and no free configuration text enters any generated file. Only
 * `{{model}}`, `{{effort}}`, `{{mcp_server_name}}` and `{{project_slug}}` are
 * replaced after strict schema validation.
 */

/** The two subagent templates for one client, read by the caller (the console bundles them). */
export interface AgentTemplates {
  crawl: string;
  decision: string;
}

/** All templates from `agent/`, bundled by the console or read from disk in tests. */
export interface ClientAgentTemplates {
  claude: AgentTemplates;
  codex: AgentTemplates;
  agy: AgentTemplates;
  skill: string;
}

export interface AgentFile {
  name: string;
  content: string;
}

export interface ClientAgentFile extends AgentFile {
  installPath: string;
  mimeType: string;
  role: 'crawler' | 'decider' | 'skill';
}

export const agentFileNames = {
  crawl: 'gitaudience-crawler.md',
  decision: 'gitaudience-decider.md',
} as const;

/** Project-scoped Claude Code filenames `<mcp_server_name>-crawler.md` and `<mcp_server_name>-decider.md`. */
export function agentFileNamesFor(mcpServerName: string): { crawl: string; decision: string } {
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  return {
    crawl: `${server}-crawler.md`,
    decision: `${server}-decider.md`,
  };
}

/** Project-scoped filenames for any supported MCP client (`claude`, `codex`, `agy`). */
export function agentFileNamesForClient(
  client: AgentClient,
  mcpServerName: string,
): { crawl: string; decision: string; skill: string | null } {
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  if (client === 'codex') {
    return {
      crawl: `${server}-crawler.toml`,
      decision: `${server}-decider.toml`,
      skill: 'SKILL.md',
    };
  }
  if (client === 'agy') {
    return {
      crawl: `${server}-crawler.md`,
      decision: `${server}-decider.md`,
      skill: 'SKILL.md',
    };
  }
  return {
    crawl: `${server}-crawler.md`,
    decision: `${server}-decider.md`,
    skill: null,
  };
}

/** Install path of the project's `SKILL.md` for Codex or Antigravity CLI. */
export function skillInstallPath(client: 'codex' | 'agy', mcpServerName: string): string {
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  const base = AGENT_CLIENT_CATALOG[client].skillsDir;
  return `${base}/${server}/SKILL.md`;
}

/**
 * A text of one line as a double-quoted YAML scalar: JSON escapes `\\`, `"`
 * and control characters with escapes YAML 1.2 reads the same way, so the
 * scalar reads back as the text given, whatever its content.
 */
export function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

/**
 * A text of one line as a double-quoted TOML 1.0 basic string. Once validated
 * by `storedSubagentSettingsSchema` (no control characters, no lone surrogate),
 * JSON string serialization produces valid TOML 1.0 escapes (`\\`, `\"`).
 */
export function tomlScalar(value: string): string {
  return JSON.stringify(value);
}

/**
 * Renders a Claude Code subagent template (`{{model}}`, `{{effort}}`,
 * `{{mcp_server_name}}`); omits the `effort:` line when undefined.
 */
export function renderAgentFile(template: string, settings: SubagentSettings, mcpServerName: string): string {
  const { model, effort } = storedSubagentSettingsSchema.parse(settings);
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  return template
    .split('\n')
    .flatMap((line) => {
      const named = line.replaceAll('{{mcp_server_name}}', () => server);
      if (!named.includes('{{effort}}')) return [named.replace('{{model}}', () => yamlScalar(model))];
      return effort === undefined ? [] : [named.replace('{{effort}}', () => yamlScalar(effort))];
    })
    .join('\n');
}

/**
 * Renders a Codex custom subagent TOML template (`name`, `description`,
 * `model`, `model_reasoning_effort`, `developer_instructions`); omits
 * `model_reasoning_effort` when `effort` is undefined.
 */
export function renderCodexAgentFile(template: string, settings: SubagentSettings, mcpServerName: string): string {
  const { model, effort } = storedSubagentSettingsSchema.parse(settings);
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  return template
    .split('\n')
    .flatMap((line) => {
      const named = line.replaceAll('{{mcp_server_name}}', () => server);
      if (!named.includes('{{effort}}')) return [named.replace('{{model}}', () => tomlScalar(model))];
      return effort === undefined ? [] : [named.replace('{{effort}}', () => tomlScalar(effort))];
    })
    .join('\n');
}

/**
 * Renders an Antigravity custom subagent Markdown template (`name`,
 * `description`, `mainAgent`, `subagent`, `model`); never writes `tools:` or
 * `effort:` (omitted intentionally due to documented CLI behavior, #125).
 */
export function renderAgyAgentFile(template: string, settings: SubagentSettings, mcpServerName: string): string {
  const { model } = storedSubagentSettingsSchema.parse(settings);
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  return template
    .split('\n')
    .flatMap((line) => {
      const named = line.replaceAll('{{mcp_server_name}}', () => server);
      if (named.includes('{{effort}}')) return [];
      return [named.replace('{{model}}', () => yamlScalar(model))];
    })
    .join('\n');
}

/**
 * Renders an Agent Skills `SKILL.md` file from `agent/gitaudience-skill.md`
 * with strictly validated `mcpServerName` and `projectSlug` (no secret, no
 * project configuration text).
 */
export function renderSkillFile(template: string, params: { mcpServerName: string; projectSlug: string }): string {
  const server = projectMcpServerNameSchema.parse(params.mcpServerName);
  const slug = projectSlugSchema.parse(params.projectSlug);
  return template.replaceAll('{{mcp_server_name}}', () => server).replaceAll('{{project_slug}}', () => slug);
}

/**
 * The settings of both sub-agents checked by `storedSubagentSettingsSchema`
 * (one line, no control character), THEN each retired light model replaced
 * by the default of its role for `client` (#142, R5): a hostile value on
 * several lines is refused even when it names a retired model. The `render*`
 * functions take settings already checked and replaced.
 */
function checkedSubagents(
  subagents: { crawl: SubagentSettings; decision: SubagentSettings },
  client: AgentClient,
): { crawl: SubagentSettings; decision: SubagentSettings } {
  const checked = {
    crawl: storedSubagentSettingsSchema.parse(subagents.crawl),
    decision: storedSubagentSettingsSchema.parse(subagents.decision),
  };
  return replaceRetiredModels(checked, client);
}

/**
 * The two Claude Code agent files for a project configuration and its MCP
 * server name; a retired light model gets the default of its role (#142).
 */
export function agentFiles(
  config: { subagents: { crawl: SubagentSettings; decision: SubagentSettings } },
  templates: AgentTemplates,
  mcpServerName: string,
): AgentFile[] {
  const names = agentFileNamesFor(mcpServerName);
  const subagents = checkedSubagents(config.subagents, 'claude');
  return [
    { name: names.crawl, content: renderAgentFile(templates.crawl, subagents.crawl, mcpServerName) },
    {
      name: names.decision,
      content: renderAgentFile(templates.decision, subagents.decision, mcpServerName),
    },
  ];
}

/**
 * All generated agent and skill files for a given MCP client (`claude`,
 * `codex`, `agy`), with their target install paths and MIME types.
 */
export function agentFilesForClient(
  client: AgentClient,
  config: { subagents: { crawl: SubagentSettings; decision: SubagentSettings } },
  templates: ClientAgentTemplates,
  params: { mcpServerName: string; projectSlug: string },
): ClientAgentFile[] {
  const server = projectMcpServerNameSchema.parse(params.mcpServerName);
  const slug = projectSlugSchema.parse(params.projectSlug);
  const names = agentFileNamesForClient(client, server);
  const agentsDir = AGENT_CLIENT_CATALOG[client].agentsDir;
  // A retired light model never reaches a generated file: the default of its role for `client` does (#142).
  const subagents = checkedSubagents(config.subagents, client);

  if (client === 'claude') {
    return [
      {
        role: 'crawler',
        name: names.crawl,
        installPath: `${agentsDir}/${names.crawl}`,
        mimeType: 'text/markdown;charset=utf-8',
        content: renderAgentFile(templates.claude.crawl, subagents.crawl, server),
      },
      {
        role: 'decider',
        name: names.decision,
        installPath: `${agentsDir}/${names.decision}`,
        mimeType: 'text/markdown;charset=utf-8',
        content: renderAgentFile(templates.claude.decision, subagents.decision, server),
      },
    ];
  }

  if (client === 'codex') {
    return [
      {
        role: 'crawler',
        name: names.crawl,
        installPath: `${agentsDir}/${names.crawl}`,
        mimeType: 'application/toml;charset=utf-8',
        content: renderCodexAgentFile(templates.codex.crawl, subagents.crawl, server),
      },
      {
        role: 'decider',
        name: names.decision,
        installPath: `${agentsDir}/${names.decision}`,
        mimeType: 'application/toml;charset=utf-8',
        content: renderCodexAgentFile(templates.codex.decision, subagents.decision, server),
      },
      {
        role: 'skill',
        name: 'SKILL.md',
        installPath: skillInstallPath('codex', server),
        mimeType: 'text/markdown;charset=utf-8',
        content: renderSkillFile(templates.skill, { mcpServerName: server, projectSlug: slug }),
      },
    ];
  }

  return [
    {
      role: 'crawler',
      name: names.crawl,
      installPath: `${agentsDir}/${names.crawl}`,
      mimeType: 'text/markdown;charset=utf-8',
      content: renderAgyAgentFile(templates.agy.crawl, subagents.crawl, server),
    },
    {
      role: 'decider',
      name: names.decision,
      installPath: `${agentsDir}/${names.decision}`,
      mimeType: 'text/markdown;charset=utf-8',
      content: renderAgyAgentFile(templates.agy.decision, subagents.decision, server),
    },
    {
      role: 'skill',
      name: 'SKILL.md',
      installPath: skillInstallPath('agy', server),
      mimeType: 'text/markdown;charset=utf-8',
      content: renderSkillFile(templates.skill, { mcpServerName: server, projectSlug: slug }),
    },
  ];
}

/** Environment variable name suggested for Codex `--bearer-token-env-var` (`_READ_TOKEN` for a `read` token). */
export function codexTokenEnvVar(projectSlug: string, scope: TokenScope = 'agent'): string {
  const slug = projectSlugSchema.parse(projectSlug);
  return `GITAUDIENCE_${slug.toUpperCase().replace(/-/g, '_')}${scope === 'read' ? '_READ' : ''}_TOKEN`;
}

/**
 * Commands to run before `claude mcp add -s user` when the server name already exists
 * (token rotation, or an older setup), model §4.7, #139: `user` removes the user-scope entry,
 * `local` an older local entry of the same name, which would hide the user one in its folder.
 */
export function claudeMcpRemoveCommands(mcpServerName: string): { user: string; local: string } {
  const server = projectMcpServerNameSchema.parse(mcpServerName);
  return {
    user: `claude mcp remove -s user ${server}`,
    local: `claude mcp remove -s local ${server}`,
  };
}

export interface McpClientSetup {
  readonly client: AgentClient;
  /** Server name registered in the client: `<mcp_server_name>`, or `<mcp_server_name>-read` for a `read` token. */
  readonly serverName: string;
  readonly primary: string;
  readonly primaryFormat: 'shell' | 'toml';
  readonly alternative: string | null;
  readonly alternativeFormat: 'shell' | 'json' | null;
  readonly envVar: string | null;
}

/**
 * Exact MCP Streamable HTTP connection configuration for each supported client
 * (model §4.7, fiches 21 & 22, #125):
 * - `claude`: `claude mcp add -s user --transport http <name> <url>/mcp --header ...`
 * - `codex`: `[mcp_servers.<name>]` TOML block for `~/.codex/config.toml` by
 *   default, plus `codex mcp add ... --bearer-token-env-var <VAR>` alternative
 * - `agy`: `agy mcp add --type http --header ... <name> <url>/mcp` (flags
 *   strictly before `<name>`), plus `~/.gemini/config/mcp_config.json` block
 * The three configurations are per user: a `read` token registers `<name>-read`
 * (`readMcpServerName`, #139) so it can live next to the agent token.
 */
export function mcpClientSetup(
  client: AgentClient,
  params: { mcpServerName: string; publicUrl: string; token: string; projectSlug: string; scope?: TokenScope },
): McpClientSetup {
  const scope = params.scope ?? 'agent';
  const projectServer = projectMcpServerNameSchema.parse(params.mcpServerName);
  const server = scope === 'read' ? readMcpServerName(projectServer) : projectServer;
  const slug = projectSlugSchema.parse(params.projectSlug);
  const endpoint = `${params.publicUrl.replace(/\/+$/, '')}/mcp`;
  const token = params.token;

  if (client === 'codex') {
    const envVar = codexTokenEnvVar(slug, scope);
    const tomlUrl = JSON.stringify(endpoint);
    const tomlHeader = JSON.stringify(`Bearer ${token}`);
    const primary = [
      `[mcp_servers.${server}]`,
      `url = ${tomlUrl}`,
      `http_headers = { "Authorization" = ${tomlHeader} }`,
    ].join('\n');
    const alternative = [
      `export ${envVar}=${JSON.stringify(token)}`,
      `codex mcp add ${server} --url ${endpoint} --bearer-token-env-var ${envVar}`,
    ].join('\n');
    return {
      client,
      serverName: server,
      primary,
      primaryFormat: 'toml',
      alternative,
      alternativeFormat: 'shell',
      envVar,
    };
  }

  if (client === 'agy') {
    const primary = `agy mcp add --type http --header "Authorization: Bearer ${token}" \\\n  ${server} ${endpoint}`;
    const alternative = JSON.stringify(
      {
        mcpServers: {
          [server]: {
            serverUrl: endpoint,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      null,
      2,
    );
    return {
      client,
      serverName: server,
      primary,
      primaryFormat: 'shell',
      alternative,
      alternativeFormat: 'json',
      envVar: null,
    };
  }

  const primary = `claude mcp add -s user --transport http ${server} ${endpoint} \\\n  --header "Authorization: Bearer ${token}"`;
  return {
    client,
    serverName: server,
    primary,
    primaryFormat: 'shell',
    alternative: null,
    alternativeFormat: null,
    envVar: null,
  };
}

function parentDirOf(installPath: string): string {
  const slash = installPath.lastIndexOf('/');
  return slash <= 0 ? '.' : installPath.slice(0, slash);
}

function safeHeredocDelimiter(content: string): string {
  let delimiter = 'GITAUDIENCE_EOF';
  while (content.includes(delimiter)) delimiter = `${delimiter}_X`;
  return delimiter;
}

/**
 * One-click POSIX shell command that creates target directories and writes the
 * generated agent/skill files with quoted heredocs (no variable expansion).
 */
export function buildShellInstallCommand(files: readonly { installPath: string; content: string }[]): string {
  if (files.length === 0) return '';
  const dirs = [...new Set(files.map((file) => parentDirOf(file.installPath)))];
  const parts: string[] = [`mkdir -p ${dirs.join(' ')}`];
  for (const file of files) {
    const eof = safeHeredocDelimiter(file.content);
    const body = file.content.endsWith('\n') ? file.content : `${file.content}\n`;
    parts.push(`cat <<'${eof}' > ${file.installPath}\n${body}${eof}`);
  }
  return parts.join('\n\n');
}
