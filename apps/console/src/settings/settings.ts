import type { ApiTokenView, ProjectLastRunView, ProjectView } from '@gitaudience/shared';

/**
 * Pure helpers for Project & Instance Settings (v17, fiche 22).
 */

export type ToolsState =
  | { kind: 'tools'; checkedAt: string }
  | { kind: 'fallback' }
  | { kind: 'missing' }
  | { kind: 'pending' };

export function toolsState(
  project: Pick<ProjectView, 'subagentMode' | 'subagentToolsCheckedAt' | 'subagentToolsMissingAt'>,
): ToolsState {
  if (project.subagentMode === 'tools' && project.subagentToolsCheckedAt !== null) {
    return { kind: 'tools', checkedAt: project.subagentToolsCheckedAt };
  }
  if (project.subagentMode === 'fallback') return { kind: 'fallback' };
  if (project.subagentMode === null && project.subagentToolsMissingAt !== null) return { kind: 'missing' };
  return { kind: 'pending' };
}

export function agentConnected(tokens: readonly Pick<ApiTokenView, 'scope' | 'lastUsedAt'>[]): boolean {
  return tokens.some((token) => token.scope === 'agent' && token.lastUsedAt !== null);
}

export function relativeTime(iso: string, locale: string, nowMs: number): string {
  const seconds = (Date.parse(iso) - nowMs) / 1000;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
  const minutes = seconds / 60;
  if (Math.abs(minutes) < 60) return format.format(Math.round(minutes), 'minute');
  const hours = minutes / 60;
  if (Math.abs(hours) < 24) return format.format(Math.round(hours), 'hour');
  return format.format(Math.round(hours / 24), 'day');
}

export function syncDate(iso: string, locale: string, nowMs: number, timeZone?: string): string {
  const zone = timeZone === undefined ? {} : { timeZone };
  const day = (ms: number) => new Intl.DateTimeFormat('en-CA', { ...zone, dateStyle: 'short' }).format(ms);
  const time = new Intl.DateTimeFormat(locale, {
    ...zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(Date.parse(iso));
  if (day(Date.parse(iso)) === day(nowMs)) {
    return `${new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(0, 'day')}, ${time}`;
  }
  const date = new Intl.DateTimeFormat(locale, { ...zone, day: 'numeric', month: 'short' }).format(Date.parse(iso));
  return `${date}, ${time}`;
}

export type ProjectLastSync =
  | { kind: 'not_yet' }
  | { kind: 'running'; read: number }
  | { kind: 'failed'; at: string }
  | { kind: 'incomplete'; at: string; read: number }
  | { kind: 'complete'; at: string };

export function projectLastSync(lastRun: ProjectLastRunView | null): ProjectLastSync {
  if (lastRun === null) return { kind: 'not_yet' };
  const at = lastRun.finishedAt ?? lastRun.startedAt;
  switch (lastRun.status) {
    case 'running':
      return { kind: 'running', read: lastRun.read ?? 0 };
    case 'failed':
      return { kind: 'failed', at };
    case 'incomplete':
      return { kind: 'incomplete', at, read: lastRun.read ?? 0 };
    default:
      return { kind: 'complete', at };
  }
}

export type SetupStepState = 'done' | 'current' | 'todo';
/** Header of Settings › MCP agent, by priority (Réglages v2, fiche 22). */
export type McpHeader = 'not_connected' | 'waiting' | 'tools' | 'fallback' | 'missing';

export interface McpSetup {
  header: McpHeader;
  token: SetupStepState;
  connect: SetupStepState;
  files: SetupStepState;
  /** Last use of an active agent token after the last rename of the MCP server, if any. */
  lastUse: string | null;
  /** Steps 2 to 4 not done, plus step 5 (start the enrichment, never ticked); step 1 always has a client. */
  stepsLeft: number;
}

/**
 * Steps and header of Settings › MCP agent. Step 3 is ticked only by an active agent token used after the last
 * rename of the server (the rename does not reset `last_used_at`), never by the tools proof alone; step 4 by the
 * tools proof once connected. Header: not connected, then the tools proof, the fallback mode, the missing tools,
 * else waiting for the first lot.
 */
export function mcpSetupState(
  project: Pick<
    ProjectView,
    'mcpServerNameChangedAt' | 'subagentMode' | 'subagentToolsCheckedAt' | 'subagentToolsMissingAt'
  >,
  tokens: readonly Pick<ApiTokenView, 'scope' | 'lastUsedAt'>[],
  agentTokenJustCreated = false,
): McpSetup {
  const agentTokens = tokens.filter((token) => token.scope === 'agent');
  const renamedAt = project.mcpServerNameChangedAt;
  const uses = agentTokens
    .map((token) => token.lastUsedAt)
    .filter((at): at is string => at !== null && (renamedAt === null || Date.parse(at) > Date.parse(renamedAt)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const lastUse = uses.at(-1) ?? null;
  const connected = lastUse !== null;
  const hasAgentToken = agentTokens.length > 0 || agentTokenJustCreated;
  const token: SetupStepState = hasAgentToken ? 'done' : 'current';
  const connect: SetupStepState = connected ? 'done' : hasAgentToken ? 'current' : 'todo';
  const files: SetupStepState = connected && project.subagentMode === 'tools' ? 'done' : connected ? 'current' : 'todo';
  const header: McpHeader = !connected
    ? 'not_connected'
    : project.subagentMode === 'tools'
      ? 'tools'
      : project.subagentMode === 'fallback'
        ? 'fallback'
        : project.subagentToolsMissingAt !== null
          ? 'missing'
          : 'waiting';
  const stepsLeft = [token, connect, files].filter((step) => step !== 'done').length + 1;
  return { header, token, connect, files, lastUse, stepsLeft };
}
