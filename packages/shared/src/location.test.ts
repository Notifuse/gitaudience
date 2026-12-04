import { describe, expect, it } from 'vitest';
import { LOCATION_NORMALIZER_VERSION, normalizeLocation } from './location.js';

/**
 * Locations as the stargazers of Notifuse wrote them (PoC of 2026-11-16,
 * `poc/build_csv.py`): the forms met there, with the results expected by
 * hand.
 */
const cases: [string | null, string | null, string | null, 'empty' | 'resolved' | 'unresolved'][] = [
  [null, null, null, 'empty'],
  ['', null, null, 'empty'],
  ['   ', null, null, 'empty'],
  ['Paris, France', 'FR', 'Paris', 'resolved'],
  ['Berlin, Germany', 'DE', 'Berlin', 'resolved'],
  ['San Francisco, CA', 'US', 'San Francisco', 'resolved'],
  ['San Francisco Bay Area', 'US', null, 'resolved'],
  ['New York, NY', 'US', 'New York', 'resolved'],
  ['Austin, TX, USA', 'US', 'Austin', 'resolved'],
  ['Seattle, WA', 'US', 'Seattle', 'resolved'],
  ['United States', 'US', null, 'resolved'],
  ['USA', 'US', null, 'resolved'],
  ['Bengaluru, India', 'IN', 'Bengaluru', 'resolved'],
  ['Bangalore', 'IN', null, 'resolved'],
  ['Pune, Maharashtra, India', 'IN', 'Pune', 'resolved'],
  ['London', 'GB', null, 'resolved'],
  ['London, UK', 'GB', 'London', 'resolved'],
  ['Edinburgh, Scotland', 'GB', 'Edinburgh', 'resolved'],
  ['São Paulo, Brazil', 'BR', 'São Paulo', 'resolved'],
  ['Sao Paulo - SP', 'BR', null, 'resolved'],
  ['Montréal, Canada', 'CA', 'Montréal', 'resolved'],
  ['Toronto, Ontario', 'CA', 'Toronto', 'resolved'],
  ['Amsterdam, The Netherlands', 'NL', 'Amsterdam', 'resolved'],
  ['München', 'DE', null, 'resolved'],
  ['Zürich, Switzerland', 'CH', 'Zürich', 'resolved'],
  ['Kraków, Poland', 'PL', 'Kraków', 'resolved'],
  ['Istanbul, Türkiye', 'TR', 'Istanbul', 'resolved'],
  ['Istanbul, Turkey', 'TR', 'Istanbul', 'resolved'],
  ['Kyiv, Ukraine', 'UA', 'Kyiv', 'resolved'],
  ['Beijing, China', 'CN', 'Beijing', 'resolved'],
  ['中国', 'CN', null, 'resolved'],
  ['Tokyo', 'JP', null, 'resolved'],
  ['Seoul, Republic of Korea', 'KR', 'Seoul', 'resolved'],
  ['Ho Chi Minh City, Vietnam', 'VN', 'Ho Chi Minh City', 'resolved'],
  ['Sydney, NSW, Australia', 'AU', 'Sydney', 'resolved'],
  ['Lagos, Nigeria', 'NG', 'Lagos', 'resolved'],
  ['Dubai, United Arab Emirates', 'AE', 'Dubai', 'resolved'],
  ['Remote', null, null, 'unresolved'],
  ['Earth', null, null, 'unresolved'],
  ['localhost', null, null, 'unresolved'],
  ['127.0.0.1', null, null, 'unresolved'],
  ['Somewhere over the rainbow', null, null, 'unresolved'],
  ['Working remotely from Lisbon', 'PT', null, 'resolved'],
];

describe('normaliser of the declared location (fiche 12)', () => {
  it.each(cases)('T12.9 %j gives the country %j, the city %j (%s)', (location, countryCode, city, state) => {
    expect(normalizeLocation(location)).toEqual({ countryCode, city, state });
  });

  it('T12.9 is versioned and deterministic: the same text always gives the same result', () => {
    expect(LOCATION_NORMALIZER_VERSION).toBe(1);
    for (const [location] of cases) expect(normalizeLocation(location)).toEqual(normalizeLocation(location));
  });
});
