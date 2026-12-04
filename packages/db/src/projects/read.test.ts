import { describe, expect, it } from 'vitest';
import { parseHighlightedReports } from './read.js';

describe('parseHighlightedReports (#128)', () => {
  it('returns null for null and preserves valid highlighted report keys', () => {
    expect(parseHighlightedReports(null)).toBeNull();
    expect(parseHighlightedReports([])).toEqual([]);
    expect(parseHighlightedReports(['fact:roles', 'overlap', 'companies'])).toEqual([
      'fact:roles',
      'overlap',
      'companies',
    ]);
  });

  it('silently ignores retired evolution and geo entries on read', () => {
    expect(parseHighlightedReports(['fact:roles', 'evolution', 'overlap', 'companies', 'geo'])).toEqual([
      'fact:roles',
      'overlap',
      'companies',
    ]);
    expect(parseHighlightedReports(['evolution', 'geo'])).toEqual([]);
  });

  it('still rejects unknown keys and malformed payloads', () => {
    for (const invalid of [['unknown'], ['fact:Invalid'], 'overlap', 42]) {
      expect(() => parseHighlightedReports(invalid), JSON.stringify(invalid)).toThrow();
    }
  });
});
