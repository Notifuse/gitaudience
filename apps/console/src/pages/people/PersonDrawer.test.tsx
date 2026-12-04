import type { ProjectView } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedDrawerProps: Array<Record<string, unknown>> = [];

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
      return <div data-mock-drawer="" data-open={String(props.open)} />;
    },
  };
});

vi.mock('../../components/LinkButton.js', () => ({
  LinkButton: ({ children }: { children?: ReactNode }) => <span data-mock-link-button="">{children}</span>,
}));

vi.mock('../../api/v17.js', () => ({ api: {} }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
  useCanGoBack: () => false,
  useNavigate: () => () => undefined,
  useRouter: () => ({ history: { back: () => undefined } }),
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
import { PersonPage } from './PersonPage.js';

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

function renderPerson(options: { open?: boolean; blockedByLimit?: boolean }): void {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <ProjectContext.Provider
          value={{
            slug: 'orbit',
            project: makeProjectView(options.blockedByLimit ?? false),
            projects: [],
            about: undefined,
            isDemo: false,
          }}
        >
          <PersonPage personId={2} open={options.open} onClose={() => undefined} />
        </ProjectContext.Provider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('Stargazer record drawer (fiche 20, identite-graphique §4.10, #132)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  beforeEach(() => {
    capturedDrawerProps.length = 0;
  });

  it('opens in a motion-off drawer sized with size, whose shell stays mounted (destroyOnHidden) to give the focus back', () => {
    renderPerson({});
    const props = capturedDrawerProps[0];
    expect(props?.open).toBe(true);
    expect(props?.destroyOnHidden).toBe(true);
    expect(props?.size).toBe('min(960px, 92vw)');
    expect(props?.width).toBeUndefined();
    expect(props?.motion).toEqual({ motionAppear: false, motionEnter: false, motionLeave: false });
  });

  it('keeps the shell mounted but closed when the host closes the record (open = false)', () => {
    renderPerson({ open: false });
    expect(capturedDrawerProps).toHaveLength(1);
    expect(capturedDrawerProps[0]?.open).toBe(false);
    expect(capturedDrawerProps[0]?.destroyOnHidden).toBe(true);
  });

  it('closes when the project becomes blocked by the limit', () => {
    renderPerson({ blockedByLimit: true });
    expect(capturedDrawerProps[0]?.open).toBe(false);
  });
});
