import { describe, expect, it } from 'vitest';
import { queueSendOptions } from './jobs.js';
import {
  hasNextLink,
  ownRepoReserve,
  passIsComplete,
  pointsLeft,
  readOwnRepoRunDetail,
  readStarredRunDetail,
  reposGraphqlBudgetExhausted,
  restBudgetExhausted,
  starredEffectiveRatePerHour,
  starredHourlyCap,
  starredRunDetailSchema,
  starredRunKind,
  starredStateAfterRead,
  suspectOf,
  syncRules,
} from './sync.js';

const DAY = 24 * 60 * 60 * 1000;
const firstStarredAt = new Date('2026-06-01T00:00:00.000Z');
const created = (days: number) => new Date(firstStarredAt.getTime() - days * DAY);

describe('suspect rule (model §3, #90 (3))', () => {
  it('an account created 29 days before its first star is suspect, and stays so whatever the clock; 30 days exactly or 31 is not', () => {
    const profile = { followers: 2, publicRepos: 3, firstStarredAt };
    expect(suspectOf({ ...profile, githubCreatedAt: created(29) })).toEqual({
      suspect: true,
      reasons: ['young_account'],
    });
    // The rule reads no clock: a year later, the same inputs give the same answer.
    expect(suspectOf({ ...profile, githubCreatedAt: created(29) }).suspect).toBe(true);
    expect(suspectOf({ ...profile, githubCreatedAt: created(30) }).suspect).toBe(false);
    expect(suspectOf({ ...profile, githubCreatedAt: created(31) }).suspect).toBe(false);
  });

  it('no public repository and no follower is suspect', () => {
    expect(suspectOf({ followers: 0, publicRepos: 0, firstStarredAt, githubCreatedAt: created(400) })).toEqual({
      suspect: true,
      reasons: ['no_activity'],
    });
  });
});

describe('close of a pass (#90 (1))', () => {
  const base = { paginationComplete: true, read: 100, expected: 100, publicCount: 100 };

  it('T12.17 a totalCount below half of stargazer_count_api is never complete; at half or above, it is', () => {
    expect(passIsComplete({ ...base, read: 0, expected: 0, publicCount: 200 })).toBe(false);
    expect(passIsComplete({ ...base, read: 99, expected: 99, publicCount: 200 })).toBe(false);
    expect(passIsComplete({ ...base, read: 100, expected: 100, publicCount: 200 })).toBe(true);
    // Without a public count (null or 0), only the ±2 % of the totalCount.
    expect(passIsComplete({ ...base, read: 0, expected: 0, publicCount: 0 })).toBe(true);
    expect(passIsComplete({ ...base, publicCount: null })).toBe(true);
  });

  it('T12.1 a repository that grows 10 % between two passes is complete against the totalCount of the same request', () => {
    expect(passIsComplete({ ...base, read: 110, expected: 110, publicCount: 100 })).toBe(true);
    expect(passIsComplete({ ...base, read: 104, expected: 110, publicCount: 100 })).toBe(false);
    expect(passIsComplete({ ...base, paginationComplete: false })).toBe(false);
  });

  it('the detail of a pass is read with its schema; an unknown reason reads as empty', () => {
    expect(readOwnRepoRunDetail({ read: 3, expected: 4, excluded_seen: 1, reason: 'gone' })).toEqual({
      read: 3,
      expected: 4,
      excluded_seen: 1,
      reason: 'gone',
    });
    expect(readOwnRepoRunDetail({ reason: 'nope' })).toEqual({});
  });

  it('the detail of a starred pass accepts paused_until ISO timestamp and falls back to empty on invalid data', () => {
    expect(starredRunDetailSchema.parse({ paused_until: '2026-11-28T21:00:05.000Z' })).toEqual({
      paused_until: '2026-11-28T21:00:05.000Z',
    });
    expect(readStarredRunDetail({ paused_until: '2026-11-28T21:00:05.000Z' })).toEqual({
      paused_until: '2026-11-28T21:00:05.000Z',
    });
    expect(readStarredRunDetail({ reason: 'lost' })).toEqual({ reason: 'lost' });
    expect(readStarredRunDetail({ paused_until: 'not-a-date' })).toEqual({});
  });
});

describe('budget of the starred lists (fiche 03, P12)', () => {
  it('the reserve is 1.5 × the pages of the "own" repositories (a null count counts 0)', () => {
    expect(ownRepoReserve([300])).toBe(4.5);
    expect(ownRepoReserve([2285, 16, null])).toBe(1.5 * (23 + 1));
    expect(ownRepoReserve([])).toBe(0);
  });

  it('the points left are those of GitHub, capped by github_points_per_hour (the points used count against it)', () => {
    expect(pointsLeft({ remaining: 4990, limit: 5000 }, null)).toBe(4990);
    expect(pointsLeft({ remaining: 4990, limit: 5000 }, 1000)).toBe(990);
    expect(pointsLeft({ remaining: 100, limit: 5000 }, 4950)).toBe(50);
    expect(pointsLeft({ remaining: 100, limit: null }, 10)).toBe(100);
  });

  it('T03.3 REST budget rules (#114): reserve, +32 pre-person guard, staggered 0.8× hourly cap, and effective rate', () => {
    expect(starredHourlyCap(null)).toBeNull();
    expect(starredHourlyCap(1000)).toBe(800);
    expect(starredHourlyCap(1)).toBe(1);
    expect(starredEffectiveRatePerHour(null)).toBe(4000);
    expect(starredEffectiveRatePerHour(8000)).toBe(4000);
    expect(starredEffectiveRatePerHour(2500)).toBe(2000);

    // Per-page check (needed = 1): stops at <= reserve.
    expect(restBudgetExhausted({ remaining: 1001, limit: 5000 }, { reserve: 1000, hourlyCap: null })).toBe(false);
    expect(restBudgetExhausted({ remaining: 1000, limit: 5000 }, { reserve: 1000, hourlyCap: null })).toBe(true);
    // Pre-person check (needed = 32): requires remaining >= reserve + 32.
    expect(restBudgetExhausted({ remaining: 1032, limit: 5000 }, { reserve: 1000, hourlyCap: null, needed: 32 })).toBe(
      false,
    );
    expect(restBudgetExhausted({ remaining: 1031, limit: 5000 }, { reserve: 1000, hourlyCap: null, needed: 32 })).toBe(
      true,
    );
    // Staggered hourly cap: stops when cap - (limit - remaining) < min(needed, cap).
    expect(restBudgetExhausted({ remaining: 4200, limit: 5000 }, { reserve: 1000, hourlyCap: 800, needed: 1 })).toBe(
      true,
    );
    expect(restBudgetExhausted({ remaining: 4201, limit: 5000 }, { reserve: 1000, hourlyCap: 800, needed: 1 })).toBe(
      false,
    );
    expect(restBudgetExhausted({ remaining: 4231, limit: 5000 }, { reserve: 1000, hourlyCap: 800, needed: 32 })).toBe(
      true,
    );
    expect(restBudgetExhausted({ remaining: 4232, limit: 5000 }, { reserve: 1000, hourlyCap: 800, needed: 32 })).toBe(
      false,
    );
    // Tiny hourlyCap (< needed): still allows requests when 0 used (min(needed, cap) = cap).
    expect(restBudgetExhausted({ remaining: 5000, limit: 5000 }, { reserve: 1000, hourlyCap: 10, needed: 32 })).toBe(
      false,
    );
  });

  it('T13.18 hasNextLink detects rel="next" without extracting or following any URL', () => {
    expect(hasNextLink(undefined)).toBe(false);
    expect(hasNextLink(null)).toBe(false);
    expect(hasNextLink('')).toBe(false);
    expect(hasNextLink('<https://api.github.com/user/1/starred?page=1>; rel="prev"')).toBe(false);
    expect(
      hasNextLink(
        '<https://api.github.com/user/1/starred?page=2>; rel="next", <https://api.github.com/user/1/starred?page=5>; rel="last"',
      ),
    ).toBe(true);
    expect(hasNextLink('<https://evil.example/ssrf>; rel="next"')).toBe(true);
  });
});

describe('state of a starred list after a reading (fiche 13)', () => {
  const read = { mode: 'full', previous: 'complete', reachedCap: false, stoppedAtPoint: false } as const;
  it('capped at the cap, complete otherwise; an incremental reading stopped at the point keeps a capped list capped', () => {
    expect(starredStateAfterRead(read)).toBe('complete');
    expect(starredStateAfterRead({ ...read, reachedCap: true })).toBe('capped');
    expect(starredStateAfterRead({ ...read, previous: 'capped' })).toBe('complete');
    expect(starredStateAfterRead({ ...read, mode: 'incremental', previous: 'capped', stoppedAtPoint: true })).toBe(
      'capped',
    );
    expect(starredStateAfterRead({ ...read, mode: 'incremental', previous: 'complete', stoppedAtPoint: true })).toBe(
      'complete',
    );
  });

  it('the singletonKey of a plan is per kind and project (or all), that of a lot is run:lot', () => {
    expect(starredRunKind('incremental')).toBe('starred_incremental');
    expect(queueSendOptions('sync.starred_plan', { kind: 'new' })).toEqual({ singletonKey: 'starred_plan:new:all' });
    expect(queueSendOptions('sync.starred_plan', { kind: 'new', project_id: 4 })).toEqual({
      singletonKey: 'starred_plan:new:4',
    });
    expect(queueSendOptions('sync.starred_plan', { kind: 'full' })).toEqual({ singletonKey: 'starred_plan:full:all' });
    expect(queueSendOptions('sync.starred_lot', { run_id: 7, lot: 3 })).toEqual({ singletonKey: '7:3' });
    expect(queueSendOptions('views.refresh_repo_counts', {})).toEqual({ singletonKey: 'views.refresh_repo_counts' });
  });
});

describe('T12.27 T03.3 the GraphQL budget of people.repos (#148)', () => {
  it('T12.27 T03.3 people.repos stops at the reserve 500 + ownRepoReserve of its installation, or at max(1, floor(0.8 × P)) points used; never at 0 point used when the reserve is far', () => {
    const reserve = syncRules.reposGraphqlReserve + ownRepoReserve([40_000]);
    expect(syncRules.reposGraphqlReserve).toBe(500);
    expect(reserve).toBe(1100);
    // The real reserve of GitHub.
    expect(reposGraphqlBudgetExhausted({ remaining: 1101, limit: 5000 }, { reserve, pointsPerHour: null })).toBe(false);
    expect(reposGraphqlBudgetExhausted({ remaining: 1100, limit: 5000 }, { reserve, pointsPerHour: null })).toBe(true);
    // P set: nothing used yet, the job reads (the old pointsLeft rule stopped it at once).
    for (const pointsPerHour of [1, 500, 1000, 2000]) {
      expect(reposGraphqlBudgetExhausted({ remaining: 5000, limit: 5000 }, { reserve, pointsPerHour })).toBe(false);
    }
    // The staggered cap: 0.8 × 1 000 = 800 points used stop it, 799 do not; P = 1 gives a cap of 1.
    expect(reposGraphqlBudgetExhausted({ remaining: 4201, limit: 5000 }, { reserve, pointsPerHour: 1000 })).toBe(false);
    expect(reposGraphqlBudgetExhausted({ remaining: 4200, limit: 5000 }, { reserve, pointsPerHour: 1000 })).toBe(true);
    expect(reposGraphqlBudgetExhausted({ remaining: 4999, limit: 5000 }, { reserve, pointsPerHour: 1 })).toBe(true);
    // Without the limit of the hour, only the reserve counts.
    expect(reposGraphqlBudgetExhausted({ remaining: 1200, limit: null }, { reserve, pointsPerHour: 10 })).toBe(false);
  });
});
