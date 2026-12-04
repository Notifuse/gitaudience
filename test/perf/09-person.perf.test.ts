import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createDb } from '@gitaudience/db';
import { applyPersonEvent } from '@gitaudience/db/lifecycle/write';
import { excludePerson } from '@gitaudience/db/people/write';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { RecordingJobSink } from '../support/jobs.js';
import { autoExplainPlans } from './plans.js';
import { closePerfPools, nodes, type PlanNode, perfPool, report } from './support.js';

/**
 * « Supprimer et ne plus traiter » on the CI set (fiche 20, v16 step 9,
 * T20.4; fiche 02, T02.5): the person with the longest starred list read
 * (an enriched one first) is deleted as PeopleModule does it (`excludePerson`
 * then E20), by the role of the api, in a transaction rolled back (the base
 * is left as it was); its time is asserted, and the plans of the cascades
 * are read in the log of auto_explain (`log_nested_statements`).
 */

/** The tables whose rows go with the person, by its cascade (model §2.2, v16 tables included). */
const CASCADES = [
  'stars',
  'audience_stars',
  'starred_reads',
  'enrichments',
  'locks',
  'lock_dossiers',
  'person_facts',
  'person_fact_values',
  'person_profile_scores',
  'person_emails',
  'person_notes',
  'person_labels',
  'person_events',
] as const;

/**
 * The tables of the cascade the CI set leaves small or empty (no note, few
 * labels and addresses, no dossier waiting) are filled inside the
 * transaction rolled back, then analysed, so that every cascading delete is
 * planned on a table of the size of a real base (revue de l'étape 9): one
 * note, one label and one address per person, one dossier per lock.
 */
const FILLS = [
  `INSERT INTO person_notes (person_id, body, updated_by, updated_at)
   SELECT p.id, 'A note of the team.', $2, $1 FROM people p`,
  `INSERT INTO person_labels (person_id, project_id, label) SELECT p.id, p.project_id, 'perf-' || (p.id % 50) FROM people p ON CONFLICT DO NOTHING`,
  `INSERT INTO person_emails (person_id, project_id, email_norm, crawl_source_url, first_seen_at)
   SELECT p.id, p.project_id, 'perf' || p.id || '@example.com', 'https://perf.example/', $1 FROM people p ON CONFLICT DO NOTHING`,
  `INSERT INTO lock_dossiers (person_id, lock_id, crawl_dossier, saved_at)
   SELECT l.person_id, l.lock_id, '{}', $1 FROM locks l ON CONFLICT DO NOTHING`,
] as const;

let measured = 0;
let target: { id: number; total: number; enriched: boolean } | undefined;
const plans: Array<{ 'Query Text': string; Plan: PlanNode }> = [];
const filled: Record<string, number> = {};

beforeAll(async () => {
  const pool = perfPool('superuser', 1);
  const client = await pool.connect();
  const now = new Date('2026-11-17T12:00:00.000Z');
  const startLog = new Date().toISOString();
  try {
    const picked = await client.query<{
      id: number;
      project_id: number;
      login: string;
      actor: number;
      total: number;
      enriched: boolean;
    }>(`
      SELECT p.id, p.project_id, p.login, m.id AS actor, rd.total_count AS total, p.current_enrichment_id IS NOT NULL AS enriched
      FROM people p
      JOIN starred_reads rd ON rd.person_id = p.id
      CROSS JOIN LATERAL (SELECT id FROM members WHERE role = 'owner' ORDER BY id LIMIT 1) m
      ORDER BY p.current_enrichment_id IS NOT NULL DESC, rd.total_count DESC NULLS LAST, p.id LIMIT 1`);
    const person = picked.rows[0];
    if (person === undefined) throw new Error('no person to delete');
    target = { id: person.id, total: person.total, enriched: person.enriched };
    const count = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM people');
    expect(count.rows[0]?.n).toBeGreaterThan(90_000);
    await client.query('BEGIN');
    for (const fill of FILLS) {
      const values = fill.includes('$2') ? [now, person.actor] : fill.includes('$1') ? [now] : [];
      const result = await client.query(fill, values);
      const table = /INSERT INTO (\w+)/.exec(fill)?.[1] ?? '?';
      filled[table] = result.rowCount ?? 0;
    }
    await client.query(`ANALYZE ${CASCADES.join(', ')}`);
    await client.query(
      "SET LOCAL auto_explain.log_min_duration = 0; SET LOCAL auto_explain.log_nested_statements = on; SET LOCAL auto_explain.log_analyze = on; SET LOCAL auto_explain.log_buffers = on; SET LOCAL auto_explain.log_format = 'json'",
    );
    await client.query(
      "SET LOCAL ROLE gitaudience; SET LOCAL statement_timeout = '5s'; SET LOCAL idle_in_transaction_session_timeout = '30s'",
    );
    const db = createDb(client);
    const start = performance.now();
    await excludePerson(
      db,
      { projectId: person.project_id, personId: person.id, confirmation: person.login, actor: person.actor },
      now,
    );
    await applyPersonEvent(db, new RecordingJobSink(), {
      projectId: person.project_id,
      personId: person.id,
      event: { type: 'excluded' },
      now,
    });
    measured = performance.now() - start;
    for (const table of CASCADES) {
      const result = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE person_id = $1`, [
        person.id,
      ]);
      expect(result.rows[0]?.n, table).toBe(0);
    }
    await client.query('ROLLBACK');
    const logs = spawnSync('docker', ['logs', '--since', startLog, process.env.PERF_CONTAINER ?? 'gitaudience_perf'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (logs.status !== 0) throw new Error('could not read the auto_explain logs');
    const text = logs.stdout + logs.stderr;
    if (process.env.PERF_REPORT_DIR) appendFileSync(`${process.env.PERF_REPORT_DIR}/person-cascades.log`, text);
    plans.push(...autoExplainPlans(text));
    report({
      test: 'T20.4 / T02.5',
      kind: 'deletion',
      personId: person.id,
      stars: person.total,
      enriched: person.enriched,
      milliseconds: Math.round(measured * 10) / 10,
      nestedPlans: plans.length,
      filled,
    });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
});
afterAll(closePerfPools);

it('T20.4 the deletion of a person and its cascades on the CI set of 100,000 people take less than 100 ms', () => {
  expect(target?.total).toBeGreaterThanOrEqual(1000);
  expect(measured).toBeGreaterThan(0);
  expect(measured).toBeLessThan(100);
});

it('T02.5 auto_explain sees the cascading delete of each table of the person through its person index, without a sequential scan', () => {
  const tableOf = (query: string) =>
    CASCADES.find((table) => new RegExp(`DELETE FROM (?:ONLY )?(?:"?public"?\\.)?"?${table}"?\\s`, 'i').test(query));
  const cascades = plans.flatMap((plan) => {
    const table = tableOf(plan['Query Text']);
    return table === undefined ? [] : [{ table, plan }];
  });
  expect([...new Set(cascades.map((cascade) => cascade.table))].sort()).toEqual([...CASCADES].sort());
  for (const { plan } of cascades) {
    expect(
      nodes(plan.Plan).filter((node) => node['Node Type'] === 'Seq Scan'),
      plan['Query Text'],
    ).toEqual([]);
  }
});
