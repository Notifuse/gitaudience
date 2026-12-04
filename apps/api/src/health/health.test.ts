import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, HEALTH_TIMEOUT_MS } from './health.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('health check', () => {
  it('T00.13 is ok when the database answers', async () => {
    await expect(checkHealth(async () => undefined)).resolves.toEqual({ status: 'ok' });
  });

  it('T00.13 is unavailable when the database fails, without its error', async () => {
    const result = await checkHealth(async () => {
      throw new Error('FATAL: password authentication failed for user "gitaudience"');
    });
    expect(result).toEqual({ status: 'unavailable' });
  });

  it('T00.13 is unavailable after 2 seconds when the database does not answer', async () => {
    vi.useFakeTimers();
    const pending = checkHealth(() => new Promise<void>(() => undefined));
    expect(HEALTH_TIMEOUT_MS).toBe(2000);
    await vi.advanceTimersByTimeAsync(HEALTH_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ status: 'unavailable' });
  });
});
