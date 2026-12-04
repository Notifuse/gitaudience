import { BADGE_SVG_URLS, type EntitlementStatusView, SPONSOR_CONTACT_URL } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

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

import { LimitBlockingModal } from './LimitBlockingModal.js';
import { LimitGaugeCard } from './LimitGaugeCard.js';

function renderWithProviders(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </I18nProvider>,
  );
}

describe('LimitBlockingModal and LimitGaugeCard component tests (T25.11, T25.12, T25.15)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  const freeBlocked: EntitlementStatusView = {
    state: 'free',
    reason: null,
    used: 620,
    limit: 500,
    blockedByLimit: true,
    canTrim: true,
  };

  const unknownBlocked: EntitlementStatusView = {
    state: 'unknown',
    reason: null,
    used: 620,
    limit: 500,
    blockedByLimit: true,
    canTrim: false,
  };

  it('T25.11 shows Choice 1 (badges + sponsor + Check now) and Choice 2 (trim) for owner in free state', () => {
    const html = renderWithProviders(
      <LimitBlockingModal
        slug="orbit"
        repoFullName="acme/orbit"
        limit={freeBlocked}
        memberRole="owner"
        isDemo={false}
      />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('max-w-[760px]');
    expect(html).toContain('id="limit-blocking-title" class="m-0 text-page font-semibold text-base-content"');
    expect(html).toContain('data-testid="limit-choice-unlock"');
    expect(html).toContain('data-testid="limit-choice-trim"');
    expect(html).toContain(BADGE_SVG_URLS.light);
    expect(html).toContain(SPONSOR_CONTACT_URL);
    expect(html).toContain('Check now');
    expect(html).toContain('role="radiogroup" aria-label="Badge style"');
    expect(html.match(/role="radio"/g) ?? []).toHaveLength(4);
    expect(html).toContain('Trim 120 oldest enrichments');
    // Unclosable: no close icon button
    expect(html).not.toContain('aria-label="Close"');
  });

  it('T25.11 hides Choice 2 (trim) for member in free state while keeping Choice 1 open', () => {
    const html = renderWithProviders(
      <LimitBlockingModal
        slug="orbit"
        repoFullName="acme/orbit"
        limit={freeBlocked}
        memberRole="member"
        isDemo={false}
      />,
    );
    expect(html).toContain('data-testid="limit-choice-unlock"');
    expect(html).toContain('Check now');
    expect(html).not.toContain('data-testid="limit-choice-trim"');
    expect(html).not.toContain('Trim 120 oldest enrichments');
  });

  it('T25.12 renders unknown blocking modal with service-unavailable message, Check now only, and no trim option', () => {
    const html = renderWithProviders(
      <LimitBlockingModal
        slug="orbit"
        repoFullName="acme/orbit"
        limit={unknownBlocked}
        memberRole="owner"
        isDemo={false}
      />,
    );
    expect(html).toContain('Verification unavailable right now: the service is not responding');
    expect(html).toContain('data-testid="limit-unknown-panel"');
    expect(html).toContain('Check now');
    expect(html).not.toContain('data-testid="limit-choice-trim"');
    expect(html).not.toContain('Trim ');
  });

  it('T25.15 omits Check now button completely in DEMO_MODE', () => {
    const demoLimit: EntitlementStatusView = {
      state: 'unlimited',
      reason: 'demo',
      used: 1200,
      limit: 500,
      blockedByLimit: false,
      canTrim: false,
    };
    const html = renderWithProviders(<LimitGaugeCard slug="n8n" limit={demoLimit} isDemo />);
    expect(html).toContain('Unlimited (demo)');
    expect(html).not.toContain('Check now');
    expect(html).not.toContain('Check the badge');
  });
});
