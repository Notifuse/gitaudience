import type { ApiTokenView, ProjectView } from '@gitaudience/shared';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { agentConnected, toolsState } from './settings.js';

export const SYNC_START_WAIT_MS = 2 * 60_000;

export interface SyncRequest {
  before: string | null;
  at: number;
}

export function syncRequestPending(
  request: SyncRequest,
  project: Pick<ProjectView, 'lastRun'>,
  nowMs: number,
): boolean {
  const started = project.lastRun?.startedAt ?? null;
  if (started !== null && started !== request.before) return false;
  return nowMs - request.at < SYNC_START_WAIT_MS;
}

export function mcpStateMayChange(
  project: Pick<ProjectView, 'subagentMode' | 'subagentToolsCheckedAt' | 'subagentToolsMissingAt'>,
  tokens: readonly Pick<ApiTokenView, 'scope' | 'lastUsedAt'>[],
): boolean {
  return toolsState(project).kind !== 'tools' || !agentConnected(tokens);
}

/** Cancels any in-flight read before writing a fresh server answer into cache so stale reads never overwrite writes. */
export async function writeCachedView<T>(queryClient: QueryClient, queryKey: QueryKey, view: T): Promise<void> {
  await queryClient.cancelQueries({ queryKey });
  queryClient.setQueryData(queryKey, view);
}
