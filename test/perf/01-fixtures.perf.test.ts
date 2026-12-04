import { createDb, protectPool } from '@gitaudience/db';
import { readDatabaseSize } from '@gitaudience/db/health/read';
import { migrationsDir } from '@gitaudience/db/migrations-dir';
import { runMigrate } from '@gitaudience/db/migrator';
import { runDemoReset, runSeed } from '@gitaudience/fixtures';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { databaseUrl } from '../support/postgres/container.js';
import { closePerfPools, perfInfo, perfPool, report } from './support.js';

/**
 * T23.17 (fiche 23): measures and reports the generation duration and database
 * size of each scenario (`dev` < 30 s blocking; `demo` regeneration at full
 * `demo.repo` size under `gitaudience` role timeouts with only
 * `statement_timeout` lifted inside the single transaction; `perf` 100,000 +
 * 1,000 witness with its cache key). Uses a dedicated temporary database on
 * the perf container so the cached CI set is never modified.
 */

const NOW = new Date('2026-11-17T00:00:00.000Z');
const SCRATCH_DB = 'gitaudience_perf_t23_17';

const silentLog = {
  info: () => undefined,
  warn: () => undefined,
};

async function recreateScratchDb(): Promise<void> {
  const info = perfInfo();
  const admin = new pg.Client({ connectionString: databaseUrl(info, 'superuser', 'postgres') });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${SCRATCH_DB} OWNER gitaudience`);
  } finally {
    await admin.end();
  }
  await runMigrate({
    connectionString: databaseUrl(info, 'migrate', SCRATCH_DB),
    migrationsDir,
    now: () => NOW,
    sleep: async () => undefined,
    log: silentLog,
  });
}

async function dropScratchDb(): Promise<void> {
  const info = perfInfo();
  const admin = new pg.Client({ connectionString: databaseUrl(info, 'superuser', 'postgres') });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

afterAll(async () => {
  await dropScratchDb().catch(() => undefined);
  await closePerfPools();
});

describe('T23.17 fixture generation durations and sizes', () => {
  it('T23.17 dev scenario generates in under 30 s and demo regeneration runs cleanly at full demo.repo size under gitaudience timeouts', async () => {
    const info = perfInfo();

    // 1. `dev` scenario (2 projects: orbit 250 + beacon 50) — blocking < 30 s.
    await recreateScratchDb();
    const devWorker = protectPool(new pg.Pool({ connectionString: databaseUrl(info, 'worker', SCRATCH_DB), max: 2 }));
    const devSuper = protectPool(new pg.Pool({ connectionString: databaseUrl(info, 'superuser', SCRATCH_DB), max: 1 }));
    try {
      const start = performance.now();
      const seeded = await runSeed(createDb(devWorker), {
        scenario: 'dev',
        seed: 1,
        now: NOW,
        stage: 'full',
        reset: false,
      });
      const ms = Math.round(performance.now() - start);
      const bytes = await readDatabaseSize(createDb(devSuper));
      report({
        test: 'T23.17',
        kind: 'generation',
        scenario: 'dev',
        ms,
        bytes,
        people: seeded.world.personCount,
        projects: seeded.world.projects.map((p) => p.slug),
      });
      expect(seeded.world.projects.map((p) => p.slug)).toEqual(['orbit', 'beacon']);
      expect(ms).toBeLessThan(30_000);
    } finally {
      await devWorker.end();
      await devSuper.end();
    }

    // 2. `demo` scenario at full `demo.repo` size (5,000 active stars), single-transaction regeneration under `gitaudience`.
    await recreateScratchDb();
    const demoWorker = protectPool(new pg.Pool({ connectionString: databaseUrl(info, 'worker', SCRATCH_DB), max: 2 }));
    const demoSuper = protectPool(
      new pg.Pool({ connectionString: databaseUrl(info, 'superuser', SCRATCH_DB), max: 1 }),
    );
    try {
      // Initial seed then timed single-transaction regeneration (exercising full delete + generate + checkInvariants + commit + CONCURRENTLY refresh).
      await runSeed(createDb(demoWorker), {
        scenario: 'demo',
        seed: 1,
        now: NOW,
        stage: 'full',
        reset: false,
      });
      const start = performance.now();
      const regenerated = await runDemoReset(createDb(demoWorker), {
        seed: 1,
        now: NOW,
      });
      const ms = Math.round(performance.now() - start);
      const bytes = await readDatabaseSize(createDb(demoSuper));
      report({
        test: 'T23.17',
        kind: 'generation',
        scenario: 'demo',
        ms,
        bytes,
        people: regenerated.world.personCount,
        projects: regenerated.world.projects.map((p) => p.slug),
      });
      expect(regenerated.world.projects.map((p) => p.slug)).toEqual(['n8n']);
      expect(regenerated.world.meta.sample?.size).toBe(5000);
    } finally {
      await demoWorker.end();
      await demoSuper.end();
    }

    // 3. `perf` scenario (100,000 primary + 1,000 witness): verify multi-project shape and report size + cache key.
    const perfSuper = perfPool('superuser');
    const bytes = await readDatabaseSize(createDb(perfSuper));
    const { rows: projects } = await perfSuper.query<{ slug: string; people: number }>(`
      SELECT p.slug, (SELECT count(*)::int FROM people u WHERE u.project_id = p.id) AS people
      FROM projects p ORDER BY p.id`);
    report({
      test: 'T23.17',
      kind: 'generation',
      scenario: 'perf',
      key: process.env.PERF_CACHE_KEY ?? null,
      bytes,
      projects,
    });
    expect(projects).toHaveLength(2);
    expect(projects[0]?.people).toBeGreaterThan(90_000);
    expect(projects[1]?.people).toBeGreaterThan(900);
    expect(projects[1]?.people).toBeLessThan(2_000);
  }, 600_000);
});
