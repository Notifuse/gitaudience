import type { GithubAppsListView, MemberView, ProjectListView } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
  useNavigate: () => vi.fn(),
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

import { meQuery } from '../../auth/session.js';
import { githubAppsQuery, projectsQuery } from '../../projects/queries.js';
import { NewProjectPage } from './NewProjectPage.js';

const owner: MemberView = {
  id: 1,
  email: 'owner@example.test',
  role: 'owner',
  isRoot: true,
  locale: 'en',
};

function renderPage(appsData: GithubAppsListView, projectsData: ProjectListView = { projects: [] }): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(meQuery.queryKey, owner);
  qc.setQueryData(githubAppsQuery.queryKey, appsData);
  qc.setQueryData(projectsQuery.queryKey, projectsData);
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <NewProjectPage />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('NewProjectPage — step 1 empty cache, refresh button and intendedRepo notice (T21.14)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('T21.14 keeps the refresh action inside the missing-repo warning and the missing-repo notice visible when a ready App has a selected installation with an empty repository cache', () => {
    const store = new Map<string, string>([
      ['gitaudience.intendedRepo', JSON.stringify({ repo: 'acme/wanted', personal: false })],
    ]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });

    const html = renderPage({
      apps: [
        {
          id: 1,
          ownerLogin: 'acme',
          ownerType: 'organization',
          status: 'ready',
          ownerGithubId: 900_001,
          appId: 424242,
          slug: 'app-acme',
          htmlUrl: 'https://github.com/apps/app-acme',
          installUrl: 'https://github.com/apps/app-acme/installations/new',
          permissions: { metadata: 'read', contents: 'write' },
          projects: [],
          projectCount: 0,
          alerts: [],
          installations: [
            {
              installationId: 77,
              accountGithubId: 900_001,
              accountLogin: 'acme',
              repositorySelection: 'selected',
              suspended: false,
              repositories: [],
            },
          ],
        },
      ],
    });

    expect(html).toContain('No repository is granted to the GitHub App for acme.');
    expect(html).toContain('I&#x27;ve updated it: refresh');
    expect(html).not.toContain('Refresh from GitHub');
    expect(html).toContain(
      'acme/wanted is not in the granted repositories yet. Add it to the GitHub App installation, or pick another repository below.',
    );
  });

  it('T21.14 hides the missing-repo notice while the ready App has no installation yet, while offering the refresh next to Install on GitHub', () => {
    const store = new Map<string, string>([
      ['gitaudience.intendedRepo', JSON.stringify({ repo: 'acme/wanted', personal: false })],
    ]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });

    const html = renderPage({
      apps: [
        {
          id: 1,
          ownerLogin: 'acme',
          ownerType: 'organization',
          status: 'ready',
          ownerGithubId: 900_001,
          appId: 424242,
          slug: 'app-acme',
          htmlUrl: 'https://github.com/apps/app-acme',
          installUrl: 'https://github.com/apps/app-acme/installations/new',
          permissions: { metadata: 'read', contents: 'write' },
          projects: [],
          projectCount: 0,
          alerts: [],
          installations: [],
        },
      ],
    });

    expect(html).toContain('I&#x27;ve installed it: refresh');
    expect(html).not.toContain('Refresh from GitHub');
    expect(html).not.toContain('is not in the granted repositories yet');
  });
});
