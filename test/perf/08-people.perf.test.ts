import { Writable } from 'node:stream';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createDb } from '@gitaudience/db';
import { readPublishedConfig } from '@gitaudience/db/config/read';
import {
  countPeople,
  countPeopleSql,
  countScored,
  countScoredSql,
  type PeopleWhere,
  scoredPageSql,
  starKeyPageSql,
  starPageSql,
} from '@gitaudience/db/people/read';
import { readProjectById, readStargazerBandContext } from '@gitaudience/db/projects/read';
import { exportQuerySchema, type StoredFact } from '@gitaudience/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExportService } from '../../apps/api/src/export/export.service.js';
import { CheckClient } from '../../apps/api/src/projects/check-client.js';
import { EntitlementService } from '../../apps/api/src/projects/entitlement.service.js';
import { type FakeCheckServer, startFakeCheck } from '../fake-check/server.js';
import {
  accessNodes,
  blocks,
  closePerfPools,
  type Explained,
  expectInMemory,
  explain,
  nodes,
  perfPool,
  queryOf,
  report,
  reportPlan,
  reportTime,
  timed,
} from './support.js';

/**
 * The list and the export on the CI set (fiche 19, v16 step 8): the plans of
 * the last page (without a filter, with a filter on a value of a `multi`
 * fact, with the sort by the score of a profile) and of their `count(*)`,
 * the searches by words and by email, a filter on a rare value of a
 * `company` fact (blocking); the export of the whole audience with a flat
 * memory; the filter « contient » of a `text` fact without and with a
 * trigram index (reported only, for the decision of T19.19). The
 * enrichments are those of the generator (v16 step 10). Times are reported (target 300 ms at p95), never
 * asserted.
 */

const NOW = new Date('2026-11-17T00:00:00.000Z');
const PAGE = 50;

let worker: pg.Pool;
let api: pg.Pool;
let superuser: pg.Pool;
let projectId = 0;
let witnessProjectId = 0;
let facts: StoredFact[] = [];
let profileId = 0;
let fakeCheck: FakeCheckServer | undefined;

beforeAll(async () => {
  worker = perfPool('worker', 4);
  api = perfPool('api', 4);
  superuser = perfPool('superuser');
  const { rows: proj } = await superuser.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 2');
  projectId = proj[0]?.id ?? 0;
  witnessProjectId = proj[1]?.id ?? projectId;
  facts = (await readPublishedConfig(createDb(worker), projectId))?.config.facts ?? [];
  const { rows } = await superuser.query<{ id: number }>(
    'SELECT id FROM target_profiles WHERE project_id = $1 AND archived_at IS NULL ORDER BY display_order LIMIT 1',
    [projectId],
  );
  profileId = rows[0]?.id ?? 0;
}, 3_600_000);
afterAll(async () => {
  await fakeCheck?.close();
  await closePerfPools();
});

const audience: PeopleWhere = { population: 'audience', search: { kind: 'none' } };

function seqScans(explained: Explained, relations: readonly string[]): string[] {
  return accessNodes(explained.plan).filter((node) => relations.some((relation) => node === `Seq Scan ${relation}`));
}

function usesIndex(explained: Explained, index: string): boolean {
  return nodes(explained.plan).some((node) => node['Index Name'] === index);
}

function sorts(explained: Explained): number {
  return nodes(explained.plan).filter(
    (node) => node['Node Type'] === 'Sort' || node['Node Type'] === 'Incremental Sort',
  ).length;
}

const db = () => createDb(api);

/** The offset of the last page of `total` people (0 without anybody). */
const lastOffset = (total: number) => Math.max(0, Math.floor((total - 1) / PAGE) * PAGE);

async function measured(test: string, query: string, run: () => Promise<unknown>): Promise<void> {
  reportTime(test, query, await timed(run));
}

/** A value of a fact as stored, frequent (most) or rare (least, but present). */
async function storedValue(key: string, order: 'most' | 'least', pid = projectId): Promise<string> {
  const { rows } = await superuser.query<{ value_norm: string }>(
    `SELECT value_norm FROM person_fact_values WHERE project_id = $1 AND fact_key = $2 AND value_norm <> 'unknown'
     GROUP BY value_norm ORDER BY count(*) ${order === 'most' ? 'DESC' : 'ASC'}, value_norm LIMIT 1`,
    [pid, key],
  );
  const value = rows[0]?.value_norm;
  if (value === undefined) throw new Error(`no value of ${key} in the CI set`);
  return value;
}

function selectiveNeedle(text: string): string {
  const words = text
    .split(/[^a-z0-9]+/i)
    .filter((word) => word.length >= 4)
    .sort((a, b) => b.length - a.length);
  return words[0] ?? text.slice(0, 8);
}

function factOf(type: StoredFact['type'], scope: StoredFact['scope']): StoredFact {
  const fact = facts.find((candidate) => candidate.type === type && candidate.scope === scope);
  if (fact === undefined) throw new Error(`the configuration of the CI set has no ${scope} fact of type ${type}`);
  return fact;
}

describe('T19.10 the last page and the count on the CI set (blocking plans)', () => {
  it('T19.10 without a filter: person_facts_list by the person_id only, no Sort, nothing on disk; count(*) in memory', async () => {
    const total = await countPeople(db(), projectId, audience);
    const page = await explain(
      api,
      queryOf(starPageSql(projectId, audience, { limit: PAGE, offset: lastOffset(total) })),
    );
    expect(usesIndex(page, 'person_facts_list')).toBe(true);
    expect(sorts(page)).toBe(0);
    expectInMemory(page, 'last page');
    const count = await explain(api, queryOf(countPeopleSql(projectId, audience)));
    expectInMemory(count, 'count');
    expect(seqScans(count, ['people'])).toEqual([]);
    reportPlan('T19.10', 'last page', [page, count], { total });
    const last = queryOf(starPageSql(projectId, audience, { limit: PAGE, offset: lastOffset(total) }));
    await measured('T19.10', 'last page', () => Promise.all([countPeople(db(), projectId, audience), api.query(last)]));
  });

  it('T19.10 with a selective filter on a value of a multi fact: the index (project_id, fact_key, value_norm, person_id), no Seq Scan of person_fact_values nor person_facts, sorted in memory', async () => {
    const fact = factOf('multi', 'person');
    const where: PeopleWhere = {
      ...audience,
      facts: [
        {
          fact: fact.key,
          scope: 'person',
          values: [await storedValue(fact.key, 'least')],
          known: false,
          contains: null,
          unknown: false,
          notSearched: false,
        },
      ],
    };
    const total = await countPeople(db(), projectId, where);
    const multi: Explained[] = [];
    for (const [label, statement] of [
      ['page', starPageSql(projectId, where, { limit: PAGE, offset: lastOffset(total) })],
      ['count', countPeopleSql(projectId, where)],
    ] as const) {
      const explained = await explain(api, queryOf(statement));
      multi.push(explained);
      expect(usesIndex(explained, 'person_fact_values_project_fact_key_value_norm'), label).toBe(true);
      expect(seqScans(explained, ['person_fact_values', 'person_facts']), label).toEqual([]);
      expectInMemory(explained, label);
    }
    reportPlan('T19.10', 'multi fact', multi, { fact: fact.key, total });
    await measured('T19.10', 'multi fact', () =>
      Promise.all([
        countPeople(db(), projectId, where),
        api.query(queryOf(starPageSql(projectId, where, { limit: PAGE, offset: lastOffset(total) }))),
      ]),
    );
  });

  it('T19.10 sorted by the score of a profile: segment 1 by the index (profile_id, effective_level_rank DESC, scored_at DESC NULLS LAST, person_id DESC) without Sort; segment 2 by person_facts_list with an anti-join, without Sort; nothing on disk', async () => {
    expect(profileId).toBeGreaterThan(0);
    const scored = await countScored(db(), projectId, audience, profileId);
    const unscored: PeopleWhere = { ...audience, unscoredFor: profileId };
    const rest = await countPeople(db(), projectId, unscored);
    expect(scored).toBeGreaterThan(PAGE);
    const first = await explain(
      api,
      queryOf(scoredPageSql(projectId, audience, profileId, { limit: PAGE, offset: lastOffset(scored) })),
    );
    expect(usesIndex(first, 'person_profile_scores_rank')).toBe(true);
    expect(sorts(first)).toBe(0);
    expectInMemory(first, 'segment 1');
    const second = await explain(
      api,
      queryOf(starPageSql(projectId, unscored, { limit: PAGE, offset: lastOffset(rest) })),
    );
    expect(usesIndex(second, 'person_facts_list')).toBe(true);
    // The anti-semi-join on person_profile_scores: an Anti join, or a NOT EXISTS probed per person by its key.
    expect(
      nodes(second.plan).some(
        (node) =>
          node['Join Type'] === 'Anti' ||
          (node['Relation Name'] === 'person_profile_scores' && node['Parent Relationship'] === 'SubPlan'),
      ),
    ).toBe(true);
    expect(sorts(second)).toBe(0);
    expectInMemory(second, 'segment 2');
    const counts: Explained[] = [];
    for (const [label, statement] of [
      ['count 1', countScoredSql(projectId, audience, profileId)],
      ['count 2', countPeopleSql(projectId, unscored)],
    ] as const) {
      const explained = await explain(api, queryOf(statement));
      expectInMemory(explained, label);
      counts.push(explained);
    }
    reportPlan('T19.10', 'profile sort, last page', [first, second, ...counts], { scored, rest });
    await measured('T19.10', 'profile sort, last page', async () => {
      await countScored(db(), projectId, audience, profileId);
      await countPeople(db(), projectId, unscored);
      await api.query(queryOf(starPageSql(projectId, unscored, { limit: PAGE, offset: lastOffset(rest) })));
    });
  });

  it('T19.10 the search by words (search_tsv, pg_trgm) and the exact search by email (person_emails (project_id, email_norm) only): their indexes, no Seq Scan of people, person_emails nor person_facts, nothing on disk', async () => {
    // A rare login (the longest of the audience): its first letters and a part of it are selective.
    const { rows } = await superuser.query<{ login: string }>(
      `SELECT p.login FROM people p JOIN person_facts f ON f.person_id = p.id
       WHERE p.project_id = $1 AND f.in_audience AND NOT f.gone ORDER BY length(p.login) DESC, p.id LIMIT 1`,
      [projectId],
    );
    const login = (rows[0]?.login ?? 'stargazer').toLowerCase();
    const words: PeopleWhere = {
      ...audience,
      search: { kind: 'text', words: [login.replace(/[^a-z0-9]/g, '').slice(0, 10)], contains: login.slice(1, 11) },
    };
    const { rows: emails } = await superuser.query<{ email_norm: string }>(
      'SELECT email_norm FROM person_emails WHERE project_id = $1 AND removed_at IS NULL ORDER BY person_id LIMIT 1',
      [projectId],
    );
    const email: PeopleWhere = {
      ...audience,
      search: { kind: 'email', email: emails[0]?.email_norm ?? 'x@example.com' },
    };
    for (const [label, where, index] of [
      ['words', words, 'people_search_tsv'],
      ['email', email, 'person_emails_project_email_norm'],
    ] as const) {
      for (const [part, statement] of [
        ['page', starPageSql(projectId, where, { limit: PAGE, offset: 0 })],
        ['count', countPeopleSql(projectId, where)],
      ] as const) {
        const explained = await explain(api, queryOf(statement));
        expect(usesIndex(explained, index), `${label} ${part}`).toBe(true);
        expect(seqScans(explained, ['people', 'person_emails', 'person_facts']), `${label} ${part}`).toEqual([]);
        expect(usesIndex(explained, 'people_email'), `${label} ${part}`).toBe(false);
        expectInMemory(explained, `${label} ${part}`);
      }
      await measured('T19.10', `search ${label}`, () =>
        Promise.all([
          countPeople(db(), projectId, where),
          api.query(queryOf(starPageSql(projectId, where, { limit: PAGE, offset: 0 }))),
        ]),
      );
    }
  });
});

describe('T19.11 a rare value of a company choice fact (blocking plans)', () => {
  it('T19.11 no Seq Scan of person_facts nor person_fact_values, the page in memory; count(*) by the index (project_id, fact_key, value_norm, person_id)', async () => {
    const fact = factOf('choice', 'company');
    const where: PeopleWhere = {
      ...audience,
      facts: [
        {
          fact: fact.key,
          scope: 'company',
          values: [await storedValue(fact.key, 'least')],
          known: false,
          contains: null,
          unknown: false,
          notSearched: false,
        },
      ],
    };
    const total = await countPeople(db(), projectId, where);
    const page = await explain(api, queryOf(starPageSql(projectId, where, { limit: PAGE, offset: lastOffset(total) })));
    expect(seqScans(page, ['person_facts', 'person_fact_values'])).toEqual([]);
    expectInMemory(page, 'page');
    const count = await explain(api, queryOf(countPeopleSql(projectId, where)));
    expect(usesIndex(count, 'person_fact_values_project_fact_key_value_norm')).toBe(true);
    expect(seqScans(count, ['person_facts', 'person_fact_values'])).toEqual([]);
    reportPlan('T19.11', 'company fact', [page, count], { fact: fact.key, total });
    await measured('T19.11', 'company fact', () =>
      Promise.all([
        countPeople(db(), projectId, where),
        api.query(queryOf(starPageSql(projectId, where, { limit: PAGE, offset: lastOffset(total) }))),
      ]),
    );
  });
});

describe('T19.5 the export of the CI set', () => {
  it('T19.5 the whole audience by batches of 5,000: the memory of the process stays flat, the time is measured; a batch by the list index without Sort', async () => {
    const plan = await explain(
      api,
      queryOf(starKeyPageSql(projectId, audience, { firstStarredAt: NOW, personId: 2_000_000_000 }, 5000)),
    );
    expect(usesIndex(plan, 'person_facts_list')).toBe(true);
    expect(sorts(plan)).toBe(0);
    expectInMemory(plan, 'export batch');
    const perfClock = { now: () => NOW, monotonicMs: () => 0 };
    const perfDb = createDb(api);
    // `unlimited` by a `badge` answer signed by fake-check (fiche 19), verified as in production (Ed25519, repo, band):
    // never the shortcut of the demo mode.
    const project = await readProjectById(perfDb, projectId);
    if (project === null) throw new Error('the CI set has no project');
    const band = await readStargazerBandContext(perfDb, projectId);
    const check = await startFakeCheck({ now: () => NOW });
    fakeCheck = check;
    check.setRepo(project.repoFullName, {
      repoId: project.repoGithubId,
      ownerId: project.repoOwnerGithubId,
      stargazerCount: band.localStarCount,
      status: 'badge',
    });
    const entitlement = new EntitlementService(perfDb, perfClock, new CheckClient(check.endpoint), 'api', false);
    expect(await entitlement.evaluate(projectId, 'live')).toEqual({ state: 'unlimited', reason: 'badge' });
    const service = new ExportService(perfDb, perfClock, entitlement);
    const prepared = await service.prepare(exportQuerySchema.parse({ emails: 'true' }), projectId);
    // The memory kept (after a collection), sampled along the export: flat, whatever the number of batches.
    v8.setFlagsFromString('--expose-gc');
    const collect = vm.runInNewContext('gc') as () => void;
    const kept = () => {
      collect();
      return process.memoryUsage().heapUsed;
    };
    const samples: number[] = [];
    let bytes = 0;
    let lines = 0;
    let chunks = 0;
    const sink = new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        bytes += chunk.length;
        lines += chunk.toString().split('\r\n').length - 1;
        chunks += 1;
        if (chunks % 40 === 0) samples.push(kept());
        done();
      },
    });
    const before = kept();
    const start = performance.now();
    await service.stream(prepared, sink);
    const ms = Math.round(performance.now() - start);
    const peak = Math.max(before, ...samples);
    const half = Math.floor(samples.length / 2);
    const firstHalf = Math.max(before, ...samples.slice(0, half));
    const secondHalf = Math.max(before, ...samples.slice(half));
    report({
      test: 'T19.5',
      kind: 'export',
      rows: lines - 1,
      bytes,
      ms,
      samples: samples.length,
      keptBeforeMb: Math.round(before / 1e6),
      keptPeakMb: Math.round(peak / 1e6),
      keptFirstHalfMb: Math.round(firstHalf / 1e6),
      keptSecondHalfMb: Math.round(secondHalf / 1e6),
    });
    expect(lines - 1).toBe(await countPeople(db(), projectId, audience));
    // The export asked check live (`export.csv`), and was answered by the signed badge.
    expect(check.checkRequests().length).toBeGreaterThanOrEqual(2);
    expect(samples.length).toBeGreaterThan(4);
    // Flat: the memory kept stays bounded (a batch or two), and does not grow from the first half to the second.
    expect(peak - before).toBeLessThan(128e6);
    expect(secondHalf - firstHalf).toBeLessThan(32e6);
  }, 1_800_000);
});

describe('T19.19 the filter « contient » of a text fact on person_fact_values_text_trgm (blocking, #129)', () => {
  it('T19.19 uses permanent GIN index person_fact_values_text_trgm for person and company text contains, in memory, witness isolated, reports p95 and disk size', async () => {
    const personText = factOf('text', 'person');
    const companyText = factOf('text', 'company');
    const { rows: size } = await superuser.query<{ bytes: string }>(
      `SELECT pg_relation_size('person_fact_values_text_trgm')::text AS bytes`,
    );
    const indexBytes = Number(size[0]?.bytes ?? 0);
    expect(indexBytes).toBeGreaterThan(0);

    for (const [scopeLabel, fact] of [
      ['person', personText],
      ['company', companyText],
    ] as const) {
      const needle = selectiveNeedle(await storedValue(fact.key, 'least', projectId));
      const where: PeopleWhere = {
        ...audience,
        facts: [
          {
            fact: fact.key,
            scope: fact.scope,
            values: [],
            known: false,
            contains: needle,
            unknown: false,
            notSearched: false,
          },
        ],
      };
      const total = await countPeople(db(), projectId, where);
      const explainedList: Explained[] = [];
      for (const [part, statement] of [
        ['page', starPageSql(projectId, where, { limit: PAGE, offset: 0 })],
        ['count', countPeopleSql(projectId, where)],
      ] as const) {
        const explained = await explain(api, queryOf(statement));
        explainedList.push(explained);
        expect(
          usesIndex(explained, 'person_fact_values_text_trgm'),
          `${scopeLabel} ${part}: must use person_fact_values_text_trgm (${accessNodes(explained.plan).join(', ')})`,
        ).toBe(true);
        expect(seqScans(explained, ['person_fact_values']), `${scopeLabel} ${part}`).toEqual([]);
        expectInMemory(explained, `${scopeLabel} ${part}`);
      }
      reportPlan('T19.19', `contains ${scopeLabel}`, explainedList, {
        fact: fact.key,
        needle,
        total,
        indexBytes,
      });
      await measured('T19.19', `contains ${scopeLabel}`, () =>
        Promise.all([
          countPeople(db(), projectId, where),
          api.query(queryOf(starPageSql(projectId, where, { limit: PAGE, offset: 0 }))),
        ]),
      );

      // Strict witness project isolation (1,000 people vs 100,000 people): btree_gin with project_id first keeps blocks bounded.
      const witnessNeedle = selectiveNeedle(await storedValue(fact.key, 'least', witnessProjectId));
      const witnessWhere: PeopleWhere = {
        ...audience,
        facts: [
          {
            fact: fact.key,
            scope: fact.scope,
            values: [],
            known: false,
            contains: witnessNeedle,
            unknown: false,
            notSearched: false,
          },
        ],
      };
      for (const [part, statement] of [
        ['page', starPageSql(witnessProjectId, witnessWhere, { limit: PAGE, offset: 0 })],
        ['count', countPeopleSql(witnessProjectId, witnessWhere)],
      ] as const) {
        const explained = await explain(api, queryOf(statement));
        expect(usesIndex(explained, 'person_fact_values_text_trgm'), `witness ${scopeLabel} ${part}`).toBe(true);
        expect(seqScans(explained, ['person_fact_values']), `witness ${scopeLabel} ${part}`).toEqual([]);
        expectInMemory(explained, `witness ${scopeLabel} ${part}`);
        expect(blocks(explained), `witness ${scopeLabel} ${part} blocks`).toBeLessThan(10_000);
      }
    }

    report({ test: 'T19.19', kind: 'index_size', index: 'person_fact_values_text_trgm', indexBytes });
  });
});
