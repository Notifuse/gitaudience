import type { ApiTokenView, ProjectView } from '@gitaudience/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { mcpStateMayChange, SYNC_START_WAIT_MS, syncRequestPending, writeCachedView } from './requests.js';

const NOW = Date.parse('2026-11-26T10:00:00.000Z');

const run = (status: 'running' | 'complete', startedAt: string) => ({
  status,
  startedAt,
  finishedAt: status === 'running' ? null : startedAt,
  read: 10,
});

describe('Settings manual sync, MCP polling, cache writes and subagent drawer revision (v17, fiche 22)', () => {
  it('tracks manual sync requests until a newer pass appears or timeout expires', () => {
    const before = '2026-11-26T09:00:00.000Z';
    const request = { before, at: NOW };
    expect(syncRequestPending(request, { lastRun: run('complete', before) }, NOW + 2_000)).toBe(true);
    expect(syncRequestPending(request, { lastRun: run('running', '2026-11-26T10:00:01.000Z') }, NOW + 2_000)).toBe(
      false,
    );
    expect(syncRequestPending(request, { lastRun: run('complete', before) }, NOW + SYNC_START_WAIT_MS)).toBe(false);
  });

  it('stops polling MCP state only once tools are verified and an agent token has served', () => {
    const token = (lastUsedAt: string | null): Pick<ApiTokenView, 'scope' | 'lastUsedAt'> => ({
      scope: 'agent',
      lastUsedAt,
    });
    const base: Pick<ProjectView, 'subagentMode' | 'subagentToolsCheckedAt' | 'subagentToolsMissingAt'> = {
      subagentMode: null,
      subagentToolsCheckedAt: null,
      subagentToolsMissingAt: null,
    };
    expect(mcpStateMayChange(base, [token(null)])).toBe(true);
    expect(
      mcpStateMayChange({ ...base, subagentMode: 'tools', subagentToolsCheckedAt: '2026-11-26T09:00:00.000Z' }, []),
    ).toBe(true);
    expect(
      mcpStateMayChange({ ...base, subagentMode: 'tools', subagentToolsCheckedAt: '2026-11-26T09:00:00.000Z' }, [
        token('2026-11-26T09:00:00.000Z'),
      ]),
    ).toBe(false);
  });

  it('drops in-flight stale reads when writing a confirmed response to cache', async () => {
    const client = new QueryClient();
    const key = ['v17', 'project', 'orbit', 'detail'];
    let resolveRead: (value: { mcpServerName: string }) => void = () => undefined;
    const reading = client
      .fetchQuery({
        queryKey: key,
        queryFn: () =>
          new Promise<{ mcpServerName: string }>((resolve) => {
            resolveRead = resolve;
          }),
      })
      .catch(() => undefined);
    await writeCachedView(client, key, { mcpServerName: 'ga-prod' });
    resolveRead({ mcpServerName: 'gitaudience-orbit' });
    await reading;
    expect(client.getQueryData<{ mcpServerName: string }>(key)?.mcpServerName).toBe('ga-prod');
  });
});
