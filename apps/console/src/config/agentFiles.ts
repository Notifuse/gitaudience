import {
  type AgentClient,
  type AgentTemplates,
  agentFiles,
  agentFilesForClient,
  type ClientAgentFile,
  type ClientAgentTemplates,
} from '@gitaudience/shared';
import agyCrawl from '../../../../agent/gitaudience-agy-crawler.md?raw';
import agyDecision from '../../../../agent/gitaudience-agy-decider.md?raw';
import codexCrawl from '../../../../agent/gitaudience-codex-crawler.toml?raw';
import codexDecision from '../../../../agent/gitaudience-codex-decider.toml?raw';
import crawl from '../../../../agent/gitaudience-crawler.md?raw';
import decision from '../../../../agent/gitaudience-decider.md?raw';
import skill from '../../../../agent/gitaudience-skill.md?raw';

/** The Claude Code templates of `agent/`, bundled with the console. */
export const agentTemplates: AgentTemplates = { crawl, decision };

/** All client templates of `agent/` (Claude Code, Codex, Antigravity + `SKILL.md`), bundled with the console. */
export const clientAgentTemplates: ClientAgentTemplates = {
  claude: { crawl, decision },
  codex: { crawl: codexCrawl, decision: codexDecision },
  agy: { crawl: agyCrawl, decision: agyDecision },
  skill,
};

export interface ClientAgentFileLink {
  role: ClientAgentFile['role'];
  name: string;
  installPath: string;
  url: string;
  content: string;
}

/**
 * Generates every agent/skill file for the selected MCP client (`claude`,
 * `codex`, `agy`), with its content, install path and MIME type (#125).
 */
export function clientAgentFiles(
  client: AgentClient,
  config: Parameters<typeof agentFiles>[0],
  params: { mcpServerName: string; projectSlug: string },
): ClientAgentFile[] {
  return agentFilesForClient(client, config, clientAgentTemplates, params);
}

/**
 * One link per Claude Code agent file (fiche 16, #72, #108, #117): kept for
 * callers that only need the two Claude Code `.md` files.
 */
export function agentFileLinks(
  config: Parameters<typeof agentFiles>[0],
  mcpServerName: string,
): { name: string; url: string }[] {
  return agentFiles(config, agentTemplates, mcpServerName).map((file) => ({
    name: file.name,
    url: URL.createObjectURL(new Blob([file.content], { type: 'text/markdown;charset=utf-8' })),
  }));
}

/**
 * One download link per generated file of the selected MCP client (2 files for
 * Claude Code; 2 subagent files + `SKILL.md` for Codex and Antigravity).
 */
export function clientAgentFileLinks(
  client: AgentClient,
  config: Parameters<typeof agentFiles>[0],
  params: { mcpServerName: string; projectSlug: string },
): ClientAgentFileLink[] {
  return clientAgentFiles(client, config, params).map((file) => ({
    role: file.role,
    name: file.name,
    installPath: file.installPath,
    content: file.content,
    url: URL.createObjectURL(new Blob([file.content], { type: file.mimeType })),
  }));
}

export function revokeAgentFileLinks(links: readonly { url: string }[]): void {
  for (const link of links) URL.revokeObjectURL(link.url);
}

/**
 * The links of an effect: created, handed to the screen, and revoked by the
 * cleanup of the same effect. StrictMode, which replays an effect, never
 * leaves the screen with revoked URLs.
 */
export function ownAgentFileLinks(
  config: Parameters<typeof agentFiles>[0],
  mcpServerName: string,
  show: (links: { name: string; url: string }[]) => void,
): () => void {
  const links = agentFileLinks(config, mcpServerName);
  show(links);
  return () => revokeAgentFileLinks(links);
}

/** StrictMode-safe effect helper for client-specific agent and skill download links. */
export function ownClientAgentFileLinks(
  client: AgentClient,
  config: Parameters<typeof agentFiles>[0],
  params: { mcpServerName: string; projectSlug: string },
  show: (links: ClientAgentFileLink[]) => void,
): () => void {
  const links = clientAgentFileLinks(client, config, params);
  show(links);
  return () => revokeAgentFileLinks(links);
}
