import { z } from 'zod';

/**
 * Supported MCP clients and their verified model / reasoning-effort catalog
 * (model §2.1, §4.7, §4.8, #125).
 *
 * Verified on 2026-11-28 against the installed CLIs and official docs, and
 * again on 2026-12-01 (`codex-cli 0.172.0`, `agy 1.5.21`):
 * - Claude Code (`claude 2.1.332`, `code.claude.com/docs/en/sub-agents.md`,
 *   `code.claude.com/docs/en/model-config.md`): aliases `sonnet`, `opus`,
 *   `fable`, `inherit`; efforts `low`, `medium`, `high`, `xhigh`, `max`.
 * - Codex CLI (`codex-cli 0.172.0`, `~/.codex/models_cache.json`,
 *   `developers.openai.com/codex/models.md`, `subagents.md`,
 *   `config-reference.md`): `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`,
 *   `gpt-6.1-sol`, `gpt-6-sol`, `gpt-6-astra`; `model_reasoning_effort`
 *   levels common to all models: `low`, `medium`, `high`, `xhigh`, `max`.
 * - Antigravity CLI (`agy 1.5.21`, `antigravity.google/docs/subagents.md`,
 *   `antigravity.google/docs/cli/commands/effort.md`): custom subagent `.md`
 *   frontmatter `model` accepts tier names (`flash`, `pro`, `inherit`) and has
 *   no `effort` key (session effort is passed via `agy --effort`).
 *
 * The light models of each client (the fast and cheap tier: `gpt-6-luna` for
 * Codex, `flash` for Antigravity, and the light tier of Claude Code) are not
 * offered (#142): an audit of 25 records of a real project showed that the
 * research agent on the light tier missed an important page in about 16 of
 * them. A stored setting that still names one is read back as the default of
 * its role (`replaceRetiredModels`).
 */

export const agentClients = ['claude', 'codex', 'agy'] as const;
export type AgentClient = (typeof agentClients)[number];

export const DEFAULT_AGENT_CLIENT: AgentClient = 'claude';

export const agentClientSchema = z.enum(agentClients);

export interface AgentModelOption {
  readonly id: string;
  readonly label: string;
}

export interface AgentSubagentDefault {
  readonly model: string;
  readonly effort?: string;
}

export interface AgentClientSpec {
  readonly id: AgentClient;
  readonly label: string;
  readonly cliCommand: string;
  readonly isolated: boolean;
  readonly mode: 'subagents';
  readonly supportsSubagentEffort: boolean;
  readonly agentsDir: string;
  readonly skillsDir: string | null;
  readonly models: readonly AgentModelOption[];
  readonly efforts: readonly string[];
  readonly defaults: {
    readonly crawl: AgentSubagentDefault;
    readonly decision: AgentSubagentDefault;
  };
}

export const AGENT_CLIENT_CATALOG: Readonly<Record<AgentClient, AgentClientSpec>> = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    cliCommand: 'claude',
    isolated: true,
    mode: 'subagents',
    supportsSubagentEffort: true,
    agentsDir: '~/.claude/agents',
    skillsDir: null,
    models: [
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'opus', label: 'Opus' },
      { id: 'fable', label: 'Fable' },
      { id: 'inherit', label: 'Inherit' },
    ],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaults: {
      crawl: { model: 'sonnet', effort: 'medium' },
      decision: { model: 'opus', effort: 'medium' },
    },
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    cliCommand: 'codex',
    isolated: false,
    mode: 'subagents',
    supportsSubagentEffort: true,
    agentsDir: '~/.codex/agents',
    skillsDir: '~/.agents/skills',
    models: [
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
      { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
    ],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaults: {
      crawl: { model: 'gpt-6.2-sol', effort: 'medium' },
      decision: { model: 'gpt-6.2-astra', effort: 'medium' },
    },
  },
  agy: {
    id: 'agy',
    label: 'Antigravity',
    cliCommand: 'agy',
    isolated: false,
    mode: 'subagents',
    supportsSubagentEffort: false,
    agentsDir: '~/.gemini/config/agents',
    skillsDir: '~/.gemini/config/skills',
    models: [
      { id: 'pro', label: 'Pro' },
      { id: 'inherit', label: 'Inherit' },
    ],
    efforts: [],
    defaults: {
      crawl: { model: 'pro' },
      decision: { model: 'pro' },
    },
  },
} as const;

export interface DefaultSubagentsShape {
  crawl: { model: string; effort?: string };
  decision: { model: string; effort?: string };
  parallel: number;
  web_search: false;
}

function cloneDefault(entry: AgentSubagentDefault): { model: string; effort?: string } {
  return entry.effort === undefined ? { model: entry.model } : { model: entry.model, effort: entry.effort };
}

/**
 * Default `subagents` settings for a given MCP client (model §4.8, #125).
 * For `claude`, matches `DEFAULT_SUBAGENTS` exactly.
 */
export function defaultSubagentsFor(client: AgentClient, parallel = 5): DefaultSubagentsShape {
  const spec = AGENT_CLIENT_CATALOG[client];
  return {
    crawl: cloneDefault(spec.defaults.crawl),
    decision: cloneDefault(spec.defaults.decision),
    parallel,
    web_search: false,
  };
}

/**
 * The light models no longer offered (#142), each with the client it belongs
 * to, matched on the model once trimmed and lowercased: any name of the light
 * tier of Claude Code (alias or full name), and the word `luna` (Codex) or
 * `flash` (Antigravity) in a name.
 */
const RETIRED_MODELS: readonly { readonly client: AgentClient; readonly pattern: RegExp }[] = [
  { client: 'claude', pattern: /haiku/ },
  { client: 'codex', pattern: /(^|[^a-z0-9])luna([^a-z0-9]|$)/ },
  { client: 'agy', pattern: /(^|[^a-z0-9])flash([^a-z0-9]|$)/ },
];

/** The client whose retired light model `model` names, or null when the model is kept (#142). */
export function retiredModelClient(model: string): AgentClient | null {
  const name = model.trim().toLowerCase();
  return RETIRED_MODELS.find((retired) => retired.pattern.test(name))?.client ?? null;
}

export type SubagentRole = 'crawl' | 'decision';

/**
 * The settings of one sub-agent, or the default of its role when they name a
 * retired light model (#142): for `client` (the client of the project) when it
 * is known, else for the client of the retired model; model and effort both
 * replaced. It checks nothing else: a caller that writes a file validates the
 * settings first (`agentFiles`, `agentFilesForClient`, the schemas).
 */
export function replaceRetiredModel<S extends { model: string; effort?: string | undefined }>(
  role: SubagentRole,
  settings: S,
  client?: AgentClient,
): S | { model: string; effort?: string } {
  const retired = retiredModelClient(settings.model);
  return retired === null ? settings : cloneDefault(AGENT_CLIENT_CATALOG[client ?? retired].defaults[role]);
}

/**
 * The `subagents` of a configuration with each retired light model replaced
 * by the default of its role (#142), for `client` when it is known (the client
 * of the project), else for the client of the model; the other fields are
 * kept. Applied when a stored version or draft is read, when a setting is
 * entered and when the agent files are generated, so that a project set
 * before #142 is never blocked by a validation error.
 */
export function replaceRetiredModels<
  T extends {
    crawl: { model: string; effort?: string | undefined };
    decision: { model: string; effort?: string | undefined };
  },
>(subagents: T, client?: AgentClient): T {
  const crawl = replaceRetiredModel('crawl', subagents.crawl, client);
  const decision = replaceRetiredModel('decision', subagents.decision, client);
  if (crawl === subagents.crawl && decision === subagents.decision) return subagents;
  // `as T`: only `crawl` and `decision` change, each to a `{ model, effort? }` of the shape T requires.
  return { ...subagents, crawl, decision } as T;
}
