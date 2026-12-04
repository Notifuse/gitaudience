import {
  type CompareRepoView,
  type ConfigStateView,
  type FactDistribution,
  type OverlapView,
  type PeopleFilter,
  type ProjectView,
  TOP_REPOS,
} from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { keepPreviousData, QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedTooltips: Array<{
  title: unknown;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: unknown;
}> = [];
const capturedPopovers: Array<{
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  trigger?: unknown;
  placement?: string;
}> = [];

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd');
  return {
    ...actual,
    Tooltip: ({
      title,
      open,
      onOpenChange,
      trigger,
      children,
    }: {
      title?: unknown;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      trigger?: unknown;
      children?: ReactNode;
    }) => {
      capturedTooltips.push({ title, open, onOpenChange, trigger });
      return <span data-mock-tooltip={typeof title === 'string' ? title : ''}>{children}</span>;
    },
    Popover: ({
      open,
      onOpenChange,
      trigger,
      placement,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      trigger?: unknown;
      placement?: string;
      children?: ReactNode;
    }) => {
      capturedPopovers.push({ open, onOpenChange, trigger, placement });
      return <>{children}</>;
    },
    Drawer: ({ open }: { open?: boolean }) => <div data-mock-drawer="" data-open={String(open)} />,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
  useNavigate: () => () => undefined,
}));

vi.mock('../../components/LinkButton.js', () => ({
  LinkButton: ({ children, to, search }: { children?: ReactNode; to?: string; search?: { filter?: unknown } }) => {
    const query = search?.filter === undefined ? '' : `?filter=${encodeURIComponent(JSON.stringify(search.filter))}`;
    return <a href={`${to ?? ''}${query}`}>{children}</a>;
  },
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

import { ProjectContext } from '../../projects/context.js';
import * as projectQueries from '../../projects/queries.js';
import {
  aboutQuery,
  compareReposQueryKey,
  configQuery,
  factReportQuery,
  overlapQuery,
  topReposQuery,
} from '../../projects/queries.js';
import { OverlapPage } from './OverlapPage.js';
import { OverlapRoles, TopRepos } from './overlap-sections.js';
import { FactCard } from './ui.js';

const sampleProject: ProjectView = {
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
    state: 'unlimited',
    reason: 'badge',
    used: 120,
    limit: 500,
    blockedByLimit: false,
    canTrim: false,
  },
  createdAt: '2026-11-01T00:00:00.000Z',
};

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
          options: [
            { key: 'founder', label: 'Founder / indie' },
            { key: 'cto', label: 'CTO / tech lead' },
          ],
        },
        {
          key: 'tools',
          label: 'Tools',
          type: 'list',
          scope: 'company',
          description: 'Tools used',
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

function makeCompareRepo(id: number, name: string): CompareRepoView {
  return {
    id,
    fullName: name,
    githubId: 1000 + id,
    githubRepoId: 2000 + id,
    lookupPending: false,
    stargazerCount: 800 + id,
    description: null,
    overlapCount: 20,
    overlap: { starred: 20, listsRead: 100, audience: 120 },
  };
}

const samplePivotRepo: OverlapView['repos'][number] = {
  id: 1,
  mode: 'own',
  fullName: 'acme/orbit',
  githubId: 100,
  publicStars: 500,
  audience: 100,
};

const sampleSelection: NonNullable<OverlapView['selection']> = {
  with: 10,
  total: 40,
  enriched: 35,
  roles: {
    base: 35,
    bars: [
      { kind: 'value', key: 'founder', count: 20 },
      { kind: 'removed', count: 3 },
      { kind: 'unknown', count: 5 },
    ],
  },
  rest: {
    total: 60,
    enriched: 50,
    roles: {
      base: 50,
      bars: [
        { kind: 'value', key: 'founder', count: 15 },
        { kind: 'unknown', count: 10 },
      ],
    },
  },
  people: [],
};

const sampleOverlapView: OverlapView = {
  computedAt: '2026-11-29T12:00:00.000Z',
  pivot: { id: 1, mode: 'own', fullName: 'acme/orbit', githubId: 100 },
  repos: [
    samplePivotRepo,
    { id: 10, mode: 'compare', fullName: 'other/beacon', githubId: 1010, publicStars: 810, audience: 40 },
    { id: 11, mode: 'compare', fullName: 'third/pulsar', githubId: 1011, publicStars: 910, audience: 25 },
  ],
  coverage: { complete: 90, capped: 10, hidden: 5, pending: 0 },
  base: 100,
  pivotBase: 100,
  scale: 1,
  upset: [
    { repos: [1, 10], count: 30 },
    { repos: [1, 10, 11], count: 10 },
  ],
  intersections: [
    { with: 10, count: 40, order: [{ kind: 'other_first', other: 10, count: 40 }] },
    { with: 11, count: 25, order: [{ kind: 'pivot_first', other: 11, count: 25 }] },
    { with: 'all', count: 10, order: [{ kind: 'all_same_week', other: null, count: 10 }] },
  ],
  matrix: [
    {
      row: 1,
      cells: [
        { col: 1, count: 100 },
        { col: 10, count: 40 },
        { col: 11, count: 25 },
      ],
    },
    {
      row: 10,
      cells: [
        { col: 1, count: 40 },
        { col: 10, count: 40 },
        { col: 11, count: null },
      ],
    },
    {
      row: 11,
      cells: [
        { col: 1, count: 25 },
        { col: 10, count: null },
        { col: 11, count: 25 },
      ],
    },
  ],
  selection: sampleSelection,
};

const sampleToolsDistribution: FactDistribution = {
  fact: 'tools',
  type: 'list',
  scope: 'company',
  base: 35,
  not_searched: 0,
  distinct_values: 3,
  computed_at: '2026-11-29T12:00:00.000Z',
  bars: [
    { kind: 'value', key: 'stripe', label: 'Stripe', count: 18 },
    { kind: 'value', key: '[email removed]', label: '[email removed]', count: 4 },
    { kind: 'removed', count: 2 },
    { kind: 'unknown', count: 5 },
  ],
};

function renderWithContext(qc: QueryClient, node: ReactElement): string {
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <ProjectContext.Provider
          value={{
            slug: 'orbit',
            project: sampleProject,
            projects: [],
            about: undefined,
            isDemo: false,
          }}
        >
          {node}
        </ProjectContext.Provider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('T18.27 Overlap retouches — chips, UpSet tooltips, keepPreviousData, dialog triggers (#130)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  beforeEach(() => {
    capturedTooltips.length = 0;
    capturedPopovers.length = 0;
    vi.restoreAllMocks();
  });

  it('T18.27 uses keepPreviousData on overlapQuery', () => {
    expect(overlapQuery('orbit', [10], 10).placeholderData).toBe(keepPreviousData);
  });

  it('T18.27 omits the non-clickable pivot chip in Compared repositories and shows "11 comparison repositories at most." at 11 selected repos', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const eleven = Array.from({ length: 12 }, (_, idx) => makeCompareRepo(10 + idx, `org/cmp-${idx + 1}`));
    const firstElevenIds = eleven.slice(0, 11).map((repo) => repo.id);
    qc.setQueryData(compareReposQueryKey('orbit'), { items: eleven });
    qc.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    qc.setQueryData(overlapQuery('orbit', firstElevenIds, firstElevenIds[0]).queryKey, sampleOverlapView);
    qc.setQueryData(topReposQuery('orbit').queryKey, { computedAt: null, listsRead: 100, repos: [] });

    const html = renderWithContext(qc, <OverlapPage search={{ repos: firstElevenIds }} onSearch={() => undefined} />);

    // Extract the "Compared repositories" bar markup (before the first <section>).
    const chipBar = html.slice(html.indexOf('Compared repositories'), html.indexOf('<section'));
    expect(chipBar).not.toContain('Pivot repository');
    expect(chipBar).not.toContain('>orbit<');
    expect(chipBar).toContain('cmp-1');
    expect(chipBar).toContain('11 comparison repositories at most.');
    expect(chipBar).not.toContain('12 repositories at most.');
  });

  it('T18.27 names every UpSet combination in text (short names joined by « + », « Only X » alone), full names in title, value « count · share » and an 8 px primary bar', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(compareReposQueryKey('orbit'), {
      items: [makeCompareRepo(10, 'other/beacon'), makeCompareRepo(11, 'third/pulsar')],
    });
    qc.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    qc.setQueryData(overlapQuery('orbit', [10, 11], 10).queryKey, {
      ...sampleOverlapView,
      upset: [{ repos: [1], count: 60 }, ...sampleOverlapView.upset],
    });
    qc.setQueryData(topReposQuery('orbit').queryKey, { computedAt: null, listsRead: 100, repos: [] });

    const html = renderWithContext(
      qc,
      <OverlapPage search={{ repos: [10, 11], selected: 10 }} onSearch={() => undefined} />,
    );
    // Row 1: Intersections (left) + Distribution: Roles (right); Row 2: Combinations (left) + People (right), without Matrix, RepoKpis or Distinguish (#149).
    const intersectionsIdx = html.indexOf('Intersections with');
    const rolesIdx = html.indexOf('Distribution: Roles');
    const upsetIdx = html.indexOf('Combinations of repositories');
    const peopleIdx = html.indexOf('People ·');
    expect(intersectionsIdx).toBeGreaterThan(-1);
    expect(rolesIdx).toBeGreaterThan(intersectionsIdx);
    expect(upsetIdx).toBeGreaterThan(rolesIdx);
    expect(peopleIdx).toBeGreaterThan(upsetIdx);
    expect(html).not.toContain('Overlap matrix');
    expect(html).not.toContain('Stars (public number)');
    expect(html).not.toContain('Distribution: Tools');
    expect(html).not.toContain('compared to the rest');

    const intersectionsSection = html.slice(intersectionsIdx, rolesIdx);
    // Link to dashboard pre-filtered on the selected intersection, and denominator methodological note.
    const expectedFilter = encodeURIComponent(JSON.stringify({ repos: { mode: 'all', ids: [10] } }));
    expect(intersectionsSection).toContain(`href="/p/$slug?filter=${expectedFilter}"`);
    expect(intersectionsSection).toContain('public star count');
    expect(intersectionsSection).toContain('capped starred lists');

    const upsetSection = html.slice(upsetIdx, peopleIdx);
    // No scale toggle (« Within orbit | Counts ») on UpSet (#149).
    expect(upsetSection).not.toContain('Counts');
    expect(upsetSection).not.toContain('aria-label="Scale"');

    // No more dot matrix nor column letters.
    expect(upsetSection).not.toContain('data-upset-dot');
    expect(upsetSection).not.toMatch(/role="img" aria-label="[^"]*\/[^"]*"/);

    // One button per observed combination, in the order of the view, named by the combination in text.
    const rows = [...upsetSection.matchAll(/<button[^>]*data-upset-row="([^"]*)"[^>]*>/g)];
    expect(rows.map((row) => row[1])).toEqual(['Only orbit', 'orbit + beacon', 'orbit + beacon + pulsar']);
    expect(rows.map((row) => /aria-label="([^"]*)"/.exec(row[0])?.[1])).toEqual([
      'Only orbit · 60 people · 60.0 %',
      'orbit + beacon · 30 people · 30.0 %',
      'orbit + beacon + pulsar · 10 people · 10.0 %',
    ]);
    for (const row of rows) expect(row[0]).toContain('type="button"');
    const upsetPopovers = capturedPopovers.filter((pop) => pop.placement === 'left');
    const helpPopovers = capturedPopovers.filter((pop) => pop.placement === 'bottomLeft');
    expect(upsetPopovers).toHaveLength(3);
    for (const pop of upsetPopovers) {
      expect(pop.trigger).toEqual(['hover', 'focus']);
      expect(typeof pop.onOpenChange).toBe('function');
    }
    // All 5 Overlap cards expose an InfoPopover (hover/focus) explaining the business question & how it works.
    expect(helpPopovers).toHaveLength(5);
    for (const pop of helpPopovers) {
      expect(pop.trigger).toEqual(['hover', 'focus']);
      expect(typeof pop.onOpenChange).toBe('function');
    }

    // Visible label truncated with ellipsis, the full names in the native title.
    expect(upsetSection).toMatch(
      /<span class="[^"]*truncate[^"]*" title="acme\/orbit \+ other\/beacon \+ third\/pulsar"[^>]*>orbit \+ beacon \+ pulsar<\/span>/,
    );
    expect(upsetSection).toMatch(/title="acme\/orbit"[^>]*>Only orbit<\/span>/);

    // Value « count · share » in tabular figures (share of the 100 pivot stargazers).
    expect(upsetSection).toMatch(/<span class="[^"]*tabular-nums[^"]*">30 · 30(?:\.0)?\s?%<\/span>/);

    // Bar: 8 px high (h-2), right end rounded, primary colour, width relative to the largest row.
    const bars = [...upsetSection.matchAll(/<span class="([^"]*)" data-upset-bar="" style="width:([\d.]+)%"/g)];
    expect(bars.map((bar) => bar[2])).toEqual(['100.00', '50.00', '16.67']);
    for (const bar of bars) {
      expect(bar[1]).toContain('h-2 ');
      expect(bar[1]).toContain('rounded-r-full');
      expect(bar[1]).toContain('bg-primary');
    }
  });

  it('T18.27 keeps only the 10 most frequent combinations in « Repo combinations »', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(compareReposQueryKey('orbit'), {
      items: [makeCompareRepo(10, 'other/beacon'), makeCompareRepo(11, 'third/pulsar')],
    });
    qc.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    // 12 combinations, the smallest first: only the 10 largest are shown, largest first.
    const upset = Array.from({ length: 12 }, (_, index) => ({ repos: [1, 10 + index], count: index + 1 }));
    qc.setQueryData(overlapQuery('orbit', [10, 11], 10).queryKey, { ...sampleOverlapView, upset });
    qc.setQueryData(topReposQuery('orbit').queryKey, { computedAt: null, listsRead: 100, repos: [] });

    const html = renderWithContext(
      qc,
      <OverlapPage search={{ repos: [10, 11], selected: 10 }} onSearch={() => undefined} />,
    );
    const upsetSection = html.slice(html.indexOf('Combinations of repositories'), html.indexOf('People ·'));
    const labels = [...upsetSection.matchAll(/aria-label="([^"]*) · (\d+) people · [^"]*"/g)].map((row) =>
      Number(row[2]),
    );
    expect(labels).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });

  it('T18.27 handles measurable sample extrapolation, githubId === null, "all" filter link, placeholder query sync, and pivot-only empty repos (#149)', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(compareReposQueryKey('orbit'), {
      items: [
        makeCompareRepo(10, 'other/beacon'),
        makeCompareRepo(11, 'third/pulsar'),
        makeCompareRepo(12, 'zero/empty'),
      ],
    });
    qc.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    qc.setQueryData(aboutQuery.queryKey, {
      version: '0.1.0',
      checkForUpdates: false,
      fixture: {
        scenario: 'demo',
        seed: 1,
        now: '2026-11-29T00:00:00Z',
        stage: 'full',
        generator_version: 33,
        sample: { size: 100, total: 2000 },
      },
    });
    // 1. Measurable competitor in sample mode (scale = 20, 40 * 20 = 800 / 1000 = 80.0% of beacon) + zero-star competitor + githubId === null competitor.
    qc.setQueryData(overlapQuery('orbit', [10, 11, 12], 'all').queryKey, {
      ...sampleOverlapView,
      scale: 20,
      repos: [
        samplePivotRepo,
        { id: 10, mode: 'compare' as const, fullName: 'other/beacon', githubId: 1010, publicStars: 1000, audience: 40 },
        { id: 11, mode: 'compare' as const, fullName: 'third/pulsar', githubId: null, publicStars: 910, audience: 0 },
        { id: 12, mode: 'compare' as const, fullName: 'zero/empty', githubId: 1012, publicStars: 0, audience: 0 },
      ],
      intersections: [
        { with: 10, count: 40, order: [] },
        { with: 11, count: 0, order: [] },
        { with: 12, count: 0, order: [] },
        { with: 'all', count: 10, order: [] },
      ],
      // Simulate stale view.selection.with = 10 while query.selected = 'all' -> link must already reflect 'all' ([10, 11, 12])!
      selection: sampleSelection,
    });
    qc.setQueryData(topReposQuery('orbit').queryKey, { computedAt: null, listsRead: 100, repos: [] });

    const html = renderWithContext(
      qc,
      <OverlapPage search={{ repos: [10, 11, 12], selected: 'all' }} onSearch={() => undefined} />,
    );
    const intersectionsSection = html.slice(html.indexOf('Intersections with'), html.indexOf('Distribution: Roles'));
    // Measurable beacon shows extrapolated share (80.0 %) and sample note; pulsar (githubId === null) and empty (publicStars === 0) omit ratio & sample note!
    expect(intersectionsSection).toMatch(/80(?:\.0)?\s?% of beacon/);
    expect(intersectionsSection).toContain('extrapolated from a fictitious sample');
    expect(intersectionsSection).not.toContain('(≈)');
    expect(intersectionsSection).toContain('at 3,000');
    expect(intersectionsSection).toContain('orbit ∩ pulsar');
    expect(intersectionsSection).toContain('orbit ∩ empty');
    expect(intersectionsSection).not.toContain('of pulsar');
    expect(intersectionsSection).not.toContain('of empty');
    const threeFilter = encodeURIComponent(JSON.stringify({ repos: { mode: 'all', ids: [10, 11, 12] } }));
    expect(intersectionsSection).toContain(`href="/p/$slug?filter=${threeFilter}"`);

    // 2. Explicit empty repos (`search={{ repos: [] }}`, pivot alone) hides Intersections, OverlapRoles and OverlapPeople while keeping Combinations (with full pivot-base denominator 105 including 5 hidden starred lists, vs 100 read lists when competitors are selected).
    const pivotOnlyView: OverlapView = {
      ...sampleOverlapView,
      repos: [samplePivotRepo],
      base: 105,
      pivotBase: 105,
      upset: [{ repos: [1], count: 105 }],
      intersections: [],
      selection: null,
    };
    qc.setQueryData(overlapQuery('orbit', [], undefined).queryKey, pivotOnlyView);
    const pivotOnlyHtml = renderWithContext(qc, <OverlapPage search={{ repos: [] }} onSearch={() => undefined} />);
    expect(pivotOnlyHtml).toContain('Combinations of repositories');
    expect(pivotOnlyHtml).toContain('As a share of the 105 stargazers of orbit in the base');
    expect(pivotOnlyHtml).toContain('base of the shares: 105 stargazers in the base');
    expect(pivotOnlyHtml).not.toContain('whose starred list is read');
    expect(pivotOnlyHtml).not.toContain('Intersections with');
    expect(pivotOnlyHtml).not.toContain('Distribution: Roles');
    expect(pivotOnlyHtml).not.toContain('People ·');

    // Reordered `search={{ repos: [11, 10], selected: 'all' }}` still matches `All 3` (`count: 10`, order shown) even when `view.repos` lists `[10, 11]`.
    qc.setQueryData(overlapQuery('orbit', [11, 10], 'all').queryKey, sampleOverlapView);
    const reorderedAllHtml = renderWithContext(
      qc,
      <OverlapPage search={{ repos: [11, 10], selected: 'all' }} onSearch={() => undefined} />,
    );
    const reorderedIntersections = reorderedAllHtml.slice(
      reorderedAllHtml.indexOf('Intersections with'),
      reorderedAllHtml.indexOf('Distribution: Roles'),
    );
    expect(reorderedIntersections).toContain('All 3');
    expect(reorderedIntersections).toContain('Order of the stars · All 3');

    // 3. Real `isPlaceholderData === true` transitions when target query is uncached and pending:
    // (a) Verify `QueryObserver` with `overlapQuery` (`keepPreviousData`) retains the previous view with `isPlaceholderData === true`
    // while the next request is pending.
    const transitionQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    transitionQc.setQueryData(compareReposQueryKey('orbit'), {
      items: [makeCompareRepo(10, 'other/beacon'), makeCompareRepo(11, 'third/pulsar')],
    });
    transitionQc.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    transitionQc.setQueryData(topReposQuery('orbit').queryKey, { computedAt: null, listsRead: 100, repos: [] });
    const initialOpts = overlapQuery('orbit', [10], 10);
    transitionQc.setQueryData(initialOpts.queryKey, sampleOverlapView);
    const pendingOpts = {
      ...overlapQuery('orbit', [10, 11], 'all'),
      queryFn: () => new Promise<OverlapView>(() => undefined),
    };
    const observer = new QueryObserver(transitionQc, initialOpts);
    expect(observer.getOptimisticResult(transitionQc.defaultQueryOptions(initialOpts)).isPlaceholderData).toBe(false);
    const optimisticTransition = observer.getOptimisticResult(transitionQc.defaultQueryOptions(pendingOpts));
    expect(optimisticTransition.isPlaceholderData).toBe(true);
    expect(optimisticTransition.data).toBe(sampleOverlapView);

    // (b) Render `OverlapPage` while target `[10, 11] / 'all'` is uncached and served as placeholderData (`isPlaceholderData === true`):
    // both `Intersections` and `OverlapRoles` receive `aria-busy="true"`, dialog buttons are `disabled`, and `Filter dashboard` already points to `[10, 11]`!
    const realOverlapQuery = projectQueries.overlapQuery;
    const querySpy = vi.spyOn(projectQueries, 'overlapQuery').mockImplementation((slug, repos, selected) => {
      const base = realOverlapQuery(slug, repos, selected);
      if (selected === 'all') {
        return {
          ...base,
          queryFn: () => new Promise<OverlapView>(() => undefined),
          placeholderData: () => sampleOverlapView,
        };
      }
      if (selected === 10 && repos.length === 1 && repos[0] === 10) {
        return {
          ...base,
          queryFn: () => new Promise<OverlapView>(() => undefined),
          placeholderData: () => pivotOnlyView,
        };
      }
      return base;
    });
    transitionQc.removeQueries({ queryKey: realOverlapQuery('orbit', [10], 10).queryKey, exact: true });
    transitionQc.removeQueries({ queryKey: realOverlapQuery('orbit', [10, 11], 'all').queryKey, exact: true });

    const allFilter = encodeURIComponent(JSON.stringify({ repos: { mode: 'all', ids: [10, 11] } }));
    const placeholderAllHtml = renderWithContext(
      transitionQc,
      <OverlapPage search={{ repos: [10, 11], selected: 'all' }} onSearch={() => undefined} />,
    );
    const placeholderLinkStubs = [...placeholderAllHtml.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(placeholderLinkStubs).toContain(`/p/$slug?filter=${allFilter}`);
    expect(placeholderLinkStubs).toContain(`/p/$slug/stargazers?filter=${allFilter}`);
    const busySections = placeholderAllHtml.match(/<section[^>]*aria-busy="true"[^>]*>/g) ?? [];
    expect(busySections.length).toBeGreaterThanOrEqual(3);
    const placeholderRoleBtns = placeholderAllHtml.match(/<button[^>]*aria-haspopup="dialog"[^>]*>/g) ?? [];
    expect(placeholderRoleBtns.length).toBeGreaterThan(0);
    for (const btn of placeholderRoleBtns) expect(btn).toContain('disabled');

    // (c) Leaving pivot-only (`search={{ repos: [10], selected: 10 }}`) while placeholderData still serves `pivotOnlyView` (`selection: null`)
    // immediately renders `Intersections` with `aria-busy="true"`, the active `orbit ∩ beacon` option button (`—`), and the `Filter dashboard` link for `[10]`.
    const leavingPivotHtml = renderWithContext(
      transitionQc,
      <OverlapPage search={{ repos: [10], selected: 10 }} onSearch={() => undefined} />,
    );
    const leavingIntersections = leavingPivotHtml.slice(
      leavingPivotHtml.indexOf('Intersections with'),
      leavingPivotHtml.indexOf('Combinations of repositories'),
    );
    expect(leavingIntersections).toContain('orbit ∩ beacon');
    expect(leavingIntersections).toContain('aria-pressed="true"');
    expect(leavingPivotHtml).toContain('aria-busy="true"');
    const singleFilter = encodeURIComponent(JSON.stringify({ repos: { mode: 'all', ids: [10] } }));
    expect(leavingPivotHtml).toContain(`href="/p/$slug?filter=${singleFilter}"`);
    expect(leavingPivotHtml).not.toContain('Distribution: Roles');
    expect(leavingPivotHtml).not.toContain('People ·');

    // (d) Unchecking `11` (`[10, 11] -> [10]`) while placeholderData still holds `sampleOverlapView` (`[10, 11]`)
    // immediately hides stale `orbit ∩ pulsar` and `All 3` buttons while keeping `orbit ∩ beacon` (`40`)!
    querySpy.mockImplementation((slug, repos, selected) => {
      const base = realOverlapQuery(slug, repos, selected);
      if (selected === 10 && repos.length === 1 && repos[0] === 10) {
        return {
          ...base,
          queryFn: () => new Promise<OverlapView>(() => undefined),
          placeholderData: () => sampleOverlapView,
        };
      }
      return base;
    });
    const shrinkingHtml = renderWithContext(
      transitionQc,
      <OverlapPage search={{ repos: [10], selected: 10 }} onSearch={() => undefined} />,
    );
    const shrinkingIntersections = shrinkingHtml.slice(
      shrinkingHtml.indexOf('Intersections with'),
      shrinkingHtml.indexOf('Distribution: Roles'),
    );
    expect(shrinkingIntersections).toContain('orbit ∩ beacon');
    expect(shrinkingIntersections).not.toContain('orbit ∩ pulsar');
    expect(shrinkingIntersections).not.toContain('All 3');
    querySpy.mockRestore();
  });

  it('T18.27 renders OverlapRoles with sibling focusable masked trigger (never nested button), count===0 and removed as non-clickable div, busy state, and distinct empty states (#149)', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(configQuery('orbit').queryKey, sampleConfig);

    const viewWithRoles: OverlapView = {
      ...sampleOverlapView,
      selection: {
        ...sampleSelection,
        roles: {
          base: 50,
          bars: [
            { kind: 'value', key: 'founder', count: 35 }, // 35/50 vs 30/100 -> 2.3x (shown, strong)
            { kind: 'value', key: 'cto', count: 0 }, // count === 0 in intersection -> non-clickable div, masked
            { kind: 'removed', count: 3 },
            { kind: 'unknown', count: 5 },
          ],
        },
        rest: {
          total: 100,
          enriched: 100,
          roles: {
            base: 100,
            bars: [
              { kind: 'value', key: 'founder', count: 30 },
              { kind: 'value', key: 'cto', count: 40 },
              { kind: 'unknown', count: 10 },
            ],
          },
        },
      },
    };

    const html = renderWithContext(qc, <OverlapRoles view={viewWithRoles} onOpenSlice={() => undefined} />);

    // Founder & Not determined (count > 0) -> button[aria-haspopup="dialog"], no aria-pressed.
    // CTO (count === 0) & Removed -> NOT dialog buttons!
    const dialogButtons = html.match(/<button[^>]*aria-haspopup="dialog"[^>]*>/g) ?? [];
    expect(dialogButtons).toHaveLength(2);
    for (const btn of dialogButtons) {
      expect(btn).not.toContain('aria-pressed');
    }
    // Never nest a <button> inside another <button>!
    expect(html).not.toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<button\b/);
    // Accessible group names distinguish the intersection percentage from the rest percentage inside each role row.
    expect(html).toContain('<span class="sr-only">orbit ∩ beacon: </span>');
    expect(html).toContain('<span class="sr-only">, orbit without this intersection: </span>');
    // Shown index for founder (2.3 ×) and focusable sibling button for masked CTO (—) with controlled hover+focus tooltip.
    expect(html).toContain('2.3 ×');
    expect(html).toMatch(
      /<button[^>]*aria-label="CTO \/ tech lead · Index hidden: fewer than 30 people in one of the two groups"[^>]*>—<\/button>/,
    );
    const maskedTip = capturedTooltips.find(
      (tip) => tip.title === 'Index hidden: fewer than 30 people in one of the two groups',
    );
    expect(maskedTip).toBeDefined();
    expect(maskedTip?.trigger).toEqual(['hover', 'focus']);
    expect(maskedTip?.open).toBe(false);
    expect(typeof maskedTip?.onOpenChange).toBe('function');
    // Removed row is NOT a button or link.
    expect(html).not.toMatch(/<button[^>]*>[^<]*<span[^>]*>Removed<\/span>/);
    expect(html).not.toMatch(/<a[^>]*>[^<]*<span[^>]*>Removed<\/span>/);

    // Busy (isPlaceholderData) sets aria-busy and disables dialog triggers.
    const busyHtml = renderWithContext(qc, <OverlapRoles view={viewWithRoles} busy onOpenSlice={() => undefined} />);
    expect(busyHtml).toContain('aria-busy="true"');
    const busyDialogButtons = busyHtml.match(/<button[^>]*aria-haspopup="dialog"[^>]*>/g) ?? [];
    expect(busyDialogButtons).toHaveLength(2);
    for (const btn of busyDialogButtons) expect(btn).toContain('disabled');

    // Distinct empty states: selection.total === 0 vs roles.base === 0.
    const zeroCommonHtml = renderWithContext(
      qc,
      <OverlapRoles
        view={{
          ...sampleOverlapView,
          selection: {
            ...sampleSelection,
            total: 0,
            enriched: 0,
            roles: { base: 0, bars: [{ kind: 'unknown', count: 0 }] },
          },
        }}
        onOpenSlice={() => undefined}
      />,
    );
    expect(zeroCommonHtml).toContain('No stargazer in common');

    const zeroEnrichedHtml = renderWithContext(
      qc,
      <OverlapRoles
        view={{
          ...sampleOverlapView,
          selection: {
            ...sampleSelection,
            total: 12,
            enriched: 0,
            roles: { base: 0, bars: [{ kind: 'unknown', count: 0 }] },
          },
        }}
        onOpenSlice={() => undefined}
      />,
    );
    expect(zeroEnrichedHtml).toContain('No enriched stargazer');
    expect(zeroEnrichedHtml).not.toContain('No stargazer in common');

    // restBase === 0 renders "0 %" (never NaN %).
    const zeroRestBaseHtml = renderWithContext(
      qc,
      <OverlapRoles
        view={{
          ...sampleOverlapView,
          selection: {
            ...sampleSelection,
            roles: { base: 35, bars: [{ kind: 'value', key: 'founder', count: 20 }] },
            rest: { total: 0, enriched: 0, roles: { base: 0, bars: [] } },
          },
        }}
        onOpenSlice={() => undefined}
      />,
    );
    expect(zeroRestBaseHtml).toContain('0 %');
    expect(zeroRestBaseHtml).not.toContain('NaN');
  });

  it('T18.27 renders FactCard bars in dialog mode without aria-pressed, keeps removed and E21 [email removed] bars non-clickable, and disables bars + sets aria-busy when busy', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    qc.setQueryData(factReportQuery('orbit', 'tools', { repo: 10 }).queryKey, sampleToolsDistribution);

    const onOpenSlice = vi.fn<(slice: { label: string; filter: PeopleFilter }) => void>();
    const normalHtml = renderWithContext(
      qc,
      <FactCard factKey="tools" repo={10} onOpenSlice={onOpenSlice} onGone={() => undefined} />,
    );

    // Only Stripe + Not determined are clickable dialog buttons; [email removed] and Removed are non-clickable divs!
    const dialogButtons = normalHtml.match(/<button[^>]*aria-haspopup="dialog"[^>]*>/g) ?? [];
    expect(dialogButtons).toHaveLength(2);
    for (const btn of dialogButtons) {
      expect(btn).not.toContain('aria-pressed');
      expect(btn).not.toContain('disabled');
    }
    expect(normalHtml).toContain('[email removed]');
    expect(normalHtml).toContain('Removed');
    expect(normalHtml).not.toContain('aria-busy="true"');

    // Busy (isPlaceholderData) disables buttons and sets aria-busy="true".
    const busyHtml = renderWithContext(
      qc,
      <FactCard factKey="tools" repo={10} busy onOpenSlice={onOpenSlice} onGone={() => undefined} />,
    );
    expect(busyHtml).toContain('aria-busy="true"');
    const busyButtons = busyHtml.match(/<button[^>]*aria-haspopup="dialog"[^>]*>/g) ?? [];
    expect(busyButtons).toHaveLength(2);
    for (const btn of busyButtons) {
      expect(btn).toContain('disabled');
    }
  });

  it('paginates TopRepos at 20 per page across up to TOP_REPOS (200) results', () => {
    expect(TOP_REPOS).toBe(200);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const repos = Array.from({ length: 200 }, (_, i) => ({
      githubId: 1000 + i,
      fullName: `org/repo-${String(i + 1).padStart(3, '0')}`,
      topics: ['dev'],
      count: 300 - i,
      followed: null,
    }));
    qc.setQueryData(topReposQuery('orbit').queryKey, {
      computedAt: '2026-11-30T10:00:00.000Z',
      listsRead: 1000,
      repos,
    });
    const html = renderWithContext(qc, <TopRepos />);
    expect(html).toContain('org/repo-001');
    expect(html).toContain('org/repo-020');
    expect(html).not.toContain('org/repo-021');
    expect(html).toContain('1–20 of 200');
  });

  it('sorts Intersections rows by common stargazer count DESC, keeping All N at the bottom', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(compareReposQueryKey('orbit'), {
      items: [makeCompareRepo(10, 'other/beacon'), makeCompareRepo(11, 'third/pulsar')],
    });
    qc.setQueryData(configQuery('orbit').queryKey, sampleConfig);
    qc.setQueryData(overlapQuery('orbit', [10, 11], 10).queryKey, {
      ...sampleOverlapView,
      intersections: [
        { with: 10, count: 15, order: [] },
        { with: 11, count: 42, order: [] },
        { with: 'all', count: 5, order: [] },
      ],
    });
    qc.setQueryData(topReposQuery('orbit').queryKey, { computedAt: null, listsRead: 100, repos: [] });
    const html = renderWithContext(
      qc,
      <OverlapPage search={{ repos: [10, 11], selected: 10 }} onSearch={() => undefined} />,
    );
    const section = html.slice(html.indexOf('Intersections with'), html.indexOf('Distribution: Roles'));
    const pulsarPos = section.indexOf('orbit ∩ pulsar');
    const beaconPos = section.indexOf('orbit ∩ beacon');
    const allPos = section.indexOf('All 3');
    expect(pulsarPos).toBeGreaterThan(-1);
    expect(beaconPos).toBeGreaterThan(pulsarPos);
    expect(allPos).toBeGreaterThan(beaconPos);
  });
});
