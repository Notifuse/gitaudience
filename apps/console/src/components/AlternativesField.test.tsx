import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { AlternativesField } from './AlternativesField.js';

describe('AlternativesField (single flat list, #151)', () => {
  it('renders a single panel with 0..40 counter, removable tags, and no 2-column repo split', () => {
    const html = renderToStaticMarkup(
      <AlternativesField alternatives={['Mailchimp', 'Brevo', 'Listmonk']} canEdit onChange={vi.fn()} />,
    );
    expect(html).toContain('aria-label="Alternatives"');
    expect(html).toContain('w-full');
    expect(html).not.toContain('max-w-[880px]');
    expect(html).not.toContain('anticon-appstore');
    expect(html).toContain('3 / 40');
    expect(html).toContain('Mailchimp');
    expect(html).toContain('Brevo');
    expect(html).toContain('Listmonk');
    expect(html).toContain('Remove Mailchimp');
    expect(html).toContain('aria-label="New alternative"');
    expect(html).not.toContain('GitHub repositories');
    expect(html).not.toContain('Quick-add');
  });

  it('marks a full list (40 / 40) as Full and disables the input', () => {
    const alternatives = Array.from({ length: 40 }, (_, i) => `Alternative ${i + 1}`);
    const html = renderToStaticMarkup(<AlternativesField alternatives={alternatives} canEdit onChange={vi.fn()} />);
    expect(html).toContain('40 / 40 · Full');
    expect(html).toContain('Limit reached (40/40)');
  });

  it('hides input and remove buttons in read-only mode', () => {
    const html = renderToStaticMarkup(
      <AlternativesField alternatives={['Mailchimp', 'Listmonk']} canEdit={false} onChange={vi.fn()} />,
    );
    expect(html).toContain('Mailchimp');
    expect(html).toContain('Listmonk');
    expect(html).not.toContain('Remove Mailchimp');
    expect(html).not.toContain('New alternative');
  });
});
