import type { OnboardingProgressView } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import {
  calibrationProgressRow,
  calibrationWaitingState,
  canOpenDashboardFromCalibration,
  highlightedChoices,
  ownRepoProgressRow,
  toggleHighlighted,
  toolsBanner,
} from './sync.js';

const progress = (change: Partial<OnboardingProgressView> = {}): OnboardingProgressView => ({
  ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'running', done: 15, expected: 24 } },
  people: { unique: 2291, suspects: 87 },
  starred: null,
  lists: { audience: 2204, read: 0 },
  calibrationDrawn: false,
  calibrationCount: 0,
  calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
  ...change,
});

describe('step 7 « Calibrage » (v17, fiche 21)', () => {
  it('T21.22 returns a single pending row before the own_repo run starts', () => {
    expect(
      ownRepoProgressRow(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: null },
        }),
      ),
    ).toEqual({ kind: 'pending', name: 'acme/app', percent: 0 });
  });

  it('T21.22 maps running, failed and complete own_repo passes and ignores starred lists', () => {
    expect(
      ownRepoProgressRow(
        progress({
          starred: {
            status: 'running',
            lotsDone: 3,
            lotsExpected: 23,
            cost: 4000,
            estimatedSeconds: 7200,
            pausedUntil: '2026-11-28T20:05:00.000Z',
          },
          lists: { audience: 2204, read: 260 },
        }),
      ),
    ).toEqual({
      kind: 'own',
      name: 'acme/app',
      percent: 63,
      done: 15,
      expected: 24,
      running: true,
      failed: false,
    });

    expect(
      ownRepoProgressRow(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'failed', done: 4, expected: 10 } },
        }),
      ),
    ).toEqual({
      kind: 'own',
      name: 'acme/app',
      percent: 40,
      done: 4,
      expected: 10,
      running: false,
      failed: true,
    });

    expect(
      ownRepoProgressRow(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 10, expected: 10 } },
        }),
      ),
    ).toEqual({
      kind: 'own',
      name: 'acme/app',
      percent: 100,
      done: 10,
      expected: 10,
      running: false,
      failed: false,
    });

    // Complete pass with unknown or zero expected batches still displays 100%.
    expect(
      ownRepoProgressRow(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 0, expected: 0 } },
        }),
      ),
    ).toEqual({
      kind: 'own',
      name: 'acme/app',
      percent: 100,
      done: 0,
      expected: 0,
      running: false,
      failed: false,
    });
  });

  it('T21.22 builds highlighted report choices and toggles cleanly', () => {
    const choices = highlightedChoices([
      { key: 'roles', label: 'Roles', type: 'multi' },
      { key: 'product', label: 'Product', type: 'text' },
      { key: 'decision_maker', label: 'Decision maker', type: 'bool' },
    ]);
    expect(choices.map((choice) => choice.key)).toEqual(['fact:roles', 'fact:decision_maker', 'overlap', 'companies']);
    expect(toggleHighlighted(['fact:roles', 'overlap', 'companies'], ['overlap'], 'companies')).toEqual([
      'overlap',
      'companies',
    ]);
    expect(toggleHighlighted(['overlap'], ['overlap'], 'overlap')).toEqual([]);
  });

  it('T21.22 selects subagent tools banner state', () => {
    expect(toolsBanner({ subagentMode: null, subagentToolsMissingAt: null })).toBeNull();
    expect(toolsBanner({ subagentMode: 'tools', subagentToolsMissingAt: null })).toBe('tools');
    expect(toolsBanner({ subagentMode: 'fallback', subagentToolsMissingAt: null })).toBe('fallback');
    expect(toolsBanner({ subagentMode: null, subagentToolsMissingAt: '2026-11-25T10:00:00.000Z' })).toBe('missing');
  });

  it('T21.29 computes calibrationProgressRow across not-drawn, 0 processed, partial progress, smaller pool and full completion', () => {
    expect(calibrationProgressRow(progress())).toBeNull();
    expect(calibrationProgressRow(progress({ calibrationDrawn: true, calibrationCount: 0 }))).toBeNull();

    // Drawn with 0 processed: animated (running: true, percent: 0).
    expect(
      calibrationProgressRow(
        progress({
          calibrationDrawn: true,
          calibrationCount: 50,
          calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
        }),
      ),
    ).toEqual({
      total: 50,
      processed: 0,
      enriched: 0,
      toReview: 0,
      skipped: 0,
      error: 0,
      percent: 0,
      running: true,
    });

    // Partial progress on a smaller draw (12): animated (running: true).
    expect(
      calibrationProgressRow(
        progress({
          calibrationDrawn: true,
          calibrationCount: 12,
          calibrationProgress: { processed: 6, enriched: 3, toReview: 1, skipped: 1, error: 1 },
        }),
      ),
    ).toEqual({
      total: 12,
      processed: 6,
      enriched: 3,
      toReview: 1,
      skipped: 1,
      error: 1,
      percent: 50,
      running: true,
    });

    // Complete (N = total): full 100%, no animation (running: false).
    expect(
      calibrationProgressRow(
        progress({
          calibrationDrawn: true,
          calibrationCount: 50,
          calibrationProgress: { processed: 50, enriched: 42, toReview: 3, skipped: 4, error: 1 },
        }),
      ),
    ).toEqual({
      total: 50,
      processed: 50,
      enriched: 42,
      toReview: 3,
      skipped: 4,
      error: 1,
      percent: 100,
      running: false,
    });
  });

  it('T21.29 canOpenDashboardFromCalibration requires at least 1 processed person at step 7 and allows revisiting from step 8', () => {
    expect(canOpenDashboardFromCalibration(undefined, 7)).toBe(false);
    expect(canOpenDashboardFromCalibration(progress(), 7)).toBe(false);
    expect(canOpenDashboardFromCalibration(progress({ calibrationDrawn: true, calibrationCount: 50 }), 7)).toBe(false);

    for (const breakdown of [
      { processed: 1, enriched: 1, toReview: 0, skipped: 0, error: 0 },
      { processed: 1, enriched: 0, toReview: 1, skipped: 0, error: 0 },
      { processed: 1, enriched: 0, toReview: 0, skipped: 1, error: 0 },
      { processed: 1, enriched: 0, toReview: 0, skipped: 0, error: 1 },
    ]) {
      expect(
        canOpenDashboardFromCalibration(
          progress({ calibrationDrawn: true, calibrationCount: 50, calibrationProgress: breakdown }),
          7,
        ),
        JSON.stringify(breakdown),
      ).toBe(true);
    }

    // Already at step 8 (revisiting step 7 via Back): Continue remains active.
    expect(canOpenDashboardFromCalibration(progress(), 8)).toBe(true);
  });

  it('T21.29 calibrationWaitingState distinguishes drawn, complete-empty-pool (unique - suspects <= 0), complete-waiting (unique > suspects), and running/incomplete/failed', () => {
    // Drawn always takes precedence.
    expect(
      calibrationWaitingState(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 1, expected: 1 } },
          people: { unique: 0, suspects: 0 },
          calibrationDrawn: true,
          calibrationCount: 1,
        }),
      ),
    ).toBe('drawn');

    // Complete + no eligible non-suspect stargazer (0 unique, or all suspects) → empty.
    expect(
      calibrationWaitingState(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 0, expected: 0 } },
          people: { unique: 0, suspects: 0 },
          calibrationDrawn: false,
        }),
      ),
    ).toBe('empty');
    expect(
      calibrationWaitingState(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 1, expected: 1 } },
          people: { unique: 3, suspects: 3 },
          calibrationDrawn: false,
        }),
      ),
    ).toBe('empty');

    // Complete + non-suspect stargazer present (calibration.draw pending asynchronously) → neutral waiting.
    expect(
      calibrationWaitingState(
        progress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 1, expected: 1 } },
          people: { unique: 3, suspects: 2 },
          calibrationDrawn: false,
        }),
      ),
    ).toBe('waiting');

    // Running, incomplete, failed or null run → waiting (even if unique === 0).
    for (const run of [
      null,
      { status: 'running' as const, done: 0, expected: 1 },
      { status: 'incomplete' as const, done: 0, expected: 1 },
      { status: 'failed' as const, done: 0, expected: 1 },
    ]) {
      expect(
        calibrationWaitingState(
          progress({
            ownRepo: { projectId: 1, fullName: 'acme/app', run },
            people: { unique: 0, suspects: 0 },
            calibrationDrawn: false,
          }),
        ),
        JSON.stringify(run),
      ).toBe('waiting');
    }
  });
});
