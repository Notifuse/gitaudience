import { describe, expect, it } from 'vitest';
import {
  canCheckEntitlement,
  canTriggerTrim,
  limitGaugePercent,
  TRIM_POLL_MS,
  trimConfirmationValid,
  trimExcessCount,
  trimOutcome,
  trimPollInterval,
} from './limit.js';

describe('limit and E22 trim helpers (fiche 25, T25.1, T25.11, T25.12, T25.15)', () => {
  it('computes bounded gauge percentage and excess count above 500', () => {
    expect(limitGaugePercent(0)).toBe(0);
    expect(limitGaugePercent(250)).toBe(50);
    expect(limitGaugePercent(640)).toBe(100);
    expect(trimExcessCount(500)).toBe(0);
    expect(trimExcessCount(640)).toBe(140);
  });

  it('T25.11 / T25.12 restricts Choice 2 trim to owner in free state with canTrim=true and exact slug confirmation', () => {
    expect(canTriggerTrim({ state: 'free', canTrim: true }, 'owner')).toBe(true);
    expect(canTriggerTrim({ state: 'free', canTrim: true }, 'member')).toBe(false);
    expect(canTriggerTrim({ state: 'unknown', canTrim: false }, 'owner')).toBe(false);
    expect(canTriggerTrim({ state: 'unknown', canTrim: true }, 'owner')).toBe(false);
    expect(canTriggerTrim({ state: 'unlimited', canTrim: false }, 'owner')).toBe(false);

    expect(trimConfirmationValid('orbit', 'orbit')).toBe(true);
    expect(trimConfirmationValid(' orbit ', 'orbit')).toBe(true);
    expect(trimConfirmationValid('beacon', 'orbit')).toBe(false);
    expect(trimConfirmationValid('', 'orbit')).toBe(false);
  });

  it('T25.15 disables entitlement checks in DEMO_MODE', () => {
    expect(canCheckEntitlement({ reason: 'demo' }, false)).toBe(false);
    expect(canCheckEntitlement({ reason: null }, true)).toBe(false);
    expect(canCheckEntitlement({ reason: null }, false)).toBe(true);
    expect(canCheckEntitlement({ reason: 'mismatch' }, false)).toBe(true);
  });

  it('polls trim runs while running and resolves complete or failed outcome', () => {
    const running = { runId: 1, status: 'running' as const, expected: 40, done: 12, error: null };
    const complete = { runId: 1, status: 'complete' as const, expected: 40, done: 40, error: null };
    const failed = { runId: 1, status: 'failed' as const, expected: 40, done: 5, error: 'boom' };
    expect(trimPollInterval(running, null)).toBe(TRIM_POLL_MS);
    expect(trimPollInterval(complete, null)).toBe(false);
    expect(trimPollInterval(failed, null)).toBe(false);
    expect(trimPollInterval(running, new Error('network'))).toBe(false);
    expect(trimOutcome(running, null)).toBeNull();
    expect(trimOutcome(complete, null)).toBe('complete');
    expect(trimOutcome(failed, null)).toBe('failed');
    expect(trimOutcome(running, new Error('network'))).toBe('failed');
  });
});
