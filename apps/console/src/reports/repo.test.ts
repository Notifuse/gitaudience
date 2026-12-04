import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client.js';
import { alertOfRepo, bucketMonth, cohortRows, isSmallRepo, quarterOf, repoForm, reportState } from './repo.js';

const repo = { id: 1, fullName: 'acme/a', mode: 'own' as const, githubId: 3, description: null };

describe('Audience par repo (fiche 18)', () => {
  it('tells an "own" repository, a comparison one, and one not found on GitHub yet (E-RPO-8)', () => {
    expect(repoForm({ repo })).toBe('own');
    expect(repoForm({ repo: { ...repo, mode: 'compare' } })).toBe('compare');
    expect(repoForm({ repo: { ...repo, mode: 'compare', githubId: null } })).toBe('not_found');
  });

  it('is small under 30 stargazers excluding suspects', () => {
    expect(isSmallRepo({ audience: 29, people: [] })).toBe(true);
    expect(isSmallRepo({ audience: 30, people: null })).toBe(false);
  });

  it('gives the cohorts as shares of the enriched people of each quarter, « Autres » last', () => {
    const rows = cohortRows({
      quarters: [
        { start: '2026-01-01T00:00:00.000Z', enriched: 10 },
        { start: '2026-04-01T00:00:00.000Z', enriched: 0 },
      ],
      byRole: { roles: [{ key: 'backend', counts: [4, 0] }], others: [8, 0] },
    });
    expect(rows).toEqual([
      { key: 'backend', shares: [0.4, null] },
      { key: null, shares: [0.8, null] },
    ]);
    expect(cohortRows({ quarters: [], byRole: null })).toEqual([]);
  });

  it('names a quarter and the current one', () => {
    expect(quarterOf('2026-10-01T00:00:00.000Z', new Date('2026-11-26T00:00:00Z'))).toEqual({
      number: 4,
      year: 2026,
      current: true,
    });
  });

  it('keeps the alerts of the repository, case ignored', () => {
    expect(alertOfRepo({ key: 'acme/a', detail: { full_name: 'Acme/A' } }, 'acme/a')).toBe(true);
    expect(alertOfRepo({ key: 'acme/b', detail: {} }, 'acme/a')).toBe(false);
  });

  it('reads the month of a bucket before its end', () => {
    expect(bucketMonth('2026-12-01T00:00:00.000Z').getUTCMonth()).toBe(10);
  });
});

describe('a report read again (revue du lot 3)', () => {
  it('lets a `not_found` received after a successful read win over the report already shown', () => {
    const gone = new ApiError(404, 'not_found');
    expect(reportState({ data: { any: 1 }, error: gone, isError: true })).toBe('gone');
    expect(reportState({ data: undefined, error: gone, isError: true })).toBe('gone');
    // Another failure of a read again keeps the report shown; without a report, the failure and « Réessayer ».
    expect(reportState({ data: { any: 1 }, error: new ApiError(503, 'unexpected'), isError: true })).toBe('report');
    expect(reportState({ data: undefined, error: new Error('network'), isError: true })).toBe('failure');
    expect(reportState({ data: undefined, error: null, isError: false })).toBe('loading');
    expect(reportState({ data: { any: 1 }, error: null, isError: false })).toBe('report');
  });
});
