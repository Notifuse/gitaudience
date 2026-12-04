import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../client.js';
import { readDatabaseSize, readRelationSizes } from './read.js';

/**
 * The sizes of T18.9 (fiche 18, `make perf`): the base and every table and
 * index of every schema of the application, `pgboss` included; never the
 * catalogs.
 */

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

describe('T18.9 the sizes of the base, of each table and of each index', () => {
  it('T18.9 readRelationSizes lists the tables and the indexes of public and of pgboss, with their schema, and no catalog', async () => {
    const sizes = await readRelationSizes(createDb(db.pool('superuser')));
    const has = (schema: string, name: string, kind: 'table' | 'index') =>
      sizes.some((size) => size.schema === schema && size.name === name && size.kind === kind);
    expect(has('public', 'people', 'table')).toBe(true);
    expect(has('public', 'people_project_github_id_key', 'index')).toBe(true);
    expect(has('public', 'audience_repo_counts', 'table')).toBe(true);
    expect(sizes.some((size) => size.schema === 'pgboss' && size.kind === 'table')).toBe(true);
    expect(sizes.some((size) => size.schema === 'pgboss' && size.kind === 'index')).toBe(true);
    expect(sizes.filter((size) => /^(pg_|information_schema)/.test(size.schema))).toEqual([]);
    expect(sizes.every((size) => Number.isInteger(size.bytes) && size.bytes >= 0)).toBe(true);
  });

  it('T18.9 readDatabaseSize gives the size of the base in bytes', async () => {
    const bytes = await readDatabaseSize(createDb(db.pool('superuser')));
    expect(bytes).toBeGreaterThan(1_000_000);
  });
});
