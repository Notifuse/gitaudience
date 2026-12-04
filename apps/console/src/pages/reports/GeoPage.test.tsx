import type { GeoView } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) => {
    const template = value === 1 ? (one ?? other ?? '') : (other ?? one ?? '');
    return template.replace('#', String(value));
  },
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { activeEntry } from '../../components/ui.js';
import { palette } from '../../theme/palette.js';
import { GeoBody } from './GeoPage.js';
import { activeBarColor, barColor, DescriptionsAsTips } from './ui.js';

function renderInDashboard(node: ReactElement): string {
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <DescriptionsAsTips.Provider value={true}>{node}</DescriptionsAsTips.Provider>
    </I18nProvider>,
  );
}

const sampleView = (overrides: Partial<GeoView> = {}): GeoView => ({
  computedAt: '2026-11-29T12:00:00.000Z',
  base: 100,
  located: 40,
  countries: [
    {
      code: 'FR',
      count: 25,
      cities: [
        { city: 'Paris', count: 14 },
        { city: 'Lyon', count: 5 },
      ],
    },
    { code: 'US', count: 15, cities: [{ city: 'New York', count: 6 }] },
  ],
  ...overrides,
});

describe('GeoBody — section Géographie dans le tableau de bord (#129)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  it('renders the empty state when no stargazer is located', () => {
    const html = renderInDashboard(<GeoBody view={sampleView({ located: 0, countries: [] })} />);
    expect(html).toContain('No located stargazer for this filter.');
    expect(html).not.toContain('Distribution by region');
    expect(html).not.toContain('Map of the stargazers');
  });

  it('renders the fewer-than-30 warning note and plain country list under 30 located people', () => {
    const html = renderInDashboard(
      <GeoBody view={sampleView({ located: 12, countries: [{ code: 'FR', count: 12, cities: [] }] })} />,
    );
    expect(html).toContain('Fewer than 30 located people: list of countries instead of the map and the regions.');
    expect(html).toContain('Countries');
    expect(html).toContain('Computed on');
    expect(html).toContain('border-dashed border-btn-border');
    expect(html).not.toContain('Distribution by region');
    expect(html).not.toContain('Map of the stargazers');
    expect(html).not.toContain('aria-pressed');
  });

  it('T18.22 renders regions, tile map, Cities shortcut (« Filter on this country » / « Remove country filter »), no All the roles, and filtered BaseLine variants', () => {
    const onToggleCountry = vi.fn();
    const htmlFacts = renderInDashboard(
      <GeoBody
        view={sampleView()}
        filterMode="facts"
        repo="acme/app"
        activeCountries={[]}
        onToggleCountry={onToggleCountry}
      />,
    );
    expect(htmlFacts).toContain('Distribution by region');
    expect(htmlFacts).toContain('Map of the stargazers');
    expect(htmlFacts).toContain('Countries');
    expect(htmlFacts).toContain('Share of the located stargazers');
    expect(htmlFacts).toContain('One tile per country, placed by its geography');
    expect(htmlFacts).toContain('filtered enriched people among the stargazers of acme/app');
    expect(htmlFacts).toContain('Filter on this country');
    expect(htmlFacts).not.toContain('All the roles');
    expect(htmlFacts).toContain('Computed on');
    expect(htmlFacts).toContain('border-dashed border-btn-border');
    // En-tête de carte aligné sur la marge de 14 px de `card` (#132) : le filet ne déborde pas.
    expect(htmlFacts).toContain('-mx-3.5 px-3.5');
    expect(htmlFacts).not.toContain('-mx-4 px-4');
    // Pays choisi : entrée active violette douce comme la barre latérale (#132, décision 4), plus de `neutral`.
    expect(htmlFacts).toContain(activeEntry);
    expect(htmlFacts).not.toContain('bg-neutral');
    expect(htmlFacts).toContain('aria-pressed="true"');
    expect(htmlFacts).toContain('Paris');
    expect(htmlFacts).toContain('Lyon');
    // Palier clair (< 100) : pas de liseré intérieur blanc.
    expect(htmlFacts).not.toContain('stroke-width="1.5"');

    const htmlAudience = renderInDashboard(
      <GeoBody
        view={sampleView()}
        filterMode="audience"
        repo="acme/app"
        activeCountries={['FR']}
        onToggleCountry={onToggleCountry}
      />,
    );
    expect(htmlAudience).toContain('filtered stargazers of acme/app excluding suspects');
    expect(htmlAudience).toContain('Remove country filter');
  });

  it('draws a double ring (white inner 1.5 px + purple outer 2 px) on a selected 100+ country tile (B6)', () => {
    const html = renderInDashboard(
      <GeoBody
        view={sampleView({
          located: 140,
          countries: [
            { code: 'US', count: 120, cities: [{ city: 'New York', count: 40 }] },
            { code: 'FR', count: 20, cities: [{ city: 'Paris', count: 10 }] },
          ],
        })}
      />,
    );
    expect(html).toContain(`stroke="${palette.primaryText}" stroke-width="2"`);
    expect(html).toContain('fill="none" stroke="#FFFFFF" stroke-width="1.5"');
  });
});

describe('distribution bars (#132, décision 13)', () => {
  it('draws resting bars in light violet and the active bar in primary', () => {
    expect(barColor).toBe(palette.primaryTint200);
    expect(activeBarColor).toBe(palette.primary);
  });
});
