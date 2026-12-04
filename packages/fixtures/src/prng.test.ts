import { describe, expect, it } from 'vitest';
import { createDraws } from './prng.js';

const take = (seed: number, type: string, index: number, name: string, n = 5): number[] => {
  const stream = createDraws(seed).stream(type, index, name);
  return Array.from({ length: n }, () => stream.next());
};

describe('PRNG with sub-streams (fiche 23)', () => {
  it('T23.1 a draw depends on (seed, entity type, index, draw name) only', () => {
    const draws = createDraws(7);
    const before = take(7, 'person', 3, 'login');
    // Other streams consumed in between change nothing.
    for (let i = 0; i < 100; i += 1) draws.stream('person', 3, `other_${i}`).next();
    draws.stream('employer', 3, 'login').next();
    const again = draws.stream('person', 3, 'login');
    expect(Array.from({ length: 5 }, () => again.next())).toEqual(before);
  });

  it('T23.1 another seed, type, index or name gives another stream', () => {
    const base = take(7, 'person', 3, 'login');
    expect(take(8, 'person', 3, 'login')).not.toEqual(base);
    expect(take(7, 'org', 3, 'login')).not.toEqual(base);
    expect(take(7, 'person', 4, 'login')).not.toEqual(base);
    expect(take(7, 'person', 3, 'bio')).not.toEqual(base);
  });

  it('draws are uniform enough: mean of 10,000 floats near 0.5, every int of a range reached', () => {
    const stream = createDraws(1).stream('test', 0, 'uniform');
    let sum = 0;
    const seen = new Set<number>();
    for (let i = 0; i < 10_000; i += 1) {
      const value = stream.next();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
      sum += value;
      seen.add(stream.int(1, 6));
    }
    expect(sum / 10_000).toBeGreaterThan(0.48);
    expect(sum / 10_000).toBeLessThan(0.52);
    expect([...seen].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('refuses a seed that is not a non-negative integer', () => {
    expect(() => createDraws(-1)).toThrow('seed');
    expect(() => createDraws(1.5)).toThrow('seed');
  });
});
