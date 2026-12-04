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
          {props.title as ReactNode}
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

import type { Draft } from '../../onboarding/draft.js';
import { ProfileModal } from './ProfileModal.js';

const draft: Draft = {
  project: { summary: 'Open-source tool' },
  alternatives: [],
  facts: [],
  instructions: 'Score carefully.',
  subagents: DEFAULT_SUBAGENTS,
  draft_profiles: [{ name: 'Founders', description: 'Small companies', focus: [{ fact_key: 'role' }] }],
};

function render(open: boolean, index: number | null): string {
  return renderToStaticMarkup(
    <ProfileModal open={open} draft={draft} index={index} onClose={() => undefined} onSave={() => undefined} />,
  );
}

describe('Target profile drawer (identite-graphique §4.10, #132)', () => {
  beforeEach(() => {
    capturedDrawerProps.length = 0;
  });

  it('keeps its shell mounted but closed (destroyOnHidden) so antd gives the focus back to the button that opened it, without mounting the form', () => {
    const html = render(false, null);
    expect(capturedDrawerProps).toHaveLength(1);
    expect(capturedDrawerProps[0]?.open).toBe(false);
    expect(capturedDrawerProps[0]?.destroyOnHidden).toBe(true);
    expect(html).not.toContain('profile-name');
  });

  it('opens on the profile chosen, sized with size and never width', () => {
    const html = render(true, 0);
    const props = capturedDrawerProps[0];
    expect(props?.open).toBe(true);
    expect(props?.destroyOnHidden).toBe(true);
    expect(props?.size).toBe(960);
    expect(props?.width).toBeUndefined();
    expect(html).toContain('Edit the target profile');
    expect(html).toContain('value="Founders"');
  });

  it('opens empty for a new profile', () => {
    const html = render(true, null);
    expect(html).toContain('New target profile');
    expect(html).toContain('id="profile-name"');
    expect(html).not.toContain('value="Founders"');
  });
});
