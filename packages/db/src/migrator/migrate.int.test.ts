import { migrationsWith } from '@test/support/migrations-fixture.js';
import { createEmptyDatabase, createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { fixedNow, realSleep, silentLog } from '@test/support/runtime.js';
import { foreignKeysWithoutIndex, tableNames } from '@test/support/schema-checks.js';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { migrationsDir } from '../migrations-dir.js';
import { applyMigrations, ensureMigrationsTable, InvalidIndexMigrationError, ModifiedMigrationError } from './apply.js';
import { parseMigrationFile, readMigrations } from './files.js';
import { QueuePolicyMismatchError } from './jobs-schema.js';
import { DatabaseOwnerError } from './roles.js';
import { runMigrate } from './run.js';
import { isMigrationApplied } from './wait.js';

/** The tag of the single start migration (model §8, #137). */
const INIT = 'init';
/** The former migrations it replaces: those of v16, then the v17 ones before #137. */
const FORMER_SUITES = {
  v16: ['0000_v16_start', '0001_onboarding_7_steps'],
  'v17 before #137': [
    '0000_v17_start',
    '0001_project_agent_client',
    '0002_btree_gin',
    '0003_person_fact_values_text_trgm',
    '0004_drop_instance_source_url',
  ],
} as const;

const databases: TestDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

async function empty(): Promise<TestDatabase> {
  const db = await createEmptyDatabase();
  databases.push(db);
  return db;
}

async function migrated(): Promise<TestDatabase> {
  const db = await createTestDatabase();
  databases.push(db);
  return db;
}

function migrate(db: TestDatabase, dir = migrationsDir) {
  return runMigrate({
    connectionString: db.url('migrate'),
    migrationsDir: dir,
    now: fixedNow(),
    sleep: realSleep,
    log: silentLog,
  });
}

async function sqlState(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error !== null && typeof error === 'object' && 'code' in error ? String(error.code) : 'no-code';
  }
}

describe('gitaudience migrate', () => {
  it('T02.1 applies every migration on an empty database, then a second run changes nothing', async () => {
    const db = await empty();
    const tags = (await readMigrations(migrationsDir)).map((m) => m.tag);

    const first = await migrate(db);
    expect(first.applied).toEqual(tags);
    const pool = db.pool('superuser');
    const tablesAfterFirst = await tableNames(pool);
    const jobsAfterFirst = await tableNames(pool, 'pgboss');

    const second = await migrate(db);
    expect(second.applied).toEqual([]);
    expect(await tableNames(pool)).toEqual(tablesAfterFirst);
    expect(await tableNames(pool, 'pgboss')).toEqual(jobsAfterFirst);
    const { rows } = await pool.query('SELECT tag FROM schema_migrations ORDER BY tag');
    expect(rows.map((row) => row.tag)).toEqual(tags);
  });

  it('T00.3 two simultaneous runs apply the migrations only once; a later run does nothing', async () => {
    const db = await empty();
    const tags = (await readMigrations(migrationsDir)).map((m) => m.tag);

    const [a, b] = await Promise.all([migrate(db), migrate(db)]);
    expect([...a.applied, ...b.applied].sort()).toEqual([...tags].sort());
    expect(a.applied.length === 0 || b.applied.length === 0).toBe(true);

    const third = await migrate(db);
    expect(third.applied).toEqual([]);
    const { rows } = await db.pool('superuser').query('SELECT count(*)::int AS n FROM schema_migrations');
    expect(rows[0].n).toBe(tags.length);
  });

  it('T00.5 applies API connection timeouts: a query longer than 5 s is cancelled', async () => {
    const db = await migrated();
    const api = new pg.Client({ connectionString: db.url('api') });
    await api.connect();
    try {
      const started = performance.now();
      expect(await sqlState(api.query('SELECT pg_sleep(6)'))).toBe('57014');
      expect(performance.now() - started).toBeLessThan(5900);
      expect((await api.query('SHOW idle_in_transaction_session_timeout')).rows[0]).toEqual({
        idle_in_transaction_session_timeout: '30s',
      });
    } finally {
      await api.end();
    }
    const worker = new pg.Client({ connectionString: db.url('worker') });
    await worker.connect();
    try {
      expect((await worker.query('SHOW statement_timeout')).rows[0]).toEqual({ statement_timeout: '2min' });
      expect((await worker.query('SHOW idle_in_transaction_session_timeout')).rows[0]).toEqual({
        idle_in_transaction_session_timeout: '5min',
      });
    } finally {
      await worker.end();
    }
  });

  it('T00.5 role timeouts are cluster-wide: migrate runs at the same time on several databases of one server without "tuple concurrently updated"', async () => {
    const dbs = await Promise.all([migrated(), migrated(), migrated(), migrated()]);
    for (let round = 0; round < 5; round += 1) {
      await Promise.all(dbs.map((db) => migrate(db)));
    }
  });

  it('T00.8 API and worker share ownership of later migration tables and can refresh audience_repo_counts', async () => {
    const db = await migrated();
    // A later version: a new table.
    const dir = await migrationsWith([
      {
        tag: '9000_later_table',
        sql: 'CREATE TABLE later_things (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text NOT NULL);',
      },
    ]);
    expect((await migrate(db, dir)).applied).toEqual(['9000_later_table']);

    for (const role of ['api', 'worker'] as const) {
      const pool = db.pool(role);
      const inserted = await pool.query('INSERT INTO later_things (label) VALUES ($1) RETURNING id', [role]);
      await pool.query("UPDATE later_things SET label = label || '!' WHERE id = $1", [inserted.rows[0].id]);
      expect((await pool.query('SELECT count(*)::int AS n FROM later_things')).rows[0].n).toBeGreaterThan(0);
      await pool.query('DELETE FROM later_things WHERE id = $1', [inserted.rows[0].id]);
    }

    // Default privileges: a table created by gitaudience outside migrate.
    await db.pool('migrate').query('CREATE TABLE default_privileges_probe (id int PRIMARY KEY)');
    await db.pool('api').query('INSERT INTO default_privileges_probe VALUES (1)');
    await db.pool('worker').query('DELETE FROM default_privileges_probe WHERE id = 1');

    // The view of fiche 13: refreshed by the worker (MAINTAIN), read by both, refreshed by the api never.
    const owner = db.pool('migrate');
    await owner.query(
      `INSERT INTO github_repos (github_id, full_name, meta_updated_at) VALUES (1, 'a/b', now()), (2, 'c/d', now()), (3, 'own/repo', now())`,
    );
    await owner.query(
      `INSERT INTO projects (slug, github_repo_id, repo_owner_github_id, repo_owner_login, repo_full_name, mcp_server_name)
       VALUES ('own', 3, 10, 'own', 'own/repo', 'gitaudience-own')`,
    );
    await owner.query(`INSERT INTO people (project_id, github_id, login, in_audience, first_starred_at, queue_at)
      SELECT 1, n, 'p' || n, true, now(), now() FROM generate_series(1, 3) AS n`);
    await owner.query(`INSERT INTO audience_stars (project_id, person_id, repo_id, starred_at)
      SELECT 1, p.id, g.id, now() FROM people p CROSS JOIN github_repos g WHERE g.github_id = 1 OR (g.github_id = 2 AND p.github_id = 1)`);
    await db.pool('worker').query('REFRESH MATERIALIZED VIEW CONCURRENTLY audience_repo_counts');
    const counts = 'SELECT project_id, repo_id, n FROM audience_repo_counts';
    expect((await db.pool('worker').query(counts)).rows).toHaveLength(1);
    expect((await db.pool('api').query(counts)).rows.map((row) => row.n)).toEqual([3]);
    expect(await sqlState(db.pool('api').query('REFRESH MATERIALIZED VIEW audience_repo_counts'))).toBeUndefined();
  });

  it('T00.9 refuses a connection that does not own the database before applying anything', async () => {
    const db = await empty();
    await db.pool('superuser').query(`ALTER DATABASE "${db.name}" OWNER TO postgres`);
    await expect(migrate(db)).rejects.toBeInstanceOf(DatabaseOwnerError);
    expect(await tableNames(db.pool('superuser'))).toEqual([]);
    expect((await db.pool('superuser').query("SELECT 1 FROM pg_namespace WHERE nspname = 'pgboss'")).rowCount).toBe(0);
  });

  it('applies a file marked -- no-transaction outside a transaction (CREATE INDEX CONCURRENTLY)', async () => {
    const db = await migrated();
    const dir = await migrationsWith([
      { tag: '9001_table', sql: 'CREATE TABLE concurrent_probe (id int PRIMARY KEY, v int NOT NULL);' },
      {
        tag: '9002_index',
        sql: '-- no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS concurrent_probe_v ON concurrent_probe (v);',
      },
    ]);
    expect((await migrate(db, dir)).applied).toEqual(['9001_table', '9002_index']);
    const { rows } = await db
      .pool('superuser')
      .query("SELECT indisvalid FROM pg_index WHERE indexrelid = 'concurrent_probe_v'::regclass");
    expect(rows[0].indisvalid).toBe(true);
  });

  it('starts each migration with lock_timeout = 3s and retries it when the lock is taken', async () => {
    const db = await migrated();
    const holder = new pg.Client({ connectionString: db.url('superuser') });
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE instance_settings IN ACCESS EXCLUSIVE MODE');
    const dir = await migrationsWith([
      { tag: '9003_alter', sql: "COMMENT ON TABLE instance_settings IS 'single row';" },
      {
        tag: '9004_probe',
        sql: "CREATE TABLE lock_timeout_probe AS SELECT current_setting('lock_timeout') AS value;",
      },
    ]);
    const sleeps: number[] = [];
    const result = await runMigrate({
      connectionString: db.url('migrate'),
      migrationsDir: dir,
      now: fixedNow(),
      sleep: async (ms) => {
        sleeps.push(ms);
        await holder.query('COMMIT');
      },
      log: silentLog,
    });
    await holder.end();
    expect(result.applied).toEqual(['9003_alter', '9004_probe']);
    expect(sleeps).toEqual([1000]);
    const probes = await db.pool('superuser').query('SELECT value FROM lock_timeout_probe');
    expect(probes.rows).toEqual([{ value: '3s' }]);
  });

  describe('files marked -- no-transaction (one CREATE or DROP INDEX CONCURRENTLY)', () => {
    const INDEX = 'nt_probe_v';
    const indexFile = parseMigrationFile(
      '9101_index',
      `-- no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS ${INDEX} ON nt_probe (v);`,
    );

    /** A migrated database with a table, a migrate session and a transaction that holds a write on the table. */
    async function setup() {
      const db = await migrated();
      await db.pool('migrate').query('CREATE TABLE nt_probe (id int PRIMARY KEY, v int NOT NULL)');
      const holder = new pg.Client({ connectionString: db.url('superuser') });
      await holder.connect();
      await holder.query('BEGIN');
      await holder.query('INSERT INTO nt_probe VALUES (1, 1)');
      const client = new pg.Client({ connectionString: db.url('migrate') });
      await client.connect();
      await ensureMigrationsTable(client);
      const index = async () => {
        const { rows } = await db
          .pool('superuser')
          .query<{ valid: boolean | null }>(
            'SELECT (SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)) AS valid',
            [INDEX],
          );
        return rows[0]?.valid ?? null;
      };
      const recorded = async () => {
        const { rows } = await db
          .pool('superuser')
          .query('SELECT tag FROM schema_migrations WHERE tag = $1', ['9101_index']);
        return rows.length === 1;
      };
      return { db, holder, client, index, recorded };
    }

    it('T02.9 a failed index is left invalid; once the transaction is released, the next try drops it and creates it valid, and only then records the migration', async () => {
      const { holder, client, index, recorded } = await setup();
      const seen: Array<{ index: boolean | null; recorded: boolean }> = [];
      try {
        await client.query("SET lock_timeout = '4s'");
        await client.query("SET statement_timeout = '7s'");
        const applied = await applyMigrations(client, [indexFile], {
          now: fixedNow(),
          log: silentLog,
          indexLockTimeout: '300ms',
          sleep: async () => {
            seen.push({ index: await index(), recorded: await recorded() });
            await holder.query('COMMIT');
          },
        });
        expect(applied).toEqual(['9101_index']);
        expect(seen).toEqual([{ index: false, recorded: false }]);
        expect(await index()).toBe(true);
        expect(await recorded()).toBe(true);
        // migrate sets the session settings back after the file.
        const { rows } = await client.query(
          "SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement",
        );
        expect(rows).toEqual([{ lock: '4s', statement: '7s' }]);
      } finally {
        await client.end();
        await holder.end();
      }
    });

    it('T02.10 when the transaction stays open for the 3 tries and for the cleanup, migrate stops with the error that names the index and records nothing; the invalid index it could not drop is dropped by the next run', async () => {
      const { holder, client, index, recorded } = await setup();
      const sleeps: number[] = [];
      const warnings: string[] = [];
      try {
        const run = applyMigrations(client, [indexFile], {
          now: fixedNow(),
          indexLockTimeout: '300ms',
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          log: { info: () => undefined, warn: (message) => warnings.push(message) },
        });
        // The holder stays open until migrate has answered: the final DROP INDEX CONCURRENTLY waits for it too.
        await expect(run).rejects.toBeInstanceOf(InvalidIndexMigrationError);
        await expect(run).rejects.toThrow(INDEX);
        await expect(run).rejects.toThrow(/could not be dropped/);
        expect(sleeps).toHaveLength(2);
        expect(warnings).toContain('invalid index left after the last try, dropped by the next run');
        expect(await recorded()).toBe(false);
        expect(await index()).toBe(false);
        // Once the transaction is over, the next run drops the invalid index, creates it valid and records it.
        await holder.query('COMMIT');
        const again = await applyMigrations(client, [indexFile], {
          now: fixedNow(),
          log: silentLog,
          sleep: async () => undefined,
        });
        expect(again).toEqual(['9101_index']);
        expect(await index()).toBe(true);
        expect(await recorded()).toBe(true);
      } finally {
        await client.end();
        await holder.end();
      }
    });

    it('T02.10 when the transaction is released only after the 3rd try (in the warning of that try), migrate drops the invalid index, records nothing and names the index', async () => {
      const { holder, client, index, recorded } = await setup();
      const sleeps: number[] = [];
      let released = false;
      try {
        const run = applyMigrations(client, [indexFile], {
          now: fixedNow(),
          indexLockTimeout: '300ms',
          sleep: async (ms) => {
            sleeps.push(ms);
          },
          log: {
            info: () => undefined,
            warn: (_message, fields) => {
              // The transaction is released only after the third failed try, before the cleanup.
              if (fields?.attempt === 3 && !released) {
                released = true;
                void holder.query('COMMIT');
              }
            },
          },
        });
        await expect(run).rejects.toBeInstanceOf(InvalidIndexMigrationError);
        await expect(run).rejects.toThrow(INDEX);
        expect(sleeps).toHaveLength(2);
        expect(await recorded()).toBe(false);
        expect(await index()).toBeNull();
      } finally {
        await client.end();
        await holder.end();
      }
    });

    it('T02.11 migrate refuses a -- no-transaction file that is not a single index statement before applying any migration', async () => {
      const db = await migrated();
      const dir = await migrationsWith([
        { tag: '9102_table', sql: 'CREATE TABLE nt_refused (id int PRIMARY KEY);' },
        { tag: '9103_bad', sql: '-- no-transaction\nCREATE TABLE nt_refused_too (id int PRIMARY KEY);' },
      ]);
      await expect(migrate(db, dir)).rejects.toThrow(/9103_bad/);
      const { rows } = await db.pool('superuser').query("SELECT to_regclass('nt_refused') AS t");
      expect(rows).toEqual([{ t: null }]);
    });
  });

  it('T00.11 refuses to run when an applied migration was modified', async () => {
    const db = await migrated();
    const [first] = await readMigrations(migrationsDir);
    if (first === undefined) throw new Error('no migration');
    await db.pool('superuser').query("UPDATE schema_migrations SET hash = 'changed' WHERE tag = $1", [first.tag]);
    await expect(migrate(db)).rejects.toBeInstanceOf(ModifiedMigrationError);
  });

  it('an api started during the very first migrate waits: schema_migrations not yet readable counts as not applied', async () => {
    const db = await empty();
    const owner = new pg.Client({ connectionString: db.url('migrate') });
    await owner.connect();
    try {
      await ensureMigrationsTable(owner);
    } finally {
      await owner.end();
    }
    await expect(isMigrationApplied(db.pool('api'), 'any')).resolves.toBe(false);
  });

  it('T00.10 the shared application owner can maintain the migration registry; PUBLIC has no rights', async () => {
    const db = await migrated();
    await migrate(db);
    for (const role of ['api', 'worker'] as const) {
      const client = await db.pool(role).connect();
      try {
        await client.query('BEGIN');
        await client.query("INSERT INTO schema_migrations VALUES ('ownership_probe', 'x', now())");
        await client.query("UPDATE schema_migrations SET hash = 'y' WHERE tag = 'ownership_probe'");
        expect((await client.query("DELETE FROM schema_migrations WHERE tag = 'ownership_probe'")).rowCount).toBe(1);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
    const { rows } = await db
      .pool('superuser')
      .query(
        "SELECT has_database_privilege('public', current_database(), 'CONNECT') AS connect, has_database_privilege('public', current_database(), 'TEMP') AS temp",
      );
    expect(rows).toEqual([{ connect: false, temp: false }]);
  });

  it('stops with a clear message when an existing queue has another policy than the registry (pg-boss cannot change it)', async () => {
    const db = await migrated();
    const pool = db.pool('superuser');
    await pool.query(
      "UPDATE pgboss.queue SET policy = 'exclusive', deletion_seconds = 1 WHERE name = 'github.manifest_exchange'",
    );
    const error = await migrate(db).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(QueuePolicyMismatchError);
    expect(String(error)).toMatch(/github\.manifest_exchange.*"exclusive".*"standard"/);
    // Nothing realigned: migrate stopped before touching the queues.
    const { rows } = await pool.query(
      "SELECT deletion_seconds FROM pgboss.queue WHERE name = 'github.manifest_exchange'",
    );
    expect(rows).toEqual([{ deletion_seconds: 1 }]);
  });
});

describe('schema rules', () => {
  it('T02.1 the start migration init comes first, runs in one transaction on an empty base, creates the whole current schema and replaces the former suites (#137)', async () => {
    const migrations = await readMigrations(migrationsDir);
    const [init] = migrations;
    if (init === undefined) throw new Error('missing init');
    expect({ tag: init.tag, noTransaction: init.noTransaction }).toEqual({ tag: INIT, noTransaction: false });
    // init is the only start migration: no tag of a former suite remains, and the later
    // migrations (if any) are incremental ones numbered after it.
    const formerTags: readonly string[] = Object.values(FORMER_SUITES).flat();
    expect(migrations.filter((m) => formerTags.includes(m.tag)).map((m) => m.tag)).toEqual([]);
    expect(
      migrations
        .slice(1)
        .filter((m) => !/^(?!0000_)\d{4}_/.test(m.tag))
        .map((m) => m.tag),
    ).toEqual([]);
    // It runs on an empty base: no CONCURRENTLY, no NOT VALID then VALIDATE, no DROP.
    const statements = init.statements.join('\n').replace(/^\s*--.*$/gm, '');
    expect(statements).not.toMatch(
      /CONCURRENTLY|NOT VALID|VALIDATE CONSTRAINT|\bDROP\b|ALTER TABLE "projects" ADD COLUMN/,
    );
    // What the former migrations 0001 to 0004 added is in the CREATE statements.
    expect(statements).toMatch(/"agent_client" text DEFAULT 'claude' NOT NULL/);
    expect(statements).toMatch(
      /CONSTRAINT "projects_agent_client_check" CHECK \("projects"\."agent_client" IN \('claude', 'codex', 'agy'\)\)/,
    );
    expect(statements).not.toMatch(/"source_url"/);
    expect(statements).toMatch(/CREATE EXTENSION IF NOT EXISTS btree_gin/);
    expect(statements).toMatch(
      /CREATE INDEX "person_fact_values_text_trgm" ON "person_fact_values" USING gin \("project_id","fact_key","value_norm" gin_trgm_ops\) WHERE fact_type = 'text' AND value_norm <> 'unknown'/,
    );
  });

  it('the start migration holds what drizzle-kit does not write (model §8): pg_trgm and btree_gin before their indexes, UNLOGGED, autovacuum, lz4, view and indexes, INCLUDE, deferred keys, SET NULL (<col>)', async () => {
    const [start] = await readMigrations(migrationsDir);
    const statements = start?.statements ?? [];
    const rank = (pattern: RegExp) => statements.findIndex((statement) => pattern.test(statement));
    expect(rank(/CREATE EXTENSION IF NOT EXISTS pg_trgm/)).toBeGreaterThan(-1);
    expect(rank(/CREATE EXTENSION IF NOT EXISTS pg_trgm/)).toBeLessThan(rank(/"people_search_trgm"/));
    expect(rank(/CREATE EXTENSION IF NOT EXISTS btree_gin/)).toBeGreaterThan(-1);
    expect(rank(/CREATE EXTENSION IF NOT EXISTS btree_gin/)).toBeLessThan(rank(/"person_fact_values_text_trgm"/));

    const db = await migrated();
    const pool = db.pool('superuser');
    const { rows: trgm } = await pool.query(
      `SELECT indexrelid::regclass::text AS index, indisvalid FROM pg_index
        WHERE indexrelid IN ('people_search_trgm'::regclass, 'person_fact_values_text_trgm'::regclass) ORDER BY 1`,
    );
    expect(trgm).toEqual([
      { index: 'people_search_trgm', indisvalid: true },
      { index: 'person_fact_values_text_trgm', indisvalid: true },
    ]);
    const { rows: extensions } = await pool.query(
      "SELECT extname FROM pg_extension WHERE extname IN ('btree_gin', 'pg_trgm') ORDER BY 1",
    );
    expect(extensions).toEqual([{ extname: 'btree_gin' }, { extname: 'pg_trgm' }]);
    // Every index is valid and every constraint validated (no CONCURRENTLY or NOT VALID left half-done).
    const { rows: invalidIndexes } = await pool.query(
      `SELECT indexrelid::regclass::text AS index FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relnamespace IN ('public'::regnamespace, 'pgboss'::regnamespace) AND NOT (i.indisvalid AND i.indisready)`,
    );
    expect(invalidIndexes).toEqual([]);
    const { rows: notValidated } = await pool.query(
      `SELECT conname FROM pg_constraint
        WHERE connamespace IN ('public'::regnamespace, 'pgboss'::regnamespace) AND NOT convalidated`,
    );
    expect(notValidated).toEqual([]);
    const { rows: persistence } = await pool.query(
      `SELECT relname, relpersistence FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relpersistence <> 'p'`,
    );
    expect(persistence).toEqual([{ relname: 'sync_seen', relpersistence: 'u' }]);
    const { rows: options } = await pool.query(
      `SELECT relname, reloptions FROM pg_class WHERE relnamespace = 'public'::regnamespace AND reloptions IS NOT NULL`,
    );
    expect(options).toEqual([
      {
        relname: 'audience_stars',
        reloptions: [
          'autovacuum_vacuum_scale_factor=0.02',
          'autovacuum_vacuum_insert_scale_factor=0.02',
          'autovacuum_analyze_scale_factor=0.01',
        ],
      },
    ]);
    const { rows: lz4 } = await pool.query(
      `SELECT attrelid::regclass::text AS table, attname AS column FROM pg_attribute
        WHERE attcompression = 'l' AND attrelid::regclass::text NOT LIKE 'pg_%' ORDER BY 1, 2`,
    );
    expect(lz4).toEqual([
      { table: 'enrichments', column: 'crawl_dossier' },
      { table: 'enrichments', column: 'payload' },
      { table: 'lock_dossiers', column: 'crawl_dossier' },
    ]);
    const { rows: view } = await pool.query(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'audience_repo_counts' ORDER BY indexname`,
    );
    expect(view.map((row) => row.indexdef)).toEqual([
      'CREATE INDEX audience_repo_counts_project_n ON public.audience_repo_counts USING btree (project_id, n DESC)',
      'CREATE UNIQUE INDEX audience_repo_counts_project_repo_id ON public.audience_repo_counts USING btree (project_id, repo_id)',
    ]);
    const { rows: includeIndexes } = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE indexname IN ('person_fact_values_company', 'people_free_window', 'people_counted')
        ORDER BY indexname`,
    );
    expect(includeIndexes).toEqual([
      {
        indexname: 'people_counted',
        indexdef:
          'CREATE INDEX people_counted ON public.people USING btree (project_id, first_starred_at DESC, github_id DESC) INCLUDE (id) WHERE processed',
      },
      {
        indexname: 'people_free_window',
        indexdef:
          'CREATE INDEX people_free_window ON public.people USING btree (project_id, first_starred_at DESC, github_id DESC) INCLUDE (id) WHERE (in_audience AND (gone_at IS NULL) AND (NOT suspect_auto))',
      },
      {
        indexname: 'person_fact_values_company',
        indexdef:
          "CREATE INDEX person_fact_values_company ON public.person_fact_values USING btree (project_id, fact_key, person_id) INCLUDE (employer_key, value_norm, value_display) WHERE (scope = 'company'::text)",
      },
    ]);
    const { rows: keys } = await pool.query(
      `SELECT conname, condeferrable, condeferred, confdeltype,
              (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
                WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.confdelsetcols)) AS set_null_columns
         FROM pg_constraint c
        WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND (condeferrable OR confdelsetcols IS NOT NULL)
        ORDER BY conname`,
    );
    expect(keys).toEqual([
      {
        conname: 'enrichments_token_project_fk',
        condeferrable: false,
        condeferred: false,
        confdeltype: 'n',
        set_null_columns: ['token_id'],
      },
      {
        conname: 'people_current_enrichment_fk',
        condeferrable: false,
        condeferred: false,
        confdeltype: 'n',
        set_null_columns: ['current_enrichment_id'],
      },
      {
        conname: 'person_emails_enrichment_fk',
        condeferrable: false,
        condeferred: false,
        confdeltype: 'n',
        set_null_columns: ['enrichment_id'],
      },
      {
        conname: 'person_profile_scores_enrichment_fk',
        condeferrable: false,
        condeferred: false,
        confdeltype: 'n',
        set_null_columns: ['enrichment_id'],
      },
      {
        conname: 'projects_config_version_fk',
        condeferrable: true,
        condeferred: true,
        confdeltype: 'a',
        set_null_columns: null,
      },
      {
        conname: 'target_profiles_current_version_fk',
        condeferrable: true,
        condeferred: true,
        confdeltype: 'a',
        set_null_columns: null,
      },
    ]);
  });

  it.each(Object.entries(FORMER_SUITES))(
    'T00.4 the start migration init replaces the former migrations (%s): an image of that suite does not work on a current database, nor the reverse (model §8, #137)',
    async (_suite, formerTags) => {
      const formerLast = formerTags.at(-1);
      if (formerLast === undefined) throw new Error('empty suite');
      const current = await migrated();
      await expect(isMigrationApplied(current.pool('api'), formerLast)).resolves.toBe(false);
      await expect(isMigrationApplied(current.pool('api'), INIT)).resolves.toBe(true);

      const former = await empty();
      const owner = new pg.Client({ connectionString: former.url('migrate') });
      await owner.connect();
      try {
        await ensureMigrationsTable(owner);
        for (const tag of formerTags) {
          await owner.query(`INSERT INTO schema_migrations (tag, hash, applied_at) VALUES ($1, 'former', now())`, [
            tag,
          ]);
        }
        await owner.query(
          'CREATE TABLE instance_settings (id boolean PRIMARY KEY DEFAULT true CHECK (id), created_at timestamptz NOT NULL DEFAULT now())',
        );
      } finally {
        await owner.end();
      }
      await expect(isMigrationApplied(former.pool('superuser'), INIT)).resolves.toBe(false);
      expect(await sqlState(migrate(former))).toBe('42P07');
      await expect(isMigrationApplied(former.pool('superuser'), INIT)).resolves.toBe(false);
    },
  );

  it('T02.4 every foreign key has an index whose first column is the first column of the key', async () => {
    const db = await migrated();
    expect(await foreignKeysWithoutIndex(db.pool('superuser'))).toEqual([]);
  });

  it('T02.4 the schema check finds a foreign key without its index, and accepts it once indexed', async () => {
    const db = await migrated();
    const pool = db.pool('superuser');
    await pool.query('CREATE TABLE fk_parent (id int PRIMARY KEY)');
    await pool.query('CREATE TABLE fk_child (id int PRIMARY KEY, parent_id int NOT NULL REFERENCES fk_parent (id))');
    await pool.query('CREATE INDEX fk_child_partial ON fk_child (parent_id) WHERE id > 0');
    expect(await foreignKeysWithoutIndex(pool)).toEqual([
      { table: 'fk_child', constraint: 'fk_child_parent_id_fkey', columns: ['parent_id'] },
    ]);
    await pool.query('CREATE INDEX fk_child_parent ON fk_child (parent_id, id)');
    expect(await foreignKeysWithoutIndex(pool)).toEqual([]);
    await pool.query('CREATE TABLE fk_pair (a int, b int, PRIMARY KEY (a, b))');
    await pool.query(
      'CREATE TABLE fk_pair_child (id int PRIMARY KEY, a int, b int, FOREIGN KEY (a, b) REFERENCES fk_pair (a, b))',
    );
    expect(await foreignKeysWithoutIndex(pool)).toEqual([
      { table: 'fk_pair_child', constraint: 'fk_pair_child_a_b_fkey', columns: ['a', 'b'] },
    ]);
    await pool.query('CREATE INDEX fk_pair_child_a ON fk_pair_child (a)');
    expect(await foreignKeysWithoutIndex(pool)).toEqual([]);
  });

  it('T02.8 the single-row tables refuse a second row', async () => {
    const db = await migrated();
    const pool = db.pool('superuser');
    expect((await pool.query('SELECT count(*)::int AS rows FROM instance_settings')).rows[0].rows).toBe(1);
    expect(await sqlState(pool.query('INSERT INTO instance_settings DEFAULT VALUES'))).toBe('23505');
    expect(await sqlState(pool.query('INSERT INTO instance_settings (id) VALUES (false)'))).toBe('23514');
  });
});
