import { type GeoRegion, type GeoView, geoRegions, REPORT_MIN_GROUP, regionOf } from '@gitaudience/shared';
import { geoBins } from '../theme/palette.js';

export function geoForm(view: Pick<GeoView, 'located'>): 'empty' | 'list' | 'full' {
  if (view.located === 0) return 'empty';
  return view.located < REPORT_MIN_GROUP ? 'list' : 'full';
}

export type RegionKey = GeoRegion | 'other';

export function regionCounts(countries: GeoView['countries']): { region: RegionKey; count: number }[] {
  const counts = new Map<RegionKey, number>();
  for (const country of countries) {
    const region: RegionKey = regionOf(country.code) ?? 'other';
    counts.set(region, (counts.get(region) ?? 0) + country.count);
  }
  return [...geoRegions, 'other' as const]
    .map((region) => ({ region, count: counts.get(region) ?? 0 }))
    .filter((row) => row.count > 0);
}

export const LISTED_COUNTRIES = 10;

export function listedCountries<T>(view: { located: number; countries: readonly T[] }): T[] {
  return geoForm(view) === 'full' ? view.countries.slice(0, LISTED_COUNTRIES) : [...view.countries];
}

export const TILES: Readonly<Record<string, readonly [number, number]>> = {
  CA: [1, 1],
  US: [1, 2],
  MX: [1, 3],
  CO: [1, 4],
  VE: [2, 4],
  PE: [1, 5],
  BR: [2, 5],
  CL: [1, 6],
  UY: [2, 6],
  AR: [2, 7],
  IS: [4, 0],
  NO: [6, 0],
  SE: [7, 0],
  FI: [8, 0],
  EE: [9, 0],
  RU: [10, 0],
  IE: [4, 1],
  GB: [5, 1],
  NL: [6, 1],
  DE: [7, 1],
  PL: [8, 1],
  LT: [9, 1],
  BY: [10, 1],
  LV: [11, 1],
  LU: [4, 2],
  FR: [5, 2],
  BE: [6, 2],
  CZ: [7, 2],
  SK: [8, 2],
  UA: [9, 2],
  DK: [10, 2],
  PT: [4, 3],
  ES: [5, 3],
  CH: [6, 3],
  AT: [7, 3],
  HU: [8, 3],
  RO: [9, 3],
  IT: [6, 4],
  SI: [7, 4],
  HR: [8, 4],
  RS: [9, 4],
  BG: [10, 4],
  MA: [4, 5],
  DZ: [5, 5],
  MT: [6, 5],
  GR: [8, 5],
  CY: [9, 5],
  TR: [10, 5],
  TN: [6, 6],
  EG: [8, 6],
  IL: [9, 6],
  SA: [10, 6],
  AE: [11, 6],
  GH: [5, 7],
  NG: [6, 7],
  ZA: [7, 7],
  KE: [8, 7],
  ET: [9, 7],
  IR: [11, 5],
  PK: [12, 5],
  NP: [12, 4],
  IN: [12, 6],
  LK: [12, 7],
  BD: [13, 5],
  CN: [13, 3],
  KR: [14, 2],
  JP: [15, 2],
  TW: [15, 3],
  HK: [14, 4],
  VN: [13, 6],
  TH: [14, 5],
  PH: [15, 5],
  MY: [14, 6],
  SG: [13, 7],
  ID: [14, 7],
  AU: [15, 7],
  NZ: [15, 8],
};

/**
 * Paliers précalculés en oklab pour la carte géographique pastel (`docs/identite-graphique.md` §2.6).
 */
export const BINS = [
  { below: 1, ...geoBins.zero },
  { below: 10, ...geoBins.under10 },
  { below: 25, ...geoBins.from10 },
  { below: 50, ...geoBins.from25 },
  { below: 100, ...geoBins.from50 },
  { below: Number.POSITIVE_INFINITY, ...geoBins.from100 },
] as const;

export function binOf(count: number): (typeof BINS)[number] {
  return BINS.find((bin) => count < bin.below) ?? BINS[5];
}
