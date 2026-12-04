import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  return 'raw' in input
    ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
    : (input.message ?? '');
}

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className }: { children?: ReactNode; to?: string; className?: string }) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
  useNavigate: () => () => undefined,
}));

vi.mock('../i18n/i18n.js', () => ({ activateLocale: () => undefined, i18n: {} }));

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { LoginPage } from './LoginPage.js';
import { WizardChrome } from './onboarding/ui.js';

function render(node: ReactElement): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{node}</QueryClientProvider>);
}

/** Classes of the first element whose opening tag matches `marker`. */
function classesOf(html: string, marker: RegExp): string[] {
  const tag = html.match(marker)?.[0] ?? '';
  return (/class="([^"]*)"/.exec(tag)?.[1] ?? '').split(' ');
}

describe('header of the journeys on the photo (identite-graphique §2.7, §4.2)', () => {
  it('the project setup: base-content fallback under the photo, header marked data-on-photo (base-100 focus ring), cancel link underlined at rest', () => {
    const html = render(
      <WizardChrome
        activeStep={3}
        openable={[3]}
        projectLabel="acme/app"
        returnTarget={{ slug: 'orbit', name: 'Orbit' }}
      >
        <div>body</div>
      </WizardChrome>,
    );
    const root = classesOf(html, /^<div[^>]*>/);
    expect(root).toContain('bg-base-content');
    expect(root).not.toContain('bg-base-300');
    expect(html).toMatch(/<header[^>]*data-on-photo=""/);
    const cancel = classesOf(html, /<a href="\/p\/\$slug"[^>]*>/);
    expect(cancel).toContain('underline');
    expect(cancel).not.toContain('no-underline');
  });

  it('the sign-in page: base-content fallback under the photo and its header and photo credit marked data-on-photo', () => {
    const html = render(<LoginPage />);
    const root = classesOf(html, /^<div[^>]*>/);
    expect(root).toContain('bg-base-content');
    expect(root).not.toContain('bg-base-300');
    expect((html.match(/data-on-photo=""/g) ?? []).length).toBe(2);
  });
});
