import { describe, expect, it } from 'vitest';
import { boundedSortProblems, diskUses, type PlanNode, queueSortProblems, worstHeapFetches } from './plans.js';

/** The reading of the plans of `make perf` (fiche 18, T18.7, #96), on plans written by hand. */

const sortInMemory = { 'Sort Method': 'quicksort', 'Sort Space Type': 'Memory' };

function parallelSort(worker: Record<string, unknown>): PlanNode {
  return {
    'Node Type': 'Aggregate',
    'Temp Written Blocks': 0,
    Plans: [
      {
        'Node Type': 'Gather Merge',
        Plans: [
          {
            'Node Type': 'Sort',
            ...sortInMemory,
            Workers: [
              { 'Worker Number': 0, ...sortInMemory },
              { 'Worker Number': 1, ...worker },
            ],
            Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'person_facts' }],
          },
        ],
      },
    ],
  };
}

describe('the plans of make perf (T18.7)', () => {
  it('T18.7 a sort spilled to disk in one parallel worker only is seen', () => {
    expect(diskUses(parallelSort(sortInMemory))).toEqual([]);
    expect(diskUses(parallelSort({ 'Sort Method': 'external merge', 'Sort Space Type': 'Disk' }))).toEqual([
      'Sort (worker 1): sort method external merge',
      'Sort (worker 1): sort space Disk',
    ]);
  });

  it('T18.7 an aggregate in batches or on disk in a worker, and temporary blocks written at the root, are seen', () => {
    const plan: PlanNode = {
      'Node Type': 'Finalize HashAggregate',
      'Temp Written Blocks': 12,
      Plans: [
        {
          'Node Type': 'Partial HashAggregate',
          'HashAgg Batches': 1,
          Workers: [{ 'Worker Number': 0, 'HashAgg Batches': 5, 'Disk Usage': 2048 }],
        },
      ],
    };
    expect(diskUses(plan)).toEqual([
      'Finalize HashAggregate: 12 temporary blocks written',
      'Partial HashAggregate (worker 0): disk usage 2048',
      'Partial HashAggregate (worker 0): 5 batches',
    ]);
  });

  it('T18.7 the heap fetches of an index-only scan are counted on its rows over its loops', () => {
    const plan: PlanNode = {
      'Node Type': 'Append',
      Plans: [
        {
          'Node Type': 'Index Only Scan',
          'Relation Name': 'audience_stars',
          'Actual Rows': 100,
          'Actual Loops': 3,
          'Heap Fetches': 6,
        },
        {
          'Node Type': 'Index Only Scan',
          'Relation Name': 'stars',
          'Actual Rows': 10,
          'Actual Loops': 1,
          'Heap Fetches': 0,
        },
      ],
    };
    expect(worstHeapFetches(plan, 'audience_stars')).toBeCloseTo(6 / 300);
    expect(worstHeapFetches(plan, 'stars')).toBe(0);
  });
});

describe('the plan of next_people (T14.21)', () => {
  const picked = (rows: number): PlanNode => ({
    'Node Type': 'Sort',
    ...sortInMemory,
    'Actual Rows': rows,
    Plans: [{ 'Node Type': 'CTE Scan', 'CTE Name': 'picked', 'Actual Rows': rows }],
  });

  it('T14.21 only the sort of the n ≤ 10 people taken is allowed: in memory, over the CTE picked, at most 10 rows', () => {
    const root = (sort: PlanNode): PlanNode => ({
      'Node Type': 'Subquery Scan',
      Plans: [{ 'Node Type': 'WindowAgg', Plans: [sort] }],
    });
    expect(queueSortProblems(root(picked(10)))).toEqual([]);
    expect(queueSortProblems(root(picked(11)))).toEqual(['Sort: 11 rows in, more than 10']);
    expect(
      queueSortProblems(
        root({
          'Node Type': 'Sort',
          ...sortInMemory,
          'Actual Rows': 5,
          Plans: [{ 'Node Type': 'Seq Scan', 'Relation Name': 'locks' }],
        }),
      ),
    ).toEqual(['Sort: not over the CTE picked']);
    expect(
      queueSortProblems(root({ ...picked(4), 'Sort Method': 'external merge', 'Sort Space Type': 'Disk' })),
    ).toEqual(['Sort: on disk']);
    expect(
      queueSortProblems({
        'Node Type': 'Incremental Sort',
        ...sortInMemory,
        Plans: [{ 'Node Type': 'Index Scan', 'Relation Name': 'people' }],
      }),
    ).toEqual(['Incremental Sort: not over the CTE picked']);
  });
});

describe('the sorts of the two writes of next_people (T14.21)', () => {
  const upsert = (sort: Record<string, unknown>): PlanNode => ({
    'Node Type': 'ModifyTable',
    Plans: [{ 'Node Type': 'Sort', ...sort, Plans: [{ 'Node Type': 'Function Scan' }] }],
  });

  it('T14.21 the rows counted are those the sort receives, not those it gives: a top-10 over 1,000 rows is seen', () => {
    const topN: PlanNode = {
      'Node Type': 'Limit',
      Plans: [
        {
          'Node Type': 'Sort',
          ...sortInMemory,
          'Actual Rows': 10,
          'Actual Loops': 1,
          Plans: [{ 'Node Type': 'Seq Scan', 'Actual Rows': 1000, 'Actual Loops': 1 }],
        },
      ],
    };
    expect(boundedSortProblems(topN, 10)).toEqual(['Sort: 1000 rows in, more than 10']);
    const picked: PlanNode = {
      'Node Type': 'WindowAgg',
      Plans: [
        {
          'Node Type': 'Sort',
          ...sortInMemory,
          'Actual Rows': 10,
          Plans: [{ 'Node Type': 'CTE Scan', 'CTE Name': 'picked', 'Actual Rows': 1000, 'Actual Loops': 1 }],
        },
      ],
    };
    expect(queueSortProblems(picked)).toEqual(['Sort: 1000 rows in, more than 10']);
  });

  it('T14.21 a sort of the n people taken, in memory, passes; more than n rows, or on disk in a worker, is seen', () => {
    const fed = (rows: number, loops: number): PlanNode => ({
      'Node Type': 'ModifyTable',
      Plans: [
        {
          'Node Type': 'Sort',
          ...sortInMemory,
          'Actual Rows': rows,
          'Actual Loops': loops,
          Plans: [{ 'Node Type': 'Function Scan', 'Actual Rows': rows, 'Actual Loops': loops }],
        },
      ],
    });
    expect(boundedSortProblems(fed(10, 1), 10)).toEqual([]);
    expect(boundedSortProblems(fed(6, 2), 10)).toEqual(['Sort: 12 rows in, more than 10']);
    expect(
      boundedSortProblems(
        upsert({
          ...sortInMemory,
          'Actual Rows': 4,
          Workers: [{ 'Worker Number': 0, 'Sort Method': 'external merge', 'Sort Space Type': 'Disk' }],
        }),
        10,
      ),
    ).toEqual(['Sort: on disk']);
  });
});
