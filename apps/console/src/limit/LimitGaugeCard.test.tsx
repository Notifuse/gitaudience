import { type EntitlementStatusView, SPONSOR_CONTACT_URL } from '@gitaudience/shared';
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

import { LimitGaugeCard } from './LimitGaugeCard.js';

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </I18nProvider>,
  );
}

const status = (over: Partial<EntitlementStatusView>): EntitlementStatusView => ({
  state: 'free',
  reason: null,
  used: 50,
  limit: 500,
  blockedByLimit: false,
  canTrim: false,
  ...over,
});

describe('Enrichment limit card: gauge and the two ways to go unlimited (fiche 25, T25.15)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  it('shows the gauge in the free state on a neutral card, with no plan radio inputs', () => {
    const html = render(<LimitGaugeCard slug="orbit" limit={status({})} isDemo={false} />);
    expect(html).toContain('data-testid="limit-gauge-card"');
    expect(html).not.toContain('bg-warning-soft');
    expect(html).toContain('shadow-card');
    expect(html).toContain('Free tier');
    expect(html).toContain('50 / 500 enriched stargazers');
    expect(html).toContain('450 left · the 500 most recent');
    expect(html).toMatch(
      /role="progressbar" aria-label="Free enrichment limit" aria-valuemin="0" aria-valuemax="500" aria-valuenow="50"/,
    );
    expect(html).toContain('style="width:10%"');
    expect(html).not.toMatch(/<input[^>]*type="radio"/);
    expect(html).not.toContain('Free: 500 stargazers');
    expect(html).not.toContain('Unlimited with the README badge');
  });

  it('uses the nested surface when nested', () => {
    const html = render(<LimitGaugeCard slug="orbit" limit={status({})} isDemo={false} nested />);
    expect(html).toContain('bg-base-200');
    expect(html).not.toContain('shadow-card');
  });

  it('colours the bar orange near the limit and red over it, keeping the gauge visible', () => {
    const near = render(<LimitGaugeCard slug="orbit" limit={status({ used: 470 })} isDemo={false} />);
    expect(near).toContain('h-full transition-all bg-warning');
    expect(near).toContain('30 left · the 500 most recent');
    const over = render(<LimitGaugeCard slug="orbit" limit={status({ used: 620 })} isDemo={false} />);
    expect(over).toContain('h-full transition-all bg-error');
    expect(over).toContain('aria-valuenow="500"');
    expect(over).toContain('0 left · the 500 most recent');
  });

  it('shows « Go unlimited »: 4 badge thumbnails as radios with one checked, the Markdown, the check button and sponsoring', () => {
    const html = render(<LimitGaugeCard slug="orbit" limit={status({})} isDemo={false} />);
    expect(html).toContain('data-testid="limit-go-unlimited"');
    expect(html).toContain('Go unlimited');
    expect(html).toContain(
      'Two ways to lift the 500 limit: the GitAudience badge in the repository README, or sponsoring.',
    );
    expect(html).toContain('README badge');
    expect(html).toContain('role="radiogroup" aria-label="Badge style"');
    const radios = html.match(/<button[^>]*role="radio"[^>]*>/g) ?? [];
    expect(radios).toHaveLength(4);
    expect(radios.filter((radio) => radio.includes('aria-checked="true"'))).toHaveLength(1);
    expect(radios.filter((radio) => radio.includes('aria-checked="false"'))).toHaveLength(3);
    expect(html).toContain('data-testid="badge-markdown"');
    expect(html).toContain('Copy Markdown');
    expect(html).toContain('Paste this line into the repository README, push it, then check.');
    expect(html).toContain('Check the badge');
    expect(html).toContain('Sponsoring');
    expect(html).toContain('No badge in the README? Sponsor GitAudience: the limit is lifted for your projects.');
    expect(html).toContain(`href="${SPONSOR_CONTACT_URL}"`);
    expect(html).toContain('Become a sponsor');
    // The sponsor line of the blocking window is not repeated inside the badge box.
    expect(html).not.toContain('Add this line to your repository README, or sponsor GitAudience directly.');
  });

  it('T25.15 never shows the check button in DEMO_MODE, even on a free-tier status', () => {
    const html = render(<LimitGaugeCard slug="n8n" limit={status({})} isDemo />);
    expect(html).toContain('Go unlimited');
    expect(html).not.toContain('Check the badge');
    expect(html).not.toContain('Check now');
  });

  it('shows the gauge alone, without « Go unlimited », when showBadgeWhenFree is false', () => {
    const html = render(<LimitGaugeCard slug="orbit" limit={status({})} isDemo={false} showBadgeWhenFree={false} />);
    expect(html).toContain('role="progressbar"');
    expect(html).not.toContain('Go unlimited');
    expect(html).not.toContain('role="radio"');
    expect(html).not.toContain('Check the badge');
    expect(html).not.toContain('Become a sponsor');
  });

  it('keeps the mismatch warning and the unknown status message', () => {
    const mismatch = render(<LimitGaugeCard slug="orbit" limit={status({ reason: 'mismatch' })} isDemo={false} />);
    expect(mismatch).toContain('data-testid="limit-mismatch-warning"');
    expect(mismatch).toContain('Stargazer count mismatch with GitHub');
    const unknown = render(<LimitGaugeCard slug="orbit" limit={status({ state: 'unknown' })} isDemo={false} />);
    expect(unknown).toContain('Verification unavailable');
    expect(unknown).toContain('Verification unavailable right now: the service is not responding.');
    expect(unknown).toContain('role="progressbar"');
    expect(unknown).toContain('Check the badge');
  });

  it('reduces the unlimited card to the pill and its sentence, with « Check now » in the header', () => {
    const html = render(
      <LimitGaugeCard slug="orbit" limit={status({ state: 'unlimited', reason: 'badge' })} isDemo={false} />,
    );
    expect(html).toContain('Unlimited (README badge)');
    expect(html).toContain('Unlimited enrichments unlocked by the GitAudience badge on your README.');
    expect(html).toContain('Check now');
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain('Go unlimited');
  });
});
