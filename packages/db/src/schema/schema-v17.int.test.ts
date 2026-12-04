import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The multi-project v17 schema, constraints, generated columns, composite
 * isolation FKs, and full project cascade (model §2.1–§2.7, fiche 02:
 * T02.12, T02.16, T02.6).
 */

const UNIQUE = '23505';
const CHECK = '23514';
const FOREIGN_KEY = '23503';

const LOCK_1 = '00000000-0000-4000-8000-000000000001';
const LOCK_2 = '00000000-0000-4000-8000-000000000002';
const LOCK_3 = '00000000-0000-4000-8000-000000000003';
const HASH = `decode(repeat('ab', 32), 'hex')`;
const LABEL_1 = '00000000-0000-4000-e000-000000000001';
const LABEL_2 = '00000000-0000-4000-e000-000000000002';

let db: TestDatabase;
let pool: Pool;

interface SqlError {
  code: string;
  constraint: string | undefined;
}

async function sqlError(text: string, values: unknown[] = []): Promise<SqlError | undefined> {
  try {
    await pool.query(text, values);
    return undefined;
  } catch (error) {
    if (error === null || typeof error !== 'object' || !('code' in error)) throw error;
    const constraint = 'constraint' in error && typeof error.constraint === 'string' ? error.constraint : undefined;
    return { code: String(error.code), constraint };
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = db.pool('superuser');
  await pool.query(`INSERT INTO members (email, role, is_root) VALUES ('owner@example.com', 'owner', true)`);
  await pool.query(
    `INSERT INTO github_repos (github_id, full_name, meta_updated_at)
     VALUES (1001, 'acme/alpha', '2026-11-01'), (1002, 'acme/beta', '2026-11-01'), (1003, 'other/rival', '2026-11-01')`,
  );
  await pool.query(
    `INSERT INTO projects (slug, github_repo_id, repo_owner_github_id, repo_owner_login, repo_full_name, mcp_server_name)
     VALUES ('alpha', 1, 500, 'acme', 'acme/alpha', 'gitaudience-alpha'),
            ('beta', 2, 500, 'acme', 'acme/beta', 'gitaudience-beta')`,
  );
  await pool.query(
    `INSERT INTO config_versions (project_id, version, config, published_at, published_by)
     VALUES (1, 1, '{"alternatives":[]}', '2026-11-01', 1), (2, 1, '{"alternatives":[]}', '2026-11-01', 1)`,
  );
  await pool.query(
    `INSERT INTO api_tokens (project_id, name, prefix, hash, scope, created_by)
     VALUES (1, 'tok1', 'ga_', 'hash-p1', 'agent', 1), (2, 'tok2', 'ga_', 'hash-p2', 'agent', 1)`,
  );
  // Same github_id (777) in both projects: must be allowed by UNIQUE (project_id, github_id).
  await pool.query(
    `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at)
     VALUES (1, 777, 'alice', '2026-01-01', '2026-01-01'),
            (1, 778, 'bob', '2026-01-02', '2026-01-02'),
            (2, 777, 'alice', '2026-01-03', '2026-01-03')`,
  );
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO target_profiles (project_id, current_version, current_name, display_order)
       VALUES (1, 1, 'Buyers', 1), (2, 1, 'Buyers', 1)`,
    );
    await client.query(
      `INSERT INTO target_profile_versions (profile_id, version, name, description, focus, published_by, published_at)
       VALUES (1, 1, 'Buyers', 'P1 buyers', '[{"fact_key":"roles"}]', 1, '2026-11-01'),
              (2, 1, 'Buyers', 'P2 buyers', '[{"fact_key":"roles"}]', 1, '2026-11-01')`,
    );
    await client.query('COMMIT');
  } finally {
    client.release();
  }
});

afterAll(async () => {
  await db.drop();
});

describe('v17 projects, github_apps, compare_repos and alerts constraints (T02.12)', () => {
  it('T02.12 projects defaults, slug regex, onboarding_step 2..9, ai_goals 7 canonical arrays, mcp_server_name <= 56 without __, subagent_mode and deferred projects_config_version_fk', async () => {
    const { rows: defaults } = await pool.query(
      `SELECT onboarding_step, ai_goals, config_version, config_draft_revision, profiles_revision,
              enrichment_phase, calibration_seed, enrichment_opened_at, mcp_server_name_revision,
              agent_client, subagent_tools_checked_at, subagent_mode, subagent_tools_missing_at, highlighted_reports
         FROM projects WHERE id = 1`,
    );
    expect(defaults).toEqual([
      {
        onboarding_step: 2,
        ai_goals: null,
        config_version: null,
        config_draft_revision: 0,
        profiles_revision: 0,
        enrichment_phase: 'calibration',
        calibration_seed: null,
        enrichment_opened_at: null,
        mcp_server_name_revision: 0,
        agent_client: 'claude',
        subagent_tools_checked_at: null,
        subagent_mode: null,
        subagent_tools_missing_at: null,
        highlighted_reports: null,
      },
    ]);

    for (const badSlug of ['', '-a', 'a-', 'Upper', 'a_b', 'a'.repeat(49)]) {
      expect([badSlug, await sqlError(`UPDATE projects SET slug = $1 WHERE id = 1`, [badSlug])]).toEqual([
        badSlug,
        { code: CHECK, constraint: 'projects_slug_check' },
      ]);
    }

    for (const step of [1, 10]) {
      expect(await sqlError(`UPDATE projects SET onboarding_step = $1 WHERE id = 1`, [step])).toEqual({
        code: CHECK,
        constraint: 'projects_onboarding_step_check',
      });
    }
    for (let step = 2; step <= 9; step += 1) {
      expect(await sqlError(`UPDATE projects SET onboarding_step = $1 WHERE id = 1`, [step])).toBeUndefined();
    }
    await pool.query(`UPDATE projects SET onboarding_step = 2 WHERE id = 1`);

    const validGoals: string[][] = [
      ['customers'],
      ['traction'],
      ['community'],
      ['customers', 'traction'],
      ['customers', 'community'],
      ['traction', 'community'],
      ['customers', 'traction', 'community'],
    ];
    for (const goals of validGoals) {
      expect(await sqlError(`UPDATE projects SET ai_goals = $1 WHERE id = 1`, [goals])).toBeUndefined();
    }
    for (const badGoals of [[], ['traction', 'customers'], ['unknown'], ['customers', 'customers']]) {
      expect([badGoals, await sqlError(`UPDATE projects SET ai_goals = $1 WHERE id = 1`, [badGoals])]).toEqual([
        badGoals,
        { code: CHECK, constraint: 'projects_ai_goals_check' },
      ]);
    }
    await pool.query(`UPDATE projects SET ai_goals = NULL WHERE id = 1`);

    for (const badName of ['', '_x', '-x', 'a b', 'a'.repeat(57), 'git__audience']) {
      expect([badName, await sqlError(`UPDATE projects SET mcp_server_name = $1 WHERE id = 1`, [badName])]).toEqual([
        badName,
        { code: CHECK, constraint: 'projects_mcp_server_name_check' },
      ]);
    }
    expect(await sqlError(`UPDATE projects SET mcp_server_name = $1 WHERE id = 1`, ['a'.repeat(56)])).toBeUndefined();
    await pool.query(`UPDATE projects SET mcp_server_name = 'gitaudience-alpha' WHERE id = 1`);

    expect(await sqlError(`UPDATE projects SET mcp_server_name = 'GITAUDIENCE-BETA' WHERE id = 1`)).toEqual({
      code: UNIQUE,
      constraint: 'projects_lower_mcp_server_name_key',
    });
    expect(await sqlError(`UPDATE projects SET repo_full_name = 'ACME/BETA' WHERE id = 1`)).toEqual({
      code: UNIQUE,
      constraint: 'projects_lower_repo_full_name_key',
    });

    expect(await sqlError(`UPDATE projects SET subagent_mode = 'manual' WHERE id = 1`)).toEqual({
      code: CHECK,
      constraint: 'projects_subagent_mode_check',
    });

    for (const validClient of ['claude', 'codex', 'agy']) {
      expect(await sqlError(`UPDATE projects SET agent_client = $1 WHERE id = 1`, [validClient])).toBeUndefined();
    }
    expect(await sqlError(`UPDATE projects SET agent_client = 'cursor' WHERE id = 1`)).toEqual({
      code: CHECK,
      constraint: 'projects_agent_client_check',
    });
    await pool.query(`UPDATE projects SET agent_client = 'claude' WHERE id = 1`);

    // Deferred FK projects_config_version_fk: refuses missing version at COMMIT, accepts when version is inserted in same tx.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE projects SET config_version = 99 WHERE id = 1`);
      const commitErr = await client.query('COMMIT').then(
        () => undefined,
        (error: { code?: string; constraint?: string }) => ({ code: error.code, constraint: error.constraint }),
      );
      expect(commitErr).toEqual({ code: FOREIGN_KEY, constraint: 'projects_config_version_fk' });

      await client.query('BEGIN');
      await client.query(`UPDATE projects SET config_version = 2 WHERE id = 1`);
      await client.query(
        `INSERT INTO config_versions (project_id, version, config, published_at, published_by) VALUES (1, 2, '{"alternatives":[]}', '2026-11-02', 1)`,
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // #151: alternatives CHECK constraints enforce a JSON array (refusing missing key '{}', old object, null, scalar).
    const invalidConfigs = [
      '{}',
      '{"alternatives":{"products":[],"repos":[]}}',
      '{"alternatives":null}',
      '{"alternatives":"Acme"}',
    ];
    for (const bad of invalidConfigs) {
      expect([bad, await sqlError(`UPDATE projects SET config_draft = $1::jsonb WHERE id = 1`, [bad])]).toEqual([
        bad,
        { code: CHECK, constraint: 'projects_config_draft_alternatives_check' },
      ]);
      expect([
        bad,
        await sqlError(
          `INSERT INTO config_versions (project_id, version, config, published_at, published_by)
           VALUES (1, 99, $1::jsonb, '2026-11-03', 1)`,
          [bad],
        ),
      ]).toEqual([bad, { code: CHECK, constraint: 'config_versions_alternatives_check' }]);
    }
    expect(
      await sqlError(`UPDATE projects SET config_draft = '{"alternatives":["Acme"]}'::jsonb WHERE id = 1`),
    ).toBeUndefined();
    expect(await sqlError(`UPDATE projects SET config_draft = NULL WHERE id = 1`)).toBeUndefined();
  });

  it('T02.12 github_apps multi-account constraints, github_installations account_github_id, compare_repos and alerts XOR', async () => {
    expect(
      await sqlError(
        `INSERT INTO github_apps (owner_login, owner_type, status, exchange_started_at)
         VALUES ('acme', 'organization', 'exchanging', '2026-11-01')`,
      ),
    ).toBeUndefined();
    // Second exchanging row for same owner_login (case-insensitive) refused.
    expect(
      await sqlError(
        `INSERT INTO github_apps (owner_login, owner_type, status, exchange_started_at)
         VALUES ('ACME', 'organization', 'exchanging', '2026-11-01')`,
      ),
    ).toEqual({ code: UNIQUE, constraint: 'github_apps_exchanging_owner_login_key' });
    // Ready row requires owner_github_id, app_id, slug, private_key.
    expect(
      await sqlError(
        `INSERT INTO github_apps (owner_login, owner_type, status) VALUES ('betaorg', 'organization', 'ready')`,
      ),
    ).toEqual({ code: CHECK, constraint: 'github_apps_ready_complete' });

    const { rows: appRows } = await pool.query<{ id: number }>(
      `INSERT INTO github_apps (owner_github_id, owner_login, owner_type, status, app_id, slug, private_key)
       VALUES (500, 'acme', 'organization', 'ready', 9001, 'ga-acme', 'enc-key') RETURNING id`,
    );
    const appId = appRows[0]?.id ?? 0;
    // Duplicate owner_github_id refused.
    expect(
      await sqlError(
        `INSERT INTO github_apps (owner_github_id, owner_login, owner_type, status, app_id, slug, private_key)
         VALUES (500, 'acme2', 'organization', 'ready', 9002, 'ga-acme2', 'enc-key')`,
      ),
    ).toEqual({ code: UNIQUE, constraint: 'github_apps_owner_github_id_key' });

    expect(
      await sqlError(
        `INSERT INTO github_installations (installation_id, github_app_id, account_github_id, account_login, repository_selection)
         VALUES (42, $1, 500, 'acme', 'selected')`,
        [appId],
      ),
    ).toBeUndefined();

    // compare_repos: same full_name in same project refused, same full_name in different project accepted.
    expect(
      await sqlError(
        `INSERT INTO compare_repos (project_id, github_id, github_repo_id, full_name) VALUES (1, 1003, 3, 'other/rival')`,
      ),
    ).toBeUndefined();
    expect(await sqlError(`INSERT INTO compare_repos (project_id, full_name) VALUES (1, 'OTHER/RIVAL')`)).toEqual({
      code: UNIQUE,
      constraint: 'compare_repos_project_lower_full_name_key',
    });
    expect(
      await sqlError(
        `INSERT INTO compare_repos (project_id, github_id, github_repo_id, full_name) VALUES (2, 1003, 3, 'other/rival')`,
      ),
    ).toBeUndefined();

    // alerts XOR: both null or both set refused; project-scoped or app-scoped accepted; repo_private allowed.
    expect(
      await sqlError(`INSERT INTO alerts (kind, key, first_at, last_at) VALUES ('repo_private', 'k', now(), now())`),
    ).toEqual({ code: CHECK, constraint: 'alerts_scope_xor' });
    expect(
      await sqlError(
        `INSERT INTO alerts (project_id, github_app_id, kind, key, first_at, last_at)
         VALUES (1, $1, 'repo_private', 'k', now(), now())`,
        [appId],
      ),
    ).toEqual({ code: CHECK, constraint: 'alerts_scope_xor' });
    expect(
      await sqlError(
        `INSERT INTO alerts (project_id, kind, key, first_at, last_at) VALUES (1, 'repo_private', 'acme/alpha', now(), now())`,
      ),
    ).toBeUndefined();
    expect(
      await sqlError(
        `INSERT INTO alerts (github_app_id, kind, key, first_at, last_at) VALUES ($1, 'manifest_failed', 'acme', now(), now())`,
        [appId],
      ),
    ).toBeUndefined();
  });

  it('T02.12 generated columns people.processed and person_facts.shown, plus excluded_people.counted and window_starred_at', async () => {
    await pool.query(
      `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state)
       VALUES (1, 1, true, false, false, '2026-01-01', 'pending')`,
    );
    const checkProcessed = async () =>
      (await pool.query<{ processed: boolean }>('SELECT processed FROM people WHERE id = 1')).rows[0]?.processed;
    const checkShown = async () =>
      (await pool.query<{ shown: boolean }>('SELECT shown FROM person_facts WHERE person_id = 1')).rows[0]?.shown;

    expect(await checkProcessed()).toBe(false);
    expect(await checkShown()).toBe(false);

    await pool.query(`UPDATE people SET enrichment_counted = true WHERE id = 1`);
    expect(await checkProcessed()).toBe(true);

    await pool.query(
      `UPDATE people SET enrichment_counted = false, overrides = '{"employer":{"value":"unknown"}}' WHERE id = 1`,
    );
    expect(await checkProcessed()).toBe(true);

    await pool.query(`UPDATE people SET overrides = '{}' WHERE id = 1`);
    expect(await checkProcessed()).toBe(false);

    await pool.query(`UPDATE person_facts SET employer_key = 'acme.example' WHERE person_id = 1`);
    expect(await checkShown()).toBe(true);
    await pool.query(`UPDATE person_facts SET employer_key = NULL, facts = '{"roles":["dev"]}' WHERE person_id = 1`);
    expect(await checkShown()).toBe(true);
    await pool.query(`UPDATE person_facts SET facts = '{}' WHERE person_id = 1`);
    expect(await checkShown()).toBe(false);

    expect(
      await sqlError(
        `INSERT INTO excluded_people (project_id, github_id, counted, window_starred_at, excluded_at, excluded_by)
         VALUES (1, 9999, true, '2026-01-01', '2026-11-01', 1), (2, 9999, false, NULL, '2026-11-01', 1)`,
      ),
    ).toBeUndefined();
  });
});

describe('multi-project isolation and cascade deletion (T02.16, T02.6)', () => {
  it('T02.16 composite FKs refuse every cross-project reference between project 1 and project 2', async () => {
    // Person 1 belongs to project 1, person 3 belongs to project 2, token 1 → p1, token 2 → p2, profile 1 → p1, profile 2 → p2.
    expect(
      await sqlError(
        `INSERT INTO locks (person_id, project_id, lock_id, token_id, created_at, expires_at, status, config_version, profile_versions, crawl_capability_hash, decide_capability_hash, mcp_server_name_revision)
         VALUES (1, 2, '${LOCK_1}', 2, '2026-11-01', '2026-11-02', 'active', 1, '{}', ${HASH}, ${HASH}, 0)`,
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'locks_person_project_fk' });

    expect(
      await sqlError(
        `INSERT INTO locks (person_id, project_id, lock_id, token_id, created_at, expires_at, status, config_version, profile_versions, crawl_capability_hash, decide_capability_hash, mcp_server_name_revision)
         VALUES (1, 1, '${LOCK_1}', 2, '2026-11-01', '2026-11-02', 'active', 1, '{}', ${HASH}, ${HASH}, 0)`,
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'locks_token_project_fk' });

    expect(
      await sqlError(
        `INSERT INTO enrichments (project_id, person_id, lock_id, token_id, created_at, config_version, profile_versions, payload, crawl_dossier, review_state)
         VALUES (1, 3, '${LOCK_1}', 1, '2026-11-01', 1, '{}', '{}', '{}', 'ok')`,
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'enrichments_person_project_fk' });

    expect(
      await sqlError(
        `INSERT INTO enrichments (project_id, person_id, lock_id, token_id, created_at, config_version, profile_versions, payload, crawl_dossier, review_state)
         VALUES (1, 1, '${LOCK_1}', 2, '2026-11-01', 1, '{}', '{}', '{}', 'ok')`,
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'enrichments_token_project_fk' });

    expect(
      await sqlError(
        `INSERT INTO person_profile_scores (person_id, project_id, profile_id, profile_version, effective_level, effective_source)
         VALUES (1, 1, 2, 1, 'high', 'override')`,
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'person_profile_scores_profile_project_fk' });

    expect(await sqlError(`INSERT INTO stars (project_id, person_id, starred_at) VALUES (2, 1, '2026-01-01')`)).toEqual(
      { code: FOREIGN_KEY, constraint: 'stars_person_project_fk' },
    );

    expect(
      await sqlError(
        `INSERT INTO audience_stars (project_id, person_id, repo_id, starred_at) VALUES (2, 1, 3, '2026-01-01')`,
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'audience_stars_person_project_fk' });

    expect(
      await sqlError(
        `INSERT INTO person_emails (person_id, project_id, email_norm, from_github, first_seen_at)
         VALUES (1, 2, 'a@b.example', true, '2026-11-01')`,
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'person_emails_person_project_fk' });

    expect(await sqlError(`INSERT INTO person_labels (person_id, project_id, label) VALUES (1, 2, 'vip')`)).toEqual({
      code: FOREIGN_KEY,
      constraint: 'person_labels_person_project_fk',
    });
  });

  it('T02.6 deleting one person cascades across all its dependent rows without affecting another person or project', async () => {
    const { rows: insertedEnrichments } = await pool.query<{ id: number }>(
      `INSERT INTO enrichments (project_id, person_id, lock_id, token_id, created_at, config_version, profile_versions, payload, crawl_dossier, review_state)
       VALUES (1, 1, '${LOCK_1}', 1, '2026-11-02', 1, '{"1": 1}', '{}', '{}', 'ok'),
              (1, 2, '${LOCK_2}', 1, '2026-11-02', 1, '{"1": 1}', '{}', '{}', 'ok'),
              (2, 3, '${LOCK_3}', 2, '2026-11-02', 1, '{"2": 1}', '{}', '{}', 'ok')
       RETURNING id`,
    );
    const [e1, e2, e3] = insertedEnrichments.map((row) => row.id);
    await pool.query(
      `INSERT INTO locks (person_id, project_id, lock_id, token_id, created_at, expires_at, status, config_version, profile_versions, crawl_capability_hash, decide_capability_hash, mcp_server_name_revision)
       VALUES (1, 1, '${LOCK_1}', 1, '2026-11-02', '2026-11-03', 'active', 1, '{"1": 1}', ${HASH}, ${HASH}, 0),
              (3, 2, '${LOCK_3}', 2, '2026-11-02', '2026-11-03', 'active', 1, '{"2": 1}', ${HASH}, ${HASH}, 0)`,
    );
    await pool.query(
      `INSERT INTO lock_dossiers (person_id, lock_id, crawl_dossier, saved_at)
       VALUES (1, '${LOCK_1}', '{}', '2026-11-02'), (3, '${LOCK_3}', '{}', '2026-11-02')`,
    );
    await pool.query(
      `INSERT INTO person_fact_values (person_id, project_id, fact_key, fact_type, scope, value_norm, value_display)
       VALUES (1, 1, 'roles', 'multi', 'person', 'dev', 'Dev'), (3, 2, 'roles', 'multi', 'person', 'dev', 'Dev')`,
    );
    await pool.query(
      `INSERT INTO person_profile_scores (person_id, project_id, profile_id, profile_version, enrichment_id, level, effective_level, effective_source)
       VALUES (1, 1, 1, 1, $1, 'high', 'high', 'agent'), (2, 1, 1, 1, $2, 'low', 'low', 'agent'), (3, 2, 2, 1, $3, 'high', 'high', 'agent')`,
      [e1, e2, e3],
    );
    await pool.query(
      `INSERT INTO person_emails (person_id, project_id, email_norm, from_github, first_seen_at)
       VALUES (1, 1, 'a@p1.example', true, '2026-11-02'), (3, 2, 'a@p2.example', true, '2026-11-02')`,
    );
    await pool.query(
      `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state)
       VALUES (2, 1, true, false, false, '2026-01-02', 'pending'),
              (3, 2, true, false, false, '2026-01-03', 'pending')`,
    );

    await pool.query('DELETE FROM people WHERE id = 1');

    const countFor = async (table: string, personId: number) =>
      (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE person_id = $1`, [personId]))
        .rows[0]?.n;
    for (const table of [
      'lock_dossiers',
      'locks',
      'person_fact_values',
      'person_profile_scores',
      'person_emails',
      'person_facts',
      'enrichments',
    ]) {
      expect([table, await countFor(table, 1)]).toEqual([table, 0]);
    }
    expect(await countFor('person_profile_scores', 2)).toBe(1);
    expect(await countFor('person_profile_scores', 3)).toBe(1);
  });

  it('T02.16 deleting project 1 cascades all its project-scoped rows while keeping project 2 and github_apps intact', async () => {
    await pool.query(
      `INSERT INTO stars (project_id, person_id, starred_at) VALUES (1, 2, '2026-01-02'), (2, 3, '2026-01-03')`,
    );
    await pool.query(
      `INSERT INTO audience_stars (project_id, person_id, repo_id, starred_at) VALUES (1, 2, 3, '2026-01-02'), (2, 3, 3, '2026-01-03')`,
    );
    await pool.query(`INSERT INTO starred_reads (person_id, project_id) VALUES (2, 1), (3, 2)`);
    await pool.query(
      `INSERT INTO labels (id, project_id, label) VALUES ('${LABEL_1}', 1, 'vip'), ('${LABEL_2}', 2, 'vip')`,
    );
    await pool.query(`INSERT INTO person_labels (person_id, project_id, label) VALUES (2, 1, 'vip'), (3, 2, 'vip')`);
    await pool.query(
      `INSERT INTO saved_filters (project_id, name, filter, created_by) VALUES (1, 'F1', '{}', 1), (2, 'F2', '{}', 1)`,
    );
    await pool.query(
      `INSERT INTO companies (project_id, domain, name, person_count, enriched_count, computed_at)
       VALUES (1, 'acme.example', 'Acme', 1, 1, '2026-11-02'), (2, 'acme.example', 'Acme', 1, 1, '2026-11-02')`,
    );
    await pool.query(
      `INSERT INTO sync_runs (project_id, kind, started_at, status) VALUES (1, 'own_repo', '2026-11-02', 'running'), (2, 'own_repo', '2026-11-02', 'running')`,
    );

    await pool.query('DELETE FROM projects WHERE id = 1');

    const countByProject = async (table: string, projectId: number) =>
      (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [projectId]))
        .rows[0]?.n;
    for (const table of [
      'api_tokens',
      'config_versions',
      'compare_repos',
      'target_profiles',
      'people',
      'stars',
      'audience_stars',
      'starred_reads',
      'excluded_people',
      'sync_runs',
      'alerts',
      'enrichments',
      'locks',
      'person_facts',
      'person_fact_values',
      'person_profile_scores',
      'person_emails',
      'person_labels',
      'labels',
      'saved_filters',
      'companies',
    ]) {
      expect([table, await countByProject(table, 1)]).toEqual([table, 0]);
    }
    // Project 2 and shared tables (github_apps, github_installations, github_repos, members) stay intact.
    expect(await countByProject('people', 2)).toBe(1);
    expect(await countByProject('companies', 2)).toBe(1);
    expect(await countByProject('target_profiles', 2)).toBe(1);
    expect(await countByProject('compare_repos', 2)).toBe(1);
    expect(
      (await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM github_apps WHERE status = $1', ['ready']))
        .rows[0]?.n,
    ).toBe(1);
    expect((await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM github_installations')).rows[0]?.n).toBe(1);
  });
});
