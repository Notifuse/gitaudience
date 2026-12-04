import { createDb } from '@gitaudience/db';
import { makePerson } from '@test/factories/index.js';
import { comparableDump } from '@test/support/db-dump.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed, type SeedOptions } from './seed.js';

const now = new Date('2026-11-18T00:00:00.000Z');
const options: SeedOptions = { scenario: 'dev', seed: 1, now, stage: 'full', reset: false };

const databases: TestDatabase[] = [];
async function database(): Promise<TestDatabase> {
  const db = await createTestDatabase();
  databases.push(db);
  return db;
}
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

/** The worker role: `gitaudience seed` runs with it, its rights unchanged (fiche 23). */
const worker = (db: TestDatabase) => createDb(db.pool('worker'));

describe('determinism of the base (T23.7)', () => {
  // At step 1 ter the writer has no step: the base holds instance_settings only. The comparison covers
  // every table of the schema, so this test proves more as fiches 10 to 21 add their steps (review G12).
  it('T23.7 two seeds with the same seed and now on two bases give the same data, apart from audit columns and sequence identifiers', async () => {
    const fresh = await database();
    const reused = await database();
    // The second base was generated before, then regenerated: its sequences have moved on.
    await runSeed(worker(reused), { ...options, seed: 9 });
    await makePerson(createDb(reused.pool('superuser')));
    await runSeed(worker(fresh), options);
    await runSeed(worker(reused), { ...options, reset: true });
    expect(await comparableDump(reused.pool('superuser'))).toEqual(await comparableDump(fresh.pool('superuser')));
    // Several full generations of the dev world (5 to 15 s each, more on a loaded machine): 60 s is for one.
  }, 240_000);

  it('T23.7 another seed gives another base (the marker at least)', async () => {
    const one = await database();
    const two = await database();
    await runSeed(worker(one), options);
    await runSeed(worker(two), { ...options, seed: 2 });
    expect(await comparableDump(two.pool('superuser'))).not.toEqual(await comparableDump(one.pool('superuser')));
    // Several full generations of the dev world (5 to 15 s each, more on a loaded machine): 60 s is for one.
  }, 180_000);
});
