/** Time is a parameter (model §1.10): services read it from the injected clock. */
export interface Clock {
  now(): Date;
  /**
   * Monotonic millisecond counter (model §3 bis, fiche 26): immune to NTP or
   * system wall-clock rollbacks. Used for signed `check` envelope lifetimes.
   */
  monotonicMs(): number;
}

export const systemClock: Clock = {
  now: () => new Date(),
  monotonicMs: () => Number(process.hrtime.bigint() / 1_000_000n),
};
