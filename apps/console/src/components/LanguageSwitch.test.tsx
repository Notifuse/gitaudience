import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

vi.mock('../i18n/i18n.js', () => ({ activateLocale: () => undefined }));

import { LANGUAGE_OPTIONS, LanguageSwitch } from './LanguageSwitch.js';

describe('language switch (6 locales, #152; identite-graphique §4.4)', () => {
  it('uses a translucent white trigger with solid white label on the photo of the journeys', () => {
    const html = renderToStaticMarkup(<LanguageSwitch onPhoto />);
    expect(html).toContain('bg-base-100/10');
    expect(html).toContain('border-base-100/25');
    expect(html).toContain('text-base-100');
    expect(html).not.toContain('bg-base-300');
    expect(html).not.toContain('text-base-100/80');
    expect(html).toContain('aria-label="Language"');
    expect(html).toContain('EN');
  });

  it('keeps the primary-light surface on light surfaces', () => {
    const html = renderToStaticMarkup(<LanguageSwitch />);
    expect(html).toContain('bg-primary-light');
    expect(html).not.toContain('bg-base-100/10');
  });

  it('offers all 6 languages in their endonyms', () => {
    expect(LANGUAGE_OPTIONS.map((o) => o.locale)).toEqual(['en', 'fr', 'de', 'es', 'pt-BR', 'zh-CN']);
    expect(LANGUAGE_OPTIONS.map((o) => o.nativeLabel)).toEqual([
      'English',
      'Français',
      'Deutsch',
      'Español',
      'Português (Brasil)',
      '简体中文',
    ]);
  });
});
