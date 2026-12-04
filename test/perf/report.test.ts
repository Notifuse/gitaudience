import { describe, expect, it } from 'vitest';
import { renderReport } from './report-render.mjs';
import { type Explained, planEntry } from './support.js';

/**
 * The report of `make perf` (.perf/report.md, fiche 18 T18.7 to T18.9): every
 * line of a table names its query and its time. A plan of the perf tests was
 * written with the names of their own fields (`route`, `write`, `executionMs`,
 * `statements`), the report read `label` and `executionMs`: its tables showed
 * `undefined`.
 */

const run = { key: 'g1-0000_start-abc-wdef-s1', obtained: 'cached', at: '2026-11-25T00:00:00.000Z' };

function explained(text: string, ms: number, hit: number): Explained {
  return {
    query: { text, values: [] },
    plan: { 'Node Type': 'Seq Scan', 'Shared Hit Blocks': hit, 'Shared Read Blocks': 1 },
    executionMs: ms,
  };
}

const route = planEntry('T18.7', 'repo own all', [
  explained('SELECT count(*)\n   FROM stars s', 12.34, 99),
  explained('SELECT 1', 0.5, 9),
]);

describe('the report of make perf', () => {
  it('a plan of a route: its query, its statements, the sum of their times and of their blocks', () => {
    expect(route).toMatchObject({ test: 'T18.7', kind: 'plan', query: 'repo own all', ms: 12.8, blocks: 110 });
    expect(route.statements).toEqual([
      { text: 'SELECT count(*) FROM stars s', ms: 12.3, blocks: 100 },
      { text: 'SELECT 1', ms: 0.5, blocks: 10 },
    ]);
  });

  it('every row of the tables of plans and of times names its query and its time, none says undefined', () => {
    const text = renderReport(
      [
        route,
        planEntry('T14.21', 'next_people pick', explained('SELECT p.id FROM people p', 13.4, 10)),
        { test: 'T18.7', kind: 'time', query: 'overlap 11', coldMs: 454.6, p50Ms: 521.1, p95Ms: 622.3 },
        { test: 'T18.7', kind: 'time', query: 'top-repos', coldMs: 13.1, p50Ms: 13.3, p95Ms: 14.4 },
        { test: 'T14.21', kind: 'latency', agents: 10, p95Ms: 11 },
        { test: 'T18.9', kind: 'table', name: 'audience_stars', bytes: 2 * 1024 * 1024 },
      ],
      run,
    );
    expect(text).not.toContain('undefined');
    expect(text).toContain('| T18.7 | repo own all | 2 | 12.8 | 110 |');
    expect(text).toContain('| T14.21 | next_people pick | 1 | 13.4 | 11 |');
    expect(text).toContain('| T18.7 | overlap 11 | 454.6 | 521.1 | 622.3 ⚠ |');
    expect(text).toContain('| T18.7 | top-repos | 13.1 | 13.3 | 14.4 |');
    expect(text).toContain('1 of 2 above 300 ms.');
    expect(text).toContain('| T18.7 | repo own all | 12.3 | 100 | `SELECT count(*) FROM stars s` |');
    expect(text).toContain('- T14.21 latency: `{"agents":10,"p95Ms":11}`');
  });

  it('T18.9 the size of each relation and its change from the previous run', () => {
    const text = renderReport(
      [
        { test: 'T18.9', kind: 'database', bytes: 3 * 1024 * 1024 },
        { test: 'T18.9', kind: 'table', name: 'audience_stars', bytes: 2 * 1024 * 1024 },
        { test: 'T18.9', kind: 'index', name: 'audience_stars_repo_id_person_id', bytes: 1024 * 1024 },
      ],
      {
        ...run,
        previous: [
          { test: 'T18.9', kind: 'database', bytes: 4 * 1024 * 1024 },
          { test: 'T18.9', kind: 'table', name: 'audience_stars', bytes: 1024 * 1024 },
        ],
      },
    );
    expect(text).toContain('| (database) | database | 3.0 MB | −1.0 MB |');
    expect(text).toContain('| audience_stars | table | 2.0 MB | +1.0 MB |');
    expect(text).toContain('| audience_stars_repo_id_person_id | index | 1.0 MB | absent before |');
    expect(text).not.toContain('No size measured by a previous run');
  });

  it('T18.9 without a size in the previous run (none, or a run before T18.9), no change is given and nothing is « absent before »', () => {
    const sizes = [
      { test: 'T18.9', kind: 'database', bytes: 3 * 1024 * 1024 },
      { test: 'T18.9', kind: 'index', name: 'pgboss.job_pkey', bytes: 1024 * 1024 },
    ];
    for (const previous of [[], [{ test: 'T18.7', kind: 'time', query: 'alerts', coldMs: 1, p50Ms: 1, p95Ms: 1 }]]) {
      const text = renderReport(sizes, { ...run, previous });
      expect(text).toContain('No size measured by a previous run: no change to give.');
      expect(text).toContain('| (database) | database | 3.0 MB | – |');
      expect(text).toContain('| pgboss.job_pkey | index | 1.0 MB | – |');
      expect(text).not.toContain('absent before');
    }
  });
});
