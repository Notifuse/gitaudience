import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedPopovers: Array<{ content: ReactNode; trigger: unknown }> = [];

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  return 'raw' in input
    ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
    : (input.message ?? '');
}

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd');
  return {
    ...actual,
    Tooltip: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Popover: ({ children, content, trigger }: { children?: ReactNode; content?: ReactNode; trigger?: unknown }) => {
      capturedPopovers.push({ content, trigger });
      return <>{children}</>;
    },
  };
});

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { PersonLinksRow, StarredReposLine } from './person-header.js';

function render(node: ReactNode): string {
  return renderToStaticMarkup(<I18nProvider i18n={i18n}>{node}</I18nProvider>);
}

describe('PersonHeader subcomponents (links row and starred repos line)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  beforeEach(() => {
    capturedPopovers.length = 0;
  });

  it('renders external links with target _blank and rel noopener noreferrer on real data, and plain text on fixtures', () => {
    const links = [
      { url: 'https://nickipabst.dk/', label: 'nickipabst.dk', kind: 'website' as const },
      {
        url: 'https://www.linkedin.com/in/nicki-pabst',
        label: 'www.linkedin.com/in/nicki-pabst',
        kind: 'linkedin' as const,
      },
    ];
    const realHtml = render(<PersonLinksRow links={links} fixture={false} />);
    expect(realHtml).toContain('href="https://nickipabst.dk/"');
    expect(realHtml).toContain('href="https://www.linkedin.com/in/nicki-pabst"');
    expect(realHtml).toContain('rel="noopener noreferrer"');
    expect(realHtml).toContain('nickipabst.dk');

    const fixtureHtml = render(<PersonLinksRow links={links} fixture={true} />);
    expect(fixtureHtml).not.toContain('<a ');
    expect(fixtureHtml).not.toContain('href=');
    expect(fixtureHtml).toContain('nickipabst.dk');
    expect(fixtureHtml).toContain('www.linkedin.com/in/nicki-pabst');
  });

  it('shows up to 5 starred repositories inline without a popover, and adds a +N popover listing all when more than 5', () => {
    const makeRepos = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        name: `org/repo-${idx + 1}`,
        starredAt: `2026-09-${String(idx + 1).padStart(2, '0')}T10:00:00.000Z`,
      }));

    const fiveHtml = render(<StarredReposLine repos={makeRepos(5)} />);
    expect(fiveHtml).toContain('org/repo-1');
    expect(fiveHtml).toContain('org/repo-5');
    expect(fiveHtml).not.toContain('+');
    expect(capturedPopovers).toHaveLength(0);

    const sevenHtml = render(<StarredReposLine repos={makeRepos(7)} />);
    expect(sevenHtml).toContain('org/repo-1');
    expect(sevenHtml).toContain('org/repo-5');
    expect(sevenHtml).not.toContain('org/repo-6');
    expect(sevenHtml).toContain('+2');
    expect(capturedPopovers).toHaveLength(1);
    expect(capturedPopovers[0]?.trigger).toEqual(['hover', 'focus', 'click']);

    const popoverHtml = render(capturedPopovers[0]?.content);
    for (let i = 1; i <= 7; i += 1) {
      expect(popoverHtml).toContain(`org/repo-${i}`);
    }
  });
});
