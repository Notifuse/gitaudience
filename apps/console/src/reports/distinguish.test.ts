import { describe, expect, it } from 'vitest';
import { distinguishLines, indexText } from './distinguish.js';

const compare = { id: 9, fullName: 'acme/other', mode: 'compare' as const, githubId: 1 };
const order = ['founder', 'cto', 'backend', 'frontend', 'fullstack'];

describe('« Ce qui distingue » (fiche 18, second avis 63)', () => {
  it('sorts by raw index, the highest first, keeps a masked row at its place and the undefined ones last', () => {
    const lines = distinguishLines(
      {
        compare,
        withBase: 60,
        withoutBase: 60,
        rows: [
          { key: 'founder', with: 40, without: 30 },
          { key: 'cto', with: 30, without: 30 },
          { key: 'backend', with: 45, without: 15 },
          { key: 'frontend', with: 30, without: 30 },
          { key: 'fullstack', with: 10, without: 0 },
        ],
      },
      order,
    );
    expect(lines.map((line) => line.key)).toEqual(['backend', 'founder', 'cto', 'frontend', 'fullstack']);
    expect(lines.map((line) => line.masked)).toEqual([true, false, false, false, true]);
    expect(lines[0]?.raw).toBe(3);
    expect(lines.at(-1)?.raw).toBeNull();
  });

  it('breaks a tie by the order of the published options, not by the order of the rows', () => {
    const lines = distinguishLines(
      {
        compare,
        withBase: 100,
        withoutBase: 100,
        rows: [
          { key: 'frontend', with: 40, without: 40 },
          { key: 'cto', with: 40, without: 40 },
        ],
      },
      order,
    );
    expect(lines.map((line) => line.key)).toEqual(['cto', 'frontend']);
  });

  it('masks a row of fewer than 30 people in either group, and orders two undefined rows by the options', () => {
    const lines = distinguishLines(
      {
        compare,
        withBase: 80,
        withoutBase: 80,
        rows: [
          { key: 'fullstack', with: 3, without: 0 },
          { key: 'founder', with: 29, without: 40 },
          { key: 'cto', with: 5, without: 0 },
        ],
      },
      order,
    );
    expect(lines.map((line) => [line.key, line.masked])).toEqual([
      ['founder', true],
      ['cto', true],
      ['fullstack', true],
    ]);
  });

  it('writes the index with one decimal and ×', () => {
    expect(indexText(1.333, 'en')).toBe('1.3 ×');
    expect(indexText(2, 'fr')).toBe('2,0 ×');
  });
});
