import { describe, expect, it } from 'vitest';
import { coverageStatus, scanTestText } from '../../scripts/spec-coverage-scan.mjs';

// Ids T97 to T99 belong to no fiche: this file must not cover a real expected test.
describe('spec-coverage', () => {
  it('reads the ids of named tests and of it.todo separately', () => {
    const text = [
      "it('T97.6 no job data schema has a secret', () => {});",
      "it.each([1])('T97.4 %s', () => {});",
      "describe('T97.1 errors', () => {});",
      "it.todo('T97.6 finished jobs archived after 1 day');",
      "test.todo('T99.1 later');",
      "it.skip('T99.2 skipped', () => {});",
    ].join('\n');
    expect(scanTestText(text)).toEqual({ named: ['T97.6', 'T97.4', 'T97.1'], todo: ['T97.6', 'T99.1'] });
  });

  it('an id with a passing test and an it.todo is partial; with an it.todo only, missing', () => {
    expect(coverageStatus('T97.6', new Set(['T97.6']), new Set(['T97.6']))).toBe('partial');
    expect(coverageStatus('T97.6', new Set(['T97.6']), new Set())).toBe('covered');
    expect(coverageStatus('T99.1', new Set(), new Set(['T99.1']))).toBe('missing');
  });
});
