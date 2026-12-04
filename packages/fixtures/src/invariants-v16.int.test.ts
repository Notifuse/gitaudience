import { createDb } from '@gitaudience/db';
import { applyPersonEvent, lockPerson } from '@gitaudience/db/lifecycle/write';
import { writePersonOverrides } from '@gitaudience/db/people/write';
import { overridesSchema } from '@gitaudience/shared';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findInvariantViolations } from './invariants.js';
import { runSeed } from './seed.js';
import type { World } from './world/types.js';
import { RecordingJobSink } from './writer/jobs.js';

/**
 * T23.25 (fiche 23, v16 #106 to #109): `checkInvariants` extended to the
 * projections of v16, on a generated dev base: green as generated; each gap
 * made on the base (inside a transaction rolled back: a copy for the time of
 * the check) is reported with its person and its table, never an address.
 */

const now = new Date('2026-11-18T00:00:00.000Z');
let db: TestDatabase;
let sql: pg.Pool;
let world: World;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  world = (await runSeed(createDb(db.pool('worker')), { scenario: 'dev', seed: 1, now, stage: 'full', reset: false }))
    .world;
}, 240_000);
afterAll(async () => {
  await db.drop();
});

/** The gaps of the base after `change` (statements, or writes through the write functions), rolled back after. */
async function gapsAfter(change: string[] | ((client: pg.PoolClient) => Promise<void>)): Promise<string[]> {
  const client = await sql.connect();
  try {
    await client.query('BEGIN');
    if (Array.isArray(change)) for (const statement of change) await client.query(statement);
    else await change(client);
    return await findInvariantViolations(createDb(client), { kind: 'generated', world });
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

async function one<T extends pg.QueryResultRow>(query: string): Promise<T> {
  const { rows } = await sql.query<T>(query);
  const [row] = rows;
  if (row === undefined) throw new Error(`no row for ${query}`);
  return row;
}

const all: string[] = [];

/** Expects a gap naming the person (or the object) and the table, and keeps every gap for the check of addresses. */
function expectGap(gaps: string[], who: string, table: string): void {
  all.push(...gaps);
  expect(
    gaps.some((gap) => gap.includes(who) && gap.includes(table)),
    `${who} / ${table} in ${JSON.stringify(gaps)}`,
  ).toBe(true);
}

describe('checkInvariants extended to the projections of v16 (T23.25)', () => {
  it('T23.25 a generated dev base is green', async () => {
    expect(await findInvariantViolations(createDb(db.pool('worker')), { kind: 'generated', world })).toEqual([]);
  });

  it('T23.25 person_fact_values: a row too many, a row missing, a wrong employer_key, an unknown row beside a value', async () => {
    const row = await one<{
      person_id: number;
      project_id: number;
      fact_key: string;
      fact_type: string;
      value_norm: string;
    }>(
      `SELECT person_id, project_id, fact_key, fact_type, value_norm FROM person_fact_values
        WHERE scope = 'company' AND employer_key IS NOT NULL AND value_norm <> 'unknown' ORDER BY person_id, fact_key LIMIT 1`,
    );
    const who = `person ${row.person_id}`;
    const where = `person_id = ${row.person_id} AND fact_key = '${row.fact_key}' AND value_norm = '${row.value_norm}'`;
    expectGap(
      await gapsAfter([
        `INSERT INTO person_fact_values (person_id, project_id, fact_key, fact_type, scope, value_norm, value_display, position, employer_key)
         VALUES (${row.person_id}, ${row.project_id}, 'extra_fact', 'bool', 'person', 'true', 'true', 0, NULL)`,
      ]),
      who,
      'person_fact_values',
    );
    expectGap(await gapsAfter([`DELETE FROM person_fact_values WHERE ${where}`]), who, 'person_fact_values');
    expectGap(
      await gapsAfter([`UPDATE person_fact_values SET employer_key = 'wrong.example' WHERE ${where}`]),
      who,
      'person_fact_values',
    );
    expectGap(
      await gapsAfter([
        `INSERT INTO person_fact_values (person_id, project_id, fact_key, fact_type, scope, value_norm, value_display, position, employer_key)
         SELECT person_id, project_id, fact_key, fact_type, scope, 'unknown', 'unknown', 0, employer_key FROM person_fact_values WHERE ${where}`,
      ]),
      who,
      'person_fact_values',
    );
  });

  it('T23.25 person_facts: facts or company_facts_pending wrong', async () => {
    const row = await one<{ person_id: number }>(
      `SELECT person_id FROM person_facts WHERE facts <> '{}' ORDER BY person_id LIMIT 1`,
    );
    const who = `person ${row.person_id}`;
    expectGap(
      await gapsAfter([`UPDATE person_facts SET facts = '{}' WHERE person_id = ${row.person_id}`]),
      who,
      'person_facts',
    );
    expectGap(
      await gapsAfter([
        `UPDATE person_facts SET company_facts_pending = NOT company_facts_pending WHERE person_id = ${row.person_id}`,
      ]),
      who,
      'person_facts',
    );
  });

  it('T23.25 person_profile_scores: a wrong profile_version, a wrong effective_source', async () => {
    const row = await one<{ person_id: number; profile_id: number }>(
      `SELECT person_id, profile_id FROM person_profile_scores WHERE effective_source = 'agent' ORDER BY person_id LIMIT 1`,
    );
    const where = `person_id = ${row.person_id} AND profile_id = ${row.profile_id}`;
    const who = `person ${row.person_id}`;
    expectGap(
      await gapsAfter([`UPDATE person_profile_scores SET profile_version = profile_version + 1 WHERE ${where}`]),
      who,
      'person_profile_scores',
    );
    expectGap(
      await gapsAfter([`UPDATE person_profile_scores SET effective_source = 'override' WHERE ${where}`]),
      who,
      'person_profile_scores',
    );
  });

  it('T23.25 person_emails: a row without provenance, a wrong from_github, an address of the current dossier without its row; never an address in a message', async () => {
    const crawl = await one<{ person_id: number; email_norm: string }>(
      `SELECT e.person_id, e.email_norm FROM person_emails e JOIN people p ON p.id = e.person_id
        WHERE NOT e.from_github AND e.crawl_source_url IS NOT NULL AND e.removed_at IS NULL
          AND e.enrichment_id = p.current_enrichment_id ORDER BY e.person_id LIMIT 1`,
    );
    const who = `person ${crawl.person_id}`;
    const where = `person_id = ${crawl.person_id} AND email_norm = '${crawl.email_norm}'`;
    // The constraint of the table forbids it: dropped on the copy, the invariant still reports it.
    expectGap(
      await gapsAfter([
        'ALTER TABLE person_emails DROP CONSTRAINT person_emails_origin',
        `UPDATE person_emails SET crawl_source_url = NULL, enrichment_id = NULL WHERE ${where}`,
      ]),
      who,
      'person_emails',
    );
    expectGap(await gapsAfter([`UPDATE person_emails SET from_github = true WHERE ${where}`]), who, 'person_emails');
    expectGap(await gapsAfter([`DELETE FROM person_emails WHERE ${where}`]), who, 'person_emails');
  });

  it('T23.25 last_compare_starred_at wrong; a lock_dossiers row without an active lock', async () => {
    const row = await one<{ person_id: number }>(
      'SELECT person_id FROM person_facts WHERE last_compare_starred_at IS NOT NULL ORDER BY person_id LIMIT 1',
    );
    expectGap(
      await gapsAfter([
        `UPDATE person_facts SET last_compare_starred_at = last_compare_starred_at - interval '1 day' WHERE person_id = ${row.person_id}`,
      ]),
      `person ${row.person_id}`,
      'last_compare_starred_at',
    );
    const lock = await one<{ person_id: number; lock_id: string }>(
      `SELECT person_id, lock_id::text FROM locks WHERE status = 'saved' ORDER BY person_id LIMIT 1`,
    );
    expectGap(
      await gapsAfter([
        `INSERT INTO lock_dossiers (person_id, lock_id, crawl_dossier, saved_at)
         VALUES (${lock.person_id}, '${lock.lock_id}', '{"pages_attempted":[],"pages_visited":[],"sources":[],"emails":[],"emails_truncated":false,"public_accounts":[]}', now())`,
      ]),
      `person ${lock.person_id}`,
      'lock_dossiers',
    );
  });

  it('T23.25 an address removed without its event email_removed (E21) of an owner, or removed by a member who is not an owner', async () => {
    const row = await one<{ person_id: number }>(
      'SELECT person_id FROM person_emails WHERE removed_at IS NOT NULL ORDER BY person_id LIMIT 1',
    );
    const who = `person ${row.person_id}`;
    expectGap(
      await gapsAfter([`DELETE FROM person_events WHERE person_id = ${row.person_id} AND kind = 'email_removed'`]),
      who,
      'person_emails',
    );
    expectGap(
      await gapsAfter([
        `UPDATE person_emails SET removed_by = (SELECT id FROM members WHERE role = 'member' LIMIT 1) WHERE person_id = ${row.person_id} AND removed_at IS NOT NULL`,
        `UPDATE person_events SET actor = (SELECT id FROM members WHERE role = 'member' LIMIT 1) WHERE person_id = ${row.person_id} AND kind = 'email_removed'`,
      ]),
      who,
      'person_emails',
    );
  });

  it('T23.25 an enrichment whose reviewPayload does not give its server_review', async () => {
    const row = await one<{ id: number; person_id: number }>(
      `SELECT id::int, person_id FROM enrichments WHERE server_review IS NULL ORDER BY id LIMIT 1`,
    );
    expectGap(
      await gapsAfter([`UPDATE enrichments SET server_review = 'sensitive_text' WHERE id = ${row.id}`]),
      `enrichment ${row.id}`,
      'enrichments',
    );
  });

  it('T23.25 a reference of an active profile absent from the published configuration; companies.facts or companies.profile_scores wrong', async () => {
    const profile = await one<{ id: number }>(
      'SELECT id FROM target_profiles WHERE archived_at IS NULL ORDER BY id LIMIT 1',
    );
    expectGap(
      await gapsAfter([
        `UPDATE target_profile_versions v SET focus = '[{"fact_key":"absent_fact"}]'
          FROM target_profiles p WHERE p.id = v.profile_id AND v.version = p.current_version AND p.id = ${profile.id}`,
      ]),
      `target profile ${profile.id}`,
      'configuration',
    );
    const facts = await one<{ key: string }>(`SELECT key FROM companies WHERE facts <> '{}' ORDER BY key LIMIT 1`);
    expectGap(
      await gapsAfter([`UPDATE companies SET facts = '{}' WHERE key = '${facts.key}'`]),
      `company ${facts.key}`,
      'companies',
    );
    const scores = await one<{ key: string }>(
      `SELECT key FROM companies WHERE profile_scores <> '{}' ORDER BY key LIMIT 1`,
    );
    expectGap(
      await gapsAfter([`UPDATE companies SET profile_scores = '{}' WHERE key = '${scores.key}'`]),
      `company ${scores.key}`,
      'companies',
    );
  });

  it('T23.25 person_facts: employer_name, config_version or enriched_at wrong', async () => {
    const row = await one<{ person_id: number }>(
      `SELECT person_id FROM person_facts WHERE employer_name IS NOT NULL AND config_version IS NOT NULL ORDER BY person_id LIMIT 1`,
    );
    const who = `person ${row.person_id}`;
    for (const change of [
      `employer_name = 'Wrong name'`,
      'config_version = config_version + 1',
      `enriched_at = enriched_at - interval '1 hour'`,
    ]) {
      expectGap(
        await gapsAfter([`UPDATE person_facts SET ${change} WHERE person_id = ${row.person_id}`]),
        who,
        'person_facts',
      );
    }
  });

  it('T23.25 an enrichment without its event enriched, or with two', async () => {
    const row = await one<{ id: number }>(`SELECT id::int FROM enrichments ORDER BY id LIMIT 1`);
    const where = `kind = 'enriched' AND detail->>'enrichment_id' = '${row.id}'`;
    expectGap(await gapsAfter([`DELETE FROM person_events WHERE ${where}`]), `enrichment ${row.id}`, 'enrichments');
    expectGap(
      await gapsAfter([
        `INSERT INTO person_events (person_id, at, kind, actor, detail) SELECT person_id, at, kind, actor, detail FROM person_events WHERE ${where}`,
      ]),
      `enrichment ${row.id}`,
      'enrichments',
    );
  });

  it('T23.25 an event enriched without its review_state is a gap: the review_state is required and compared', async () => {
    const row = await one<{ id: number }>(`SELECT id::int FROM enrichments ORDER BY id LIMIT 1`);
    const where = `kind = 'enriched' AND detail->>'enrichment_id' = '${row.id}'`;
    expectGap(
      await gapsAfter([`UPDATE person_events SET detail = detail - 'review_state' WHERE ${where}`]),
      `enrichment ${row.id}`,
      'enrichments',
    );
  });

  it('T23.25 the phase of the enrichment is its own: a search_snippet cited after the calibration never gives search_snippet_evidence', async () => {
    const row = await one<{ id: number; server_review: string | null }>(
      `SELECT e.id::int, e.server_review FROM enrichments e
        WHERE e.created_at > (SELECT min(created_at) FROM enrichments) + interval '3 days'
          AND e.server_review IS NULL AND e.payload->'employer' <> '"unknown"'::jsonb ORDER BY e.id LIMIT 1`,
    );
    // The source of the employer made a search result, and the check of the calibration written: wrong in phase open.
    expectGap(
      await gapsAfter([
        `UPDATE enrichments SET crawl_dossier = jsonb_set(crawl_dossier, '{sources}',
            (SELECT jsonb_agg(CASE WHEN s->>'source_id' = payload->'employer'->>'source'
                                   THEN s || '{"kind": "search_snippet", "matched_on": ["name", "employer"]}'::jsonb ELSE s END)
             FROM jsonb_array_elements(crawl_dossier->'sources') s)),
           server_review = 'search_snippet_evidence'
         WHERE id = ${row.id}`,
        `UPDATE person_events SET detail = jsonb_set(detail, '{review_state}', '"to_review"')
          WHERE kind = 'enriched' AND detail->>'enrichment_id' = '${row.id}'`,
        `UPDATE enrichments SET review_state = 'to_review' WHERE id = ${row.id}`,
      ]),
      `enrichment ${row.id}`,
      'enrichments',
    );
  });

  it('T23.25 no message names an address', () => {
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((gap) => /@/.test(gap))).toEqual([]);
  });

  it('T23.25 a correction of a fact absent from the configuration of the current enrichment, or of a person without a current enrichment, is no gap; an older enrichment whose lock_id left locks is not compared to a lock', async () => {
    const enriched = await one<{ id: number; project_id: number; overrides: unknown }>(
      `SELECT p.id, p.project_id, p.overrides FROM people p JOIN enrichments e ON e.id = p.current_enrichment_id
        WHERE e.config_version = 1 AND p.enrich_state = 'done' AND p.overrides = '{}' ORDER BY p.id LIMIT 1`,
    );
    const bare = await one<{ id: number; project_id: number }>(
      `SELECT id, project_id FROM people WHERE current_enrichment_id IS NULL AND overrides = '{}' AND in_audience ORDER BY id LIMIT 1`,
    );
    const owner = await one<{ id: number }>(`SELECT id FROM members WHERE role = 'owner' ORDER BY id LIMIT 1`);
    const gaps = await gapsAfter(async (client) => {
      const tx = createDb(client);
      for (const [personId, projectId, field, value] of [
        [enriched.id, enriched.project_id, 'facts.active_oss_contributor', true],
        [bare.id, bare.project_id, 'facts.seniority', 'senior'],
      ] as const) {
        const person = await lockPerson(tx, personId);
        const overrides = overridesSchema.parse(person.overrides);
        await writePersonOverrides(tx, projectId, personId, {
          ...overrides,
          [field]: { value, by: owner.id, at: now.toISOString() },
        });
        await applyPersonEvent(tx, new RecordingJobSink(), {
          projectId,
          personId,
          event: { type: 'override_set', actor: owner.id, field },
          now,
        });
      }
      const rows = await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM person_fact_values WHERE (person_id = ${enriched.id} AND fact_key = 'active_oss_contributor')
            OR (person_id = ${bare.id} AND fact_key = 'seniority')`,
      );
      expect(rows.rows).toEqual([{ n: 2 }]);
    });
    // The companies change with the correction (a recomputation is due): only their gaps are expected.
    expect(gaps.filter((gap) => !gap.includes(': companies:'))).toEqual([]);
    const { rows } = await sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM enrichments e WHERE NOT EXISTS (SELECT 1 FROM locks l WHERE l.lock_id = e.lock_id)`,
    );
    expect(rows[0]?.n).toBeGreaterThan(0);
  });

  it('T23.25 v17 invariants: github_apps on a marked base, projects/github_repos mismatch, cross-project project_id mismatch, durable 500-limit counters and excluded_people.window_starred_at', async () => {
    // 1. A github_apps row on a fictitious database is reported.
    expectGap(
      await gapsAfter([
        `INSERT INTO github_apps (owner_github_id, owner_login, owner_type, status, app_id, slug, private_key, created_at)
         VALUES (12345, 'fake', 'organization', 'ready', 9999, 'fake-app', 'enc-key', now())`,
      ]),
      'github_apps',
      'github_apps',
    );

    // 2. projects.repo_full_name disagrees with github_repos.full_name.
    const proj = await one<{ id: number; slug: string }>('SELECT id, slug FROM projects ORDER BY id LIMIT 1');
    expectGap(
      await gapsAfter([`UPDATE projects SET repo_full_name = 'wrong/mismatch' WHERE id = ${proj.id}`]),
      `project ${proj.id}`,
      'projects',
    );

    // 3. Cross-project reference between orbit and beacon (dropping composite FK inside rolled-back tx).
    const other = await one<{ id: number }>(`SELECT id FROM projects WHERE id <> ${proj.id} ORDER BY id LIMIT 1`);
    const factRow = await one<{ person_id: number }>(
      `SELECT person_id FROM person_facts WHERE project_id = ${proj.id} ORDER BY person_id LIMIT 1`,
    );
    expectGap(
      await gapsAfter([
        'ALTER TABLE person_facts DROP CONSTRAINT person_facts_person_project_fk',
        `UPDATE person_facts SET project_id = ${other.id} WHERE person_id = ${factRow.person_id}`,
      ]),
      `project ${other.id}`,
      'person_facts',
    );

    // 4. Durable 500-limit counter mismatch (`enrichment_counted` flipped to false on an enriched person).
    const counted = await one<{ id: number }>(
      `SELECT id FROM people WHERE enrichment_counted = true ORDER BY id LIMIT 1`,
    );
    expectGap(
      await gapsAfter([`UPDATE people SET enrichment_counted = false WHERE id = ${counted.id}`]),
      `person ${counted.id}`,
      'enrichment_counted',
    );

    // 5. excluded_people.window_starred_at mismatch.
    const excl = await one<{ project_id: number; github_id: string }>(
      'SELECT project_id, github_id::text FROM excluded_people ORDER BY github_id LIMIT 1',
    );
    expectGap(
      await gapsAfter([
        `UPDATE excluded_people SET window_starred_at = excluded_at + interval '1 day' WHERE project_id = ${excl.project_id} AND github_id = ${excl.github_id}`,
      ]),
      `exclusion ${excl.github_id}`,
      'excluded_people',
    );
  });
});
