import { describe, expect, it } from 'vitest';
import { geoBins } from '../theme/palette.js';
import { BINS, binOf, geoForm, listedCountries, regionCounts } from './geo.js';

function relativeLuminance(hex: string): number {
  const clean = hex.replace('#', '');
  const channels = [0, 2, 4].map((offset) => {
    const srgb = Number.parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('Géographie (fiche 18, E-GEO-5, thème pastel WCAG AA)', () => {
  it('lists countries under 30 people located, shows map and regions from 30', () => {
    expect(geoForm({ located: 0 })).toBe('empty');
    expect(geoForm({ located: 29 })).toBe('list');
    expect(geoForm({ located: 30 })).toBe('full');
  });

  it('groups countries by region with other last so shares sum to 100%', () => {
    const rows = regionCounts([
      { code: 'XK', count: 2, cities: [] },
      { code: 'FR', count: 10, cities: [] },
      { code: 'US', count: 5, cities: [] },
      { code: 'DE', count: 3, cities: [] },
    ]);
    expect(rows).toEqual([
      { region: 'europe', count: 13 },
      { region: 'north_america', count: 5 },
      { region: 'other', count: 2 },
    ]);
  });

  it('uses the 6 pastel precalculated oklab map bins at exact thresholds with WCAG AA ink contrast (spec §2.6)', () => {
    expect(BINS).toHaveLength(6);
    expect(geoBins).toEqual({
      zero: { fill: '#F2F2F2', ink: '#161616' },
      under10: { fill: '#F5F4FF', ink: '#161616' },
      from10: { fill: '#EFEDFF', ink: '#161616' },
      from25: { fill: '#DDD9FF', ink: '#161616' },
      from50: { fill: '#C9C4FF', ink: '#161616' },
      from100: { fill: '#6A5AF9', ink: '#FFFFFF' },
    });
    expect(binOf(0)).toMatchObject(geoBins.zero);
    expect(binOf(1)).toMatchObject(geoBins.under10);
    expect(binOf(9)).toMatchObject(geoBins.under10);
    expect(binOf(10)).toMatchObject(geoBins.from10);
    expect(binOf(24)).toMatchObject(geoBins.from10);
    expect(binOf(25)).toMatchObject(geoBins.from25);
    expect(binOf(49)).toMatchObject(geoBins.from25);
    expect(binOf(50)).toMatchObject(geoBins.from50);
    expect(binOf(99)).toMatchObject(geoBins.from50);
    expect(binOf(100)).toMatchObject(geoBins.from100);
    expect(binOf(150)).toMatchObject(geoBins.from100);

    for (const bin of BINS) {
      expect(contrastRatio(bin.ink, bin.fill), `${bin.ink} on ${bin.fill}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('caps the listed countries at 10 when the map is shown and lists all countries under 30', () => {
    const eleven = Array.from({ length: 11 }, (_, index) => ({ code: `C${index}`, count: 1, cities: [] }));
    expect(listedCountries({ located: 11, countries: eleven })).toHaveLength(11);
    const many = Array.from({ length: 12 }, (_, index) => ({ code: `C${index}`, count: 3, cities: [] }));
    expect(listedCountries({ located: 36, countries: many })).toHaveLength(10);
  });
});
