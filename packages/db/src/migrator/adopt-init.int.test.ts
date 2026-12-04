import { createTestDatabase } from '@test/support/postgres/database.js';
import { expect, it } from 'vitest';
import { migrationsDir } from '../migrations-dir.js';
import { adoptInitialMigration } from './adopt-init.js';
import { readMigrations } from './files.js';

it('T00.4 explicitly adopts the unchanged initial SQL tag without replaying it, and refuses modified or ambiguous history', async () => {
  const db = await createTestDatabase();
  try {
    const [initial] = await readMigrations(migrationsDir);
    if (initial === undefined) throw new Error('missing init');
    const client = await db.pool('migrate').connect();
    try {
      await client.query("UPDATE schema_migrations SET tag='0000_init' WHERE tag='init'");
      expect(await adoptInitialMigration(client, initial)).toBe(true);
      expect(await adoptInitialMigration(client, initial)).toBe(false);
      await client.query("UPDATE schema_migrations SET tag='0000_init', hash='modified' WHERE tag='init'");
      await expect(adoptInitialMigration(client, initial)).rejects.toThrow(/hash/);
      expect((await client.query('SELECT tag, hash FROM schema_migrations')).rows).toEqual([
        { tag: '0000_init', hash: 'modified' },
      ]);
      await client.query("UPDATE schema_migrations SET hash=$1 WHERE tag='0000_init'", [initial.hash]);
      await client.query("INSERT INTO schema_migrations(tag,hash,applied_at) VALUES ('init',$1,$2)", [
        initial.hash,
        new Date('2026-12-03T00:00:00Z'),
      ]);
      await expect(adoptInitialMigration(client, initial)).rejects.toThrow(/ambiguous/);
    } finally {
      client.release();
    }
  } finally {
    await db.drop();
  }
});
