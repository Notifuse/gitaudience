import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const capturedPopovers: Array<{ content: ReactNode; trigger: unknown }> = [];

vi.mock('antd', async () => {
  const actual = await vi.importActual<typeof import('antd')>('antd');
  return {
    ...actual,
    Popover: ({ children, content, trigger }: { children?: ReactNode; content?: ReactNode; trigger?: unknown }) => {
      capturedPopovers.push({ content, trigger });
      return <>{children}</>;
    },
  };
});

vi.mock('@lingui/react/macro', () => ({
  useLingui: () => ({ i18n: { locale: 'en' } }),
}));

import { CompanyCountries } from './CompanyCountries.js';

function render(node: ReactNode): string {
  return renderToStaticMarkup(<I18nProvider i18n={i18n}>{node}</I18nProvider>);
}

describe('CompanyCountries', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  beforeEach(() => {
    capturedPopovers.length = 0;
  });

  it('renders an em dash when empty, a single localized name without popover, and +N popover when multiple', () => {
    expect(render(<CompanyCountries countries={[]} />)).toContain('—');
    expect(capturedPopovers).toHaveLength(0);

    const one = render(<CompanyCountries countries={['FR']} />);
    expect(one).toContain('France');
    expect(one).not.toContain('+');
    expect(capturedPopovers).toHaveLength(0);

    const multi = render(<CompanyCountries countries={['US', 'FR', 'DE']} />);
    expect(multi).toContain('United States');
    expect(multi).toContain('+2');
    expect(capturedPopovers).toHaveLength(1);
    expect(capturedPopovers[0]?.trigger).toEqual(['hover', 'focus']);

    const popoverHtml = render(capturedPopovers[0]?.content);
    expect(popoverHtml).toContain('United States');
    expect(popoverHtml).toContain('France');
    expect(popoverHtml).toContain('Germany');
  });
});
