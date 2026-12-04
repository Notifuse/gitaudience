import { type DashboardView, FREE_TIER_LIMIT, type ProjectView } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ProjectContext } from '../../projects/context.js';
import { aboutQuery } from '../../projects/queries.js';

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

// The company drawer (opened from Top companies) uses `@lingui/core/macro`, which this test does not compile.
vi.mock('../companies/panel.js', () => ({ CompanyDrawer: () => null }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to ?? '#'}>{children}</a>,
  createLink: (Comp: unknown) => Comp,
  useNavigate: () => () => undefined,
}));

import { durationParts, LatestStargazers, SyncStepLine } from './DashboardPage.js';

function render(node: ReactElement): string {
  return renderToStaticMarkup(<I18nProvider i18n={i18n}>{node}</I18nProvider>);
}

describe('SyncStepLine — « Mise en route » card on the dashboard (fiche 18)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  it('shows In progress and starred lists progress while actively running without pause', () => {
    const html = render(
      <SyncStepLine
        step={{ state: 'running', stage: 'lists', percent: 43, estimatedSeconds: 4200, pausedUntil: null }}
        timeZone="Europe/Paris"
      />,
    );
    expect(html).toContain('GitHub sync');
    expect(html).toContain('In progress');
    expect(html).not.toContain('>Paused<');
    expect(html).toContain('your repository: done · starred lists: 43 %, ≈ 1 h 10 left');
    expect(html).not.toContain('Paused: GitHub hourly quota reached.');
  });

  it('shows Paused pill, local resume time and no animated indicator when paused on GitHub hourly quota', () => {
    const html = render(
      <SyncStepLine
        step={{
          state: 'paused',
          stage: 'lists',
          percent: 43,
          estimatedSeconds: 4200,
          pausedUntil: '2026-11-28T20:05:00.000Z',
        }}
        timeZone="Europe/Paris"
      />,
    );
    expect(html).toContain('GitHub sync');
    expect(html).toContain('>Paused<');
    expect(html).not.toContain('In progress');
    expect(html).toContain('your repository: done · starred lists: 43 %, ≈ 1 h 10 left');
    expect(html).toContain('Paused: GitHub hourly quota reached. Resumes automatically at 21:05.');
    expect(html).not.toContain('animate-spin');
    expect(html).not.toContain('ga-progress-active');
    expect(html).not.toContain('ga-progress-indeterminate');
  });

  it('shows quota pause message even at 0% without an estimated duration', () => {
    const html = render(
      <SyncStepLine
        step={{
          state: 'paused',
          stage: 'lists',
          percent: 0,
          estimatedSeconds: null,
          pausedUntil: '2026-11-28T20:05:00.000Z',
        }}
        timeZone="Europe/Paris"
      />,
    );
    expect(html).toContain('>Paused<');
    expect(html).toContain('your repository: done · starred lists: 0 %');
    expect(html).toContain('Paused: GitHub hourly quota reached. Resumes automatically at 21:05.');
    expect(html).not.toContain('animate-spin');
    expect(html).not.toContain('ga-progress-active');
    expect(html).not.toContain('ga-progress-indeterminate');
  });

  it('shows Done and no pause notice once the repository and starred lists are complete', () => {
    const html = render(<SyncStepLine step={{ state: 'done' }} timeZone="Europe/Paris" />);
    expect(html).toContain('>Done<');
    expect(html).toContain('your repository and starred lists: done');
    expect(html).not.toContain('Paused: GitHub hourly quota reached.');
  });
});

describe('the duration left of the reading of the starred lists (fiche 18)', () => {
  it('rounds the total minutes first: 1 h 59 min 40 s reads 2 h, never « 1 h 60 »; under an hour, minutes (at least 1)', () => {
    expect(durationParts(7_180)).toEqual({ hours: 2, minutes: 0 });
    expect(durationParts(3_600)).toEqual({ hours: 1, minutes: 0 });
    expect(durationParts(3_629)).toEqual({ hours: 1, minutes: 0 });
    expect(durationParts(3_631)).toEqual({ hours: 1, minutes: 1 });
    expect(durationParts(3_570)).toEqual({ hours: 1, minutes: 0 });
    expect(durationParts(3_540)).toEqual({ hours: 0, minutes: 59 });
    expect(durationParts(10)).toEqual({ hours: 0, minutes: 1 });
  });
});

function makeDashboardProject(): ProjectView {
  return {
    id: 1,
    slug: 'orbit',
    repoGithubId: 200,
    repoOwnerGithubId: 100,
    repoOwnerLogin: 'acme',
    repoFullName: 'acme/orbit',
    stargazerCountApi: 100,
    onboardingStep: 9,
    aiGoals: ['customers'],
    enrichmentPhase: 'open',
    mcpServerName: 'gitaudience-orbit',
    agentClient: 'claude',
    mcpServerNameChangedAt: null,
    highlightedReports: null,
    subagentToolsCheckedAt: null,
    subagentMode: null,
    subagentToolsMissingAt: null,
    githubAppConnected: true,
    lastRun: null,
    limit: {
      state: 'unlimited',
      reason: 'badge',
      used: 40,
      limit: FREE_TIER_LIMIT,
      blockedByLimit: false,
      canTrim: false,
    },
    createdAt: '2026-11-29T12:00:00.000Z',
  };
}

function makeRecentDashboardView(): DashboardView {
  return {
    computedAt: '2026-12-01T12:00:00.000Z',
    projectHasEnriched: true,
    highlighted: [],
    cards: [],
    scope: { own: [], compare: [], lastSyncAt: null },
    kpis: {
      stargazers: 1,
      suspects: 0,
      audience: 1,
      new30Days: 1,
      enriched: 1,
      pending: 0,
      toReview: 0,
      skipped: 0,
      error: 0,
      withEmployer: 1,
      companies: 1,
      declaredCompanies: 1,
    },
    curve: null,
    profiles: { base: 1, profiles: [] },
    countries: { located: 1, top: [] },
    companies: { people: 1, total: 1, top: [] },
    overlap: { listsRead: 0, repos: [] },
    recent: [
      {
        personId: 42,
        githubId: 12345,
        login: 'ada',
        name: 'Ada Lovelace',
        employerName: 'Analytical Engine',
        countryCode: 'GB',
        enrichState: 'done',
        starredAt: '2026-12-01T10:00:00.000Z',
        repos: ['acme/orbit'],
      },
    ],
    cohorts: { quarters: [], byRole: null },
  };
}

describe('LatestStargazers — avatars and clickable rows', () => {
  it('renders PersonAvatar, @login, Enrichment pill, and a clickable row', () => {
    const project = makeDashboardProject();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(aboutQuery.queryKey, { version: '1.0.0', checkForUpdates: false, fixture: null });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <I18nProvider i18n={i18n}>
          <ProjectContext.Provider
            value={{ slug: project.slug, project, projects: [], about: undefined, isDemo: false }}
          >
            <LatestStargazers view={makeRecentDashboardView()} />
          </ProjectContext.Provider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('cursor-pointer');
    expect(html).toContain('AL');
    expect(html).toContain('@ada');
    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('Analytical Engine');
  });

  it('hides @login, company and country in demo mode while keeping initials avatar and clickable row', () => {
    const project = makeDashboardProject();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(aboutQuery.queryKey, {
      version: '1.0.0',
      checkForUpdates: false,
      fixture: { scenario: 'demo', seed: 1, now: '2026-12-01T00:00:00.000Z', stage: 'full', generator_version: 1 },
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <I18nProvider i18n={i18n}>
          <ProjectContext.Provider
            value={{ slug: project.slug, project, projects: [], about: undefined, isDemo: true }}
          >
            <LatestStargazers view={makeRecentDashboardView()} />
          </ProjectContext.Provider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('cursor-pointer');
    expect(html).toContain('AL');
    expect(html).toContain('Ada Lovelace');
    expect(html).not.toContain('@ada');
    expect(html).not.toContain('Analytical Engine');
    expect(html).not.toContain('avatars.githubusercontent.com');
  });
});
