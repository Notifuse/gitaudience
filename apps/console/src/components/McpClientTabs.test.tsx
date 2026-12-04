import { defaultSubagentsFor } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { AiClientCards } from './AiClientCards.js';
import { McpClientTabs } from './McpClientTabs.js';

function render(node: ReactElement): string {
  return renderToStaticMarkup(<I18nProvider i18n={i18n}>{node}</I18nProvider>);
}

describe('McpClientTabs (T21.28, T22.20, #125)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  const baseProps = {
    mcpServerName: 'gitaudience-orbit',
    projectSlug: 'orbit',
    publicUrl: 'https://audience.example.com',
    token: 'ga_live_tok123',
  };

  it('T21.28 step 2 AI tool cards render 3 radio cards without checkboxes with Claude Code preselected by default and no Recommended pill', () => {
    const html = render(<AiClientCards value="claude" onSelect={() => undefined} />);
    expect(html).toContain('1. Which AI tool do you use?');
    expect(html).toContain('type="radio"');
    expect(html).not.toContain('type="checkbox"');
    expect(html).toContain('Claude Code');
    expect(html).not.toContain('Recommended');
    expect(html).toContain('Codex');
    expect(html).toContain('Antigravity');
    const radios = html.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
    expect(radios).toHaveLength(3);
    expect(radios.find((tag) => tag.includes('value="claude"'))).toContain('checked=""');
    expect(radios.find((tag) => tag.includes('value="codex"'))).not.toContain('checked=""');
    // Spec §4.5 : la radio reste visible dans les cartes à choix.
    for (const radio of radios) {
      expect(radio).not.toContain('sr-only');
    }

    const codexSelected = render(<AiClientCards value="codex" onSelect={() => undefined} />);
    const codexRadios = codexSelected.match(/<input[^>]*type="radio"[^>]*>/g) ?? [];
    expect(codexRadios.find((tag) => tag.includes('value="codex"'))).toContain('checked=""');
    expect(codexSelected).toContain('bg-primary-soft');
    expect(codexSelected).toContain('text-primary-text');
    expect(codexSelected).toContain('text-base-content/80');
  });

  it('T21.28 Claude Code tab shows no Recommended badge, the claude mcp add command, two .md files and shell install command, without launch prompt (shown at step 7) nor isolation warning', () => {
    const html = render(
      <McpClientTabs
        {...baseProps}
        agentClient="claude"
        subagentsConfig={{ subagents: defaultSubagentsFor('claude') }}
        numbered
      />,
    );
    expect(html).toContain('Claude Code');
    expect(html).toContain('Codex');
    expect(html).toContain('Antigravity');
    expect(html).not.toContain('Recommended');
    // Spec §4.4 : sélecteur de client en segments (piste primary-light, actif en pastille base-100, 600).
    const tablist = /<div role="tablist"[^>]*class="([^"]*)"/.exec(html)?.[1]?.split(' ') ?? [];
    expect(tablist).toContain('bg-primary-light');
    const selected = /<button[^>]*aria-selected="true"[^>]*class="([^"]*)"/.exec(html)?.[1]?.split(' ') ?? [];
    expect(selected).toEqual(expect.arrayContaining(['bg-base-100', 'font-semibold', 'text-base-content']));
    expect(html).toContain(
      'claude mcp add -s user --transport http gitaudience-orbit https://audience.example.com/mcp',
    );
    expect(html).toContain('Copy command');
    expect(html).toContain('Copy install command');
    // The files are downloaded from one menu « Download files ▾ »; the install command names them.
    expect(html).toContain('Download files');
    expect(html).toContain('Inspect install command (2 files)');
    expect(html).toContain('~/.claude/agents/gitaudience-orbit-crawler.md');
    expect(html).toContain('~/.claude/agents/gitaudience-orbit-decider.md');
    expect(html).not.toContain('data-testid="mcp-launch-prompt"');
    expect(html).not.toContain('!border-primary');
    expect(html).not.toContain('Enrich my GitAudience stargazers');
    expect(html).not.toContain('Copy prompt');
    expect(html).not.toContain('without strict tool isolation');
  });

  it('T21.28 Codex tab shows non-isolation warning, ~/.codex/config.toml block, env-var alternative, network note and 3 files (.toml + SKILL.md), without the $server launch prompt (shown at step 7)', () => {
    const html = render(
      <McpClientTabs
        {...baseProps}
        agentClient="codex"
        subagentsConfig={{ subagents: defaultSubagentsFor('codex') }}
        numbered
      />,
    );
    expect(html).toContain('without strict tool isolation');
    expect(html).toContain('empty dedicated folder');
    expect(html).toContain('[mcp_servers.gitaudience-orbit]');
    expect(html).toContain('Copy config');
    expect(html).toContain('GITAUDIENCE_ORBIT_TOKEN');
    expect(html).toContain('--bearer-token-env-var GITAUDIENCE_ORBIT_TOKEN');
    expect(html).toContain('network_access = true');
    expect(html).toContain('Download files');
    expect(html).toContain('Inspect install command (3 files)');
    expect(html).toContain('~/.codex/agents/gitaudience-orbit-crawler.toml');
    expect(html).toContain('~/.codex/agents/gitaudience-orbit-decider.toml');
    expect(html).toContain('~/.agents/skills/gitaudience-orbit/SKILL.md');
    expect(html).not.toContain('data-testid="mcp-launch-prompt"');
    expect(html).not.toContain('Enrich my GitAudience stargazers');
  });

  it('T21.28 Antigravity tab shows non-isolation warning, agy mcp add flags-before-name, mcp_config.json alternative and 3 files (.md without tools/effort + SKILL.md), without the /server launch prompt (shown at step 7)', () => {
    const html = render(
      <McpClientTabs
        {...baseProps}
        agentClient="agy"
        subagentsConfig={{ subagents: defaultSubagentsFor('agy') }}
        numbered
      />,
    );
    expect(html).toContain('without strict tool isolation');
    expect(html).toContain('agy mcp add --type http --header');
    expect(html).toContain('gitaudience-orbit https://audience.example.com/mcp');
    expect(html).toContain('mcp_config.json');
    expect(html).toContain('serverUrl');
    expect(html).toContain('Download files');
    expect(html).toContain('Inspect install command (3 files)');
    expect(html).toContain('~/.gemini/config/agents/gitaudience-orbit-crawler.md');
    expect(html).toContain('~/.gemini/config/agents/gitaudience-orbit-decider.md');
    expect(html).toContain('~/.gemini/config/skills/gitaudience-orbit/SKILL.md');
    expect(html).not.toContain('data-testid="mcp-launch-prompt"');
    expect(html).not.toContain('Enrich my GitAudience stargazers');
  });

  it('steps layout numbers the five setup steps, ticks the finished ones and opens the next step (Réglages v2)', () => {
    const html = render(
      <McpClientTabs
        {...baseProps}
        agentClient="claude"
        subagentsConfig={{ subagents: defaultSubagentsFor('claude') }}
        layout="steps"
        progress={{ token: 'done', connect: 'current', files: 'todo' }}
        tokenSection={<span>token form</span>}
      />,
    );
    for (const title of [
      'Choose your agent',
      'Create an agent token',
      'Register the MCP server in Claude Code',
      'Install the two sub-agents',
      'Start the enrichment',
    ]) {
      expect(html).toContain(title);
    }
    expect(html).toContain('token form');
    expect(html).toContain('data-step-status="done"');
    expect(html).toContain('data-step-status="current"');
    expect(html).toContain('data-step-status="todo"');
    expect(html).toContain(
      'claude mcp add -s user --transport http gitaudience-orbit https://audience.example.com/mcp',
    );
    expect(html).toContain('Copy install command');
    expect(html).toContain('data-testid="mcp-launch-prompt"');
    expect(html).not.toContain('Connect Claude Code');
  });

  it('T22.20 read scope hides agent files and isolation warnings while showing connection setup and readPrompt in launch prompt code block for each client', () => {
    for (const client of ['claude', 'codex', 'agy'] as const) {
      const html = render(
        <McpClientTabs
          {...baseProps}
          agentClient={client}
          scope="read"
          subagentsConfig={{ subagents: defaultSubagentsFor(client) }}
        />,
      );
      expect(html, client).toContain('No agent file is needed for a read-only token');
      expect(html, client).toContain('data-testid="mcp-launch-prompt"');
      expect(html, client).toContain('Use the MCP server gitaudience-orbit-read ');
      // User-level client configuration: the read token registers its own server name (#139).
      expect(html, client).toContain('gitaudience-orbit-read');
      expect(html, client).not.toMatch(/gitaudience-orbit[ \]"]/);
      expect(html, client).not.toContain('Download ');
      expect(html, client).not.toContain('Copy install command');
      expect(html, client).not.toContain('without strict tool isolation');
    }
  });

  it('T21.28 T22.20 under the Claude Code command, one help line gives the remove commands to run first when the server already exists (user then local scope), in both layouts; none for Codex nor Antigravity', () => {
    for (const layout of ['tabs', 'steps'] as const) {
      const html = render(
        <McpClientTabs
          {...baseProps}
          agentClient="claude"
          subagentsConfig={{ subagents: defaultSubagentsFor('claude') }}
          layout={layout}
          progress={{ token: 'done', connect: 'current', files: 'todo' }}
        />,
      );
      expect(html, layout).toContain('data-testid="mcp-remove-help"');
      expect(html, layout).toContain('claude mcp remove -s user gitaudience-orbit');
      expect(html, layout).toContain('claude mcp remove -s local gitaudience-orbit');
      // The help comes after the add command, never combined with it.
      expect(html.indexOf('claude mcp add -s user'), layout).toBeLessThan(
        html.indexOf('data-testid="mcp-remove-help"'),
      );
      expect(html, layout).not.toContain('claude mcp remove -s user gitaudience-orbit &amp;&amp;');
      expect(html, layout).not.toContain('claude mcp remove -s user gitaudience-orbit;');
    }
    for (const client of ['codex', 'agy'] as const) {
      const html = render(
        <McpClientTabs
          {...baseProps}
          agentClient={client}
          subagentsConfig={{ subagents: defaultSubagentsFor(client) }}
        />,
      );
      expect(html, client).not.toContain('data-testid="mcp-remove-help"');
      expect(html, client).not.toContain('claude mcp remove');
    }
    const read = render(<McpClientTabs {...baseProps} agentClient="claude" scope="read" />);
    expect(read).toContain('claude mcp remove -s user gitaudience-orbit-read');
    expect(read).toContain('claude mcp remove -s local gitaudience-orbit-read');
  });

  it('shows the commands in dark terminal blocks with a `$` before each command, never before the TOML or JSON config', () => {
    const pre = (html: string, testId: string) =>
      new RegExp(`<pre data-testid="${testId}" class="[^"]*">([\\s\\S]*?)</pre>`).exec(html)?.[1] ?? '';
    const marked = (body: string) => body.match(/<span class="before:content-\[&#x27;\$_&#x27;\][^"]*">/g)?.length ?? 0;

    const claude = render(
      <McpClientTabs
        {...baseProps}
        agentClient="claude"
        subagentsConfig={{ subagents: defaultSubagentsFor('claude') }}
      />,
    );
    // `claude mcp add … \` then `--header …`: one command, one `$`.
    expect(marked(pre(claude, 'mcp-command'))).toBe(1);
    expect(claude).toMatch(/<span class="[^"]*text-code-muted[^"]*">Terminal<\/span>/);
    expect(claude).toContain('bg-code-bg');
    expect(claude).not.toContain('bg-base-300 p-3');
    // Inspected install command: `mkdir -p` and one `cat <<…` per file, the file bodies without `$`.
    const blocks = [...claude.matchAll(/<pre class="[^"]*">([\s\S]*?)<\/pre>/g)].map((match) => match[1] ?? '');
    expect(blocks.map(marked)).toContain(3);

    const codex = render(
      <McpClientTabs
        {...baseProps}
        agentClient="codex"
        subagentsConfig={{ subagents: defaultSubagentsFor('codex') }}
      />,
    );
    expect(marked(pre(codex, 'mcp-command'))).toBe(0);
    expect(codex).toMatch(/<span class="[^"]*text-code-muted[^"]*">In ~\/\.codex\/config\.toml<\/span>/);
    // Alternative: `export …` then `codex mcp add …`, two commands.
    expect(codex).toContain('Copy alternative');
    const codexBlocks = [...codex.matchAll(/<pre class="[^"]*">([\s\S]*?)<\/pre>/g)].map((match) => match[1] ?? '');
    expect(codexBlocks.map(marked)).toContain(2);

    const agy = render(
      <McpClientTabs {...baseProps} agentClient="agy" subagentsConfig={{ subagents: defaultSubagentsFor('agy') }} />,
    );
    expect(marked(pre(agy, 'mcp-command'))).toBe(1);
    expect(agy).toMatch(/<span class="[^"]*text-code-muted[^"]*">In ~\/\.gemini\/config\/mcp_config\.json<\/span>/);
  });

  it('T22.20 renders without throwing when mcpServerName is invalid and disables copy and download actions', () => {
    for (const invalidName of ['', 'bad__name']) {
      const html = render(
        <McpClientTabs
          {...baseProps}
          mcpServerName={invalidName}
          serverNameValid={false}
          agentClient="claude"
          subagentsConfig={{ subagents: defaultSubagentsFor('claude') }}
        />,
      );
      expect(html).toContain('data-testid="mcp-command"');
      expect(html).not.toContain('data-testid="mcp-remove-help"');
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^<]*(?:<[^>]+>)*Copy command<\/button>/);
    }
  });
});
