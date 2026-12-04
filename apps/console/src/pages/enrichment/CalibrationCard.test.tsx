import type { AgentClient, ConfigStateView, EnrichmentScreenView, ProjectView } from '@gitaudience/shared';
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
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) =>
    (value === 1 ? (one ?? other ?? '') : (other ?? '')).replace('#', String(value)),
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { ProjectContext } from '../../projects/context.js';
import { CalibrationCard } from './CalibrationCard.js';

function makeProject(agentClient: AgentClient): ProjectView {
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
    agentClient,
    mcpServerNameChangedAt: null,
    highlightedReports: ['overlap'],
    subagentToolsCheckedAt: null,
    subagentMode: null,
    subagentToolsMissingAt: null,
    githubAppConnected: true,
    lastRun: null,
    limit: { state: 'free', reason: null, used: 0, limit: 500, blockedByLimit: false, canTrim: false },
    createdAt: '2026-11-28T10:00:00.000Z',
  };
}

const drawnView: EnrichmentScreenView = {
  phase: 'calibration',
  openedAt: null,
  configVersion: 1,
  progress: { audience: 3, enriched: 0, pending: 3, toReview: 0, skipped: 0, error: 0 },
  calibration: { drawn: true, count: 3, people: [] },
  recent: [],
  requalify: { configOutdated: 0, profileMissing: 0, profileOutdated: 0, total: 0 },
  lastRequalification: null,
};

const emptyConfig: ConfigStateView = {
  published: null,
  draft: null,
  draftRevision: 0,
  versions: [],
  publishedFacts: [],
  removedFacts: [],
  removedOptions: [],
  profiles: [],
  profilesRevision: 0,
  compareRepos: [],
  highlightedReports: null,
};

function render(agentClient: AgentClient, agentConnected: boolean): string {
  return renderToStaticMarkup(
    <ProjectContext.Provider
      value={{ slug: 'app', project: makeProject(agentClient), projects: [], about: undefined, isDemo: false }}
    >
      <CalibrationCard
        view={drawnView}
        config={emptyConfig}
        columns={{ roles: false, profile: null }}
        actions={{
          canEdit: true,
          busy: false,
          drawnZero: false,
          refused: false,
          failure: null,
          agentConnected,
          onLaunch: () => undefined,
          onRedraw: () => undefined,
        }}
      />
    </ProjectContext.Provider>,
  );
}

describe('Enrichment screen, card « Calibration » (fiche 14)', () => {
  it('T14.41 once the calibration is drawn with a connected agent, the card sends to the « Launch the agent » card above instead of repeating the prompt (never « Claude Code » for another client)', () => {
    for (const client of ['claude', 'codex', 'agy'] as const) {
      const html = render(client, true);
      expect(html, client).toContain('The 3 calibration stargazers have been drawn');
      expect(html, client).toContain('run the prompt of the “Launch the agent” card above');
      expect(html, client).not.toContain('Enrich my GitAudience stargazers');
      expect(html, client).not.toContain('ask Claude Code');
      expect(html, client).not.toContain('data-testid="mcp-launch-prompt"');
    }
  });
});
