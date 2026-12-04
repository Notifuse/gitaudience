import { describe, expect, it } from 'vitest';
import { makeJob, runJobTwice } from './jobs.js';

describe('runJobTwice', () => {
  it('runs the handler twice with the same data, the second time as a retry', async () => {
    const seen: Array<{ data: { n: number }; retryCount: number; id: string }> = [];
    await runJobTwice(
      async (job) => {
        seen.push({ data: job.data, retryCount: job.retryCount, id: job.id });
      },
      makeJob('test.ping', { n: 1 }),
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]?.data).toEqual(seen[1]?.data);
    expect(seen[0]?.id).toBe(seen[1]?.id);
    expect(seen.map((entry) => entry.retryCount)).toEqual([0, 1]);
  });
});
