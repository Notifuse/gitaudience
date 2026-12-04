import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** Tables of the lifecycle and core project scoping (model §2, v17). */
const lifecycleTables = [
  'members',
  'api_tokens',
  'config_versions',
  'people',
  'enrichments',
  'locks',
  'person_events',
  'person_facts',
];

let db: TestDatabase;
let pool: Pool;

const LOCK_A = '00000000-0000-4000-8000-00000000000a';
const LOCK_B = '00000000-0000-4000-8000-00000000000b';
const HASH = `decode(repeat('ab', 32), 'hex')`;

/** Valid rows, written as superuser by plain SQL: the schema is what is tested here. */
async function seed(): Promise<void> {
  await pool.query(`INSERT INTO members (email, role, is_root) VALUES ('owner@example.com', 'owner', true)`);
  await pool.query(
    `INSERT INTO github_repos (github_id, full_name, meta_updated_at) VALUES (1000, 'acme/alpha', '2026-11-01')`,
  );
  await pool.query(
    `INSERT INTO projects (slug, github_repo_id, repo_owner_github_id, repo_owner_login, repo_full_name, mcp_server_name)
     VALUES ('alpha', 1, 500, 'acme', 'acme/alpha', 'gitaudience-alpha')`,
  );
  await pool.query(
    `INSERT INTO api_tokens (project_id, name, prefix, hash, scope, created_by)
     VALUES (1, 'agent', 'ga_', 'hash-1', 'agent', 1)`,
  );
  await pool.query(
    `INSERT INTO config_versions (project_id, version, config, published_at, published_by)
     VALUES (1, 1, '{"alternatives":[]}', '2026-11-01', 1)`,
  );
  for (const githubId of [101, 102]) {
    await pool.query(
      `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at)
       VALUES (1, $1, $2, '2026-01-01', '2026-01-01')`,
      [githubId, `user${githubId}`],
    );
  }
  await pool.query(
    `INSERT INTO enrichments (project_id, person_id, lock_id, created_at, config_version, profile_versions, payload, crawl_dossier, review_state)
     VALUES (1, 1, $1, '2026-11-02', 1, '{}', '{}', '{}', 'ok')`,
    [LOCK_A],
  );
  await pool.query(insertLock(1, LOCK_A, { status: `'saved'` }));
  await pool.query(`INSERT INTO person_events (person_id, at, kind) VALUES (1, '2026-11-02', 'enriched')`);
  await pool.query(
    `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state)
     VALUES (1, 1, true, false, false, '2026-01-01', 'pending')`,
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = db.pool('superuser');
  await seed();
});
afterAll(async () => {
  await db.drop();
});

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

const UNIQUE = '23505';
const CHECK = '23514';

const insertPerson = (columns: string, values: string) =>
  `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at${columns}) VALUES (1, 900, 'x', '2026-01-01', '2026-01-01'${values})`;
const insertFacts = (column: string, value: string) =>
  `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state, ${column})
   VALUES (2, 1, true, false, false, '2026-01-01', 'pending', ${value})`;

function insertEnrichment(replaced: Record<string, string> = {}): string {
  const values: Record<string, string> = {
    project_id: '1',
    person_id: '2',
    lock_id: `'${LOCK_B}'`,
    created_at: `'2026-11-03'`,
    config_version: '1',
    profile_versions: `'{}'`,
    payload: `'{}'`,
    crawl_dossier: `'{}'`,
    review_state: `'ok'`,
    ...replaced,
  };
  return `INSERT INTO enrichments (${Object.keys(values).join(', ')}) VALUES (${Object.values(values).join(', ')})`;
}

function insertLock(personId: number, lockId: string, replaced: Record<string, string> = {}): string {
  const values: Record<string, string> = {
    person_id: String(personId),
    project_id: '1',
    lock_id: `'${lockId}'`,
    token_id: '1',
    created_at: `'2026-11-02'`,
    expires_at: `'2026-11-02 00:30'`,
    status: `'active'`,
    refusals: '0',
    config_version: '1',
    profile_versions: `'{"1": 1}'`,
    crawl_capability_hash: HASH,
    decide_capability_hash: HASH,
    mcp_server_name_revision: '0',
    ...replaced,
  };
  return `INSERT INTO locks (${Object.keys(values).join(', ')}) VALUES (${Object.values(values).join(', ')})`;
}

const forbidden: ReadonlyArray<
  readonly [test: 'T02.3' | 'T02.12', constraint: string, code: string, statement: string]
> = [
  [
    'T02.3',
    'members_pkey',
    UNIQUE,
    `INSERT INTO members (id, email, role) OVERRIDING SYSTEM VALUE VALUES (1, 'b@example.com', 'member')`,
  ],
  ['T02.3', 'members_email_key', UNIQUE, `INSERT INTO members (email, role) VALUES ('owner@example.com', 'member')`],
  ['T02.3', 'members_email_lower', CHECK, `INSERT INTO members (email, role) VALUES ('Upper@example.com', 'member')`],
  ['T02.3', 'members_role_check', CHECK, `INSERT INTO members (email, role) VALUES ('c@example.com', 'admin')`],
  [
    'T02.3',
    'members_locale_check',
    CHECK,
    `INSERT INTO members (email, role, locale) VALUES ('d@example.com', 'member', 'ja')`,
  ],
  [
    'T02.3',
    'members_status_check',
    CHECK,
    `INSERT INTO members (email, role, status) VALUES ('e@example.com', 'member', 'gone')`,
  ],
  [
    'T02.3',
    'members_single_root',
    UNIQUE,
    `INSERT INTO members (email, role, is_root) VALUES ('f@example.com', 'owner', true)`,
  ],
  [
    'T02.3',
    'api_tokens_pkey',
    UNIQUE,
    `INSERT INTO api_tokens (id, project_id, name, prefix, hash, scope, created_by) OVERRIDING SYSTEM VALUE VALUES (1, 1, 'n', 'p', 'h', 'read', 1)`,
  ],
  [
    'T02.3',
    'api_tokens_hash_key',
    UNIQUE,
    `INSERT INTO api_tokens (project_id, name, prefix, hash, scope, created_by) VALUES (1, 'n', 'p', 'hash-1', 'read', 1)`,
  ],
  [
    'T02.3',
    'api_tokens_scope_check',
    CHECK,
    `INSERT INTO api_tokens (project_id, name, prefix, hash, scope, created_by) VALUES (1, 'n', 'p', 'h2', 'admin', 1)`,
  ],
  [
    'T02.3',
    'config_versions_pkey',
    UNIQUE,
    `INSERT INTO config_versions (project_id, version, config, published_at, published_by) VALUES (1, 1, '{"alternatives":[]}', '2026-11-03', 1)`,
  ],
  [
    'T02.12',
    'config_versions_alternatives_check',
    CHECK,
    `INSERT INTO config_versions (project_id, version, config, published_at, published_by) VALUES (1, 2, '{"alternatives":{"products":[],"repos":[]}}', '2026-11-03', 1)`,
  ],
  [
    'T02.3',
    'people_pkey',
    UNIQUE,
    `INSERT INTO people (id, project_id, github_id, login, first_starred_at, queue_at) OVERRIDING SYSTEM VALUE VALUES (1, 1, 901, 'x', '2026-01-01', '2026-01-01')`,
  ],
  [
    'T02.3',
    'people_project_github_id_key',
    UNIQUE,
    `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at) VALUES (1, 101, 'x', '2026-01-01', '2026-01-01')`,
  ],
  ['T02.3', 'people_email_lower', CHECK, insertPerson(', email', `, 'Jane@example.com'`)],
  ['T02.3', 'people_enrich_state_check', CHECK, insertPerson(', enrich_state', `, 'waiting'`)],
  ['T02.3', 'people_pending_reason_check', CHECK, insertPerson(', pending_reason', `, 'later'`)],
  ['T02.3', 'people_pending_reason_iff_pending', CHECK, insertPerson(', enrich_state', `, 'done'`)],
  [
    'T02.3',
    'people_skip_reason_check',
    CHECK,
    insertPerson(', enrich_state, pending_reason, skip_reason', `, 'skipped', NULL, 'bored'`),
  ],
  [
    'T02.3',
    'people_skip_reason_iff_skipped',
    CHECK,
    insertPerson(', enrich_state, pending_reason', `, 'skipped', NULL`),
  ],
  // #144: the repositories of a person are a JSON array.
  ['T02.3', 'people_repos_check', CHECK, insertPerson(', repos', `, '{"name": "mailer"}'`)],
  [
    'T02.3',
    'enrichments_pkey',
    UNIQUE,
    insertEnrichment({ id: '1', person_id: '1' }).replace(') VALUES', ') OVERRIDING SYSTEM VALUE VALUES'),
  ],
  ['T02.3', 'enrichments_lock_id_key', UNIQUE, insertEnrichment({ lock_id: `'${LOCK_A}'` })],
  ['T02.3', 'enrichments_review_state_check', CHECK, insertEnrichment({ review_state: `'maybe'` })],
  ['T02.12', 'enrichments_profile_versions_check', CHECK, insertEnrichment({ profile_versions: `'[1]'` })],
  ['T02.3', 'locks_pkey', UNIQUE, insertLock(1, LOCK_B)],
  ['T02.3', 'locks_lock_id_key', UNIQUE, insertLock(2, LOCK_A)],
  ['T02.3', 'locks_status_check', CHECK, insertLock(2, LOCK_B, { status: `'open'` })],
  ['T02.12', 'locks_refusals_range', CHECK, insertLock(2, LOCK_B, { refusals: '4' })],
  ['T02.12', 'locks_tools_seen_range', CHECK, insertLock(2, LOCK_B, { tools_seen: '8' })],
  ['T02.12', 'locks_profile_versions_check', CHECK, insertLock(2, LOCK_B, { profile_versions: `'"1"'` })],
  [
    'T02.12',
    'locks_crawl_capability_hash_length',
    CHECK,
    insertLock(2, LOCK_B, { crawl_capability_hash: `decode(repeat('ab', 31), 'hex')` }),
  ],
  [
    'T02.12',
    'locks_decide_capability_hash_length',
    CHECK,
    insertLock(2, LOCK_B, { decide_capability_hash: `decode(repeat('ab', 33), 'hex')` }),
  ],
  [
    'T02.3',
    'person_events_pkey',
    UNIQUE,
    `INSERT INTO person_events (id, person_id, at, kind) OVERRIDING SYSTEM VALUE VALUES (1, 1, '2026-11-03', 'enriched')`,
  ],
  [
    'T02.12',
    'person_events_kind_check',
    CHECK,
    `INSERT INTO person_events (person_id, at, kind) VALUES (1, '2026-11-03', 'created')`,
  ],
  [
    'T02.3',
    'person_facts_pkey',
    UNIQUE,
    `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state) VALUES (1, 1, true, false, false, '2026-01-01', 'pending')`,
  ],
  [
    'T02.3',
    'person_facts_enrich_state_check',
    CHECK,
    `INSERT INTO person_facts (person_id, project_id, in_audience, suspect_effective, gone, first_starred_at, enrich_state) VALUES (2, 1, true, false, false, '2026-01-01', 'waiting')`,
  ],
  ['T02.12', 'person_facts_facts_check', CHECK, insertFacts('facts', `'[]'`)],
];

/** Unique constraints implied by a primary key, created to support composite same-project / same-person FKs. */
const impliedByPrimaryKey = [
  'api_tokens_id_project_id_key',
  'enrichments_id_person_id_key',
  'locks_person_id_lock_id_key',
  'people_id_project_id_key',
];

describe('schema of the lifecycle tables (model §2, v17)', () => {
  it.each(forbidden)('%s %s refuses a forbidden value', async (_test, constraint, code, statement) => {
    expect(await sqlError(statement)).toEqual({ code, constraint });
  });

  it('T02.3 every unique constraint, unique index and CHECK of these tables has its forbidden value above', async () => {
    const { rows } = await pool.query<{ name: string }>(
      `SELECT conname AS name FROM pg_constraint
        WHERE conrelid::regclass::text = ANY($1) AND contype IN ('p', 'u', 'c')
       UNION
       SELECT i.indexrelid::regclass::text FROM pg_index i
        WHERE i.indrelid::regclass::text = ANY($1) AND i.indisunique
       ORDER BY 1`,
      [lifecycleTables],
    );
    expect(rows.map((row) => row.name)).toEqual(
      [...forbidden.map(([, constraint]) => constraint), ...impliedByPrimaryKey].sort(),
    );
  });

  it('T02.3 the same rows with allowed values are accepted', async () => {
    expect(
      await sqlError(
        insertPerson(
          ', email, enrich_state, pending_reason, skip_reason',
          `, 'jane@example.com', 'skipped', NULL, 'review_hidden'`,
        ),
      ),
    ).toBeUndefined();
    expect(await sqlError(insertFacts('facts', `'{"roles": ["backend"], "hosted": true}'`))).toBeUndefined();
    expect(
      await sqlError(insertLock(2, LOCK_B, { status: `'failed'`, refusals: '3', tools_seen: '7' })),
    ).toBeUndefined();
    expect(
      await sqlError(insertEnrichment({ lock_id: `'${LOCK_B}'`, profile_versions: `'{"1": 2}'` })),
    ).toBeUndefined();
  });

  it('T02.12 person_events.kind accepts email_removed (E21) and enrichment_trimmed (E22)', async () => {
    expect(
      await sqlError(`INSERT INTO person_events (person_id, at, kind) VALUES (1, '2026-11-03', 'email_removed')`),
    ).toBeUndefined();
    expect(
      await sqlError(`INSERT INTO person_events (person_id, at, kind) VALUES (1, '2026-11-03', 'enrichment_trimmed')`),
    ).toBeUndefined();
  });

  it('T02.12 enrichments.crawl_dossier and profile_versions are NOT NULL; the lock snapshot config_version is nullable', async () => {
    const NOT_NULL = '23502';
    for (const column of ['crawl_dossier', 'profile_versions']) {
      const error = await sqlError(
        insertEnrichment({ lock_id: `'00000000-0000-4000-8000-0000000000c1'`, [column]: 'NULL' }),
      );
      expect([column, error?.code]).toEqual([column, NOT_NULL]);
    }
    await pool.query('DELETE FROM locks WHERE person_id = 2');
    expect(await sqlError(insertLock(2, LOCK_B, { config_version: 'NULL' }))).toBeUndefined();
    const { rows } = await pool.query('SELECT tools_seen FROM locks WHERE person_id = 2');
    expect(rows).toEqual([{ tools_seen: 0 }]);
  });

  it('T02.12 the schema has no rest of v15 or v16 single-project tables/columns', async () => {
    const removedTables = ['repos', 'github_app'];
    const { rows: tables } = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`,
      [removedTables],
    );
    expect(tables).toEqual([]);

    const removedColumns = [
      ['people', 'email_secondary'],
      ...[
        'role',
        'tags',
        'seniority',
        'employment',
        'employer_size',
        'industry',
        'fit',
        'signals',
        'company_fields',
      ].map((column) => ['person_facts', column]),
      ...['employees_range', 'industry', 'company_fields'].map((column) => ['companies', column]),
      ...[
        'config_version',
        'config_draft',
        'config_draft_revision',
        'profiles_revision',
        'onboarding_step',
        'enrichment_phase',
        'calibration_seed',
        'enrichment_opened_at',
        'mcp_server_name',
        'mcp_server_name_changed_at',
        'mcp_server_name_revision',
        'subagent_tools_checked_at',
        'subagent_mode',
        'subagent_tools_missing_at',
        'highlighted_reports',
        // Removed by #131; absent from the start migration init.sql (#137).
        'source_url',
      ].map((column) => ['instance_settings', column]),
      ...['github_app_id', 'repo_github_id', 'fixture_sample'].map((column) => ['projects', column]),
      ['stars', 'repo_id'],
      ['sync_runs', 'repo_id'],
    ];
    const { rows: columns } = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND (table_name, column_name) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
      [removedColumns.map(([table]) => table), removedColumns.map(([, column]) => column)],
    );
    expect(columns).toEqual([]);

    const { rows: entitlementCols } = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'projects' AND column_name LIKE 'entitlement_%'`,
    );
    expect(entitlementCols).toEqual([]);

    const { rows: left } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'public'
          AND ((tablename = 'people' AND indexdef ~ '\\memail') OR (tablename = 'person_facts' AND indexdef ~ 'USING gin'))`,
    );
    expect(left).toEqual([]);
  });

  it('T02.4 all 54 foreign keys exist, each with its non-partial index (first column first, zero exceptions)', async () => {
    const { rows } = await pool.query<{ fk: string; indexed: boolean }>(
      `SELECT c.conrelid::regclass::text || '.' || string_agg(a.attname, ',' ORDER BY k.ord) AS fk,
              bool_or(EXISTS (SELECT 1 FROM pg_index i
                       WHERE i.indrelid = c.conrelid AND i.indpred IS NULL AND (i.indkey::int2[])[0] = c.conkey[1])) AS indexed
         FROM pg_constraint c
         CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
        GROUP BY c.oid, c.conrelid
        ORDER BY 1`,
    );
    expect(rows).toEqual(
      [
        'alerts.github_app_id',
        'alerts.project_id',
        'api_tokens.created_by',
        'api_tokens.project_id',
        'audience_stars.person_id,project_id',
        'audience_stars.repo_id',
        'companies.project_id',
        'compare_repos.github_repo_id',
        'compare_repos.project_id',
        'config_versions.project_id',
        'config_versions.published_by',
        'enrichments.person_id,project_id',
        'enrichments.project_id,config_version',
        'enrichments.reviewed_by',
        'enrichments.token_id,project_id',
        'excluded_people.excluded_by',
        'excluded_people.project_id',
        'github_installations.github_app_id',
        'invitations.invited_by',
        'labels.project_id',
        'lock_dossiers.person_id',
        'lock_dossiers.person_id,lock_id',
        'locks.person_id,project_id',
        'locks.project_id,config_version',
        'locks.token_id,project_id',
        'people.current_enrichment_id,id',
        'people.project_id',
        'person_emails.enrichment_id,person_id',
        'person_emails.person_id,project_id',
        'person_emails.removed_by',
        'person_events.actor',
        'person_events.person_id',
        'person_fact_values.person_id,project_id',
        'person_facts.person_id,project_id',
        'person_labels.person_id,project_id',
        'person_notes.person_id',
        'person_notes.updated_by',
        'person_profile_scores.enrichment_id,person_id',
        'person_profile_scores.person_id,project_id',
        'person_profile_scores.profile_id,profile_version',
        'person_profile_scores.profile_id,project_id',
        'projects.github_repo_id',
        'projects.id,config_version',
        'saved_filters.created_by',
        'saved_filters.project_id',
        'sessions.member_id',
        'starred_reads.person_id,project_id',
        'stars.person_id,project_id',
        'sync_run_lots.run_id',
        'sync_runs.project_id',
        'target_profile_versions.profile_id',
        'target_profile_versions.published_by',
        'target_profiles.id,current_version',
        'target_profiles.project_id',
      ].map((fk) => ({ fk, indexed: true })),
    );
  });

  it('T02.4 the unique indexes exist: tokens, sessions, invitations, projects, target_profiles and composite keys', async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1) ORDER BY indexname`,
      [
        [
          'api_tokens_hash_key',
          'api_tokens_id_project_id_key',
          'enrichments_id_person_id_key',
          'invitations_token_hash_key',
          'lock_dossiers_lock_id_key',
          'locks_person_id_lock_id_key',
          'people_id_project_id_key',
          'people_project_github_id_key',
          'projects_lower_mcp_server_name_key',
          'projects_lower_repo_full_name_key',
          'sessions_token_hash_key',
          'target_profiles_active_name_key',
        ],
      ],
    );
    expect(rows.map((row) => row.indexdef.replace(/ ON public\.(\w+) USING/, ' ON $1 USING'))).toEqual([
      'CREATE UNIQUE INDEX api_tokens_hash_key ON api_tokens USING btree (hash)',
      'CREATE UNIQUE INDEX api_tokens_id_project_id_key ON api_tokens USING btree (id, project_id)',
      'CREATE UNIQUE INDEX enrichments_id_person_id_key ON enrichments USING btree (id, person_id)',
      'CREATE UNIQUE INDEX invitations_token_hash_key ON invitations USING btree (token_hash)',
      'CREATE UNIQUE INDEX lock_dossiers_lock_id_key ON lock_dossiers USING btree (lock_id)',
      'CREATE UNIQUE INDEX locks_person_id_lock_id_key ON locks USING btree (person_id, lock_id)',
      'CREATE UNIQUE INDEX people_id_project_id_key ON people USING btree (id, project_id)',
      'CREATE UNIQUE INDEX people_project_github_id_key ON people USING btree (project_id, github_id)',
      'CREATE UNIQUE INDEX projects_lower_mcp_server_name_key ON projects USING btree (lower(mcp_server_name))',
      'CREATE UNIQUE INDEX projects_lower_repo_full_name_key ON projects USING btree (lower(repo_full_name))',
      'CREATE UNIQUE INDEX sessions_token_hash_key ON sessions USING btree (token_hash)',
      'CREATE UNIQUE INDEX target_profiles_active_name_key ON target_profiles USING btree (project_id, lower(current_name)) WHERE (archived_at IS NULL)',
    ]);
  });

  it('the indexes of the model §2.5 for these tables are prefixed by project_id', async () => {
    const { rows } = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY indexname`,
      [lifecycleTables],
    );
    const definitions = rows.map((row) => row.indexdef.replace(/ ON public\.(\w+) USING/, ' ON $1 USING'));
    expect(definitions).toEqual(
      expect.arrayContaining([
        "CREATE INDEX people_queue ON people USING btree (project_id, calibration DESC, queue_rank, queue_at DESC, id) WHERE ((enrich_state = 'pending'::text) AND in_audience AND (NOT suspect_effective) AND (gone_at IS NULL))",
        'CREATE INDEX people_free_window ON people USING btree (project_id, first_starred_at DESC, github_id DESC) INCLUDE (id) WHERE (in_audience AND (gone_at IS NULL) AND (NOT suspect_auto))',
        'CREATE INDEX people_counted ON people USING btree (project_id, first_starred_at DESC, github_id DESC) INCLUDE (id) WHERE processed',
        'CREATE INDEX people_calibration ON people USING btree (project_id, first_starred_at DESC, id DESC) WHERE calibration',
        'CREATE INDEX person_facts_list ON person_facts USING btree (project_id, first_starred_at DESC, person_id DESC) WHERE (in_audience AND (NOT suspect_effective) AND (NOT gone))',
        'CREATE INDEX person_facts_shown ON person_facts USING btree (project_id, person_id) WHERE shown',
        'CREATE INDEX enrichments_person_id_created_at ON enrichments USING btree (person_id, created_at DESC)',
        "CREATE INDEX enrichments_to_review ON enrichments USING btree (project_id, created_at DESC, id DESC) WHERE (review_state = 'to_review'::text)",
        "CREATE INDEX enrichments_recent ON enrichments USING btree (project_id, created_at DESC, id DESC) WHERE (review_state <> 'hidden'::text)",
        'CREATE INDEX enrichments_project_config_version ON enrichments USING btree (project_id, config_version)',
        'CREATE INDEX enrichments_token_id ON enrichments USING btree (token_id)',
        'CREATE INDEX locks_project_config_version ON locks USING btree (project_id, config_version)',
        'CREATE INDEX locks_project_status_expires_at ON locks USING btree (project_id, status, expires_at)',
        'CREATE INDEX person_events_person_id_at ON person_events USING btree (person_id, at DESC)',
        'CREATE INDEX person_facts_project_employer_key ON person_facts USING btree (project_id, employer_key)',
        'CREATE INDEX person_facts_project_country_code ON person_facts USING btree (project_id, country_code)',
        'CREATE INDEX person_facts_project_last_compare_starred_at ON person_facts USING btree (project_id, last_compare_starred_at) WHERE (last_compare_starred_at IS NOT NULL)',
        'CREATE INDEX people_search_tsv ON people USING gin (search_tsv)',
        "CREATE INDEX people_search_trgm ON people USING gin (lower(((login || ' '::text) || COALESCE(name, ''::text))) gin_trgm_ops)",
      ]),
    );
  });

  it('people: state columns start from their defaults; queue_rank, suspect_effective and processed are generated', async () => {
    const { rows } = await pool.query(
      `SELECT enrich_state, pending_reason, queue_rank, skip_reason, suspect_effective, enrichment_counted, processed, orgs
         FROM people WHERE project_id = 1 AND github_id = 101`,
    );
    expect(rows).toEqual([
      {
        enrich_state: 'pending',
        pending_reason: 'new',
        queue_rank: 0,
        skip_reason: null,
        suspect_effective: false,
        enrichment_counted: false,
        processed: false,
        orgs: [],
      },
    ]);
  });

  it('person_facts: facts {}, company_facts_pending false, last_compare_starred_at null, shown generated false by default', async () => {
    const { rows } = await pool.query(
      'SELECT facts, company_facts_pending, last_compare_starred_at, shown FROM person_facts WHERE person_id = 1',
    );
    expect(rows).toEqual([{ facts: {}, company_facts_pending: false, last_compare_starred_at: null, shown: false }]);
  });

  it('T02.1 (#129) btree_gin is installed and person_fact_values_text_trgm is a valid partial GIN index prefixed by project_id', async () => {
    const { rows: ext } = await pool.query<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'btree_gin') ORDER BY extname`,
    );
    expect(ext.map((row) => row.extname)).toEqual(['btree_gin', 'pg_trgm']);

    const { rows: idx } = await pool.query<{ indisvalid: boolean; indexdef: string }>(
      `SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS indexdef
         FROM pg_index i
        WHERE i.indexrelid = 'person_fact_values_text_trgm'::regclass`,
    );
    expect(idx).toEqual([
      {
        indisvalid: true,
        indexdef:
          "CREATE INDEX person_fact_values_text_trgm ON public.person_fact_values USING gin (project_id, fact_key, value_norm gin_trgm_ops) WHERE ((fact_type = 'text'::text) AND (value_norm <> 'unknown'::text))",
      },
    ]);
  });
});

function insertCompany(replaced: Record<string, string> = {}): string {
  const values: Record<string, string> = {
    project_id: '1',
    domain: `'acme.example'`,
    name_key: 'NULL',
    name: `'Acme'`,
    facts: `'{}'`,
    profile_scores: `'{}'`,
    person_count: '2',
    enriched_count: '1',
    computed_at: `'2026-11-18'`,
    ...replaced,
  };
  return `INSERT INTO companies (${Object.keys(values).join(', ')}) VALUES (${Object.values(values).join(', ')})`;
}

describe('schema of companies (fiche 17, model §2.3, v17)', () => {
  it('id is a bigint and key is generated from domain or name_key', async () => {
    const { rows } = await pool.query(
      `SELECT column_name, data_type, is_generated FROM information_schema.columns
        WHERE table_name = 'companies' AND column_name IN ('id', 'key') ORDER BY column_name`,
    );
    expect(rows).toEqual([
      { column_name: 'id', data_type: 'bigint', is_generated: 'NEVER' },
      { column_name: 'key', data_type: 'text', is_generated: 'ALWAYS' },
    ]);
  });

  it('T02.3 each constraint of companies refuses its forbidden value; the allowed rows are accepted', async () => {
    const byName = { domain: 'NULL', name_key: `'acme'` };
    expect(await sqlError(insertCompany())).toBeUndefined();
    expect(await sqlError(insertCompany(byName))).toBeUndefined();
    const refused: Array<[string, string, string]> = [
      ['companies_project_domain_key', UNIQUE, insertCompany()],
      ['companies_project_key_key', UNIQUE, insertCompany(byName)],
      ['companies_domain_or_name_key', CHECK, insertCompany({ domain: `'b.example'`, name_key: `'b'` })],
      ['companies_counts_check', CHECK, insertCompany({ domain: `'c.example'`, enriched_count: '3' })],
      [
        'companies_counts_check',
        CHECK,
        insertCompany({ domain: `'c.example'`, person_count: '0', enriched_count: '0' }),
      ],
    ];
    for (const [constraint, code, statement] of refused) {
      expect([constraint, await sqlError(statement)]).toEqual([constraint, { code, constraint }]);
    }
    const { rows } = await pool.query('SELECT facts, profile_scores FROM companies WHERE domain IS NULL');
    expect(rows).toEqual([{ facts: {}, profile_scores: {} }]);
    await pool.query('DELETE FROM companies');
  });
});

describe('schema of person_labels and saved_filters (fiche 19, model §2.3, v17)', () => {
  it('T02.3 each constraint of person_labels and saved_filters refuses its forbidden value; the allowed rows are accepted', async () => {
    const {
      rows: [person],
    } = await pool.query<{ id: number }>(
      `INSERT INTO people (project_id, github_id, login, first_starred_at, queue_at)
       VALUES (1, 990001, 'label-target', '2026-11-18T00:00:00Z', '2026-11-18T00:00:00Z') RETURNING id`,
    );
    const {
      rows: [member],
    } = await pool.query<{ id: number }>(
      `INSERT INTO members (email, role) VALUES ('sf-owner@acme.example', 'owner') RETURNING id`,
    );
    const personId = person?.id ?? 0;
    const memberId = member?.id ?? 0;

    expect(
      await sqlError(`INSERT INTO person_labels (person_id, project_id, label) VALUES (${personId}, 1, 'vip')`),
    ).toBeUndefined();
    const {
      rows: [saved],
    } = await pool.query<{ id: number }>(
      `INSERT INTO saved_filters (project_id, name, filter, created_by) VALUES (1, 'High fit', '{}', ${memberId}) RETURNING id`,
    );
    const savedId = saved?.id ?? 0;

    const refused: Array<[string, string, string]> = [
      [
        'person_labels_pkey',
        UNIQUE,
        `INSERT INTO person_labels (person_id, project_id, label) VALUES (${personId}, 1, 'vip')`,
      ],
      [
        'person_labels_label_length',
        CHECK,
        `INSERT INTO person_labels (person_id, project_id, label) VALUES (${personId}, 1, '')`,
      ],
      [
        'person_labels_label_length',
        CHECK,
        `INSERT INTO person_labels (person_id, project_id, label) VALUES (${personId}, 1, '${'a'.repeat(41)}')`,
      ],
      [
        'saved_filters_pkey',
        UNIQUE,
        `INSERT INTO saved_filters (id, project_id, name, filter, created_by) OVERRIDING SYSTEM VALUE VALUES (${savedId}, 1, 'Dup', '{}', ${memberId})`,
      ],
      [
        'saved_filters_filter_object',
        CHECK,
        `INSERT INTO saved_filters (project_id, name, filter, created_by) VALUES (1, 'Bad', '[]', ${memberId})`,
      ],
    ];
    for (const [constraint, code, statement] of refused) {
      expect([constraint, await sqlError(statement)]).toEqual([constraint, { code, constraint }]);
    }
    await pool.query('DELETE FROM saved_filters');
    await pool.query('DELETE FROM person_labels');
    await pool.query('DELETE FROM people WHERE id = $1', [personId]);
    await pool.query('DELETE FROM members WHERE id = $1', [memberId]);
  });
});
