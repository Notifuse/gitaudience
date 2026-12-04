import { describe, expect, it } from 'vitest';
import { SlidingWindowCounter } from './sliding-window.js';

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 17, 9, 0) + minutes * 60_000);

describe('sliding window counter (model §5)', () => {
  it('allows up to the limit inside the window, per key', () => {
    const counter = new SlidingWindowCounter(3, 15 * 60_000);
    for (let n = 0; n < 3; n += 1) {
      expect(counter.allows('a', at(n))).toBe(true);
      counter.record('a', at(n));
    }
    expect(counter.allows('a', at(3))).toBe(false);
    expect(counter.allows('b', at(3))).toBe(true);
  });

  it('frees a hit when it leaves the window (sliding, not fixed)', () => {
    const counter = new SlidingWindowCounter(3, 15 * 60_000);
    counter.record('a', at(0));
    counter.record('a', at(5));
    counter.record('a', at(10));
    expect(counter.allows('a', at(14))).toBe(false);
    expect(counter.allows('a', at(15))).toBe(true);
    counter.record('a', at(15));
    expect(counter.allows('a', at(19))).toBe(false);
    expect(counter.allows('a', at(20))).toBe(true);
  });

  it('forgets the keys whose hits have all expired', () => {
    const counter = new SlidingWindowCounter(1, 60_000);
    for (let n = 0; n < 1500; n += 1) counter.record(`key${n}`, at(0));
    counter.record('late', at(10));
    expect(counter.allows('key0', at(10))).toBe(true);
  });
});
