import { type CompareRepoView, type ConfigStateView, errorCatalog, type PersonListView } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/client.js';
import { projectQuery, projectsQuery } from '../../projects/queries.js';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params }: { children?: ReactNode; to?: string; params?: Record<string, string> }) => {
    let href = to ?? '#';
    if (params !== undefined) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, v);
    }
    return <a href={href}>{children}</a>;
  },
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

import { invalidateProjectLimit, StargazersTable } from './StargazersTable.js';

const sampleConfig: ConfigStateView = {
  published: {
    version: 1,
    publishedAt: '2026-11-29T12:00:00.000Z',
    publishedBy: { id: 1, email: 'owner@acme.example' },
    config: {
      project: { summary: 'Test product' },
      alternatives: [],
      instructions: 'Be concise.',
      subagents: {
        crawl: { model: 'sonnet' },
        decision: { model: 'sonnet' },
        parallel: 5,
        web_search: false,
      },
      facts: [
        {
          key: 'roles',
          label: 'Roles',
          type: 'multi',
          scope: 'person',
          description: 'Roles',
          options: [{ key: 'founder', label: 'Founder / indie' }],
        },
        {
          key: 'seniority',
          label: 'Seniority',
          type: 'choice',
          scope: 'person',
          description: 'Seniority',
          options: [{ key: 'senior', label: 'Senior' }],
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
  profiles: [],
  profilesRevision: 0,
  compareRepos: [],
  highlightedReports: null,
};

const sampleCompareRepos: CompareRepoView[] = [
  {
    id: 10,
    fullName: 'other/beacon',
    githubId: 1001,
    githubRepoId: 2001,
    lookupPending: false,
    stargazerCount: 1200,
    description: 'Beacon',
    overlapCount: 42,
    overlap: { starred: 42, listsRead: 100, audience: 120 },
  },
];

const sampleList: PersonListView = {
  items: [
    {
      personId: 7,
      githubId: 700,
      login: 'secretlogin',
      name: 'Alice Martin',
      emails: ['alice@acme.example'],
      employerName: 'Acme Corp',
      countryCode: 'FR',
      repos: [10],
      followers: 420,
      enrichState: 'done',
      suspect: false,
      firstStarredAt: '2026-11-20T10:00:00.000Z',
      labels: ['vip'],
      facts: {
        roles: { state: 'known', value: ['founder'] },
        seniority: { state: 'known', value: 'senior' },
      },
      profiles: { '1': { level: 'high', stale: false, reason: null, source: 'agent' } },
    },
    {
      personId: 8,
      githubId: 800,
      login: 'namelesslogin',
      name: null,
      emails: [],
      employerName: null,
      countryCode: null,
      repos: [10],
      followers: 12,
      enrichState: 'pending',
      suspect: false,
      firstStarredAt: '2026-11-21T10:00:00.000Z',
      labels: [],
      facts: {},
      profiles: {},
    },
  ],
  total: 2,
  page: 1,
  pageSize: 50,
  pages: 1,
};

function renderTable(node: ReactElement): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>{node}</QueryClientProvider>
    </I18nProvider>,
  );
}

describe('T18.27 StargazersTable — full mode vs preview mode (#130)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  it('T18.27 renders bulk selection and sortedBy columns in full mode, and omits both in preview mode', () => {
    const fullHtml = renderTable(
      <StargazersTable
        mode="full"
        slug="orbit"
        isDemo={false}
        data={sampleList}
        isError={false}
        error={null}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
        sortedBy={{ id: 1, name: 'Buyer' }}
        selection={{
          selected: new Set(),
          allSelected: false,
          ready: true,
          busy: false,
          allChecked: false,
          onToggleAll: () => undefined,
          onToggleRow: () => undefined,
        }}
        onClearFilters={() => undefined}
        onClearAll={() => undefined}
      />,
    );
    expect(fullHtml).toContain('aria-label="Select all"');
    expect(fullHtml).toContain('Score: Buyer');
    expect(fullHtml).toContain('Alice Martin');
    expect(fullHtml).toContain('@secretlogin');
    expect(fullHtml).toContain('href="/p/orbit/people/7"');

    const previewHtml = renderTable(
      <StargazersTable
        mode="preview"
        slug="orbit"
        isDemo={false}
        data={sampleList}
        isError={false}
        error={null}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{ repos: { mode: 'all', ids: [10] } }}
        config={sampleConfig}
        compared={sampleCompareRepos}
        onCloseAndRefresh={() => undefined}
      />,
    );
    expect(previewHtml).not.toContain('Select all');
    expect(previewHtml).not.toContain('Score:');
    expect(previewHtml).toContain('Alice Martin');
    expect(previewHtml).toContain('@secretlogin');
    expect(previewHtml).toContain('href="/p/orbit/people/7"');
    expect(previewHtml).toContain('aria-label="other/beacon"');
  });

  it('T18.27 / T23.22 masks all @logins and renders nameless person as "No name" in demo mode', () => {
    const html = renderTable(
      <StargazersTable
        mode="preview"
        slug="n8n"
        isDemo
        data={sampleList}
        isError={false}
        error={null}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{ repos: { mode: 'all', ids: [10] } }}
        config={sampleConfig}
        compared={sampleCompareRepos}
        onCloseAndRefresh={() => undefined}
      />,
    );
    expect(html).toContain('Alice Martin');
    expect(html).toContain('No name');
    expect(html).not.toContain('secretlogin');
    expect(html).not.toContain('namelesslogin');
    expect(html).not.toContain('avatars.githubusercontent.com');
    expect(html).not.toContain('github.com');
  });

  it('T18.27 renders dedicated empty state without Clear the filters in preview mode, while keeping Clear the filters in full mode', () => {
    const emptyData: PersonListView = { items: [], total: 0, page: 1, pageSize: 50, pages: 0 };

    const previewHtml = renderTable(
      <StargazersTable
        mode="preview"
        slug="orbit"
        isDemo={false}
        data={emptyData}
        isError={false}
        error={null}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
        onCloseAndRefresh={() => undefined}
      />,
    );
    expect(previewHtml).toContain('No stargazer matches this slice.');
    expect(previewHtml).not.toContain('Clear the filters');

    const fullHtml = renderTable(
      <StargazersTable
        mode="full"
        slug="orbit"
        isDemo={false}
        data={emptyData}
        isError={false}
        error={null}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
        onClearFilters={() => undefined}
        onClearAll={() => undefined}
      />,
    );
    expect(fullHtml).toContain('No results for this search and these filters.');
    expect(fullHtml).toContain('Clear the filters');
  });

  it('T18.27 renders dedicated 400 validation notice with Close and refresh (no Clear all) in preview mode', () => {
    const validationErr = new ApiError(400, 'validation');

    const previewHtml = renderTable(
      <StargazersTable
        mode="preview"
        slug="orbit"
        isDemo={false}
        data={undefined}
        isError
        error={validationErr}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
        onCloseAndRefresh={() => undefined}
      />,
    );
    expect(previewHtml).toContain(
      'This view is no longer up to date with the current configuration or comparison repositories.',
    );
    expect(previewHtml).toContain('Close and refresh');
    expect(previewHtml).not.toContain('Clear all');

    const fullHtml = renderTable(
      <StargazersTable
        mode="full"
        slug="orbit"
        isDemo={false}
        data={undefined}
        isError
        error={validationErr}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
        onClearFilters={() => undefined}
        onClearAll={() => undefined}
      />,
    );
    expect(fullHtml).toContain('The configuration has changed: this filter or sort is no longer valid.');
    expect(fullHtml).toContain('Clear all');
  });

  it('T18.27 displays errorMessage(error, locale) on 403 project_limit_exceeded and invalidates projectQuery and projectsQuery', async () => {
    const limitErr = new ApiError(403, 'project_limit_exceeded');
    const html = renderTable(
      <StargazersTable
        mode="preview"
        slug="orbit"
        isDemo={false}
        data={undefined}
        isError
        error={limitErr}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
        onCloseAndRefresh={() => undefined}
      />,
    );
    expect(html).toContain(errorCatalog.project_limit_exceeded.message.en);

    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    await invalidateProjectLimit(qc, 'orbit');
    expect(spy).toHaveBeenCalledWith({ queryKey: projectQuery('orbit').queryKey });
    expect(spy).toHaveBeenCalledWith({ queryKey: projectsQuery.queryKey });
  });

  it('hides pagination controls when the table fits on a single page and shows them across multiple pages', () => {
    const singlePageHtml = renderTable(
      <StargazersTable
        mode="preview"
        slug="orbit"
        isDemo={false}
        data={{ ...sampleList, total: 1, pageSize: 50 }}
        isError={false}
        error={null}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
      />,
    );
    expect(singlePageHtml).toContain('1–1 of 1 · suspects excluded');
    expect(singlePageHtml).toContain('aria-label="other/beacon"');
    expect(singlePageHtml).not.toContain('aria-label="Pages"');
    expect(singlePageHtml).not.toContain('Previous page');

    const multiPageHtml = renderTable(
      <StargazersTable
        mode="preview"
        slug="orbit"
        isDemo={false}
        data={{ ...sampleList, total: 51, pageSize: 50 }}
        isError={false}
        error={null}
        onRetry={() => undefined}
        page={1}
        onPage={() => undefined}
        filter={{}}
        config={sampleConfig}
        compared={sampleCompareRepos}
      />,
    );
    expect(multiPageHtml).toContain('aria-label="Pages"');
    expect(multiPageHtml).toContain('Next page');
  });
});
