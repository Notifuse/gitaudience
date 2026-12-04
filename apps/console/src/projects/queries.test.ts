import type { CompareRepoListView } from '@gitaudience/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.js';
import {
  companiesListQuery,
  compareReposPollMs,
  dashboardQuery,
  enrichmentQuery,
  factReportQuery,
  geoQuery,
  isProjectLimitError,
  profileDetailQuery,
  profilesNavQuery,
  projectLimitQueryErrorHandler,
  projectQuery,
  projectSlugFromQueryKey,
  projectsQuery,
  refreshProfilesReports,
} from './queries.js';

function list(pending: boolean[]): CompareRepoListView {
  return {
    items: pending.map((lookupPending, index) => ({
      id: index + 1,
      fullName: `acme/repo-${index + 1}`,
      githubId: lookupPending ? null : 100 + index,
      githubRepoId: lookupPending ? null : 200 + index,
      lookupPending,
      stargazerCount: null,
      description: null,
      overlapCount: null,
      overlap: null,
    })),
  };
}

describe('polling of the competing repositories', () => {
  it('polls while a repository waits for its GitHub lookup and the App of the project is connected', () => {
    expect(compareReposPollMs(list([false, true]), true, 1_500)).toBe(1_500);
  });

  it('stops when no repository waits for its lookup', () => {
    expect(compareReposPollMs(list([false, false]), true, 1_500)).toBe(false);
    expect(compareReposPollMs(undefined, true, 1_500)).toBe(false);
  });

  it('stops when the project has no connected GitHub App: the worker skips the lookup until one is installed', () => {
    expect(compareReposPollMs(list([true]), false, 1_500)).toBe(false);
  });
});

describe('T18.30 refreshProfilesReports & project_limit_exceeded query propagation (#150)', () => {
  it('T18.30 refreshProfilesReports invalidates profile detail/nav, dashboard, fact, geo and companies caches for the target project only', async () => {
    const qc = new QueryClient();
    const orbitKeys: readonly (readonly unknown[])[] = [
      profilesNavQuery('orbit').queryKey,
      profileDetailQuery('orbit', 7).queryKey,
      dashboardQuery('orbit', '12m', { profiles: { '7': { min: 'medium', fresh_only: true } } }).queryKey,
      factReportQuery('orbit', 'roles', { filter: { profiles: { '7': { min: 'medium', fresh_only: true } } } })
        .queryKey,
      geoQuery('orbit', { profiles: { '7': { min: 'medium', fresh_only: true } } }).queryKey,
      companiesListQuery('orbit', new URLSearchParams('profile=7')).queryKey,
    ];
    const beaconKey: readonly unknown[] = dashboardQuery('beacon', '12m').queryKey;
    for (const key of orbitKeys) qc.setQueryData(key, { ok: true });
    qc.setQueryData(beaconKey, { ok: true });

    await refreshProfilesReports(qc, 'orbit');

    for (const key of orbitKeys) {
      expect(qc.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true);
    }
    expect(qc.getQueryState(beaconKey)?.isInvalidated).toBe(false);
  });

  it('T18.30 projectLimitQueryErrorHandler invalidates project detail & projects list on any project-scoped 403 project_limit_exceeded (including enrichment & profiles)', () => {
    expect(isProjectLimitError(new ApiError(403, 'project_limit_exceeded'))).toBe(true);
    expect(isProjectLimitError(new ApiError(403, 'demo_read_only'))).toBe(false);
    expect(isProjectLimitError(new Error('boom'))).toBe(false);

    expect(projectSlugFromQueryKey(enrichmentQuery('orbit').queryKey)).toBe('orbit');
    expect(projectSlugFromQueryKey(profilesNavQuery('orbit').queryKey)).toBe('orbit');
    expect(projectSlugFromQueryKey(projectQuery('orbit').queryKey)).toBeNull();
    expect(projectSlugFromQueryKey(projectsQuery.queryKey)).toBeNull();

    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries').mockResolvedValue();
    const handle = projectLimitQueryErrorHandler(qc);

    // Unrelated error -> ignored
    handle(new ApiError(500, 'unexpected'), { queryKey: enrichmentQuery('orbit').queryKey });
    expect(spy).not.toHaveBeenCalled();

    // Project detail itself -> ignored (avoids loop)
    handle(new ApiError(403, 'project_limit_exceeded'), { queryKey: projectQuery('orbit').queryKey });
    expect(spy).not.toHaveBeenCalled();

    // Enrichment polling 403 project_limit_exceeded -> refreshes project & projects list
    handle(new ApiError(403, 'project_limit_exceeded'), { queryKey: enrichmentQuery('orbit').queryKey });
    expect(spy).toHaveBeenCalledWith({ queryKey: projectQuery('orbit').queryKey });
    expect(spy).toHaveBeenCalledWith({ queryKey: projectsQuery.queryKey });
  });

  it('T18.30 enrichmentQuery stops retrying and stops polling on client 4xx errors', () => {
    const opts = enrichmentQuery('orbit');
    const retry = opts.retry;
    expect(typeof retry).toBe('function');
    if (typeof retry === 'function') {
      expect(retry(0, new ApiError(403, 'project_limit_exceeded'))).toBe(false);
      expect(retry(0, new ApiError(500, 'unexpected'))).toBe(true);
      expect(retry(2, new ApiError(500, 'unexpected'))).toBe(false);
    }
    const interval = opts.refetchInterval;
    expect(typeof interval).toBe('function');
    if (typeof interval === 'function') {
      const result = interval({
        state: {
          data: { phase: 'open' },
          error: new ApiError(403, 'project_limit_exceeded'),
        },
      } as never);
      expect(result).toBe(false);
    }
  });
});
