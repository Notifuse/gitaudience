import { DEFAULT_SUBAGENTS } from '@gitaudience/shared';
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
          {props.footer as ReactNode}
        </div>
      );
    },
  };
});

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { SubagentsDrawer, subagentsOfForm } from './SubagentsDrawer.js';

function render(open: boolean): string {
  return renderToStaticMarkup(
    <SubagentsDrawer
      open={open}
      draft={{ subagents: { ...DEFAULT_SUBAGENTS, parallel: 7 } }}
      outdated={false}
      onClose={() => undefined}
      onSave={async () => undefined}
    />,
  );
}

describe('Sub-agent settings drawer of the onboarding (identite-graphique §4.10, #132)', () => {
  beforeEach(() => {
    capturedDrawerProps.length = 0;
  });

  it('keeps its shell mounted but closed (destroyOnHidden) so antd gives the focus back to the button that opened it, without mounting the form', () => {
    const html = render(false);
    expect(capturedDrawerProps).toHaveLength(1);
    expect(capturedDrawerProps[0]?.open).toBe(false);
    expect(capturedDrawerProps[0]?.destroyOnHidden).toBe(true);
    expect(html).not.toContain('People in parallel');
  });

  it('opens with the form filled from the draft (segments and counter), sized with size and never width', () => {
    const html = render(true);
    const props = capturedDrawerProps[0];
    expect(props?.open).toBe(true);
    expect(props?.destroyOnHidden).toBe(true);
    expect(props?.size).toBe(480);
    expect(props?.width).toBeUndefined();
    expect(html).toContain('People in parallel');
    expect(html).toMatch(/<output[^>]*>7<\/output>/);
    // Model and effort by segments, the draft values checked (maquette « Sous-agents »).
    expect(html).not.toContain('<input');
    expect(html).toMatch(/aria-pressed="true" data-value="sonnet"/);
  });

  it('T16.29 T22.20 saves a light model typed by hand as the default of its role for the client of the project, after checking it (#142, R5)', () => {
    const form = { crawlModel: 'haiku', crawlEffort: 'low', decisionModel: 'flash', decisionEffort: '', parallel: '4' };
    const agy = subagentsOfForm(form, 'agy');
    expect(agy.success && agy.data).toEqual({
      crawl: { model: 'pro' },
      decision: { model: 'pro' },
      parallel: 4,
      web_search: false,
    });
    const claude = subagentsOfForm(form, 'claude');
    expect(claude.success && claude.data).toMatchObject({
      crawl: { model: 'sonnet', effort: 'medium' },
      decision: { model: 'opus', effort: 'medium' },
    });
    expect(subagentsOfForm({ ...form, crawlEffort: 'low\ntools: Bash' }, 'claude').success).toBe(false);
  });
});
