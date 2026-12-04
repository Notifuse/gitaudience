import type { ProjectView } from '@gitaudience/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
      return (
        <div data-mock-drawer="" data-open={String(props.open)}>
          {props.title as ReactNode}
          {props.children as ReactNode}
        </div>
      );
    },
  };
});

vi.mock('../../components/LinkButton.js', () => ({
  LinkButton: ({ children }: { children?: ReactNode }) => <span data-mock-link-button="">{children}</span>,
}));

vi.mock('../../api/v17.js', () => ({ api: { enrichmentCase: () => new Promise(() => undefined) } }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => <a href={to}>{children}</a>,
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
import { EnrichmentDrawer } from './person-history.js';

function render(enrichmentId: number | null): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ProjectContext.Provider
        // The drawer reads only the slug of the project.
        value={{ slug: 'orbit', project: {} as ProjectView, projects: [], about: undefined, isDemo: false }}
      >
        <EnrichmentDrawer enrichmentId={enrichmentId} fixture={false} onClose={() => undefined} />
      </ProjectContext.Provider>
    </QueryClientProvider>,
  );
}

describe('Enrichment drawer of the history, « View » (identite-graphique §4.10, #132)', () => {
  beforeEach(() => {
    capturedDrawerProps.length = 0;
  });

  it('keeps its shell mounted but closed (destroyOnHidden) so antd gives the focus back to the « View » button, without mounting its content', () => {
    const html = render(null);
    expect(capturedDrawerProps).toHaveLength(1);
    expect(capturedDrawerProps[0]?.open).toBe(false);
    expect(capturedDrawerProps[0]?.destroyOnHidden).toBe(true);
    expect(html).not.toContain('Enrichment');
  });

  it('opens on the enrichment chosen, sized with size and never width', () => {
    const html = render(7);
    const props = capturedDrawerProps[0];
    expect(props?.open).toBe(true);
    expect(props?.destroyOnHidden).toBe(true);
    expect(props?.size).toBe(640);
    expect(props?.width).toBeUndefined();
    expect(html).toContain('Enrichment');
  });
});
