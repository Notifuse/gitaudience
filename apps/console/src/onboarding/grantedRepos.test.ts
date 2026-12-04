import type { GithubAppItemView } from '@gitaudience/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppsRefreshController,
  appsRefreshSnapshot,
  filterGrantedRepos,
  grantedRepos,
  intendedRepoNotice,
  orderGrantedRepos,
  REFRESH_POLL_MS,
  REFRESH_WINDOW_MS,
  repoEligibility,
  showsRepoFilter,
  usableInstallations,
} from './grantedRepos.js';

const repos = ['acme/zeta', 'Acme/App', 'acme/beta', 'other/Alpha', 'acme/_tools'].map((fullName) => ({
  fullName,
  description: fullName === 'acme/beta' ? 'The zeta library' : null,
}));
const installation = (
  fullNames: string[],
  overrides: Partial<{ repositorySelection: string; suspended: boolean }> = {},
) => ({
  repositorySelection: 'selected',
  suspended: false,
  repositories: fullNames.map((fullName) => ({ fullName })),
  ...overrides,
});

describe('the selection of a public repository on /projects/new (v17, fiche 21, #105, #116)', () => {
  it('T21.14 gathers only usable installations (selected, non-empty, not suspended)', () => {
    const installations = [
      installation(['acme/a', 'acme/b']),
      installation(['beta/c'], { repositorySelection: 'all' }),
      installation([]),
      installation(['gamma/d'], { suspended: true }),
      installation(['other/e', 'other/f', 'other/g', 'other/h', 'other/i', 'other/j', 'other/k']),
    ];
    expect(usableInstallations(installations)).toHaveLength(2);
    const all = grantedRepos(installations);
    expect(all.map((repo) => repo.fullName)).toEqual([
      'acme/a',
      'acme/b',
      'other/e',
      'other/f',
      'other/g',
      'other/h',
      'other/i',
      'other/j',
      'other/k',
    ]);
    expect(showsRepoFilter(all.length)).toBe(true);
  });

  it('T21.14 flags non-selectable repos with strict priority: private → already_project → no_stargazers', () => {
    const existing = new Set([200]);
    expect(repoEligibility({ githubId: 100, isPrivate: false, stargazerCount: 1 }, existing)).toBe('available');
    expect(repoEligibility({ githubId: 100, isPrivate: false, stargazerCount: 0 }, existing)).toBe('no_stargazers');
    expect(repoEligibility({ githubId: 101, isPrivate: true, stargazerCount: 5 }, existing)).toBe('private');
    expect(repoEligibility({ githubId: 101, isPrivate: true, stargazerCount: 0 }, existing)).toBe('private');
    expect(repoEligibility({ githubId: 200, isPrivate: false, stargazerCount: 5 }, existing)).toBe('already_project');
    expect(repoEligibility({ githubId: 200, isPrivate: false, stargazerCount: 0 }, existing)).toBe('already_project');
    expect(repoEligibility({ githubId: 200, isPrivate: true, stargazerCount: 0 }, existing)).toBe('private');
  });

  it('T21.14 computes localStorage intendedRepo notice following private → already_project → no_stargazers → missing priority', () => {
    const existing = new Set([200]);
    const list = [
      { githubId: 100, ownerId: 1, fullName: 'acme/ok', description: null, stargazerCount: 3, isPrivate: false },
      { githubId: 101, ownerId: 1, fullName: 'acme/priv', description: null, stargazerCount: 0, isPrivate: true },
      { githubId: 200, ownerId: 1, fullName: 'acme/used', description: null, stargazerCount: 0, isPrivate: false },
      { githubId: 102, ownerId: 1, fullName: 'acme/empty', description: null, stargazerCount: 0, isPrivate: false },
    ];
    expect(intendedRepoNotice(undefined, list, existing)).toBeNull();
    expect(intendedRepoNotice('ACME/OK', list, existing)).toBeNull();
    expect(intendedRepoNotice('acme/priv', list, existing)).toEqual({ kind: 'private', repo: 'acme/priv' });
    expect(intendedRepoNotice('acme/used', list, existing)).toEqual({ kind: 'already_project', repo: 'acme/used' });
    expect(intendedRepoNotice('acme/empty', list, existing)).toEqual({ kind: 'no_stargazers', repo: 'acme/empty' });
    expect(intendedRepoNotice('acme/other', list, existing)).toEqual({ kind: 'missing', repo: 'acme/other' });
    // Empty cache: distinguishes a successful read of an empty selected installation from an unread/unusable installation.
    expect(intendedRepoNotice('acme/wanted', [], existing, false)).toBeNull();
    expect(intendedRepoNotice('acme/wanted', [], existing, true)).toEqual({ kind: 'missing', repo: 'acme/wanted' });
  });

  it('T21.14 compares snapshots by App, installation, repo identity, eligibility and stargazerCount (never totals alone)', () => {
    const makeReadyApp = (
      id: number,
      ownerLogin: string,
      repoId: number,
      stars: number,
      isPrivate = false,
    ): GithubAppItemView => ({
      id,
      ownerLogin,
      ownerType: 'organization',
      status: 'ready',
      ownerGithubId: 900_000 + id,
      appId: 1000 + id,
      slug: `app-${ownerLogin}`,
      htmlUrl: `https://github.com/apps/app-${ownerLogin}`,
      installUrl: `https://github.com/apps/app-${ownerLogin}/installations/new`,
      permissions: { metadata: 'read', contents: 'write' },
      projects: [],
      projectCount: 0,
      alerts: [],
      installations: [
        {
          installationId: 70 + id,
          accountGithubId: 900_000 + id,
          accountLogin: ownerLogin,
          repositorySelection: 'selected',
          suspended: false,
          repositories: [
            {
              githubId: repoId,
              ownerId: 900_000 + id,
              fullName: `${ownerLogin}/repo`,
              description: null,
              stargazerCount: stars,
              isPrivate,
            },
          ],
        },
      ],
    });
    const existing = new Set<number>();
    const before = appsRefreshSnapshot([makeReadyApp(1, 'acme', 10, 0), makeReadyApp(2, 'beta', 20, 5)], existing);
    const sameTotalsSwapped = appsRefreshSnapshot(
      [makeReadyApp(1, 'acme', 10, 1), makeReadyApp(2, 'beta', 20, 4)],
      existing,
    );
    const privacyFlipped = appsRefreshSnapshot(
      [makeReadyApp(1, 'acme', 10, 0, true), makeReadyApp(2, 'beta', 20, 5)],
      existing,
    );
    expect(before).not.toBe(sameTotalsSwapped);
    expect(before).not.toBe(privacyFlipped);
  });

  it('T21.14 orders pinned repos first, then case-insensitive binary order; filter matches owner/name only', () => {
    const pinned = new Set(['acme/zeta']);
    expect(orderGrantedRepos(repos, pinned).map((repo) => repo.fullName)).toEqual([
      'acme/zeta',
      'acme/_tools',
      'Acme/App',
      'acme/beta',
      'other/Alpha',
    ]);
    expect(filterGrantedRepos(repos, '  ACME/b ').map((repo) => repo.fullName)).toEqual(['acme/beta']);
    expect(filterGrantedRepos(repos, 'zeta').map((repo) => repo.fullName)).toEqual(['acme/zeta']);
    expect(showsRepoFilter(8)).toBe(false);
    expect(showsRepoFilter(9)).toBe(true);
  });
});

describe('manual installation refresh polling controller (fiche 11 & 21, T21.14)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('T21.14 polls through the full 20 s window on multi-App updates (App A at 2 s, App B at 4 s), disables relaunch during window, and emits neutral timed_out state at 20 s', async () => {
    vi.useFakeTimers();
    const requestRefresh = vi.fn().mockResolvedValue(undefined);
    const seenByTick: number[] = [];
    let tick = 0;
    const pollApps = vi.fn().mockImplementation(async () => {
      tick += 1;
      seenByTick.push(tick);
      // Simulates App A updating on tick 1 (2 s) and App B updating on tick 2 (4 s).
    });
    const states: Array<{ status: string; error: unknown }> = [];
    const controller = new AppsRefreshController({
      requestRefresh,
      pollApps,
      onChange: (state) => states.push({ ...state }),
    });

    await controller.trigger();
    expect(requestRefresh).toHaveBeenCalledTimes(1);
    expect(controller.state).toEqual({ status: 'refreshing', error: null });

    // Duplicate trigger while window is active is ignored.
    await controller.trigger();
    expect(requestRefresh).toHaveBeenCalledTimes(1);

    // Tick 1 (2 s): App A updated, polling continues for App B.
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS);
    expect(seenByTick).toEqual([1]);
    expect(controller.state.status).toBe('refreshing');

    // Tick 2 (4 s): App B updated, polling continues through the full 20 s window.
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS);
    expect(seenByTick).toEqual([1, 2]);
    expect(controller.state.status).toBe('refreshing');

    // Advance to the end of the 20 s window → neutral timed_out state, relaunch enabled again.
    await vi.advanceTimersByTimeAsync(REFRESH_WINDOW_MS - 2 * REFRESH_POLL_MS);
    expect(controller.state).toEqual({ status: 'timed_out', error: null });

    // After timeout, no more polls run and user can trigger again.
    const pollsAtTimeout = pollApps.mock.calls.length;
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS * 2);
    expect(pollApps).toHaveBeenCalledTimes(pollsAtTimeout);

    await controller.trigger();
    expect(requestRefresh).toHaveBeenCalledTimes(2);
    expect(controller.state.status).toBe('refreshing');
    controller.dispose();
  });

  it('T21.14 surfaces POST error and GET poll error without clearing existing data, and stops polling on dispose', async () => {
    vi.useFakeTimers();

    // 1. POST error stops immediately and exposes the error.
    const postErr = new Error('post failed');
    const c1 = new AppsRefreshController({
      requestRefresh: vi.fn().mockRejectedValue(postErr),
      pollApps: vi.fn().mockResolvedValue(undefined),
      onChange: () => undefined,
    });
    await c1.trigger();
    expect(c1.state).toEqual({ status: 'idle', error: postErr });

    // 2. GET poll error stops polling and exposes the error so last valid list stays intact.
    const pollErr = new Error('poll failed');
    const pollApps = vi.fn().mockRejectedValueOnce(pollErr);
    const c2 = new AppsRefreshController({
      requestRefresh: vi.fn().mockResolvedValue(undefined),
      pollApps,
      onChange: () => undefined,
    });
    await c2.trigger();
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS);
    expect(c2.state).toEqual({ status: 'idle', error: pollErr });
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS * 3);
    expect(pollApps).toHaveBeenCalledTimes(1);

    // 3. Unmount (dispose) cancels timers immediately.
    const pollOnDispose = vi.fn().mockResolvedValue(undefined);
    const c3 = new AppsRefreshController({
      requestRefresh: vi.fn().mockResolvedValue(undefined),
      pollApps: pollOnDispose,
      onChange: () => undefined,
    });
    await c3.trigger();
    c3.dispose();
    await vi.advanceTimersByTimeAsync(REFRESH_WINDOW_MS);
    expect(pollOnDispose).not.toHaveBeenCalled();
  });

  it('T21.14 expires strictly at 20 s even if a GET poll hangs indefinitely, and neutralizes late resolve/reject after a retry', async () => {
    vi.useFakeTimers();
    let rejectHangingGet: (err: unknown) => void = () => undefined;
    let resolveSecondAttemptGet: () => void = () => undefined;
    let pollCalls = 0;
    const pollApps = vi.fn().mockImplementation(() => {
      pollCalls += 1;
      if (pollCalls === 1) {
        return new Promise<void>((_, reject) => {
          rejectHangingGet = reject;
        });
      }
      return new Promise<void>((resolve) => {
        resolveSecondAttemptGet = resolve;
      });
    });
    const requestRefresh = vi.fn().mockResolvedValue(undefined);
    const controller = new AppsRefreshController({
      requestRefresh,
      pollApps,
      onChange: () => undefined,
    });

    await controller.trigger();
    // Tick 1 at 2 s starts a GET that hangs beyond 20 s.
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS);
    expect(pollApps).toHaveBeenCalledTimes(1);
    expect(controller.state.status).toBe('refreshing');

    // At exactly 20 s, independent deadline fires even though GET #1 is still hanging.
    await vi.advanceTimersByTimeAsync(REFRESH_WINDOW_MS - REFRESH_POLL_MS);
    expect(controller.state).toEqual({ status: 'timed_out', error: null });

    // No further polls fire after 20 s.
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS * 3);
    expect(pollApps).toHaveBeenCalledTimes(1);

    // User retries (attempt 2): late rejection of GET #1 from attempt 1 must NOT corrupt attempt 2.
    await controller.trigger();
    expect(requestRefresh).toHaveBeenCalledTimes(2);
    expect(controller.state).toEqual({ status: 'refreshing', error: null });

    rejectHangingGet(new Error('late network error from attempt 1'));
    await Promise.resolve();
    await Promise.resolve();
    expect(controller.state).toEqual({ status: 'refreshing', error: null });

    // Attempt 2's own poll at 2 s runs cleanly.
    await vi.advanceTimersByTimeAsync(REFRESH_POLL_MS);
    expect(pollApps).toHaveBeenCalledTimes(2);
    resolveSecondAttemptGet();
    await Promise.resolve();
    expect(controller.state).toEqual({ status: 'refreshing', error: null });
    controller.dispose();
  });
});
