import { createDb, type Executor } from '@gitaudience/db';
import { type CompanyFilter, readBestStargazersForProfile, readCompanyPage } from '@gitaudience/db/companies/read';
import { readPublishedConfig } from '@gitaudience/db/config/read';
import { countScored, countScoredSql, type PeopleWhere, scoredPageSql, starPageSql } from '@gitaudience/db/people/read';
import {
  type ProfileFocusDiagnosticSpec,
  type ReportScope,
  readProfileFocusDiagnostics,
  readScopePeople,
} from '@gitaudience/db/reports/read';
import { type DashboardFilter, SMALL_GROUP_PEOPLE, type StoredFact } from '@gitaudience/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReportsService } from '../../apps/api/src/reports/reports.service.js';
import {
  accessNodes,
  artefact,
  blocks,
  captured,
  closePerfPools,
  type Explained,
  expectFewHeapFetches,
  expectInMemory,
  explain,
  nodes,
  perfPool,
  type Query,
  queryOf,
  relationPages,
  report,
  reportPlan,
  reportTime,
  timed,
} from './support.js';

/**
 * The reports on the CI set (fiche 18, T18.7, v16 step 7): every statement
 * of every route, as `ReportsService` sends it with the api role (its
 * `statement_timeout` applies), explained by `EXPLAIN (ANALYZE, BUFFERS)`.
 * Blocking: nothing on disk in any node nor worker; the blocks read under
 * the bound of their family (from `pg_class.relpages`); the overlap and the
 * UpSet by an index-only scan of `audience_stars (repo_id, person_id)`
 * with at most 1 % of heap fetches; the distributions by fact (#106) never
 * read `enrichments`, never a whole `person_fact_values` (an index whose
 * first column is `fact_key`), `person_facts` by one node, the same join of
 * the repository as the other cards of the screen; the counters of the
 * target profiles (#107) never read `enrichments`. Reported: the first call
 * (« à froid », the caches of PostgreSQL and of the system kept) and the
 * p95 of each route. The enrichments are those of the generator (v16 step
 * 10).
 */

const NOW = new Date('2026-11-17T00:00:00.000Z');
const clock = { now: () => NOW, monotonicMs: () => 0 };

let worker: pg.Pool;
let api: pg.Pool;
let superuser: pg.Pool;
let projectId = 0;
let witnessProjectId = 0;
let pages: Map<string, number>;
let indexPages: Map<string, number>;
let tuples: Map<string, number>;
let facts: StoredFact[] = [];
/** The published facts: one of each distributable type, and a company fact. */
let picked: Array<{ label: string; fact: StoredFact; rows: number }>;
/** Row count in `person_fact_values` per fact_key on the main project. */
let factRowCounts: Map<string, number>;
let compare: { id: number; githubRepoId: number; stars: number };
/** The comparison repositories, by number of stars read, the largest first. */
let compares: Array<{ id: number; githubRepoId: number; stars: number }>;

beforeAll(async () => {
  worker = perfPool('worker', 4);
  api = perfPool('api', 8);
  superuser = perfPool('superuser');
  pages = await relationPages(superuser);
  const { rows: indexes } = await superuser.query<{ name: string; pages: number }>(
    `SELECT relname AS name, relpages::int AS pages FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'i'`,
  );
  indexPages = new Map(indexes.map((row) => [row.name, row.pages]));
  const { rows: counted } = await superuser.query<{ name: string; n: number }>(
    `SELECT relname AS name, greatest(reltuples, 1)::float8 AS n FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'm')`,
  );
  tuples = new Map(counted.map((row) => [row.name, row.n]));

  const { rows: proj } = await superuser.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 2');
  projectId = proj[0]?.id ?? 0;
  witnessProjectId = proj[1]?.id ?? projectId;
  const published = await readPublishedConfig(createDb(worker), projectId);
  facts = published?.config.facts ?? [];
  const { rows: perFact } = await superuser.query<{ fact_key: string; n: number }>(
    'SELECT fact_key, count(*)::int AS n FROM person_fact_values WHERE project_id = $1 GROUP BY fact_key',
    [projectId],
  );
  factRowCounts = new Map(perFact.map((row) => [row.fact_key, row.n]));
  const find = (label: string, test: (fact: StoredFact) => boolean) => {
    const fact = facts.find(test);
    if (fact === undefined) throw new Error(`the configuration of the CI set has no ${label} fact`);
    return { label, fact };
  };
  const chosen = [
    find('bool', (fact) => fact.type === 'bool' && fact.scope === 'person'),
    find('choice ordered', (fact) => fact.type === 'choice' && fact.ordered === true),
    find('multi', (fact) => fact.type === 'multi'),
    find('list', (fact) => fact.type === 'list'),
    find('company', (fact) => fact.scope === 'company' && fact.type === 'choice'),
  ];
  picked = chosen.map((entry) => ({ ...entry, rows: factRowCounts.get(entry.fact.key) ?? 0 }));
  const { rows: others } = await superuser.query<{ id: number; github_repo_id: number; stars: number }>(
    `SELECT c.id, c.github_repo_id,
            (SELECT count(*)::int FROM audience_stars a WHERE a.project_id = c.project_id AND a.repo_id = c.github_repo_id) AS stars
     FROM compare_repos c WHERE c.project_id = $1 AND c.github_repo_id IS NOT NULL ORDER BY stars DESC, c.id`,
    [projectId],
  );
  compares = others.map((row) => ({ id: row.id, githubRepoId: row.github_repo_id, stars: row.stars }));
  const largest = compares[0];
  if (largest === undefined || projectId === 0) throw new Error('the CI set has no project or comparison repository');
  compare = largest;
  report({
    test: 'T18.7',
    kind: 'set',
    facts: picked.map((entry) => `${entry.label}:${entry.fact.key}:${entry.rows}`),
    compareStars: compares.map((repo) => repo.stars),
  });
}, 3_600_000);
afterAll(closePerfPools);

/** The relations whose whole read a report must never need (fiche 18, T18.7). */
const large = new Set(['enrichments', 'github_repos', 'audience_stars', 'person_fact_values']);

interface Family {
  /** Stars read of the comparison repositories of the route (one page per star for a read of `starred_at`). */
  compareStars: number;
  /** The rows of `person_fact_values` the query may read (those of its fact). */
  factRows: number;
}

/**
 * The bound of the blocks of a statement (T18.7), from `pg_class.relpages`:
 * 1.5 × the pages (table and indexes) of every relation it reads but the
 * large ones; for `person_fact_values`, 1.5 × its pages in proportion to
 * the rows of the fact; for `audience_stars`, one page per star of the
 * comparison repositories plus 10,000 when the statement reads
 * `starred_at`, 1.5 × the pages of its index `(repo_id, person_id)` in
 * proportion to those stars plus 1,000 for an index-only read; 1,000
 * blocks of the catalogs and small tables on top.
 */
function boundOf(explained: Explained, family: Family): number {
  const relations = new Set(nodes(explained.plan).flatMap((node) => node['Relation Name'] ?? []));
  let bound = 1000;
  for (const relation of relations) {
    if (!large.has(relation)) bound += 1.5 * (pages.get(relation) ?? 0);
  }
  if (relations.has('person_fact_values')) {
    bound += 1.5 * (pages.get('person_fact_values') ?? 0) * (family.factRows / (tuples.get('person_fact_values') ?? 1));
  }
  if (relations.has('audience_stars')) {
    const heap = nodes(explained.plan).some(
      (node) => node['Relation Name'] === 'audience_stars' && node['Node Type'] !== 'Index Only Scan',
    );
    bound += heap
      ? family.compareStars + 10_000
      : 1.5 *
          (indexPages.get('audience_stars_repo_id_project_id_person_id') ?? 0) *
          (family.compareStars / (tuples.get('audience_stars') ?? 1)) +
        1000;
  }
  return Math.round(bound);
}

/** The routes already run in this file (by the capture of their statements or by their times). */
const ran = new Set<string>();

/** The statements of a route as the service sends them with the api role, each explained. */
async function routePlans(route: string, run: (service: ReportsService) => Promise<unknown>): Promise<Explained[]> {
  ran.add(route);
  const { queries } = await captured('api', (db: Executor) => run(new ReportsService(db, clock)));
  const explained: Explained[] = [];
  for (const query of queries) explained.push(await explain(api, query));
  return explained;
}

const shortText = (query: Query) => query.text.replace(/\s+/g, ' ').slice(0, 160);

/** The blocking checks every statement of a report passes (T18.7). */
function expectBounded(explained: Explained, family: Family, label: string, witness = false): void {
  expectInMemory(explained, `${label}: ${shortText(explained.query)}`);
  const bound = witness ? Math.min(boundOf(explained, family), 10_000) : boundOf(explained, family);
  if (blocks(explained) >= bound) {
    artefact('t18.7-plans.json', {
      label,
      bound,
      blocks: blocks(explained),
      query: explained.query.text,
      plan: explained.plan,
    });
  }
  expect(blocks(explained), `${label}: blocks of ${shortText(explained.query)}`).toBeLessThan(bound);
  // On the 100k project, fenced subqueries must hash-join; on the 1k witness project, Postgres may pick a tiny
  // index nested loop (< 1 ms, bounded above at < 10,000 blocks to prove isolation from the 100k project).
  if (!witness) expectHashedFences(explained, label);
}

/** An access repeated more often than this is a probe per person (parallel workers count 3 loops at most). */
const PROBE_LOOPS = 100;

/**
 * The fenced subqueries (`OFFSET 0`) of a statement (review of step 7):
 * `OFFSET 0` keeps the planner from probing them, it does not make it join
 * by hash. Blocking: a join by hash in the plan, and no access to a table
 * or an index repeated once per person (`Actual Loops` above 100).
 */
function expectHashedFences(explained: Explained, label: string): void {
  if (!/OFFSET 0/.test(explained.query.text)) return;
  const text = `${label}: ${shortText(explained.query)}`;
  expect(
    nodes(explained.plan).some((node) => node['Node Type'] === 'Hash Join'),
    `${text}: a hash join (${nodes(explained.plan)
      .map((node) => node['Node Type'])
      .join(', ')})`,
  ).toBe(true);
  const probes = nodes(explained.plan)
    .filter((node) => node['Relation Name'] !== undefined && Number(node['Actual Loops'] ?? 0) > PROBE_LOOPS)
    .map((node) => `${node['Node Type']} ${node['Relation Name']} × ${node['Actual Loops']}`);
  expect(probes, `${text}: probes once per person`).toEqual([]);
}

/**
 * The join of the repository of a plan (fiche 18: the same fragment `<repo>`
 * for every card of the screen): the relations it reads among `stars`,
 * `audience_stars` and `starred_reads`. The kind of each scan may differ
 * (a card that reads `starred_at` goes to the heap), the relations joined do
 * not.
 */
function repoJoin(explained: Explained): string[] {
  const joined = new Set(
    nodes(explained.plan).flatMap((node) => {
      const relation = node['Relation Name'];
      return relation === 'stars' || relation === 'audience_stars' || relation === 'starred_reads' ? [relation] : [];
    }),
  );
  return [...joined].sort();
}

const reads = (explained: Explained, relation: string) =>
  nodes(explained.plan).filter((node) => node['Relation Name'] === relation);

/**
 * The times of a route (reported): its first call (« à froid », fiche 18: the caches of PostgreSQL and of the system
 * kept), then the p50 and p95 of the next ones. Measured before its statements are captured and explained, so that
 * the first call timed is the first call of the route in this file (review before the merge of v16).
 */
async function measured(
  route: string,
  run: (service: ReportsService) => Promise<unknown>,
  testId = 'T18.7',
): Promise<void> {
  expect(ran.has(route), `${route}: timed before any other call of the route`).toBe(false);
  ran.add(route);
  const service = new ReportsService(createDb(api), clock);
  reportTime(testId, route, await timed(() => run(service)));
}

function usesIndex(explained: Explained, index: string): boolean {
  return nodes(explained.plan).some((node) => node['Index Name'] === index);
}

async function storedValue(pid: number, key: string, order: 'most' | 'least'): Promise<string> {
  const { rows } = await superuser.query<{ value_norm: string }>(
    `SELECT value_norm FROM person_fact_values WHERE project_id = $1 AND fact_key = $2 AND value_norm <> 'unknown'
     GROUP BY value_norm ORDER BY count(*) ${order === 'most' ? 'DESC' : 'ASC'}, value_norm LIMIT 1`,
    [pid, key],
  );
  const value = rows[0]?.value_norm;
  if (value === undefined) throw new Error(`no value of ${key} for project ${pid}`);
  return value;
}

function selectiveNeedle(text: string): string {
  const words = text
    .split(/[^a-z0-9]+/i)
    .filter((word) => word.length >= 4)
    .sort((a, b) => b.length - a.length);
  return words[0] ?? text.slice(0, 8);
}

describe('T18.7 the plans and the times of the reports on the CI set', () => {
  // The audience of a repository first: the distributions by fact capture its statements (the join of the screen),
  // and a route is timed before any other call of it.
  it('T18.7 the audience of a repository ("own" and comparison, 12 months and since the start) and the geography', async () => {
    const smallest = compares.at(-1) ?? compare;
    const cases: Array<[string, number, number | undefined, number]> = [
      ['own', projectId, undefined, 0],
      ['own witness', witnessProjectId, undefined, 0],
      ['compare', projectId, compare.id, compare.stars],
      ['compare small', projectId, smallest.id, smallest.stars],
    ];
    for (const [label, pid, repo, compareStars] of cases) {
      for (const period of ['12m', 'all'] as const) {
        const name = `repo ${label} ${period}`;
        // « Ce qui distingue » of an "own" repository reads the comparison repositories too.
        const stars = label.startsWith('own') ? compares.reduce((sum, other) => sum + other.stars, 0) : compareStars;
        const query = repo === undefined ? { period } : { repo, period };
        await measured(name, (service) => service.repoAudience(query, pid));
        const explained = await routePlans(name, (service) => service.repoAudience(query, pid));
        for (const statement of explained) {
          expectBounded(
            statement,
            { compareStars: stars, factRows: tuples.get('person_fact_values') ?? 0 },
            name,
            pid === witnessProjectId,
          );
          expect(reads(statement, 'enrichments'), name).toEqual([]);
        }
        reportPlan('T18.7', name, explained);
      }
    }
    const roles = picked.find((entry) => entry.label === 'multi');
    const role = roles?.fact.options?.[0]?.key;
    const geos: Array<[string, Parameters<ReportsService['geo']>[0], number, number]> = [
      ['geo all', {}, 0, 0],
      ['geo role', role === undefined ? {} : { filter: { facts: { roles: { values: [role] } } } }, 0, roles?.rows ?? 0],
    ];
    for (const [name, query, compareStars, factRows] of geos) {
      await measured(name, (service) => service.geo(query, projectId));
      const explained = await routePlans(name, (service) => service.geo(query, projectId));
      for (const statement of explained) expectBounded(statement, { compareStars, factRows }, name);
      reportPlan('T18.7', name, explained);
    }
  });

  it('T18.7 the distributions by fact (#106): bool, choice ordered, multi, list and a company fact, without repository, on the witness project and on comparison repositories', async () => {
    const smallest = compares.at(-1) ?? compare;
    const scopes: Array<[string, number, number | undefined, number]> = [
      ['all', projectId, undefined, 0],
      ['witness', witnessProjectId, undefined, 0],
      ['compare', projectId, compare.id, compare.stars],
      ['compare small', projectId, smallest.id, smallest.stars],
    ];
    for (const [scopeLabel, pid, repo, compareStars] of scopes) {
      // The join of the repository of the other cards of the screen: the counts of the screen Audience par repo.
      const screen =
        repo === undefined
          ? []
          : (
              await routePlans(`repo ${scopeLabel} 12m`, (service) =>
                service.repoAudience({ repo, period: '12m' }, pid),
              )
            ).filter((explained) => /count\(\*\) FILTER \(WHERE f\.suspect_effective\)/.test(explained.query.text));
      const reference = screen[0] === undefined ? null : repoJoin(screen[0]);
      for (const { label, fact, rows } of picked) {
        const name = `fact ${label} ${scopeLabel}`;
        const run = (service: ReportsService) =>
          service.fact(repo === undefined ? { fact: fact.key } : { fact: fact.key, repo }, pid);
        await measured(name, run);
        const explained = await routePlans(name, run);
        const distribution = explained.filter((statement) => /person_fact_values/.test(statement.query.text));
        expect(distribution.length, name).toBeGreaterThanOrEqual(2);
        for (const statement of explained) {
          expectBounded(statement, { compareStars, factRows: rows }, name, pid === witnessProjectId);
          expect(reads(statement, 'enrichments'), name).toEqual([]);
        }
        for (const statement of distribution) {
          const text = shortText(statement.query);
          expect(
            reads(statement, 'person_fact_values').filter((node) => node['Node Type'] === 'Seq Scan'),
            `${name}: ${text}`,
          ).toEqual([]);
          const indexes = nodes(statement.plan).flatMap((node) => {
            const index = node['Index Name'];
            return typeof index === 'string' && index.startsWith('person_fact_values') ? [index] : [];
          });
          expect(
            indexes.length > 0 &&
              indexes.every((index) =>
                ['person_fact_values_project_fact_key_value_norm', 'person_fact_values_company'].includes(index),
              ),
            `${name}: person_fact_values by an index on (project_id, fact_key) first (${accessNodes(statement.plan).join(', ')})`,
          ).toBe(true);
          // Index only (model §2.5, second avis 59): a company fact by the covering index of the companies, a
          // person fact by (project_id, fact_key, value_norm, person_id), but the bars of a person list (their display
          // is in the table); at most 1 % of heap fetches.
          const listBars =
            fact.scope === 'person' && fact.type === 'list' && /value_display/.test(statement.query.text);
          if (!listBars) {
            const expected =
              fact.scope === 'company'
                ? 'person_fact_values_company'
                : 'person_fact_values_project_fact_key_value_norm';
            expect(
              reads(statement, 'person_fact_values').map((node) => `${node['Node Type']} ${node['Index Name'] ?? ''}`),
              `${name}: person_fact_values index only: ${text}`,
            ).toEqual(reads(statement, 'person_fact_values').map(() => `Index Only Scan ${expected}`));
            expectFewHeapFetches(statement, 'person_fact_values', `${name}: ${text}`);
          }
          expect(reads(statement, 'person_facts'), `${name}: person_facts by one node: ${text}`).toHaveLength(1);
          if (reference !== null) expect(repoJoin(statement), `${name}: the join of the repository`).toEqual(reference);
        }
        reportPlan('T18.7', name, explained);
      }
    }
  });

  it('T18.7 the dashboard (with the counters of the target profiles, #107, and integrated cohorts, #129) and the top of the repositories', async () => {
    const roles = picked.find((entry) => entry.label === 'multi');
    for (const period of ['12m', 'all'] as const) {
      await measured(`dashboard ${period}`, (service) => service.dashboard({ period }, projectId));
      const explained = await routePlans(`dashboard ${period}`, (service) => service.dashboard({ period }, projectId));
      for (const statement of explained) {
        expectBounded(
          statement,
          { compareStars: compares.reduce((sum, repo) => sum + repo.stars, 0), factRows: roles?.rows ?? 0 },
          `dashboard ${period}`,
        );
        expect(reads(statement, 'enrichments'), `dashboard ${period}`).toEqual([]);
      }
      const profiles = explained.find((statement) => /target_profiles/.test(statement.query.text));
      expect(profiles, 'the counters of the target profiles').toBeDefined();
      reportPlan('T18.7', `dashboard ${period}`, explained);
    }
    await measured('top-repos', (service) => service.topRepos(projectId));
    const top = await routePlans('top-repos', (service) => service.topRepos(projectId));
    for (const statement of top) expectBounded(statement, { compareStars: 0, factRows: 0 }, 'top-repos');
    reportPlan('T18.7', 'top-repos', top);
    await measured('alerts', (service) => service.alerts(projectId));
    const alerts = await routePlans('alerts', (service) => service.alerts(projectId));
    for (const statement of alerts) expectBounded(statement, { compareStars: 0, factRows: 0 }, 'alerts');
    reportPlan('T18.7', 'alerts', alerts);
  });

  it('T18.7 the overlap: the pivot with the largest comparison repository, then with every comparison repository (11 repositories, the selection « all »); index-only scans of audience_stars (repo_id, project_id, person_id)', async () => {
    const cases: Array<[string, number[], number | 'all']> = [
      ['overlap 2', [compare.id], compare.id],
      ['overlap 11', compares.slice(0, 10).map((repo) => repo.id), 'all'],
    ];
    for (const [name, others, selected] of cases) {
      const query = { repos: others, selected };
      const stars = compares.filter((repo) => others.includes(repo.id)).reduce((sum, repo) => sum + repo.stars, 0);
      const roles = picked.find((entry) => entry.label === 'multi');
      await measured(name, (service) => service.overlap(query, projectId));
      const explained = await routePlans(name, (service) => service.overlap(query, projectId));
      const masks = explained.filter((statement) => /bit_or/.test(statement.query.text));
      expect(masks.length, name).toBeGreaterThan(0);
      for (const statement of explained) {
        expectBounded(statement, { compareStars: stars, factRows: roles?.rows ?? 0 }, name);
        expect(reads(statement, 'enrichments'), name).toEqual([]);
      }
      // Every read of audience_stars of the masks (UpSet, sides, roles, people of the selection): an index-only scan
      // of (repo_id, project_id, person_id), each one with at most 1 % of heap fetches.
      for (const statement of masks) {
        const accesses = reads(statement, 'audience_stars');
        expect(accesses.length, `${name}: audience_stars read`).toBeGreaterThan(0);
        expect(
          accesses
            .filter(
              (node) =>
                node['Node Type'] !== 'Index Only Scan' ||
                node['Index Name'] !== 'audience_stars_repo_id_project_id_person_id',
            )
            .map((node) => `${node['Node Type']} ${node['Index Name'] ?? ''}`),
          `${name}: every read of audience_stars by an index-only scan (${shortText(statement.query)})`,
        ).toEqual([]);
        expectFewHeapFetches(statement, 'audience_stars', name);
      }
      reportPlan('T18.7', name, explained);
    }
  });

  it('T18.7 the people of a small group (fewer than 30: a list instead of the charts), on a large and on a small repository of each mode', async () => {
    const smallest = compares.at(-1) ?? compare;
    const scopes: Array<[string, number, ReportScope, number]> = [
      ['own', projectId, { kind: 'own' }, 0],
      ['own witness', witnessProjectId, { kind: 'own' }, 0],
      ['compare', projectId, { kind: 'compare', githubRepoId: compare.githubRepoId }, compare.stars],
      ['compare small', projectId, { kind: 'compare', githubRepoId: smallest.githubRepoId }, smallest.stars],
    ];
    for (const [label, pid, scope, compareStars] of scopes) {
      const name = `small group ${label}`;
      const { queries } = await captured('api', (db) => readScopePeople(db, pid, scope, SMALL_GROUP_PEOPLE));
      expect(queries, name).toHaveLength(1);
      for (const query of queries) {
        const explained = await explain(api, query);
        expectBounded(explained, { compareStars, factRows: 0 }, name);
        reportPlan('T18.7', name, explained);
      }
    }
  });
});

function expectFilteredStatement(
  explained: Explained,
  family: Family,
  label: string,
  options: { witness?: boolean; expectTrgm?: boolean; artefactFile?: string } = {},
): void {
  const text = `${label}: ${shortText(explained.query)}`;
  expectInMemory(explained, text);
  expect(reads(explained, 'enrichments'), text).toEqual([]);
  expect(
    reads(explained, 'person_fact_values').filter((node) => node['Node Type'] === 'Seq Scan'),
    `${text}: no Seq Scan on person_fact_values`,
  ).toEqual([]);
  expectFewHeapFetches(explained, 'person_fact_values', text);
  const probes = nodes(explained.plan)
    .filter((node) => node['Relation Name'] !== undefined && Number(node['Actual Loops'] ?? 0) > PROBE_LOOPS)
    .map((node) => `${node['Node Type']} ${node['Relation Name']} × ${node['Actual Loops']}`);
  expect(probes, `${text}: Actual Loops <= ${PROBE_LOOPS}`).toEqual([]);
  const bound = options.witness === true ? Math.min(boundOf(explained, family), 10_000) : boundOf(explained, family);
  if (blocks(explained) >= bound) {
    artefact(options.artefactFile ?? 't18.25-plans.json', {
      label,
      bound,
      blocks: blocks(explained),
      query: explained.query.text,
      plan: explained.plan,
    });
  }
  expect(blocks(explained), `${text}: blocks`).toBeLessThan(bound);
  if (options.expectTrgm === true && /LIKE/.test(explained.query.text)) {
    expect(
      usesIndex(explained, 'person_fact_values_text_trgm'),
      `${text}: must use person_fact_values_text_trgm (${accessNodes(explained.plan).join(', ')})`,
    ).toBe(true);
  }
}

describe('T18.25 filtered dashboard, cross-faceted fact and geo plans on the CI set (blocking, #129)', () => {
  it('T18.25 dashboard (with cohorts), cross-faceted fact and geo on the 5 scenarios + witness isolation + end-to-end timing', async () => {
    const multiFact = facts.find((f) => f.type === 'multi' && f.scope === 'person');
    const companyChoice = facts.find((f) => f.type === 'choice' && f.scope === 'company');
    const personText = facts.find((f) => f.type === 'text' && f.scope === 'person');
    const companyText = facts.find((f) => f.type === 'text' && f.scope === 'company');
    const crossFact = facts.find((f) => f.type === 'bool' && f.scope === 'person');
    if (
      multiFact === undefined ||
      companyChoice === undefined ||
      personText === undefined ||
      companyText === undefined ||
      crossFact === undefined
    ) {
      throw new Error('CI set missing required facts for T18.25');
    }

    const rareRole = await storedValue(projectId, multiFact.key, 'least');
    const frequentSize = await storedValue(projectId, companyChoice.key, 'most');
    const rareSize = await storedValue(projectId, companyChoice.key, 'least');
    const headlineNeedle = selectiveNeedle(await storedValue(projectId, personText.key, 'least'));
    const productNeedle = selectiveNeedle(await storedValue(projectId, companyText.key, 'least'));
    const { rows: labelRows } = await superuser.query<{ label: string }>(
      'SELECT label FROM labels WHERE project_id = $1 ORDER BY label LIMIT 1',
      [projectId],
    );
    const labelName = labelRows[0]?.label ?? 'newsletter';

    const rolesRows = factRowCounts.get('roles') ?? 0;
    const crossRows = factRowCounts.get(crossFact.key) ?? 0;
    const allCompareStars = compares.reduce((sum, repo) => sum + repo.stars, 0);

    const scenarios: Array<{
      name: string;
      filter: DashboardFilter;
      factRows: number;
      expectTrgm?: boolean;
      measureDashboard?: boolean;
    }> = [
      {
        name: 'person multi selective',
        filter: { facts: { [multiFact.key]: { values: [rareRole] } } },
        factRows: (factRowCounts.get(multiFact.key) ?? 0) + rolesRows + crossRows,
      },
      {
        name: 'company choice frequent',
        filter: { facts: { [companyChoice.key]: { values: [frequentSize] } } },
        factRows: (factRowCounts.get(companyChoice.key) ?? 0) + rolesRows + crossRows,
      },
      {
        name: 'company choice rare',
        filter: { facts: { [companyChoice.key]: { values: [rareSize] } } },
        factRows: (factRowCounts.get(companyChoice.key) ?? 0) + rolesRows + crossRows,
      },
      {
        name: 'person text contains',
        filter: { facts: { [personText.key]: { contains: headlineNeedle } } },
        factRows: (factRowCounts.get(personText.key) ?? 0) + rolesRows + crossRows,
        expectTrgm: true,
      },
      {
        name: 'company text contains',
        filter: { facts: { [companyText.key]: { contains: productNeedle } } },
        factRows: (factRowCounts.get(companyText.key) ?? 0) + rolesRows + crossRows,
        expectTrgm: true,
      },
      {
        name: 'person text known',
        filter: { facts: { [personText.key]: { known: true } } },
        factRows: (factRowCounts.get(personText.key) ?? 0) + rolesRows + crossRows,
      },
      {
        name: 'company text known',
        filter: { facts: { [companyText.key]: { known: true } } },
        factRows: (factRowCounts.get(companyText.key) ?? 0) + rolesRows + crossRows,
      },
      {
        name: 'combined',
        filter: {
          facts: { [personText.key]: { contains: headlineNeedle } },
          countries: ['US', 'FR'],
          labels: [labelName],
          recent_alternative_star: true,
        },
        factRows: (factRowCounts.get(personText.key) ?? 0) + rolesRows + crossRows,
        expectTrgm: true,
        measureDashboard: true,
      },
    ];

    for (const scenario of scenarios) {
      if (scenario.measureDashboard === true) {
        await measured(
          `dashboard ${scenario.name}`,
          (service) => service.dashboard({ period: '12m', filter: scenario.filter }, projectId),
          'T18.25',
        );
      }
      const dashPlans = await routePlans(`t18.25 dashboard ${scenario.name}`, (service) =>
        service.dashboard({ period: '12m', filter: scenario.filter }, projectId),
      );
      if (scenario.expectTrgm === true) {
        expect(
          dashPlans.some((s) => usesIndex(s, 'person_fact_values_text_trgm')),
          `dashboard ${scenario.name}: uses person_fact_values_text_trgm`,
        ).toBe(true);
      }
      for (const statement of dashPlans) {
        expectFilteredStatement(
          statement,
          { compareStars: allCompareStars, factRows: scenario.factRows },
          `dashboard ${scenario.name}`,
          { expectTrgm: scenario.expectTrgm === true },
        );
      }
      reportPlan('T18.25', `dashboard ${scenario.name}`, dashPlans);

      const factPlans = await routePlans(`t18.25 fact ${scenario.name}`, (service) =>
        service.fact({ fact: crossFact.key, filter: scenario.filter }, projectId),
      );
      for (const statement of factPlans) {
        expectFilteredStatement(statement, { compareStars: 0, factRows: scenario.factRows }, `fact ${scenario.name}`, {
          expectTrgm: scenario.expectTrgm === true,
        });
      }
      reportPlan('T18.25', `fact ${scenario.name}`, factPlans);

      const geoPlans = await routePlans(`t18.25 geo ${scenario.name}`, (service) =>
        service.geo({ filter: scenario.filter }, projectId),
      );
      for (const statement of geoPlans) {
        expectFilteredStatement(statement, { compareStars: 0, factRows: scenario.factRows }, `geo ${scenario.name}`, {
          expectTrgm: scenario.expectTrgm === true,
        });
      }
      reportPlan('T18.25', `geo ${scenario.name}`, geoPlans);
    }

    // Strict witness project isolation (1,000 people vs 100,000 people): person & company `contains` and `multi` stay < 10,000 blocks.
    const witnessHeadline = selectiveNeedle(await storedValue(witnessProjectId, personText.key, 'least'));
    const witnessProduct = selectiveNeedle(await storedValue(witnessProjectId, companyText.key, 'least'));
    const witnessRole = await storedValue(witnessProjectId, multiFact.key, 'least');
    const witnessCases: Array<[string, DashboardFilter, boolean]> = [
      ['witness person multi', { facts: { [multiFact.key]: { values: [witnessRole] } } }, false],
      ['witness person text contains', { facts: { [personText.key]: { contains: witnessHeadline } } }, true],
      ['witness company text contains', { facts: { [companyText.key]: { contains: witnessProduct } } }, true],
    ];
    for (const [label, filter, expectTrgm] of witnessCases) {
      for (const [route, run] of [
        ['dashboard', (service: ReportsService) => service.dashboard({ period: '12m', filter }, witnessProjectId)],
        ['fact', (service: ReportsService) => service.fact({ fact: crossFact.key, filter }, witnessProjectId)],
        ['geo', (service: ReportsService) => service.geo({ filter }, witnessProjectId)],
      ] as const) {
        const explained = await routePlans(`t18.25 ${route} ${label}`, run);
        for (const statement of explained) {
          expectFilteredStatement(
            statement,
            { compareStars: 0, factRows: rolesRows + crossRows },
            `${route} ${label}`,
            { witness: true, expectTrgm },
          );
        }
      }
    }
  });
});

describe('T18.29 target profile pages plans and times on the CI set (blocking, #150)', () => {
  it('T18.29 profiles sidebar, profile detail (including max 20 focus entries <= 3 queries), filtered slices, shortlist deep page, companies?profile=, witness isolation and concurrent semaphore load', async () => {
    const { rows: activeProfiles } = await superuser.query<{ id: number; current_version: number }>(
      `SELECT id, current_version FROM target_profiles
       WHERE project_id = $1 AND archived_at IS NULL ORDER BY display_order LIMIT 2`,
      [projectId],
    );
    const { rows: witnessProfiles } = await superuser.query<{ id: number; current_version: number }>(
      `SELECT id, current_version FROM target_profiles
       WHERE project_id = $1 AND archived_at IS NULL ORDER BY display_order LIMIT 1`,
      [witnessProjectId],
    );
    const mainProfile = activeProfiles[0];
    const witnessProfile = witnessProfiles[0];
    if (mainProfile === undefined || witnessProfile === undefined) {
      throw new Error('CI set missing active target profiles for T18.29');
    }

    const crossFact = facts.find((f) => f.type === 'bool' && f.scope === 'person') ?? picked[0]?.fact;
    if (crossFact === undefined) throw new Error('CI set missing fact for T18.29');
    const rolesRows = factRowCounts.get('roles') ?? 0;
    const crossRows = factRowCounts.get(crossFact.key) ?? 0;
    const allFactRows = [...factRowCounts.values()].reduce((sum, n) => sum + n, 0);
    const allCompareStars = compares.reduce((sum, repo) => sum + repo.stars, 0);

    // 1. GET /reports/profiles (main 100k + witness 1k)
    await measured('t18.29 profiles main', (service) => service.profileCounts(projectId), 'T18.29');
    const profilesMainPlans = await routePlans('t18.29 profiles main', (service) => service.profileCounts(projectId));
    for (const statement of profilesMainPlans) {
      expectFilteredStatement(statement, { compareStars: 0, factRows: 0 }, 't18.29 profiles main', {
        artefactFile: 't18.29-plans.json',
      });
    }
    reportPlan('T18.29', 'profiles main', profilesMainPlans);

    const profilesWitnessPlans = await routePlans('t18.29 profiles witness', (service) =>
      service.profileCounts(witnessProjectId),
    );
    for (const statement of profilesWitnessPlans) {
      expectFilteredStatement(statement, { compareStars: 0, factRows: 0 }, 't18.29 profiles witness', {
        witness: true,
        artefactFile: 't18.29-plans.json',
      });
    }

    // 2. GET /reports/profiles/:profileId (main 100k + witness 1k)
    await measured(
      't18.29 profile detail main',
      (service) => service.profileDetail(mainProfile.id, projectId),
      'T18.29',
    );
    const detailMainPlans = await routePlans('t18.29 profile detail main', (service) =>
      service.profileDetail(mainProfile.id, projectId),
    );
    for (const statement of detailMainPlans) {
      expectFilteredStatement(statement, { compareStars: 0, factRows: allFactRows }, 't18.29 profile detail main', {
        artefactFile: 't18.29-plans.json',
      });
    }
    reportPlan('T18.29', 'profile detail main', detailMainPlans);

    const detailWitnessPlans = await routePlans('t18.29 profile detail witness', (service) =>
      service.profileDetail(witnessProfile.id, witnessProjectId),
    );
    for (const statement of detailWitnessPlans) {
      expectFilteredStatement(statement, { compareStars: 0, factRows: allFactRows }, 't18.29 profile detail witness', {
        witness: true,
        artefactFile: 't18.29-plans.json',
      });
    }

    // 2b. Grouped focus diagnostics at max 20 entries: <= 3 SQL queries, zero enrichments, zero Seq Scan person_fact_values
    const maxSpecs: ProfileFocusDiagnosticSpec[] = [];
    for (let i = 0; i < 20; i += 1) {
      const fact = facts[i % facts.length];
      if (fact === undefined) break;
      const opt = fact.options?.[0]?.key;
      maxSpecs.push({
        factKey: fact.key,
        scope: fact.scope,
        matchKind: fact.type === 'bool' ? 'bool_true' : opt !== undefined ? 'options' : 'known',
        targetOptions: opt !== undefined ? [opt] : [],
      });
    }
    const maxDiagCapture = await captured('api', (db) =>
      readProfileFocusDiagnostics(db, projectId, mainProfile.id, mainProfile.current_version, maxSpecs),
    );
    expect(maxDiagCapture.queries.length, 't18.29 max-20 focus diagnostics <= 3 queries').toBeLessThanOrEqual(3);
    const maxDiagPlans: Explained[] = [];
    for (const query of maxDiagCapture.queries) {
      const explained = await explain(api, query);
      maxDiagPlans.push(explained);
      expectFilteredStatement(
        explained,
        { compareStars: 0, factRows: allFactRows },
        't18.29 max-20 focus diagnostics',
        {
          artefactFile: 't18.29-plans.json',
        },
      );
    }
    reportPlan('T18.29', 'focus diagnostics 20 entries', maxDiagPlans);

    // 3. Filtered dashboard + fact + geo on the 4 slices (high rare, high_medium wide, stale_only, all scored)
    const sliceCases: Array<{ name: string; filter: DashboardFilter }> = [
      {
        name: 'slice high (rare)',
        filter: { profiles: { [String(mainProfile.id)]: { min: 'high', fresh_only: true } } },
      },
      {
        name: 'slice high_medium (wide)',
        filter: { profiles: { [String(mainProfile.id)]: { min: 'medium', fresh_only: true } } },
      },
      { name: 'slice stale_only', filter: { profiles: { [String(mainProfile.id)]: { stale_only: true } } } },
      {
        name: 'slice all scored',
        filter: { profiles: { [String(mainProfile.id)]: { levels: ['high', 'medium', 'low', 'unknown'] } } },
      },
    ];
    for (const sc of sliceCases) {
      const dashPlans = await routePlans(`t18.29 dashboard ${sc.name}`, (service) =>
        service.dashboard({ period: '12m', filter: sc.filter }, projectId),
      );
      for (const statement of dashPlans) {
        expectFilteredStatement(
          statement,
          { compareStars: allCompareStars, factRows: rolesRows + crossRows },
          `t18.29 dashboard ${sc.name}`,
          { artefactFile: 't18.29-plans.json' },
        );
      }
      reportPlan('T18.29', `dashboard ${sc.name}`, dashPlans);

      const factPlans = await routePlans(`t18.29 fact ${sc.name}`, (service) =>
        service.fact({ fact: crossFact.key, filter: sc.filter }, projectId),
      );
      for (const statement of factPlans) {
        expectFilteredStatement(statement, { compareStars: 0, factRows: crossRows }, `t18.29 fact ${sc.name}`, {
          artefactFile: 't18.29-plans.json',
        });
      }

      const geoPlans = await routePlans(`t18.29 geo ${sc.name}`, (service) =>
        service.geo({ filter: sc.filter }, projectId),
      );
      for (const statement of geoPlans) {
        expectFilteredStatement(statement, { compareStars: 0, factRows: 0 }, `t18.29 geo ${sc.name}`, {
          artefactFile: 't18.29-plans.json',
        });
      }
    }

    // 4. Shortlist `GET /people` with profile filter pushed onto outer `s` scan: deep page (segment 1) + segment 2
    const shortlistWhere: PeopleWhere = {
      population: 'audience',
      search: { kind: 'none' },
      profiles: [
        {
          profileId: mainProfile.id,
          minRank: 2,
          ranks: null,
          freshVersion: mainProfile.current_version,
          staleVersion: null,
        },
      ],
    };
    const scoredTotal = await countScored(createDb(api), projectId, shortlistWhere, mainProfile.id);
    const deepOffset = Math.max(0, Math.floor(Math.max(0, scoredTotal - 1) / 10) * 10);
    const deepScoredPlan = await explain(
      api,
      queryOf(scoredPageSql(projectId, shortlistWhere, mainProfile.id, { limit: 10, offset: deepOffset })),
    );
    expectInMemory(deepScoredPlan, 't18.29 shortlist deep scored page');
    expect(reads(deepScoredPlan, 'enrichments'), 't18.29 shortlist deep scored').toEqual([]);
    expect(
      nodes(deepScoredPlan.plan).filter(
        (node) =>
          node['Node Type'] === 'Seq Scan' &&
          ['person_profile_scores', 'person_fact_values', 'person_facts'].includes(String(node['Relation Name'] ?? '')),
      ),
      't18.29 shortlist no seq scan',
    ).toEqual([]);
    expect(
      usesIndex(deepScoredPlan, 'person_profile_scores_rank') ||
        usesIndex(deepScoredPlan, 'person_profile_scores_profile_id_profile_version'),
      't18.29 shortlist uses profile score index',
    ).toBe(true);
    const allScoredTotal = await countScored(
      createDb(api),
      projectId,
      { population: 'audience', search: { kind: 'none' } },
      mainProfile.id,
    );
    const allDeepOffset = Math.max(0, Math.floor(Math.max(0, allScoredTotal - 1) / 10) * 10);
    const allDeepScoredPlan = await explain(
      api,
      queryOf(
        scoredPageSql(projectId, { population: 'audience', search: { kind: 'none' } }, mainProfile.id, {
          limit: 10,
          offset: allDeepOffset,
        }),
      ),
    );
    expectInMemory(allDeepScoredPlan, 't18.29 shortlist all deep scored page');
    expect(usesIndex(allDeepScoredPlan, 'person_profile_scores_rank'), 't18.29 shortlist all uses rank index').toBe(
      true,
    );
    const countScoredPlan = await explain(api, queryOf(countScoredSql(projectId, shortlistWhere, mainProfile.id)));
    expectInMemory(countScoredPlan, 't18.29 shortlist count scored');
    const seg2Plan = await explain(
      api,
      queryOf(
        starPageSql(
          projectId,
          { population: 'audience', search: { kind: 'none' }, unscoredFor: mainProfile.id },
          { limit: 10, offset: 0 },
        ),
      ),
    );
    expectInMemory(seg2Plan, 't18.29 shortlist segment 2');
    expect(reads(seg2Plan, 'enrichments'), 't18.29 shortlist segment 2').toEqual([]);
    reportPlan('T18.29', 'shortlist deep + seg2', [deepScoredPlan, countScoredPlan, seg2Plan], {
      scoredTotal,
      deepOffset,
    });

    // 5. `GET /companies?profile=` (main + witness)
    const mainCompanyProfile = {
      condition: {
        profileId: mainProfile.id,
        minRank: 2 as const,
        ranks: null,
        freshVersion: mainProfile.current_version,
        staleVersion: null,
      },
      currentVersion: mainProfile.current_version,
    };
    const companyProfileFilter: CompanyFilter = {
      search: '',
      audience: { kind: 'all' },
      facts: [],
      min: 1,
      profile: mainCompanyProfile,
    };
    const companiesMainCapture = await captured('api', async (db) => {
      const page = await readCompanyPage(db, projectId, companyProfileFilter, { limit: 10, offset: 0 });
      const keys = page.rows.map((row) => row.key);
      await readBestStargazersForProfile(db, projectId, keys, {
        audience: companyProfileFilter.audience,
        profile: mainCompanyProfile,
      });
      return page;
    });
    const companiesMainPlans: Explained[] = [];
    for (const query of companiesMainCapture.queries) {
      const explained = await explain(api, query);
      companiesMainPlans.push(explained);
      expectFilteredStatement(explained, { compareStars: 0, factRows: 0 }, 't18.29 companies?profile= main', {
        artefactFile: 't18.29-plans.json',
      });
    }
    reportPlan('T18.29', 'companies?profile= main', companiesMainPlans);

    const witnessCompanyFilter: CompanyFilter = {
      ...companyProfileFilter,
      profile: {
        condition: {
          profileId: witnessProfile.id,
          minRank: 2,
          ranks: null,
          freshVersion: witnessProfile.current_version,
          staleVersion: null,
        },
        currentVersion: witnessProfile.current_version,
      },
    };
    const companiesWitnessCapture = await captured('api', (db) =>
      readCompanyPage(db, witnessProjectId, witnessCompanyFilter, { limit: 10, offset: 0 }),
    );
    for (const query of companiesWitnessCapture.queries) {
      const explained = await explain(api, query);
      expectFilteredStatement(explained, { compareStars: 0, factRows: 0 }, 't18.29 companies?profile= witness', {
        witness: true,
        artefactFile: 't18.29-plans.json',
      });
    }

    // 6. Concurrent load under REPORTS_AT_ONCE = 4 semaphore + simultaneous witness project read (reported)
    const service = new ReportsService(createDb(api), clock);
    const wideFilter: DashboardFilter = {
      profiles: { [String(mainProfile.id)]: { min: 'medium', fresh_only: true } },
    };
    let inFlight = 0;
    const waiters: Array<() => void> = [];
    const semWaitsMs: number[] = [];
    const withSemaphore = async <T>(work: () => Promise<T>): Promise<T> => {
      const queuedAt = performance.now();
      while (inFlight >= 4) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      semWaitsMs.push(Math.round(performance.now() - queuedAt));
      inFlight += 1;
      try {
        return await work();
      } finally {
        inFlight -= 1;
        waiters.shift()?.();
      }
    };
    const burstStart = performance.now();
    const witnessStart = performance.now();
    let witnessMs = 0;
    await Promise.all([
      withSemaphore(() => service.profileDetail(mainProfile.id, projectId)),
      withSemaphore(() => service.dashboard({ period: '12m', filter: wideFilter }, projectId)),
      withSemaphore(() => service.geo({ filter: wideFilter }, projectId)),
      withSemaphore(() => service.fact({ fact: crossFact.key, filter: wideFilter }, projectId)),
      withSemaphore(() => readCompanyPage(createDb(api), projectId, companyProfileFilter, { limit: 10, offset: 0 })),
      withSemaphore(async () => {
        await service.profileDetail(witnessProfile.id, witnessProjectId);
        witnessMs = Math.round(performance.now() - witnessStart);
      }),
    ]);
    report({
      test: 'T18.29',
      kind: 'concurrent_load',
      totalBurstMs: Math.round(performance.now() - burstStart),
      witnessUnderLoadMs: witnessMs,
      maxSemaphoreWaitMs: Math.max(0, ...semWaitsMs),
      poolWaiting: api.waitingCount,
    });
  });
});
