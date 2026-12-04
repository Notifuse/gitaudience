/** Real sleep, for infrastructure that has to wait on Postgres or Docker (never for test logic). */
export const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const silentLog = { info: (): void => undefined, warn: (): void => undefined };

/** A fixed clock for tests: `now` is a parameter (AGENTS.md §6). */
export function fixedNow(iso = '2026-11-17T12:00:00.000Z'): () => Date {
  const date = new Date(iso);
  return () => new Date(date);
}
