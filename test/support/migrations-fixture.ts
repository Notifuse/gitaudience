import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrationsDir } from '@gitaudience/db/migrations-dir';

/**
 * Copies the real migrations into a temporary folder and appends fixture
 * migrations, as a later version of the image would ship them.
 */
export async function migrationsWith(extra: ReadonlyArray<{ tag: string; sql: string }>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'gitaudience-migrations-'));
  await cp(migrationsDir, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  // drizzle-kit's journal: { entries: [{ idx, tag, when, breakpoints, version }] }
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: Array<{ idx: number; version: string; when: number; tag: string; breakpoints: boolean }>;
  };
  for (const migration of extra) {
    const idx = journal.entries.length;
    journal.entries.push({ idx, version: '7', when: 0, tag: migration.tag, breakpoints: true });
    await writeFile(join(dir, `${migration.tag}.sql`), migration.sql);
  }
  await writeFile(journalPath, JSON.stringify(journal, null, 2));
  return dir;
}
