import { createDb } from '@gitaudience/db';
import { deleteAllData } from '@gitaudience/db/fixtures/write';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

const HASH = `decode(repeat('ab', 32), 'hex')`;
const LOCK = '00000000-0000-4000-8000-000000000001';

/** One row in each v17 table, and those they reference (plain SQL: the order of deleteAllData is tested). */
const rows = [
  `INSERT INTO members (email, role) VALUES ('owner@example.com', 'owner')`,
  `INSERT INTO github_repos (github_id, full_name, meta_updated_at) VALUES (1001, 'acme/app', '2026-11-01')`,
  `INSERT INTO projects (slug, github_repo_id, repo_owner_github_id, repo_owner_login, repo_full_name, mcp_server_name, config_version)
   VALUES ('acme-app', 1, 500, 'acme', 'acme/app', 'gitaudience-acme-app', 1)`,
  `INSERT INTO api_tokens (project_id, name, prefix, hash, scope, created_by) VALUES (1, 'agent', 'ga_', 'h', 'agent', 1)`,
  `INSERT INTO config_versions (project_id, version, config, published_at, published_by) VALUES (1, 1, '{"alternatives":[]}', '2026-11-01', 1)`,
  `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at) VALUES (1, 1, 'a', '2026-01-01', '2026-01-01')`,
  `INSERT INTO enrichments (project_id, person_id, lock_id, token_id, created_at, config_version, profile_versions, payload, crawl_dossier, review_state)
   VALUES (1, 1, '${LOCK}', 1, '2026-11-02', 1, '{"1": 1}', '{}', '{}', 'ok')`,
  `UPDATE people SET current_enrichment_id = 1`,
  `INSERT INTO locks (person_id, project_id, lock_id, token_id, created_at, expires_at, status, config_version, profile_versions, crawl_capability_hash, decide_capability_hash, mcp_server_name_revision)
   VALUES (1, 1, '${LOCK}', 1, '2026-11-02', '2026-11-02 00:30', 'active', 1, '{"1": 1}', ${HASH}, ${HASH}, 0)`,
  `INSERT INTO lock_dossiers (person_id, lock_id, crawl_dossier, saved_at) VALUES (1, '${LOCK}', '{}', '2026-11-02')`,
  `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state)
   VALUES (1, 1, true, false, false, '2026-01-01', 'done')`,
  `INSERT INTO target_profiles (project_id, current_version, current_name, display_order) VALUES (1, 1, 'Buyers', 1)`,
  `INSERT INTO target_profile_versions (profile_id, version, name, description, focus, published_by, published_at)
   VALUES (1, 1, 'Buyers', 'People who buy.', '[{"fact_key": "roles"}]', 1, '2026-11-01')`,
  `INSERT INTO person_fact_values (person_id, project_id, fact_key, fact_type, scope, value_norm, value_display)
   VALUES (1, 1, 'roles', 'multi', 'person', 'backend', 'Backend')`,
  `INSERT INTO person_profile_scores (person_id, project_id, profile_id, profile_version, enrichment_id, level, effective_level, effective_source, scored_at)
   VALUES (1, 1, 1, 1, 1, 'high', 'high', 'agent', '2026-11-02')`,
  `INSERT INTO person_emails (person_id, project_id, email_norm, from_github, enrichment_id, removed_by, first_seen_at)
   VALUES (1, 1, 'a@example.com', true, 1, 1, '2026-11-02')`,
];

describe('deletion of all the data (fixtures/write.ts, model §2.6)', () => {
  it('empties the v17 tables too, projects and target profiles included (deferred keys checked at the COMMIT), in one transaction', async () => {
    const pool = db.pool('superuser');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const statement of rows) await client.query(statement);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    await createDb(db.pool('worker')).transaction((tx) => deleteAllData(tx));

    for (const table of [
      'person_emails',
      'person_profile_scores',
      'person_fact_values',
      'lock_dossiers',
      'target_profile_versions',
      'target_profiles',
      'locks',
      'enrichments',
      'people',
      'config_versions',
      'api_tokens',
      'projects',
      'github_repos',
      'members',
    ]) {
      const { rows: count } = await pool.query(`SELECT count(*)::int AS n FROM ${table}`);
      expect([table, count[0]?.n]).toEqual([table, 0]);
    }
  });
});
