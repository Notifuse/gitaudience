import {
  type ConfigStateView,
  FREE_TIER_LIMIT,
  type MemberView,
  type PersonListView,
  type ProfileCountsView,
  type ProfileReportView,
  type ProjectSummaryView,
  type ProjectView,
  REMOVED_EMAIL_MASK,
} from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client.js';
import { meQuery } from '../../auth/session.js';
import { listQuery } from '../../people/list.js';
import { ProjectContext } from '../../projects/context.js';
import {
  aboutQuery,
  configQuery,
  peopleQuery,
  profileDetailQuery,
  profilesNavQuery,
  projectsQuery,
} from '../../projects/queries.js';

const mockLocale = { current: 'en' as 'en' | 'fr' };

function mockTranslate(
  input: TemplateStringsArray | { message?: string; context?: string },
  ...values: unknown[]
): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  if (mockLocale.current === 'fr' && input.context === 'profile level') {
    if (input.message === 'High') return 'Forte';
    if (input.message === 'Medium') return 'Moyenne';
    if (input.message === 'Low') return 'Faible';
    if (input.message === 'Unknown') return 'Inconnu';
  }
  return input.message ?? '';
}

const mockPathname = { current: '/p/orbit/profiles/7' };

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    [key: string]: unknown;
  }) => {
    let href = to ?? '#';
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, v);
    }
    return (
      <a href={href} data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>
        {children}
      </a>
    );
  },
  Navigate: ({ to, params }: { to?: string; params?: Record<string, string> }) => {
    let href = to ?? '#';
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, v);
    }
    return <div data-navigate-to={href} />;
  },
  createLink: (Comp: unknown) => Comp,
  Outlet: () => <div data-outlet="" />,
  useCanGoBack: () => false,
  useNavigate: () => () => undefined,
  useRouter: () => ({ history: { back: () => undefined } }),
  useRouterState: ({ select }: { select: (s: { location: { pathname: string } }) => string }) =>
    select({ location: { pathname: mockPathname.current } }),
}));

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/core/macro', () => ({
  plural: (value: number, forms: { one?: string; other?: string }) =>
    (value === 1 ? (forms.one ?? forms.other ?? '') : (forms.other ?? forms.one ?? '')).replace('#', String(value)),
  t: mockTranslate,
}));

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) => {
    const template = value === 1 ? (one ?? other ?? '') : (other ?? one ?? '');
    return template.replace('#', String(value));
  },
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: mockLocale.current }, t: mockTranslate }),
}));

import { AppShell } from '../AppShell.js';
import { ProfileCompaniesCard, ProfilePage, ProfilesIndexRedirect } from './ProfilePage.js';

function makeProject(overrides: Partial<ProjectView> = {}): ProjectView {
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
    ...overrides,
  };
}

function makeDetail(overrides: Partial<ProfileReportView> = {}): ProfileReportView {
  return {
    computedAt: '2026-11-29T12:00:00.000Z',
    projectHasEnriched: true,
    profile: {
      id: 7,
      version: 2,
      name: 'Enterprise buyers',
      description: `CTOs and VP Eng (${REMOVED_EMAIL_MASK})`,
      focus: [{ fact_key: 'roles', option_key: 'cto' }],
      focusDisplay: [{ factKey: 'roles', factLabel: 'Roles', optionKey: 'cto', optionLabel: 'CTO' }],
      displayOrder: 0,
      publishedAt: '2026-11-29T12:00:00.000Z',
    },
    counts: {
      profileId: 7,
      name: 'Enterprise buyers',
      audience: 100,
      enriched: 80,
      overrides: 2,
      high: 35,
      medium: 15,
      low: 10,
      unknown: 10,
      stale: 10,
      unscored: 20,
    },
    trend: [
      { start: '2026-01-01T00:00:00.000Z', enriched: 0, high: 0, medium: 0, low: 0, unknown: 0, stale: 0 },
      { start: '2026-04-01T00:00:00.000Z', enriched: 20, high: 8, medium: 4, low: 4, unknown: 2, stale: 2 },
      { start: '2026-07-01T00:00:00.000Z', enriched: 30, high: 15, medium: 6, low: 4, unknown: 3, stale: 2 },
      { start: '2026-10-01T00:00:00.000Z', enriched: 30, high: 12, medium: 5, low: 2, unknown: 5, stale: 6 },
    ],
    focusDiagnostics: [
      {
        factKey: 'roles',
        label: 'Roles',
        type: 'multi',
        scope: 'person',
        targetOptions: [{ key: 'cto', label: 'CTO' }],
        coverage: { enriched: 120, known: 100, unknown: 15, notSearched: 5 },
        comparison: { targetMatched: 40, targetBase: 50, restMatched: 30, restBase: 70 },
      },
    ],
    ...overrides,
  };
}

const sampleConfig: ConfigStateView = {
  published: {
    version: 1,
    publishedAt: '2026-11-29T12:00:00.000Z',
    publishedBy: { id: 1, email: 'owner@acme.example' },
    config: {
      project: { summary: 'Orbit' },
      alternatives: [],
      instructions: 'Be concise.',
      subagents: { crawl: { model: 'sonnet' }, decision: { model: 'sonnet' }, parallel: 5, web_search: false },
      facts: [
        {
          key: 'roles',
          label: 'Roles',
          type: 'multi',
          scope: 'person',
          description: 'Roles',
          options: [{ key: 'cto', label: 'CTO' }],
        },
      ],
    },
  },
  draft: null,
  draftRevision: 0,
  versions: [],
  publishedFacts: [],
  removedFacts: [],
  removedOptions: [],
  profiles: [
    {
      id: 7,
      version: 2,
      name: 'Enterprise buyers',
      description: 'CTOs and VP Eng',
      focus: [{ fact_key: 'roles', option_key: 'cto' }],
      displayOrder: 0,
      archivedAt: null,
      publishedAt: '2026-11-29T12:00:00.000Z',
      publishedBy: null,
    },
    {
      id: 8,
      version: 1,
      name: 'Archived persona',
      description: 'Old target',
      focus: [{ fact_key: 'roles', option_key: 'cto' }],
      displayOrder: 1,
      archivedAt: '2026-11-30T12:00:00.000Z',
      publishedAt: '2026-11-28T12:00:00.000Z',
      publishedBy: null,
    },
  ],
  profilesRevision: 1,
  compareRepos: [],
  highlightedReports: null,
};

function renderWithProviders(
  node: ReactElement,
  client: QueryClient,
  project: ProjectView = makeProject(),
  isDemo = false,
): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <I18nProvider i18n={i18n}>
        <ProjectContext.Provider value={{ slug: project.slug, project, projects: [], about: undefined, isDemo }}>
          {node}
        </ProjectContext.Provider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const ownerMember: MemberView = { id: 1, email: 'owner@acme.example', role: 'owner', isRoot: true, locale: 'en' };
const regularMember: MemberView = { id: 2, email: 'member@acme.example', role: 'member', isRoot: false, locale: 'en' };

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

describe('T18.30 ProfilePage, sidebar & redirects (#150)', () => {
  it('T18.30 renders header, version, 6-level distribution (without description or focus pills), quarterly trend, BigInt focus index and inline shortlist reason', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(meQuery.queryKey, ownerMember);
    client.setQueryData(aboutQuery.queryKey, { version: '1.0.0', checkForUpdates: false, fixture: null });
    client.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    client.setQueryData(profileDetailQuery('orbit', 7).queryKey, makeDetail());
    const shortlistData: PersonListView = {
      items: [
        {
          personId: 10,
          githubId: 1000,
          login: 'ada',
          name: 'Ada Lovelace',
          emails: [],
          employerName: 'Acme Corp',
          countryCode: 'FR',
          repos: [],
          followers: 120,
          enrichState: 'done',
          suspect: false,
          firstStarredAt: '2026-11-20T10:00:00.000Z',
          labels: [],
          facts: {},
          profiles: {
            '7': { level: 'high', stale: false, reason: 'CTO leading platform migration', source: 'override' },
          },
        },
      ],
      total: 1,
      page: 1,
      pages: 1,
      pageSize: 10,
    };
    const shortlistParams = listQuery({
      filter: { profiles: { '7': { min: 'medium', fresh_only: true } } },
      sort: 'profile:7',
      page: 1,
      page_size: 10,
    });
    client.setQueryData(peopleQuery('orbit', shortlistParams).queryKey, shortlistData);

    const html = renderWithProviders(<ProfilePage profileId={7} />, client);
    expect(html).toContain('Enterprise buyers');
    expect(html).toContain('v2');
    // Score distribution title, stacked bar and Audience CurveCard are removed; only the 6 KPIs stay.
    expect(html).not.toContain('Score distribution');
    expect(html).not.toContain('High 35, Medium 15');
    expect(html).not.toContain('Audience · acme/orbit');
    expect(html).toContain('aria-label="Profile overview"');
    expect(html).toContain('>35<');
    expect(html).toContain('>15<');
    expect(html).toContain('Not scored');
    expect(html).not.toContain('Decision makers (contact:');
    expect(html).not.toContain('Focus:');
    expect(html).toContain('Q1 2026');
    expect(html).toContain('Q4 2026');
    // BigInt index: (40/50) / (30/70) = 0.8 / 0.42857 = 1.866 -> 1.9×
    expect(html).toContain('1.9×');
    expect(html).toContain('CTO leading platform migration');
    expect(html).toContain('Corrected');
    expect(html).toContain('Edit');
    expect(html).toContain('Export CSV');
  });

  it('T18.30 renders dedicated archived state without old data and distinct 404 state for unknown id', async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, retryOnMount: false, refetchOnMount: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    client.setQueryData(meQuery.queryKey, ownerMember);
    client.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    await client
      .fetchQuery({
        queryKey: profileDetailQuery('orbit', 8).queryKey,
        queryFn: () => Promise.reject(new ApiError(404, 'not_found', 'Not found')),
      })
      .catch(() => undefined);

    const archivedHtml = renderWithProviders(<ProfilePage profileId={8} />, client);
    expect(archivedHtml).toContain('profile-archived-state');
    expect(archivedHtml).toContain('This target profile is archived');
    expect(archivedHtml).not.toContain('Archived persona');

    await client
      .fetchQuery({
        queryKey: profileDetailQuery('orbit', 999).queryKey,
        queryFn: () => Promise.reject(new ApiError(404, 'not_found', 'Not found')),
      })
      .catch(() => undefined);
    client.setQueryData(profilesNavQuery('orbit').queryKey, {
      base: 100,
      profiles: [
        {
          profileId: 7,
          name: 'Enterprise buyers',
          high: 35,
          medium: 15,
          low: 10,
          unknown: 10,
          stale: 10,
          unscored: 20,
        },
      ],
    } satisfies ProfileCountsView);

    const notFoundHtml = renderWithProviders(<ProfilePage profileId={999} />, client);
    expect(notFoundHtml).toContain('profile-not-found-state');
    expect(notFoundHtml).toContain('Target profile not found');
    expect(notFoundHtml).toContain('/p/orbit/profiles/7');
  });

  it('T18.30 renders empty_audience, day_one, manual_before_first_done, and empty_slice states and hides content when blockedByLimit', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(meQuery.queryKey, regularMember);
    client.setQueryData(configQuery('orbit').queryKey, sampleConfig);

    // 1. empty_audience
    client.setQueryData(
      profileDetailQuery('orbit', 7).queryKey,
      makeDetail({
        counts: {
          profileId: 7,
          name: 'Enterprise buyers',
          audience: 0,
          enriched: 0,
          overrides: 0,
          high: 0,
          medium: 0,
          low: 0,
          unknown: 0,
          stale: 0,
          unscored: 0,
        },
      }),
    );
    expect(renderWithProviders(<ProfilePage profileId={7} />, client)).toContain('No stargazers synced yet.');

    // 2. day_one
    client.setQueryData(
      profileDetailQuery('orbit', 7).queryKey,
      makeDetail({
        counts: {
          profileId: 7,
          name: 'Enterprise buyers',
          audience: 50,
          enriched: 0,
          overrides: 0,
          high: 0,
          medium: 0,
          low: 0,
          unknown: 0,
          stale: 0,
          unscored: 50,
        },
      }),
    );
    expect(renderWithProviders(<ProfilePage profileId={7} />, client)).toContain('Go to Enrichment');

    // 3. manual_before_first_done
    client.setQueryData(
      profileDetailQuery('orbit', 7).queryKey,
      makeDetail({
        counts: {
          profileId: 7,
          name: 'Enterprise buyers',
          audience: 50,
          enriched: 0,
          overrides: 2,
          high: 2,
          medium: 0,
          low: 0,
          unknown: 0,
          stale: 0,
          unscored: 48,
        },
      }),
    );
    expect(renderWithProviders(<ProfilePage profileId={7} />, client)).toContain('come from manual corrections');

    // 4. blockedByLimit hides everything
    const blockedProject = makeProject({
      limit: { ...makeProject().limit, state: 'free', blockedByLimit: true, used: 501 },
    });
    expect(renderWithProviders(<ProfilePage profileId={7} />, client, blockedProject)).toBe('');
  });

  it('T18.30 ProfilesIndexRedirect redirects to first active profile, to dashboard when empty, and shows error on read failure', async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, retryOnMount: false, refetchOnMount: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    client.setQueryData(profilesNavQuery('orbit').queryKey, {
      base: 10,
      profiles: [{ profileId: 7, name: 'First', high: 2, medium: 1, low: 0, unknown: 0, stale: 0, unscored: 7 }],
    } satisfies ProfileCountsView);
    expect(renderWithProviders(<ProfilesIndexRedirect />, client)).toContain('data-navigate-to="/p/orbit/profiles/7"');

    client.setQueryData(profilesNavQuery('orbit').queryKey, { base: 10, profiles: [] } satisfies ProfileCountsView);
    expect(renderWithProviders(<ProfilesIndexRedirect />, client)).toContain('data-navigate-to="/p/orbit"');

    const errClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, retryOnMount: false, refetchOnMount: false, staleTime: Number.POSITIVE_INFINITY },
      },
    });
    await errClient
      .fetchQuery({
        queryKey: profilesNavQuery('orbit').queryKey,
        queryFn: () => Promise.reject(new ApiError(500, 'unexpected', 'Boom')),
      })
      .catch(() => undefined);
    const errHtml = renderWithProviders(<ProfilesIndexRedirect />, errClient);
    expect(errHtml).not.toContain('data-navigate-to');
    expect(errHtml).toContain('Try again');
  });

  it('T18.30 AppShell sidebar places Target profiles below Dashboard without count badges, offers Create a profile to owner only, and hides section when blockedByLimit', () => {
    mockPathname.current = '/p/orbit/profiles/7';
    const baseProject: ProjectSummaryView = {
      id: 1,
      slug: 'orbit',
      repoGithubId: 200,
      repoOwnerGithubId: 100,
      repoOwnerLogin: 'acme',
      repoFullName: 'acme/orbit',
      onboardingStep: 9,
      mcpServerName: 'gitaudience-orbit',
      agentClient: 'claude',
      blockedByLimit: false,
      createdAt: '2026-11-29T12:00:00.000Z',
    };
    const renderShell = (opts: {
      role: 'owner' | 'member';
      profiles: ProfileCountsView['profiles'];
      blockedByLimit?: boolean;
      demo?: boolean;
    }) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const shellMember: MemberView = opts.role === 'owner' ? ownerMember : regularMember;
      client.setQueryData(meQuery.queryKey, shellMember);
      client.setQueryData(aboutQuery.queryKey, {
        version: '1.0.0',
        checkForUpdates: false,
        fixture:
          opts.demo === true
            ? { scenario: 'demo', seed: 1, now: '2026-11-29T12:00:00.000Z', stage: 'full', generator_version: 1 }
            : null,
      });
      client.setQueryData(projectsQuery.queryKey, {
        projects: [{ ...baseProject, blockedByLimit: opts.blockedByLimit === true }],
      });
      client.setQueryData(profilesNavQuery('orbit').queryKey, {
        base: 50,
        profiles: opts.profiles,
      } satisfies ProfileCountsView);
      return renderToStaticMarkup(
        <QueryClientProvider client={client}>
          <I18nProvider i18n={i18n}>
            <AppShell />
          </I18nProvider>
        </QueryClientProvider>,
      );
    };

    // Populated: placed between Dashboard and Audience overlap, without count badges
    const html = renderShell({
      role: 'owner',
      profiles: [
        { profileId: 7, name: 'Enterprise buyers', high: 3, medium: 2, low: 1, unknown: 0, stale: 4, unscored: 40 },
        { profileId: 8, name: 'Zero match profile', high: 0, medium: 0, low: 5, unknown: 0, stale: 2, unscored: 43 },
      ],
    });
    expect(html.indexOf('Dashboard')).toBeLessThan(html.indexOf('nav-profiles-section'));
    expect(html.indexOf('nav-profiles-section')).toBeLessThan(html.indexOf('Audience overlap'));
    expect(html).toContain('nav-profile-7');
    expect(html).toContain('nav-profile-8');
    expect(html).not.toContain('nav-profile-badge-7');
    expect(html).not.toContain('nav-profile-badge-8');

    // 0 active profiles: owner outside demo gets Create a profile; member & demo hide section
    expect(renderShell({ role: 'owner', profiles: [] })).toContain('nav-create-profile');
    expect(renderShell({ role: 'member', profiles: [] })).not.toContain('nav-profiles-section');
    expect(renderShell({ role: 'owner', profiles: [], demo: true })).not.toContain('nav-profiles-section');

    // blockedByLimit: section explicitly hidden even if cached
    expect(
      renderShell({
        role: 'owner',
        blockedByLimit: true,
        profiles: [
          { profileId: 7, name: 'Enterprise buyers', high: 3, medium: 2, low: 0, unknown: 0, stale: 0, unscored: 45 },
        ],
      }),
    ).not.toContain('nav-profiles-section');
  });

  it('T18.30 localizes trend aria-label and decimal separators in French while keeping technical CSS widths', () => {
    mockLocale.current = 'fr';
    try {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      client.setQueryData(meQuery.queryKey, ownerMember);
      client.setQueryData(aboutQuery.queryKey, { version: '1.0.0', checkForUpdates: false, fixture: null });
      client.setQueryData(configQuery('orbit').queryKey, sampleConfig);
      client.setQueryData(profileDetailQuery('orbit', 7).queryKey, makeDetail());

      const html = renderWithProviders(<ProfilePage profileId={7} />, client);
      expect(html).toContain('T4 2026');
      expect(html).toContain('12 Forte, 5 Moyenne / 30');
      expect(html).not.toContain('12 High, 5 Medium');
      // Localized French decimal comma for index (1,9×) and quarterly deltas (+10,0 pts / -13,3 pts)
      expect(html).toContain('1,9×');
      expect(html).toContain('+10,0 pts');
      expect(html).toContain('-13,3 pts');
      // CSS percentage widths keep technical dot notation
      expect(html).toContain('width:40.0%');
      expect(html).not.toContain('width:40,0%');
    } finally {
      mockLocale.current = 'en';
    }
  });

  it('T18.30 ProfileCompaniesCard avoids false empty state on out-of-bounds page and shows empty state only when total is 0', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(aboutQuery.queryKey, { version: '1.0.0', checkForUpdates: false, fixture: null });
    client.setQueryData(configQuery('orbit').queryKey, sampleConfig);

    const outOfBoundsHtml = renderWithProviders(
      <ProfileCompaniesCard
        slug="orbit"
        slice="high_medium"
        companiesLinkSearch={{ profile: 7 }}
        list={{ items: [], total: 8, page: 2, pageSize: 10 }}
        isPending={false}
        isFetching={false}
        error={null}
        onRetry={() => undefined}
        publishedFacts={sampleConfig.published?.config.facts ?? []}
        page={2}
        pageSize={10}
        onPage={() => undefined}
        onPageSizeChange={() => undefined}
        onSelectCompany={() => undefined}
      />,
      client,
    );
    expect(outOfBoundsHtml).not.toContain('No identified company matches this slice and these filters.');
    expect(outOfBoundsHtml).toContain('Loading');

    const trulyEmptyHtml = renderWithProviders(
      <ProfileCompaniesCard
        slug="orbit"
        slice="high_medium"
        companiesLinkSearch={{ profile: 7 }}
        list={{ items: [], total: 0, page: 1, pageSize: 10 }}
        isPending={false}
        isFetching={false}
        error={null}
        onRetry={() => undefined}
        publishedFacts={sampleConfig.published?.config.facts ?? []}
        page={1}
        pageSize={10}
        onPage={() => undefined}
        onPageSizeChange={() => undefined}
        onSelectCompany={() => undefined}
      />,
      client,
    );
    expect(trulyEmptyHtml).toContain('No identified company matches this slice and these filters.');
  });
});
