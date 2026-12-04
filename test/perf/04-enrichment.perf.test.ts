import { createHash } from 'node:crypto';
import { createDb, withTransaction } from '@gitaudience/db';
import { readConfigSettings, readConfigVersion } from '@gitaudience/db/config/read';
import { readActiveProfileVersions, readProfileLeads, readReviewQueue } from '@gitaudience/db/enrichment/read';
import {
  deleteOldDossiersSql,
  pickQueue,
  pickQueueSql,
  recordAcceptedEnrichment,
  saveLockDossier,
  shareProject,
  type TakeLocksInput,
  takeLocks,
  upsertLocksSql,
} from '@gitaudience/db/enrichment/write';
import { lockPerson } from '@gitaudience/db/lifecycle/write';
import { countProcessedCapped, countProcessedCappedSql } from '@gitaudience/db/projects/read';
import { RecordingJobSink } from '@gitaudience/fixtures';
import {
  FREE_TIER_LIMIT,
  REVIEW_PAGE_SIZE,
  type ReviewFilter,
  reviewPayload,
  type StoredCrawlDossier,
  type StoredPayload,
} from '@gitaudience/shared';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EnrichmentScreenService } from '../../apps/api/src/enrichment/screen.controller.js';
import { boundedSortProblems, queueSortProblems } from './plans.js';
import {
  accessNodes,
  captured,
  closePerfPools,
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
 * The agent contract on the CI set (fiche 14, v16 step 4): the real plan of
 * the first statement of `next_people` and 10 agents taking locks in
 * parallel (T14.21), and the write of an accepted enrichment with its
 * dossier and projections, without /mcp (T14.16). The writes are rolled
 * back (T14.21) or kept on people of the base (T14.16), which the later
 * files do not read.
 */

const NOW = new Date('2026-11-17T00:00:00.000Z');

let worker: pg.Pool;
let superuser: pg.Pool;
let api: pg.Pool;
let projectId = 0;

beforeAll(async () => {
  worker = perfPool('worker', 12);
  superuser = perfPool('superuser');
  api = perfPool('api', 2);
  const { rows } = await superuser.query<{ id: number }>('SELECT id FROM projects ORDER BY id LIMIT 1');
  projectId = rows[0]?.id ?? 0;
});
afterAll(closePerfPools);

const hash = (text: string) => createHash('sha256').update(text).digest();
let sequence = 0;
function locksToTake(n: number): TakeLocksInput['locks'] {
  return Array.from({ length: n }, () => {
    sequence += 1;
    const id = sequence.toString(16).padStart(12, '0');
    return {
      lockId: `00000000-0000-4000-d000-${id}`,
      crawlCapabilityHash: hash(`crawl${id}`),
      decideCapabilityHash: hash(`decide${id}`),
    };
  });
}

async function agentToken(): Promise<number> {
  const { rows } = await superuser.query<{ id: number }>(
    `SELECT id FROM api_tokens WHERE project_id = $1 AND scope = 'agent' AND revoked_at IS NULL ORDER BY id LIMIT 1`,
    [projectId],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('the CI set has no agent token');
  return id;
}

async function lockInput(n: number): Promise<TakeLocksInput> {
  const db = createDb(worker);
  const settings = await readConfigSettings(db, projectId);
  if (settings.configVersion === null) throw new Error('the CI set has no published configuration');
  const { rows } = await superuser.query<{ revision: number }>(
    'SELECT mcp_server_name_revision AS revision FROM projects WHERE id = $1',
    [projectId],
  );
  return {
    projectId,
    tokenId: await agentToken(),
    n,
    locks: locksToTake(n),
    calibrationOnly: false,
    configVersion: settings.configVersion,
    profileVersions: await readActiveProfileVersions(db, projectId),
    mcpServerNameRevision: rows[0]?.revision ?? 0,
    lockMinutes: 30,
  };
}

describe('T14.21 next_people on the CI set', () => {
  it('T14.21 the real plan of the statement that picks the people: the partial index people_queue, no sort but the one of the n ≤ 10 people taken, nothing on disk', async () => {
    const explained = await explain(worker, queryOf(pickQueueSql({ projectId, n: 10, calibrationOnly: false }, NOW)));
    expect(accessNodes(explained.plan).some((node) => node.includes('people_queue'))).toBe(true);
    expect(queueSortProblems(explained.plan)).toEqual([]);
    expectInMemory(explained, 'next_people');
    reportPlan('T14.21', 'next_people pick', explained);
  });

  it('T14.21 the real plans of the two writes (deletion of the old dossiers, upsert of the locks): no sort on disk, none of more than the n people taken', async () => {
    const n = 10;
    // The people the first statement picks; each write is then explained in a transaction rolled back.
    const client = await worker.connect();
    let picked: Awaited<ReturnType<typeof pickQueue>>;
    try {
      await client.query('BEGIN');
      picked = await pickQueue(createDb(client), { projectId, n, calibrationOnly: false }, NOW);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
    expect(picked.length).toBe(n);
    const input = await lockInput(n);
    const writes = {
      dossiers: deleteOldDossiersSql(
        picked.map((person) => person.personId),
        NOW,
      ),
      locks: upsertLocksSql(input, picked, NOW),
    };
    for (const [label, statement] of Object.entries(writes)) {
      const explained = await explain(worker, queryOf(statement));
      expect(boundedSortProblems(explained.plan, n), label).toEqual([]);
      expectInMemory(explained, `next_people ${label}`);
      reportPlan('T14.21', `next_people ${label}`, explained);
    }
  });

  it('T14.21 10 agents call next_people in parallel: p95 of the latency reported, nobody taken twice', async () => {
    const latencies: number[] = [];
    const rounds = 5;
    for (let round = 0; round < rounds; round += 1) {
      const clients = await Promise.all(Array.from({ length: 10 }, () => worker.connect()));
      try {
        await Promise.all(clients.map((client) => client.query('BEGIN')));
        const taken = await Promise.all(
          clients.map(async (client) => {
            const db = createDb(client);
            const input = await lockInput(10);
            const start = performance.now();
            await shareProject(db, projectId);
            const locks = await takeLocks(db, input, NOW);
            latencies.push(performance.now() - start);
            return locks.map((lock) => lock.personId);
          }),
        );
        const all = taken.flat();
        expect(new Set(all).size).toBe(all.length);
        expect(all.length).toBeGreaterThan(0);
      } finally {
        await Promise.all(clients.map((client) => client.query('ROLLBACK').catch(() => undefined)));
        for (const client of clients) client.release();
      }
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.ceil(0.95 * latencies.length) - 1] ?? 0;
    report({ test: 'T14.21', kind: 'latency', agents: 10, calls: latencies.length, p95Ms: Math.round(p95 * 10) / 10 });
  });
});

describe('T14.16 the write of an accepted enrichment on the CI set', () => {
  it('T14.16 recordAcceptedEnrichment (one transaction per save, the dossier copied, the projections written): its rate, and the delay before person_facts and person_fact_values show it', async () => {
    const db = createDb(worker);
    const settings = await readConfigSettings(db, projectId);
    if (settings.configVersion === null) throw new Error('no published configuration');
    const config = (await readConfigVersion(db, projectId, settings.configVersion))?.config;
    if (config === undefined) throw new Error('no configuration');
    const input = await lockInput(10);
    const taken = await withTransaction(worker, (client) => takeLocks(createDb(client), input, NOW));
    expect(taken.length).toBeGreaterThan(0);
    const dossier: StoredCrawlDossier = {
      pages_attempted: ['https://acme.example/team'],
      pages_visited: ['https://acme.example/team'],
      sources: [{ source_id: 's1', url: 'https://acme.example/team', kind: 'page', notes: 'Works at Acme.' }],
      emails: [],
      emails_truncated: false,
      public_accounts: [],
    };
    const payload: StoredPayload = {
      employer: { name: 'Acme', domain: 'acme.example', source: 's1' },
      facts: Object.fromEntries(config.facts.map((fact) => [fact.key, { value: 'unknown' }])),
      profile_scores: Object.fromEntries(Object.keys(input.profileVersions).map((id) => [id, { level: 'unknown' }])),
      summary: 'Works at Acme.',
      flags: [],
      confidence: 'high',
    };
    const writes: number[] = [];
    const visible: number[] = [];
    for (const lock of taken) {
      await withTransaction(worker, async (client) => {
        const tx = createDb(client);
        await lockPerson(tx, lock.personId);
        await saveLockDossier(tx, { personId: lock.personId, lockId: lock.lockId, crawlDossier: dossier }, NOW);
      });
      const start = performance.now();
      const recorded = await withTransaction(worker, async (client) => {
        const tx = createDb(client);
        await lockPerson(tx, lock.personId);
        // As save_enrichment (#144): the leads of the profile, read from the row locked above.
        const profileLeads = await readProfileLeads(tx, projectId, lock.personId);
        if (profileLeads === null) throw new Error('the person left its project');
        return recordAcceptedEnrichment(
          tx,
          new RecordingJobSink(),
          {
            projectId,
            personId: lock.personId,
            lockId: lock.lockId,
            tokenId: input.tokenId,
            configVersion: input.configVersion,
            profileVersions: input.profileVersions,
            modelDeclared: null,
            payload,
            crawlDossier: dossier,
            review: reviewPayload(payload, dossier, {
              lockId: lock.lockId,
              phase: 'open',
              facts: config.facts,
              profileLeads,
            }),
          },
          NOW,
        );
      });
      const committed = performance.now();
      writes.push(committed - start);
      expect(recorded).not.toBeNull();
      // Read from another connection right after the commit: the projections are there.
      const { rows } = await superuser.query<{ enrich_state: string; values: number }>(
        `SELECT f.enrich_state, (SELECT count(*)::int FROM person_fact_values v WHERE v.person_id = f.person_id) AS values
         FROM person_facts f WHERE f.person_id = $1`,
        [lock.personId],
      );
      visible.push(performance.now() - committed);
      expect(rows[0]?.values).toBe(config.facts.length);
    }
    writes.sort((a, b) => a - b);
    const total = writes.reduce((sum, ms) => sum + ms, 0);
    const p95 = writes[Math.ceil(0.95 * writes.length) - 1] ?? 0;
    report({
      test: 'T14.16',
      kind: 'write',
      saves: writes.length,
      perSecond: Math.round((writes.length / total) * 1000 * 10) / 10,
      p95Ms: Math.round(p95 * 10) / 10,
      visibleAfterMs: Math.round(Math.max(...visible) * 10) / 10,
    });
  });
});

describe('the queue of À revoir on the CI set (fiche 15)', () => {
  // Its queries are readReviewQueue (packages/db/src/enrichment/read.ts), on the enrichments to_review of the generator.
  it('T15.12 page 1 of each chip, the last page of all and the counts read the partial index enrichments_to_review, no Seq Scan on enrichments; the set has two pages of to_review at least', async () => {
    const { rows } = await superuser.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM enrichments WHERE project_id = $1 AND review_state = 'to_review'`,
      [projectId],
    );
    const toReview = rows[0]?.n ?? 0;
    // The test fails by its own rule below two pages (fiche 15).
    expect(toReview).toBeGreaterThan(2 * REVIEW_PAGE_SIZE);
    const lastOffset = Math.floor((toReview - 1) / REVIEW_PAGE_SIZE) * REVIEW_PAGE_SIZE;
    const pages: Array<[string, { filter: ReviewFilter; limit: number; offset: number }]> = [
      ...(['all', 'agent', 'server', 'sampled'] as const).map(
        (filter): [string, { filter: ReviewFilter; limit: number; offset: number }] => [
          `${filter} page 1`,
          { filter, limit: REVIEW_PAGE_SIZE, offset: 0 },
        ],
      ),
      ['all last page', { filter: 'all', limit: REVIEW_PAGE_SIZE, offset: lastOffset }],
    ];
    for (const [label, input] of pages) {
      const { result, queries } = await captured('api', (db) => readReviewQueue(db, projectId, input));
      expect(result.rows.length, label).toBeGreaterThan(0);
      for (const query of queries) {
        const explained = await explain(api, query);
        const access = accessNodes(explained.plan);
        const indexes = nodes(explained.plan).flatMap((node) => node['Index Name'] ?? []);
        expect(
          indexes.includes('enrichments_to_review'),
          `${label}: ${access.join(', ')} (indexes: ${indexes.join(', ')})`,
        ).toBe(true);
        expect(
          access.filter((node) => node === 'Seq Scan enrichments'),
          label,
        ).toEqual([]);
      }
      reportTime('T15.12', label, await timed(() => readReviewQueue(createDb(api), projectId, input)));
    }
  });
});

describe('the screen Enrichissement on the CI set (fiche 14, v16)', () => {
  // Its statements are those of EnrichmentScreenService (apps/api/src/enrichment/screen.controller.ts), as the api sends them.
  it('T14.40 GET /api/enrichment: the latest enrichments by the index enrichments_recent, the calibration by people_calibration, without a sort of a whole table; p95 reported', async () => {
    const clock = { now: () => NOW, monotonicMs: () => 0 };
    const { result, queries } = await captured('api', (db) => new EnrichmentScreenService(db, clock).read(projectId));
    expect(result.recent.length, 'the CI set has enrichments').toBeGreaterThan(0);
    const recent = queries.filter((query) => /review_state <> 'hidden'/.test(query.text));
    const calibration = queries.filter((query) => /\bp\.calibration\b/.test(query.text));
    expect([recent.length, calibration.length]).toEqual([1, 1]);
    for (const [label, query, index, n] of [
      ['recent', recent[0], 'enrichments_recent', 20],
      ['calibration', calibration[0], 'people_calibration', 50],
    ] as const) {
      if (query === undefined) throw new Error(`no statement ${label}`);
      const explained = await explain(api, query);
      const access = accessNodes(explained.plan);
      // By the planned index, as an index scan or a bitmap index scan (a node without a relation of its own).
      const indexes = nodes(explained.plan).flatMap((node) => node['Index Name'] ?? []);
      expect(indexes, `${label}: ${access.join(', ')}`).toContain(index);
      // A sort, if any (after a bitmap scan), takes at most the n rows of the screen as its input, never on disk.
      const sortInputs = nodes(explained.plan)
        .filter((node) => node['Node Type'] === 'Sort' || node['Node Type'] === 'Incremental Sort')
        .map((node) => {
          const child = node.Plans?.[0];
          return Number(child?.['Actual Rows'] ?? 0) * Math.max(1, Number(child?.['Actual Loops'] ?? 1));
        });
      expect(
        sortInputs.filter((rows) => rows > n),
        `${label}: rows into a sort`,
      ).toEqual([]);
      expect(
        access.filter((node) => node === 'Seq Scan enrichments' || node === 'Seq Scan people'),
        label,
      ).toEqual([]);
      expect(boundedSortProblems(explained.plan, n), label).toEqual([]);
      expectInMemory(explained, label);
      reportPlan('T14.40', label, explained);
    }
    reportTime(
      'T14.40',
      'GET /api/enrichment',
      await timed(() => new EnrichmentScreenService(createDb(api), clock).read(projectId)),
      { calibration: result.calibration.count },
    );
  });
});

describe('T25.16 countProcessedCapped on the CI set (fiche 25, v17)', () => {
  it('T25.16 EXPLAIN (ANALYZE, BUFFERS) of countProcessedCapped uses Limit + Index Only Scan on people_counted and person_facts_shown, never a full scan or HashAggregate over 100,000 rows', async () => {
    const cap = FREE_TIER_LIMIT + 1;
    expect(await countProcessedCapped(createDb(api), projectId, cap)).toBe(cap);
    const explained = await explain(api, queryOf(countProcessedCappedSql(projectId, cap)));
    const allNodes = nodes(explained.plan);
    const indexOnly = allNodes
      .filter((node) => node['Node Type'] === 'Index Only Scan')
      .map((node) => node['Index Name']);
    expect(indexOnly).toContain('people_counted');
    expect(indexOnly).toContain('person_facts_shown');
    expect(allNodes.some((node) => node['Node Type'] === 'Limit')).toBe(true);
    expect(
      accessNodes(explained.plan).filter((node) => node === 'Seq Scan people' || node === 'Seq Scan person_facts'),
    ).toEqual([]);
    const heavyAggregates = allNodes.filter(
      (node) =>
        (node['Node Type'] === 'HashAggregate' || node['Node Type'] === 'Unique') &&
        Number(node['Actual Rows'] ?? 0) > cap * 2,
    );
    expect(heavyAggregates).toEqual([]);
    expectInMemory(explained, 'countProcessedCapped');
    reportPlan('T25.16', 'countProcessedCapped', explained);
    reportTime(
      'T25.16',
      'countProcessedCapped',
      await timed(() => countProcessedCapped(createDb(api), projectId, cap)),
    );
  });
});
