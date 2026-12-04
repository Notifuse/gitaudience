/**
 * Counters in the memory of the api (model §4.1, §5; fiche 10): sliding
 * window, clock passed as a parameter, no table. The api runs as a single
 * process (fiche 00); a restart sets the counters back to zero. Shared by
 * the code requests (by address and by IP) and, with fiche 14, by the MCP
 * (by token).
 */
export class SlidingWindowCounter {
  private readonly hits = new Map<string, number[]>();
  private recordsSinceSweep = 0;

  constructor(
    readonly limit: number,
    readonly windowMs: number,
  ) {}

  /** The hits of a key still inside the window at `now`, oldest first. */
  private live(key: string, now: Date): number[] {
    const since = now.getTime() - this.windowMs;
    const kept = (this.hits.get(key) ?? []).filter((at) => at > since);
    if (kept.length === 0) this.hits.delete(key);
    else this.hits.set(key, kept);
    return kept;
  }

  /** Whether one more hit at `now` stays within the limit. */
  allows(key: string, now: Date): boolean {
    return this.live(key, now).length < this.limit;
  }

  record(key: string, now: Date): void {
    this.hits.set(key, [...this.live(key, now), now.getTime()]);
    this.recordsSinceSweep += 1;
    if (this.recordsSinceSweep >= 1000) this.sweep(now);
  }

  /** Forgets the keys whose hits have all left the window (bounded memory under many keys). */
  private sweep(now: Date): void {
    this.recordsSinceSweep = 0;
    for (const key of [...this.hits.keys()]) this.live(key, now);
  }
}
