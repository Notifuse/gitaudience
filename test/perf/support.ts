import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createDb, type Executor, protectPool } from '@gitaudience/db';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { expect } from 'vitest';
import { type DbRole, databaseUrl, type PostgresInfo } from '../support/postgres/container.js';
import type { TestDatabase } from '../support/postgres/database.js';
import { diskUses, type PlanNode, worstHeapFetches } from './plans.js';

export { accessNodes, nodes, type PlanNode } from './plans.js';

/**
 * Tooling of `make perf` (AGENTS.md §7, fiche 18): the restored CI set of
 * 100,000 people in the container of test/perf/run.sh, the plans
 * (`EXPLAIN (ANALYZE, BUFFERS)`) asserted, the times measured and written
 * to the report (`.perf/results.jsonl`, summed up by report.mjs). Plans are
 * blocking; times are reported, never asserted.
 */

export const PERF_DATABASE = 'gitaudience';

export function perfInfo(): PostgresInfo {
  const host = process.env.PERF_POSTGRES_HOST;
  const port = Number(process.env.PERF_POSTGRES_PORT);
  if (host === undefined || !Number.isInteger(port)) {
    throw new Error('the perf tests run with make perf (test/perf/run.sh), which starts their database');
  }
  return { host, port };
}

const pools: pg.Pool[] = [];

/** A protected pool on the perf database for one role (the api role keeps its statement_timeout, T17.11). */
export function perfPool(role: DbRole, max = 5): pg.Pool {
  const pool = protectPool(new pg.Pool({ connectionString: databaseUrl(perfInfo(), role, PERF_DATABASE), max }));
  pool.on('error', () => undefined);
  pools.push(pool);
  return pool;
}

export async function closePerfPools(): Promise<void> {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
}

/** The perf database as a TestDatabase (startTestApi), its pools closed with the others; never dropped. */
export function perfDatabase(): TestDatabase {
  const info = perfInfo();
  return {
    name: PERF_DATABASE,
    info,
    url: (role) => databaseUrl(info, role, PERF_DATABASE),
    pool: (role) => perfPool(role),
    drop: closePerfPools,
  };
}

const dialect = new PgDialect({ casing: 'snake_case' });

export interface Query {
  text: string;
  values: unknown[];
}

/** The text and the parameters of a query of packages/db. */
export function queryOf(statement: SQL): Query {
  const { sql, params } = dialect.sqlToQuery(statement);
  return { text: sql, values: params };
}

/**
 * The queries a function of packages/db sends (reads only): the function
 * runs on a pool whose `query`, and the `query` of each client it lends
 * (a transaction), record each statement but the control ones.
 */
export async function captured<T>(
  role: DbRole,
  run: (db: Executor) => Promise<T>,
): Promise<{ result: T; queries: Query[] }> {
  const pool = perfPool(role, 2);
  const queries: Query[] = [];
  const original = pool.query.bind(pool);
  const recording = (config: unknown, values?: unknown) => {
    if (typeof config === 'string') queries.push({ text: config, values: Array.isArray(values) ? values : [] });
    else if (typeof config === 'object' && config !== null && 'text' in config && typeof config.text === 'string') {
      // Drizzle passes the parameters as the second argument; pg also takes them in the config.
      const given = Array.isArray(values)
        ? values
        : 'values' in config && Array.isArray(config.values)
          ? config.values
          : [];
      queries.push({ text: config.text, values: given });
    }
    // The signature of pg's query is overloaded: the arguments are passed on as they came.
    return (original as (...args: unknown[]) => unknown)(config, values);
  };
  // pg.Pool#query is overloaded; the recorder takes and returns what it does.
  pool.query = recording as typeof pool.query;
  // The statements of a transaction go through a client the pool lends (`connect()`, the promise form drizzle uses):
  // recorded too, without the control statements, until the client is released. The callback form is the one
  // `pool.query` uses itself (already recorded above): passed on untouched.
  const connect = pool.connect.bind(pool);
  const connecting = (...args: unknown[]) => {
    if (args.length > 0) return (connect as (...given: unknown[]) => unknown)(...args);
    return connect().then((client) => {
      const query = client.query;
      const release = client.release;
      const recordingClient = (config: unknown, values?: unknown) => {
        const text =
          typeof config === 'string'
            ? config
            : typeof config === 'object' && config !== null && 'text' in config && typeof config.text === 'string'
              ? config.text
              : null;
        if (text !== null && !/^\s*(begin|commit|rollback|start transaction|set )/i.test(text)) {
          const given = Array.isArray(values)
            ? values
            : typeof config === 'object' && config !== null && 'values' in config && Array.isArray(config.values)
              ? config.values
              : [];
          queries.push({ text, values: given });
        }
        return (query as (...given: unknown[]) => unknown).call(client, config, values);
      };
      // pg.Client#query is overloaded as pg.Pool#query: the recorder takes and returns what it does.
      client.query = recordingClient as typeof client.query;
      client.release = (error?: Error | boolean) => {
        client.query = query;
        client.release = release;
        return release.call(client, error);
      };
      return client;
    });
  };
  // pg.Pool#connect is overloaded (callback or promise): both forms are served above.
  pool.connect = connecting as typeof pool.connect;
  const result = await run(createDb(pool));
  return { result, queries };
}

export interface Explained {
  query: Query;
  plan: PlanNode;
  executionMs: number;
}

/** `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` of a query, in a transaction rolled back (a statement that writes too). */
export async function explain(pool: pg.Pool, query: Query): Promise<Explained> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<{ 'QUERY PLAN': [{ Plan: PlanNode; 'Execution Time': number }] }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.text}`,
      query.values,
    );
    const root = rows[0]?.['QUERY PLAN'][0];
    if (root === undefined) throw new Error('no plan');
    return { query, plan: root.Plan, executionMs: root['Execution Time'] };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/**
 * Blocking (fiche 18, T18.7, #96): nothing on disk, in no node and in no
 * parallel worker (sort, aggregate, hash), and no temporary block written.
 */
export function expectInMemory(explained: Explained, label: string): void {
  expect(diskUses(explained.plan), `${label}: on disk`).toEqual([]);
}

/** Blocking (T18.7): the index-only scans of a relation go back to the heap for at most 1 % of their rows. */
export function expectFewHeapFetches(explained: Explained, relation: string, label: string): void {
  expect(worstHeapFetches(explained.plan, relation), `${label}: heap fetches of ${relation}`).toBeLessThanOrEqual(0.01);
}

/** The blocks a plan reads (shared hit + read, at its root: the children are included). */
export function blocks(explained: Explained): number {
  return (explained.plan['Shared Hit Blocks'] ?? 0) + (explained.plan['Shared Read Blocks'] ?? 0);
}

/** Blocking (T18.7): the blocks read stay under a bound (never a whole read of `audience_stars`, ≈ 10⁵ blocks). */
export function expectBlocksBelow(explained: Explained, bound: number, label: string): void {
  expect(blocks(explained), `${label}: blocks read`).toBeLessThan(bound);
}

/** The pages of each table and materialized view of the base, its indexes included (`pg_class.relpages`). */
export async function relationPages(pool: pg.Pool): Promise<Map<string, number>> {
  const { rows } = await pool.query<{ name: string; pages: number }>(`
    SELECT t.relname AS name, (t.relpages + coalesce(sum(i.relpages), 0))::int AS pages
    FROM pg_class t
    LEFT JOIN pg_index x ON x.indrelid = t.oid
    LEFT JOIN pg_class i ON i.oid = x.indexrelid
    WHERE t.relnamespace = 'public'::regnamespace AND t.relkind IN ('r', 'm')
    GROUP BY t.relname, t.relpages`);
  return new Map(rows.map((row) => [row.name, row.pages]));
}

/**
 * Wall times of `runs` calls after a first one (« à froid »: the first call, the caches of PostgreSQL and of the
 * system kept, fiche 18); the caller times a route before any other call of it.
 */
export async function timed(
  run: () => Promise<unknown>,
  runs = 10,
): Promise<{ coldMs: number; p50Ms: number; p95Ms: number }> {
  const once = async () => {
    const start = performance.now();
    await run();
    return performance.now() - start;
  };
  const coldMs = await once();
  const times: number[] = [];
  for (let k = 0; k < runs; k += 1) times.push(await once());
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.min(times.length - 1, Math.ceil(q * times.length) - 1)] ?? 0;
  return { coldMs: round(coldMs), p50Ms: round(at(0.5)), p95Ms: round(at(0.95)) };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function append(entry: Record<string, unknown>): void {
  const dir = process.env.PERF_REPORT_DIR ?? '.perf';
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'results.jsonl'), `${JSON.stringify(entry)}\n`);
}

/** The kinds of line with their own writer and their own table in the report (report-render.mjs). */
type NamedKind = 'plan' | 'time';

/**
 * Appends a measure to the report of the run (`.perf/results.jsonl`), listed as is under « Measures ». A plan goes
 * through `reportPlan`, a time through `reportTime`: the tables of the report name each query and its time.
 */
export function report<K extends string>(
  entry: { test: string; kind: K extends NamedKind ? never : K } & Record<string, unknown>,
): void {
  append(entry);
}

/** A line of the plans of the report: one statement of a query, as explained. */
export interface PlanStatement {
  /** The text of the statement, its blanks folded, cut at 160 characters. */
  text: string;
  ms: number;
  blocks: number;
}

/** The plan lines of the report: the query named, the sum of the times and blocks of its statements, each of them. */
export function planEntry(
  test: string,
  query: string,
  explained: Explained | readonly Explained[],
  extra: Record<string, unknown> = {},
): { test: string; kind: 'plan'; query: string; ms: number; blocks: number; statements: PlanStatement[] } {
  const statements = (Array.isArray(explained) ? explained : [explained]).map(
    (statement: Explained): PlanStatement => ({
      text: statement.query.text.replace(/\s+/g, ' ').trim().slice(0, 160),
      ms: round(statement.executionMs),
      blocks: blocks(statement),
    }),
  );
  return {
    ...extra,
    test,
    kind: 'plan',
    query,
    ms: round(statements.reduce((sum, statement) => sum + statement.ms, 0)),
    blocks: statements.reduce((sum, statement) => sum + statement.blocks, 0),
    statements,
  };
}

/** Appends the plans of a query (one statement or every statement of a route) to the report. */
export function reportPlan(
  test: string,
  query: string,
  explained: Explained | readonly Explained[],
  extra: Record<string, unknown> = {},
): void {
  append(planEntry(test, query, explained, extra));
}

/** Appends the wall times of a query or a route (`timed`) to the report. */
export function reportTime(
  test: string,
  query: string,
  times: { coldMs: number; p50Ms: number; p95Ms: number },
  extra: Record<string, unknown> = {},
): void {
  append({ ...extra, test, kind: 'time', query, ...times });
}

/** Writes a file of the report (an artefact of the run: plans, pg_stat_statements). */
export function artefact(name: string, content: unknown): void {
  const dir = process.env.PERF_REPORT_DIR ?? '.perf';
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, name), `${typeof content === 'string' ? content : JSON.stringify(content, null, 2)}\n`);
}
