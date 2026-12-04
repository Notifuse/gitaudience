import { SPONSOR_CONTACT_URL } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
}));

import { SponsorBannerCard } from './SponsorBanner.js';
import { NOTIFUSE_FALLBACK_URL } from './sponsor.js';

describe('SponsorBannerCard rendering (fiche 26, T04.26, T26.7, T26.8)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  it('T26.7 / T04.26 renders remote sponsor logo strictly as <img> with sponsored rel and Become a sponsor link', () => {
    const html = renderToStaticMarkup(
      <I18nProvider i18n={i18n}>
        <SponsorBannerCard
          initialBanner={{
            name: 'Acme CI',
            logo_url: 'https://check.gitaudience.com/logos/acme.svg',
            tagline: 'Fast open-source pipelines',
            url: 'https://acme.example',
          }}
        />
      </I18nProvider>,
    );
    expect(html).toContain('<img src="https://check.gitaudience.com/logos/acme.svg"');
    expect(html).not.toContain('<svg');
    expect(html).toContain('href="https://acme.example"');
    expect(html).toContain('rel="noopener noreferrer sponsored"');
    expect(html).toContain(`href="${SPONSOR_CONTACT_URL}"`);
  });

  it('T26.8 falls back silently to local Notifuse card when sponsor is unavailable', () => {
    const html = renderToStaticMarkup(
      <I18nProvider i18n={i18n}>
        <SponsorBannerCard initialBanner={null} />
      </I18nProvider>,
    );
    expect(html).toContain('data-testid="sponsor-fallback"');
    expect(html).toContain('Notifuse');
    expect(html).toContain(`href="${NOTIFUSE_FALLBACK_URL}"`);
    expect(html).toContain(`href="${SPONSOR_CONTACT_URL}"`);
  });
});
