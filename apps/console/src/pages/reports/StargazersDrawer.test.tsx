import type { PeopleFilter, ProjectView } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedDrawerProps: Array<Record<string, unknown>> = [];
const capturedConfigThemes: Array<Record<string, unknown>> = [];
const capturedLinkButtons: Array<Record<string, unknown>> = [];
const apiPeopleSpy = vi.fn();
const apiEnrichmentSpy = vi.fn();

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  const raw =
    'raw' in input
      ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
      : (input.message ?? '');
  if (raw === '[email removed]') return '[adresse retirée]';
  return raw;
}

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd');
  return {
    ...actual,
    ConfigProvider: ({ theme, children }: { theme?: Record<string, unknown>; children?: ReactNode }) => {
      if (theme !== undefined) capturedConfigThemes.push(theme);
      return <>{children}</>;
    },
    Drawer: (props: Record<string, unknown>) => {
      capturedDrawerProps.push(props);
      return (
        <div data-mock-drawer="" data-open={String(props.open)}>
          <div data-drawer-title="">{props.title as ReactNode}</div>
          <div data-drawer-extra="">{props.extra as ReactNode}</div>
          <div data-drawer-body="">{props.children as ReactNode}</div>
        </div>
      );
    },
  };
});

vi.mock('../../components/LinkButton.js', () => ({
  LinkButton: (props: Record<string, unknown>) => {
    capturedLinkButtons.push(props);
    return (
      <a data-mock-link-button="" href={String(props.to)}>
        {props.children as ReactNode}
      </a>
    );
  },
}));

vi.mock('../../api/v17.js', () => ({
  api: {
    people: (...args: unknown[]) => apiPeopleSpy(...args),
    enrichment: (...args: unknown[]) => apiEnrichmentSpy(...args),
    config: vi.fn(),
    compareRepos: vi.fn(),
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
  useNavigate: () => () => undefined,
}));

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

import { canonicalFilterKey } from '../../people/list.js';
import { ProjectContext } from '../../projects/context.js';
import { compareReposQueryKey, configQuery, projectQueryKey } from '../../projects/queries.js';
import {
  clampDrawerPage,
  refreshOverlapAfterStaleSlice,
  StargazersDrawer,
  type StargazersSlice,
} from './StargazersDrawer.js';

function makeProjectView(blockedByLimit = false): ProjectView {
  return {
    id: 1,
    slug: 'orbit',
    repoGithubId: 100,
    repoOwnerGithubId: 50,
    repoOwnerLogin: 'acme',
    repoFullName: 'acme/orbit',
    stargazerCountApi: 500,
    onboardingStep: 9,
    aiGoals: ['customers'],
    enrichmentPhase: 'open',
    mcpServerName: 'ga-orbit',
    agentClient: 'claude',
    mcpServerNameChangedAt: null,
    highlightedReports: null,
    subagentToolsCheckedAt: null,
    subagentMode: null,
    subagentToolsMissingAt: null,
    githubAppConnected: true,
    lastRun: null,
    limit: {
      state: blockedByLimit ? 'free' : 'unlimited',
      reason: blockedByLimit ? null : 'badge',
      used: blockedByLimit ? 520 : 120,
      limit: 500,
      blockedByLimit,
      canTrim: blockedByLimit,
    },
    createdAt: '2026-11-01T00:00:00.000Z',
  };
}

function renderDrawer(slice: StargazersSlice | null, options: { blockedByLimit?: boolean; isDemo?: boolean } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const project = makeProjectView(options.blockedByLimit ?? false);
  const html = renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <ProjectContext.Provider
          value={{
            slug: 'orbit',
            project,
            projects: [],
            about: undefined,
            isDemo: options.isDemo ?? false,
          }}
        >
          <StargazersDrawer slice={slice} onClose={() => undefined} />
        </ProjectContext.Provider>
      </QueryClientProvider>
    </I18nProvider>,
  );
  return { html, qc };
}

describe('T18.27 StargazersDrawer — motion-off preview drawer (#130)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  beforeEach(() => {
    capturedDrawerProps.length = 0;
    capturedConfigThemes.length = 0;
    capturedLinkButtons.length = 0;
    apiPeopleSpy.mockReset();
    apiEnrichmentSpy.mockReset();
  });

  it('T18.27 keeps Drawer shell mounted when closed with zero /people and /enrichment queries', () => {
    const { html } = renderDrawer(null);
    expect(html).toContain('data-open="false"');
    expect(capturedDrawerProps).toHaveLength(1);
    const props = capturedDrawerProps[0];
    expect(props?.open).toBe(false);
    expect(props?.destroyOnHidden).toBe(true);
    expect(props?.size).toBe('min(1160px, 92vw)');
    expect(props?.width).toBeUndefined();
    expect(props?.closable).toEqual({ 'aria-label': 'Close' });
    expect(props?.motion).toEqual({ motionAppear: false, motionEnter: false, motionLeave: false });
    expect(props?.maskMotion).toEqual({ motionAppear: false, motionEnter: false, motionLeave: false });
    expect(props?.['aria-label']).toBeUndefined();
    expect(props?.children).toBeNull();
    expect(capturedConfigThemes).toContainEqual({ token: { motion: false } });
    expect(apiPeopleSpy).not.toHaveBeenCalled();
    expect(apiEnrichmentSpy).not.toHaveBeenCalled();
  });

  it('T18.27 opens with E21-scrubbed title, matching PeopleFilter on Open in Stargazers LinkButton, canonical sliceKey, and fixed first_star sort', () => {
    const filter: PeopleFilter = {
      facts: { roles: { values: ['founder'] } },
      repos: { mode: 'all', ids: [10] },
    };
    const { html } = renderDrawer({
      title: 'Tools: [email removed]',
      subtitle: 'orbit ∩ beacon',
      filter,
    });
    expect(html).toContain('data-open="true"');
    expect(html).toContain('Tools: [adresse retirée]');
    expect(html).not.toContain('[email removed]');
    expect(html).toContain('orbit ∩ beacon');
    expect(html).toContain('Open in Stargazers');

    // Body is keyed by canonicalFilterKey so switching slices resets page=1 without cross-slice placeholder flash.
    const bodyEl = capturedDrawerProps[0]?.children as { key?: string } | null | undefined;
    expect(bodyEl?.key).toBe(canonicalFilterKey(filter));

    expect(capturedLinkButtons).toHaveLength(1);
    expect(capturedLinkButtons[0]?.to).toBe('/p/$slug/stargazers');
    expect(capturedLinkButtons[0]?.params).toEqual({ slug: 'orbit' });
    expect(capturedLinkButtons[0]?.search).toEqual({ filter });

    // Canonical sliceKey is invariant to key order and produces distinct keys for distinct filters.
    expect(
      canonicalFilterKey({
        repos: { mode: 'all', ids: [10] },
        facts: { roles: { values: ['founder'] } },
      }),
    ).toBe(canonicalFilterKey(filter));
    expect(
      canonicalFilterKey({
        facts: { roles: { values: ['cto'] } },
        repos: { mode: 'all', ids: [10] },
      }),
    ).not.toBe(canonicalFilterKey(filter));

    // Never queries /enrichment in preview mode.
    expect(apiEnrichmentSpy).not.toHaveBeenCalled();
  });

  it('T18.27 forces Drawer closed and unmounts body when project.limit.blockedByLimit is true', () => {
    const filter: PeopleFilter = { repos: { mode: 'all', ids: [10] } };
    renderDrawer({ title: 'Founder', subtitle: 'orbit ∩ beacon', filter }, { blockedByLimit: true });
    expect(capturedDrawerProps[0]?.open).toBe(false);
    expect(capturedDrawerProps[0]?.children).toBeNull();
  });

  it('T18.27 clamps page to data.pages when page > data.pages and invalidates config, compareRepos and reports on stale 400 refresh', async () => {
    expect(clampDrawerPage(3, { items: [], total: 80, page: 3, pageSize: 50, pages: 2 })).toBe(2);
    expect(clampDrawerPage(1, { items: [], total: 0, page: 1, pageSize: 50, pages: 0 })).toBe(1);
    expect(clampDrawerPage(2, { items: [], total: 100, page: 2, pageSize: 50, pages: 2 })).toBe(2);

    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    await refreshOverlapAfterStaleSlice(qc, 'orbit');
    expect(spy).toHaveBeenCalledWith({ queryKey: configQuery('orbit').queryKey });
    expect(spy).toHaveBeenCalledWith({ queryKey: compareReposQueryKey('orbit') });
    expect(spy).toHaveBeenCalledWith({ queryKey: [...projectQueryKey('orbit'), 'reports'] });
  });
});
