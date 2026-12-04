import type { GithubAppItemView, GrantedRepo } from '@gitaudience/shared';

/**
 * Repository selection helpers for step 1 (`/projects/new`, v17 multi-App,
 * fiche 11 & 21, #105, #116):
 * - Gathers repositories across all usable installations (`selected`,
 *   non-empty, not suspended) of all `ready` GitHub Apps.
 * - Flags private repositories (`isPrivate`) and repositories that already
 *   have a project so they appear disabled with clear pills.
 * - Shows search filter from 9 repositories onwards.
 */

const FILTER_FROM = 9;
const key = (fullName: string) => fullName.toLowerCase();

interface InstallationLike {
  repositorySelection: string;
  suspended: boolean;
  repositories: readonly unknown[];
}

export function usableInstallations<I extends InstallationLike>(installations: readonly I[]): I[] {
  return installations.filter(
    (installation) =>
      installation.repositorySelection === 'selected' &&
      installation.repositories.length > 0 &&
      !installation.suspended,
  );
}

export function grantedRepos<I extends InstallationLike>(installations: readonly I[]): I['repositories'][number][] {
  return usableInstallations(installations).flatMap((installation) => [...installation.repositories]);
}

/** Gathers deduplicated granted repos across all ready GitHub Apps (multi-App v17). */
export function allGrantedRepos(apps: readonly GithubAppItemView[]): GrantedRepo[] {
  const seen = new Set<number>();
  const out: GrantedRepo[] = [];
  for (const app of apps) {
    if (app.status !== 'ready') continue;
    for (const repo of grantedRepos(app.installations)) {
      if (seen.has(repo.githubId)) continue;
      seen.add(repo.githubId);
      out.push(repo);
    }
  }
  return out;
}

export type RepoEligibility = 'available' | 'private' | 'already_project' | 'no_stargazers';

/**
 * Whether a granted repository can be selected to create a new project
 * (v17, fiches 11, 21 & 24): strict priority `private` → `already_project` → `no_stargazers`.
 */
export function repoEligibility(
  repo: Pick<GrantedRepo, 'githubId' | 'isPrivate' | 'stargazerCount'>,
  existingRepoGithubIds: ReadonlySet<number>,
): RepoEligibility {
  if (repo.isPrivate) return 'private';
  if (existingRepoGithubIds.has(repo.githubId)) return 'already_project';
  if (repo.stargazerCount === 0) return 'no_stargazers';
  return 'available';
}

export type IntendedRepoNotice = {
  kind: 'private' | 'already_project' | 'no_stargazers' | 'missing';
  repo: string;
};

/**
 * Computes the step 1 notice for the repository saved in `localStorage` when
 * it cannot be pre-selected, following the same strict priority as selection
 * and `POST /api/projects`: `private` → `already_project` → `no_stargazers` → `missing`.
 *
 * `hasReadableInstallation` distinguishes a successful read whose `selected`
 * installation has an empty repo cache (`true` → `missing` notice shown) from
 * an installation not yet read or unusable (`false` → `null`).
 */
export function intendedRepoNotice(
  intendedFullName: string | undefined,
  repos: readonly GrantedRepo[],
  existingRepoGithubIds: ReadonlySet<number>,
  hasReadableInstallation = repos.length > 0,
): IntendedRepoNotice | null {
  if (intendedFullName === undefined || intendedFullName.trim() === '' || !hasReadableInstallation) return null;
  const wanted = key(intendedFullName);
  const matched = repos.find((repo) => key(repo.fullName) === wanted);
  if (matched === undefined) return { kind: 'missing', repo: intendedFullName };
  const eligibility = repoEligibility(matched, existingRepoGithubIds);
  if (eligibility === 'available') return null;
  return { kind: eligibility, repo: matched.fullName };
}

/**
 * Canonical snapshot of GitHub Apps, installations and granted repositories
 * keyed by App / installation / repo identity, eligibility and `stargazerCount`
 * (never totals alone, fiche 21, T21.14).
 */
export function appsRefreshSnapshot(
  apps: readonly GithubAppItemView[],
  existingRepoGithubIds: ReadonlySet<number>,
): string {
  return [...apps]
    .sort((a, b) => a.id - b.id)
    .map((app) => {
      const installations = [...app.installations]
        .sort((a, b) => a.installationId - b.installationId)
        .map((inst) => {
          const repos = [...inst.repositories]
            .sort((a, b) => a.githubId - b.githubId)
            .map((repo) => {
              const eligibility = repoEligibility(repo, existingRepoGithubIds);
              return `${repo.githubId}:${key(repo.fullName)}:${eligibility}:${repo.stargazerCount}`;
            })
            .join(',');
          return `${inst.installationId}:${inst.accountGithubId}:${inst.repositorySelection}:${inst.suspended ? 1 : 0}[${repos}]`;
        })
        .join(';');
      return `${app.id}:${app.status}(${installations})`;
    })
    .join('|');
}

export const REFRESH_WINDOW_MS = 20_000;
export const REFRESH_POLL_MS = 2_000;

export interface AppsRefreshState {
  status: 'idle' | 'refreshing' | 'timed_out';
  error: unknown;
}

export interface AppsRefreshControllerOptions {
  requestRefresh: () => Promise<void>;
  pollApps: () => Promise<void>;
  onChange: (state: AppsRefreshState) => void;
  windowMs?: number;
  pollMs?: number;
}

/**
 * Coordinates the manual « Refresh from GitHub » action on `/projects/new` (fiches 11 & 21):
 * - Disables relaunch while a 20 s polling window is active;
 * - Polls through the full 20 s window so multi-App refreshes (Apps updated sequentially
 *   by the worker) keep updating live without stopping prematurely on the first App;
 * - Ends with a neutral `timed_out` state at 20 s;
 * - Surfaces POST / GET errors while letting the caller keep the last valid data;
 * - Cancels timers and ignores late callbacks on `dispose()` (unmount).
 */
export class AppsRefreshController {
  private current: AppsRefreshState = { status: 'idle', error: null };
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private attempt = 0;
  private pollInFlight = false;
  private readonly windowMs: number;
  private readonly pollMs: number;

  constructor(private readonly options: AppsRefreshControllerOptions) {
    this.windowMs = options.windowMs ?? REFRESH_WINDOW_MS;
    this.pollMs = options.pollMs ?? REFRESH_POLL_MS;
  }

  get state(): AppsRefreshState {
    return this.current;
  }

  private setState(next: AppsRefreshState): void {
    if (this.disposed) return;
    this.current = next;
    this.options.onChange(next);
  }

  private stopTimers(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.deadlineTimer !== null) {
      clearTimeout(this.deadlineTimer);
      this.deadlineTimer = null;
    }
  }

  async trigger(): Promise<void> {
    if (this.disposed || this.current.status === 'refreshing') return;
    const id = ++this.attempt;
    this.pollInFlight = false;
    this.stopTimers();
    this.setState({ status: 'refreshing', error: null });
    try {
      await this.options.requestRefresh();
    } catch (error) {
      if (this.disposed || id !== this.attempt) return;
      this.stopTimers();
      this.setState({ status: 'idle', error });
      return;
    }
    if (this.disposed || id !== this.attempt) return;

    this.deadlineTimer = setTimeout(() => {
      if (this.disposed || id !== this.attempt || this.current.status !== 'refreshing') return;
      // Bump attempt so any in-flight GET from this window cannot corrupt timed_out or a later retry.
      this.attempt += 1;
      this.pollInFlight = false;
      this.stopTimers();
      this.setState({ status: 'timed_out', error: null });
    }, this.windowMs);

    this.pollTimer = setInterval(() => {
      void this.tick(id);
    }, this.pollMs);
  }

  private async tick(id: number): Promise<void> {
    if (this.disposed || id !== this.attempt || this.current.status !== 'refreshing' || this.pollInFlight) return;
    this.pollInFlight = true;
    try {
      await this.options.pollApps();
    } catch (error) {
      if (this.disposed || id !== this.attempt || this.current.status !== 'refreshing') return;
      this.pollInFlight = false;
      this.stopTimers();
      this.setState({ status: 'idle', error });
      return;
    }
    if (this.disposed || id !== this.attempt) return;
    this.pollInFlight = false;
  }

  dispose(): void {
    this.disposed = true;
    this.attempt += 1;
    this.pollInFlight = false;
    this.stopTimers();
  }
}

function compareNames(a: string, b: string): number {
  const ka = key(a);
  const kb = key(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

export function orderGrantedRepos<T extends { fullName: string }>(
  repos: readonly T[],
  pinned: ReadonlySet<string>,
): T[] {
  return [...repos].sort((a, b) => {
    const pa = pinned.has(key(a.fullName));
    const pb = pinned.has(key(b.fullName));
    if (pa !== pb) return pa ? -1 : 1;
    return compareNames(a.fullName, b.fullName);
  });
}

export function filterGrantedRepos<T extends { fullName: string }>(repos: readonly T[], text: string): T[] {
  const wanted = text.trim().toLowerCase();
  if (wanted === '') return [...repos];
  return repos.filter((repo) => key(repo.fullName).includes(wanted));
}

export function showsRepoFilter(count: number): boolean {
  return count >= FILTER_FROM;
}
