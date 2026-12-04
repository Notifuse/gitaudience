import type { ConfigVersionSummaryView, ProjectView } from '@gitaudience/shared';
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
          {props.children as ReactNode}
        </div>
      );
    },
  };
});

vi.mock('../../api/v17.js', () => ({ api: { configVersion: () => new Promise(() => undefined) } }));

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { ProjectContext } from '../../projects/context.js';
import { VersionsDrawer } from './VersionsDrawer.js';

const versions: ConfigVersionSummaryView[] = [
  { version: 3, publishedAt: '2026-11-20T10:00:00.000Z', publishedBy: { id: 1, email: 'ada@example.com' } },
  { version: 2, publishedAt: '2026-11-10T10:00:00.000Z', publishedBy: { id: 1, email: 'ada@example.com' } },
];

function render(open: boolean): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <ProjectContext.Provider
        // The drawer reads only the slug of the project.
        value={{ slug: 'orbit', project: {} as ProjectView, projects: [], about: undefined, isDemo: false }}
      >
        <VersionsDrawer open={open} versions={versions} onClose={() => undefined} />
      </ProjectContext.Provider>
    </QueryClientProvider>,
  );
}

describe('Previous versions drawer (identite-graphique §4.10, #132)', () => {
  beforeEach(() => {
    capturedDrawerProps.length = 0;
  });

  it('keeps its shell mounted but closed (destroyOnHidden) so antd gives the focus back to the button that opened it, without mounting the list', () => {
    const html = render(false);
    expect(capturedDrawerProps).toHaveLength(1);
    expect(capturedDrawerProps[0]?.open).toBe(false);
    expect(capturedDrawerProps[0]?.destroyOnHidden).toBe(true);
    expect(html).not.toContain('Version 3');
  });

  it('opens on the latest previous version, sized with size and never width', () => {
    const html = render(true);
    const props = capturedDrawerProps[0];
    expect(props?.open).toBe(true);
    expect(props?.destroyOnHidden).toBe(true);
    expect(props?.size).toBe('large');
    expect(props?.width).toBeUndefined();
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('Version 3');
  });
});
