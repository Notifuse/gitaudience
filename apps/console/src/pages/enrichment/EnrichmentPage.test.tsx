import type { AgentClient, ProjectView } from '@gitaudience/shared';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  return 'raw' in input
    ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
    : (input.message ?? '');
}

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
}));

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, other }: { value: number; other?: string }) => (other ?? '').replace('#', String(value)),
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { AgentLaunchCard } from './EnrichmentPage.js';

function makeProject(change: Partial<ProjectView> = {}): ProjectView {
  return {
    id: 1,
    slug: 'app',
    repoGithubId: 11,
    repoOwnerGithubId: 900_001,
    repoOwnerLogin: 'acme',
    repoFullName: 'acme/app',
    stargazerCountApi: 120,
    onboardingStep: 9,
    aiGoals: ['customers'],
    enrichmentPhase: 'calibration',
    mcpServerName: 'gitaudience-app',
    agentClient: 'claude',
    mcpServerNameChangedAt: null,
    highlightedReports: ['overlap'],
    subagentToolsCheckedAt: null,
    subagentMode: null,
    subagentToolsMissingAt: null,
    githubAppConnected: true,
    lastRun: null,
    limit: { state: 'free', reason: null, used: 0, limit: 500, blockedByLimit: false, canTrim: false },
    createdAt: '2026-11-28T10:00:00.000Z',
    ...change,
  };
}

/** The console prompt block (as at step 5 of Settings › MCP agent and step 7 of onboarding). */
const promptBlock =
  /<div data-code-block="" class="([^"]*)"><div class="[^"]*"><span class="([^"]*)">([^<]*)<\/span><button type="button" class="([^"]*)">(?:(?!<\/button>)[\s\S])*Copy prompt<\/button><\/div><pre data-testid="mcp-launch-prompt" class="([^"]*)">([^<]*)<\/pre><\/div>/;

describe('Enrichment screen, card « Launch the agent » (fiche 14)', () => {
  it('T14.41 with a connected agent, the card shows the prompt of the chosen client in the console prompt block (dark code block headed by « Prompt to paste into <client> » and Copy prompt), without the read-only Launch prompt field', () => {
    const cases: ReadonlyArray<{ client: AgentClient; label: string; expectedPrompt: string }> = [
      {
        client: 'claude',
        label: 'Claude Code',
        expectedPrompt: 'Enrich my GitAudience stargazers for project &quot;app&quot;.',
      },
      {
        client: 'codex',
        label: 'Codex',
        expectedPrompt: '$gitaudience-app Enrich my GitAudience stargazers for project &quot;app&quot;.',
      },
      {
        client: 'agy',
        label: 'Antigravity',
        expectedPrompt: '/gitaudience-app Enrich my GitAudience stargazers for project &quot;app&quot;.',
      },
    ];
    for (const { client, label, expectedPrompt } of cases) {
      const html = renderToStaticMarkup(
        <AgentLaunchCard slug="app" project={makeProject({ agentClient: client })} agentConnected />,
      );
      const block = html.match(promptBlock);
      expect(block, client).not.toBeNull();
      expect(block?.[1]?.split(' '), client).toEqual(
        expect.arrayContaining(['rounded-box', 'bg-code-bg', 'overflow-hidden']),
      );
      expect(block?.[2]?.split(' '), client).toEqual(expect.arrayContaining(['text-caption', 'text-code-muted']));
      expect(block?.[3], client).toBe(`Prompt to paste into ${label}`);
      expect(block?.[4]?.split(' '), client).toEqual(
        expect.arrayContaining(['border-code-edge', 'text-code-ink', 'bg-transparent']),
      );
      expect(block?.[5]?.split(' '), client).toEqual(
        expect.arrayContaining(['font-mono', 'text-caption', 'text-code-ink', 'whitespace-pre-wrap']),
      );
      // A prompt is pasted as is: no `$` before it (the `$` marks only terminal commands).
      expect(block?.[5], client).not.toContain('before:');
      expect(block?.[6], client).toBe(expectedPrompt);
      expect(html, client).not.toContain('aria-label="Launch prompt"');
      expect(html, client).not.toContain('readOnly=""');
      expect(html, client).not.toContain('Copy the prompt');
    }
  });

  it('T14.41 without a connected agent, the card sends to Settings › MCP agent without any copyable prompt', () => {
    const html = renderToStaticMarkup(<AgentLaunchCard slug="app" project={makeProject()} agentConnected={false} />);
    expect(html).toContain('Settings › MCP agent');
    expect(html).not.toContain('data-testid="mcp-launch-prompt"');
    expect(html).not.toContain('Enrich my GitAudience stargazers');
  });
});
