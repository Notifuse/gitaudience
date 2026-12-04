import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../', import.meta.url));

/** The production sources of packages/db (tests and the schema of the migrations apart). */
async function sources(dir = src, found: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await sources(path, found);
    else if (entry.name.endsWith('.ts') && !/\.test\.ts$/.test(entry.name)) found.push(path);
  }
  return found;
}

/**
 * The shared queries of model §2.4 (`audience`, `compare_stars`) are not
 * SQL views: each is written once, in people/audience.ts, and every reader
 * uses that definition.
 */
describe('the shared queries of model §2.4, one definition each', () => {
  it('compare_stars (audience_stars joined to compare_repos) is written in people/audience.ts only', async () => {
    const elsewhere: string[] = [];
    for (const file of await sources()) {
      const path = relative(src, file);
      if (path === 'people/audience.ts') continue;
      const text = await readFile(file, 'utf8');
      if (
        /JOIN\s+compare_repos\b[\s\S]{0,160}audience_stars|audience_stars[\s\S]{0,160}JOIN\s+compare_repos\b/i.test(
          text,
        )
      ) {
        elsewhere.push(path);
      }
    }
    expect(elsewhere).toEqual([]);
    expect(await readFile(join(src, 'people/audience.ts'), 'utf8')).toMatch(/export function compareStars\b/);
  });

  it('the audience predicate (in the audience, not suspect, not gone) is written in people/audience.ts only', async () => {
    const elsewhere: string[] = [];
    for (const file of await sources()) {
      const path = relative(src, file);
      if (path === 'people/audience.ts') continue;
      if (/in_audience\s+AND\s+NOT\s+\w*\.?suspect_effective/i.test(await readFile(file, 'utf8'))) elsewhere.push(path);
    }
    expect(elsewhere).toEqual([]);
  });
});
