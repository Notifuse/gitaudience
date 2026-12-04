import type { ProjectView, ReviewItem } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedDrawerProps: Array<Record<string, unknown>> = [];
const apiEnrichmentSpy = vi.fn();

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  return 'raw' in input
    ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
    : (input.message ?? '');
}

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd');
  return {
    ...actual,
    ConfigProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Drawer: (props: Record<string, unknown>) => {
      capturedDrawerProps.push(props);
      return (
        <div data-mock-drawer="" data-open={String(props.open)}>
          <div data-drawer-title="">{props.title as ReactNode}</div>
          <div data-drawer-body="">{props.children as ReactNode}</div>
        </div>
      );
    },
  };
});

vi.mock('../../components/LinkButton.js', () => ({
  LinkButton: ({ children }: { children?: ReactNode }) => <span data-mock-link-button="">{children}</span>,
}));

vi.mock('../../api/v17.js', () => ({
  api: { enrichment: (...args: unknown[]) => apiEnrichmentSpy(...args) },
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
  Plural: ({ value, other }: { value: number; other?: string }) => (other ?? '').replace('#', String(value)),
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { ProjectContext } from '../../projects/context.js';
import { ReviewDrawer } from './ReviewPage.js';

function makeProjectView(blockedByLimit: boolean): ProjectView {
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

const item: ReviewItem = {
  enrichmentId: 7,
  personId: 2,
  login: 'lena',
  createdAt: '2026-11-23T10:00:00.000Z',
  modelDeclared: null,
  summary: 'CTO.',
  agentReasons: ['low_confidence'],
  serverReasons: [],
};

function renderReviewDrawer(blockedByLimit: boolean): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <ProjectContext.Provider
          value={{
            slug: 'orbit',
            project: makeProjectView(blockedByLimit),
            projects: [],
            about: undefined,
            isDemo: false,
          }}
        >
          <ReviewDrawer
            slug="orbit"
            items={[item]}
            openId={item.enrichmentId}
            fixture={false}
            isDemo={false}
            canReview
            canRelaunch
            deciding={new Set()}
            onOpen={() => undefined}
            onDecide={() => undefined}
          />
        </ProjectContext.Provider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('ReviewDrawer — case drawer of À revoir (fiche 15, identite-graphique §4.10, #131, #132)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  beforeEach(() => {
    capturedDrawerProps.length = 0;
    apiEnrichmentSpy.mockReset();
  });

  it('opens the case of openId in a motion-off drawer sized with size, its shell kept mounted (destroyOnHidden)', () => {
    const html = renderReviewDrawer(false);
    expect(html).toContain('data-open="true"');
    expect(html).toContain('@lena');
    const props = capturedDrawerProps[0];
    expect(props?.open).toBe(true);
    expect(props?.destroyOnHidden).toBe(true);
    expect(props?.size).toBe('min(720px, 92vw)');
    expect(props?.width).toBeUndefined();
    expect(props?.motion).toEqual({ motionAppear: false, motionEnter: false, motionLeave: false });
  });

  it('closes, with nothing of the case shown, when the project becomes blocked by the limit', () => {
    const html = renderReviewDrawer(true);
    expect(capturedDrawerProps).toHaveLength(1);
    expect(capturedDrawerProps[0]?.open).toBe(false);
    expect(capturedDrawerProps[0]?.children).toBeNull();
    expect(html).not.toContain('@lena');
    expect(apiEnrichmentSpy).not.toHaveBeenCalled();
  });
});
