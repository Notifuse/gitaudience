import { type ApiTokenView, DEFAULT_SUBAGENTS, type ProjectView, type StoredConfig } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) => {
    const template = value === 1 ? (one ?? other ?? '') : (other ?? one ?? '');
    return template.replace('#', String(value));
  },
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import type { Draft } from '../../onboarding/draft.js';
import { tokensQuery } from '../../projects/queries.js';
import { McpStep } from './McpStep.js';

function makeProject(change: Partial<ProjectView> = {}): ProjectView {
  return {
    id: 1,
    slug: 'app',
    repoGithubId: 11,
    repoOwnerGithubId: 900_001,
    repoOwnerLogin: 'acme',
    repoFullName: 'acme/app',
    stargazerCountApi: 120,
    onboardingStep: 6,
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
    limit: {
      state: 'free',
      reason: null,
      used: 0,
      limit: 500,
      blockedByLimit: false,
      canTrim: false,
    },
    createdAt: '2026-11-28T10:00:00.000Z',
    ...change,
  };
}

const sampleDraft: Draft = {
  project: { summary: 'Open-source tool' },
  alternatives: [],
  facts: [],
  instructions: 'Score carefully.',
  subagents: DEFAULT_SUBAGENTS,
  draft_profiles: [],
};

const samplePublished: Pick<StoredConfig, 'subagents'> = {
  subagents: DEFAULT_SUBAGENTS,
};

const sampleAgentToken: ApiTokenView = {
  id: 1,
  name: 'Enrichment agent',
  prefix: 'ga_live_abc',
  scope: 'agent',
  createdAt: '2026-11-28T10:05:00.000Z',
  lastUsedAt: null,
};

function render(node: ReactElement, tokens: readonly ApiTokenView[] = [], slug = 'app'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(tokensQuery(slug).queryKey, { tokens: [...tokens] });
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>{node}</QueryClientProvider>
    </I18nProvider>,
  );
}

describe('McpStep — step 6 « Agent MCP » before and after publication (fiche 21)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  it('T21.18 before creating an agent token hides the connection command block and shows Create an agent token, Previous, Sub-agent settings and Publish', () => {
    const html = render(
      <McpStep
        project={makeProject({ onboardingStep: 6 })}
        draft={sampleDraft}
        subagentsConfig={sampleDraft}
        published={false}
        outdated={false}
        onSaveSubagents={async () => undefined}
        onChangeAgentClient={async () => undefined}
        onPrevious={() => undefined}
        onBackToSummary={() => undefined}
        onPublish={() => undefined}
        onContinue={() => undefined}
        publishing={false}
        publishError={null}
      />,
    );
    expect(html).toContain('>Previous<');
    expect(html).not.toContain('>Back<');
    expect(html).toContain('Create an agent token');
    expect(html).not.toContain('data-testid="mcp-command"');
    expect(html).not.toContain('claude mcp add');
    expect(html).toContain('Publish configuration and start sync');
    expect(html).toContain('Sub-agent settings');
    expect(html).toContain('Download files');
    expect(html).toContain('~/.claude/agents/gitaudience-app-crawler.md');
  });

  it('T21.2 after publication with an existing agent token (reopened from step 7/8) hides Previous and Publish, renders Continue, and keeps command and sub-agent file downloads available without a draft', () => {
    const html = render(
      <McpStep
        project={makeProject({ onboardingStep: 7 })}
        draft={null}
        subagentsConfig={samplePublished}
        published
        outdated={false}
        onSaveSubagents={async () => undefined}
        onChangeAgentClient={async () => undefined}
        onPrevious={undefined}
        onBackToSummary={() => undefined}
        onPublish={() => undefined}
        onContinue={() => undefined}
        publishing={false}
        publishError={null}
      />,
      [sampleAgentToken],
    );
    expect(html).not.toContain('>Previous<');
    expect(html).not.toContain('>Back<');
    expect(html).not.toContain('Publish configuration and start sync');
    expect(html).not.toContain('Sub-agent settings');
    expect(html).toContain('>Continue<');
    expect(html).toContain('Regenerate token');
    expect(html).toContain('claude mcp add -s user --transport http gitaudience-app');
    expect(html).toContain('Download files');
    expect(html).toContain('~/.claude/agents/gitaudience-app-crawler.md');
    expect(html).toContain('~/.claude/agents/gitaudience-app-decider.md');
  });

  it('T21.28 step 6 shows the connection command only once a token exists and never shows the launch prompt for claude, codex or agy, before or after publication: the prompt waits for step 7', () => {
    const states = [
      { published: false, draft: sampleDraft, subagentsConfig: sampleDraft as Pick<StoredConfig, 'subagents'> | null },
      { published: true, draft: null, subagentsConfig: samplePublished },
      { published: false, draft: null, subagentsConfig: null },
    ];
    for (const client of ['claude', 'codex', 'agy'] as const) {
      for (const state of states) {
        for (const withToken of [false, true]) {
          const html = render(
            <McpStep
              project={makeProject({ onboardingStep: state.published ? 7 : 6, agentClient: client })}
              draft={state.draft}
              subagentsConfig={state.subagentsConfig}
              published={state.published}
              outdated={false}
              onSaveSubagents={async () => undefined}
              onChangeAgentClient={async () => undefined}
              onPrevious={state.published ? undefined : () => undefined}
              onBackToSummary={() => undefined}
              onPublish={() => undefined}
              onContinue={() => undefined}
              publishing={false}
              publishError={null}
            />,
            withToken ? [sampleAgentToken] : [],
          );
          const where = `${client} published=${String(state.published)} config=${String(state.subagentsConfig !== null)} token=${String(withToken)}`;
          if (withToken) {
            expect(html, where).toContain('data-testid="mcp-command"');
          } else {
            expect(html, where).not.toContain('data-testid="mcp-command"');
          }
          expect(html, where).not.toContain('data-testid="mcp-launch-prompt"');
          expect(html, where).not.toContain('Launch prompt');
          expect(html, where).not.toContain('Enrich my GitAudience stargazers');
          expect(html, where).not.toContain('Copy prompt');
          expect(html, where).not.toContain('Once synced, ask');
          expect(html, where).not.toMatch(/>Ask [^<]*:</);
          // The intro says where the prompt comes, and no longer sends to Settings (closed until the setup ends).
          expect(html, where).toContain('The launch prompt comes at step 7, once the configuration is published.');
          expect(html, where).not.toContain('You can also finish this step later in Settings › MCP agent.');
        }
      }
    }
  });
});
