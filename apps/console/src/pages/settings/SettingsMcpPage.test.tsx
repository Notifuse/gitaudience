import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('../../i18n/i18n.js', () => ({ activateLocale: () => undefined, i18n: {} }));

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) =>
    (value === 1 ? (one ?? other ?? '') : (other ?? one ?? '')).replace('#', String(value)),
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { CreatedTokenBanner } from './SettingsMcpPage.js';

describe('Settings › MCP agent — created token banner (fiche 22, #139, T22.20)', () => {
  const baseProps = {
    mcpServerName: 'gitaudience-orbit',
    publicUrl: 'https://audience.example.com',
    projectSlug: 'orbit',
    locale: 'en' as const,
  };

  it('T22.20 read token for Claude Code shows secret, Copy connection command, claude mcp remove user/local help and read-only prompt without agent files', () => {
    const html = renderToStaticMarkup(
      <CreatedTokenBanner
        {...baseProps}
        agentClient="claude"
        token={{ name: 'Weekly report', secret: 'ga_live_readsecret1', scope: 'read' }}
      />,
    );
    expect(html).toContain('data-testid="created-token-secret"');
    expect(html).toContain('ga_live_readsecret1');
    expect(html).toContain('Copy connection command');
    expect(html).toContain(
      'claude mcp add -s user --transport http gitaudience-orbit-read https://audience.example.com/mcp',
    );
    expect(html).toContain('data-testid="read-mcp-remove-help"');
    expect(html).toContain('claude mcp remove -s user gitaudience-orbit-read');
    expect(html).toContain('claude mcp remove -s local gitaudience-orbit-read');
    expect(html).toContain('Copy read-only prompt');
    expect(html).toContain('Use the MCP server gitaudience-orbit-read ');
    expect(html).not.toContain('Copy alternative');
    expect(html).not.toContain('Download ');
    expect(html).not.toMatch(/skill/i);
  });

  it('T22.20 read token for Codex shows TOML block with Copy config (never Copy connection command) and GITAUDIENCE_<SLUG>_READ_TOKEN alternative', () => {
    const html = renderToStaticMarkup(
      <CreatedTokenBanner
        {...baseProps}
        agentClient="codex"
        token={{ name: 'Weekly report', secret: 'ga_live_readsecret2', scope: 'read' }}
      />,
    );
    expect(html).toContain('data-testid="created-token-secret"');
    expect(html).toContain('[mcp_servers.gitaudience-orbit-read]');
    expect(html).toContain('In ~/.codex/config.toml');
    expect(html).toContain('Copy config');
    expect(html).not.toContain('Copy connection command');
    expect(html).toContain('GITAUDIENCE_ORBIT_READ_TOKEN');
    expect(html).toContain(
      'codex mcp add gitaudience-orbit-read --url https://audience.example.com/mcp --bearer-token-env-var GITAUDIENCE_ORBIT_READ_TOKEN',
    );
    expect(html).toContain('Copy alternative');
    expect(html).not.toContain('claude mcp remove');
    expect(html).toContain('Copy read-only prompt');
    expect(html).not.toMatch(/skill/i);
  });

  it('T22.20 read token for Antigravity shows agy mcp add command, mcp_config.json alternative and read-only prompt', () => {
    const html = renderToStaticMarkup(
      <CreatedTokenBanner
        {...baseProps}
        agentClient="agy"
        token={{ name: 'Weekly report', secret: 'ga_live_readsecret3', scope: 'read' }}
      />,
    );
    expect(html).toContain('agy mcp add --type http --header');
    expect(html).toContain('gitaudience-orbit-read https://audience.example.com/mcp');
    expect(html).toContain('Copy connection command');
    expect(html).toContain('mcp_config.json');
    expect(html).toContain('serverUrl');
    expect(html).toContain('Copy alternative');
    expect(html).not.toContain('claude mcp remove');
    expect(html).toContain('Copy read-only prompt');
    expect(html).not.toMatch(/skill/i);
  });

  it('T22.20 agent token banner shows only the secret (step 3 below holds the agent connection setup)', () => {
    const html = renderToStaticMarkup(
      <CreatedTokenBanner
        {...baseProps}
        agentClient="codex"
        token={{ name: 'Laptop', secret: 'ga_live_agentsecret', scope: 'agent' }}
      />,
    );
    expect(html).toContain('data-testid="created-token-secret"');
    expect(html).toContain('ga_live_agentsecret');
    expect(html).not.toContain('data-testid="read-mcp-command"');
    expect(html).not.toContain('Copy read-only prompt');
  });
});
