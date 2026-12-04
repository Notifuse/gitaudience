import type { ApiTokenView, ProjectView } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { agentConnected, mcpSetupState, projectLastSync, relativeTime, syncDate, toolsState } from './settings.js';

const NOW = Date.parse('2026-11-26T10:00:00.000Z');

function projectTools(
  overrides: Partial<Pick<ProjectView, 'subagentMode' | 'subagentToolsCheckedAt' | 'subagentToolsMissingAt'>> = {},
) {
  return {
    subagentMode: null,
    subagentToolsCheckedAt: null,
    subagentToolsMissingAt: null,
    ...overrides,
  };
}

function token(overrides: Partial<ApiTokenView>): ApiTokenView {
  return {
    id: 1,
    name: 'agent',
    prefix: 'ga_live_abcd',
    scope: 'agent',
    createdAt: '2026-11-20T10:00:00.000Z',
    lastUsedAt: null,
    ...overrides,
  };
}

describe('Project Settings › MCP Agent (v17, fiche 22)', () => {
  it('computes sub-agent tools state in priority order', () => {
    const at = '2026-11-22T08:00:00.000Z';
    expect(toolsState(projectTools({ subagentMode: 'tools', subagentToolsCheckedAt: at }))).toEqual({
      kind: 'tools',
      checkedAt: at,
    });
    expect(toolsState(projectTools({ subagentMode: 'fallback' }))).toEqual({ kind: 'fallback' });
    expect(toolsState(projectTools({ subagentToolsMissingAt: at }))).toEqual({ kind: 'missing' });
    expect(toolsState(projectTools())).toEqual({ kind: 'pending' });
  });

  it('detects connected agent from active agent token lastUsedAt', () => {
    expect(agentConnected([])).toBe(false);
    expect(agentConnected([token({ scope: 'read', lastUsedAt: '2026-11-25T10:00:00.000Z' })])).toBe(false);
    expect(agentConnected([token({ lastUsedAt: '2026-11-25T10:00:00.000Z' })])).toBe(true);
  });

  it('formats relative time and sync dates accurately', () => {
    expect(relativeTime('2026-11-26T09:58:00.000Z', 'en', NOW)).toBe('2 min. ago');
    expect(relativeTime('2026-11-25T10:00:00.000Z', 'fr', NOW)).toBe('hier');
    expect(syncDate('2026-11-26T04:00:00.000Z', 'fr', NOW, 'UTC')).toBe('aujourd’hui, 04:00');
    expect(syncDate('2026-11-22T04:00:00.000Z', 'en', NOW, 'UTC')).toBe('Nov 22, 04:00');
  });
});

describe('Project Settings › Sync & Competing repos (v17, fiche 22)', () => {
  it('summarizes project lastRun status', () => {
    const startedAt = '2026-11-26T04:00:00.000Z';
    expect(projectLastSync(null)).toEqual({ kind: 'not_yet' });
    expect(projectLastSync({ status: 'running', startedAt, finishedAt: null, read: 1240 })).toEqual({
      kind: 'running',
      read: 1240,
    });
    expect(projectLastSync({ status: 'incomplete', startedAt, finishedAt: null, read: 2231 })).toEqual({
      kind: 'incomplete',
      at: startedAt,
      read: 2231,
    });
    expect(projectLastSync({ status: 'complete', startedAt, finishedAt: startedAt, read: 16 })).toEqual({
      kind: 'complete',
      at: startedAt,
    });
  });
});

describe('Settings › MCP agent setup steps and header (Réglages v2, fiche 22)', () => {
  const project = {
    mcpServerNameChangedAt: null,
    subagentMode: null,
    subagentToolsCheckedAt: null,
    subagentToolsMissingAt: null,
  } as const;
  const agent = (lastUsedAt: string | null) => ({ scope: 'agent' as const, lastUsedAt });
  const read = (lastUsedAt: string | null) => ({ scope: 'read' as const, lastUsedAt });

  it('T22.21 is not connected without an active agent token, whatever the tools proof says', () => {
    const state = mcpSetupState(
      { ...project, subagentMode: 'tools', subagentToolsCheckedAt: '2026-11-20T10:00:00.000Z' },
      [read('2026-11-25T10:00:00.000Z')],
    );
    expect(state).toMatchObject({
      header: 'not_connected',
      token: 'current',
      connect: 'todo',
      files: 'todo',
      stepsLeft: 4,
    });
  });

  it('T22.21 waits for the first call once an agent token exists, then for the first lot', () => {
    expect(mcpSetupState(project, [agent(null)])).toMatchObject({
      header: 'not_connected',
      token: 'done',
      connect: 'current',
      files: 'todo',
      stepsLeft: 3,
    });
    expect(mcpSetupState(project, [], true)).toMatchObject({ token: 'done', connect: 'current' });
    expect(mcpSetupState(project, [agent('2026-11-25T10:00:00.000Z')])).toMatchObject({
      header: 'waiting',
      connect: 'done',
      files: 'current',
      lastUse: '2026-11-25T10:00:00.000Z',
      stepsLeft: 2,
    });
  });

  it('T22.21 tells the tools proof, the fallback mode and the missing tools apart', () => {
    const used = [agent('2026-11-25T10:00:00.000Z'), agent('2026-11-24T10:00:00.000Z')];
    expect(
      mcpSetupState({ ...project, subagentMode: 'tools', subagentToolsCheckedAt: '2026-11-25T09:00:00.000Z' }, used),
    ).toMatchObject({
      header: 'tools',
      files: 'done',
      lastUse: '2026-11-25T10:00:00.000Z',
      stepsLeft: 1,
    });
    expect(mcpSetupState({ ...project, subagentMode: 'fallback' }, used)).toMatchObject({
      header: 'fallback',
      files: 'current',
    });
    expect(mcpSetupState({ ...project, subagentToolsMissingAt: '2026-11-25T09:00:00.000Z' }, used)).toMatchObject({
      header: 'missing',
      files: 'current',
    });
  });

  it('T22.21 asks to register the server again after a rename: a use before the rename does not count', () => {
    const renamed = { ...project, mcpServerNameChangedAt: '2026-11-26T08:00:00.000Z' };
    expect(mcpSetupState(renamed, [agent('2026-11-25T10:00:00.000Z')])).toMatchObject({
      header: 'not_connected',
      connect: 'current',
      lastUse: null,
    });
    expect(mcpSetupState(renamed, [agent('2026-11-26T09:00:00.000Z')])).toMatchObject({
      header: 'waiting',
      connect: 'done',
    });
  });
});
