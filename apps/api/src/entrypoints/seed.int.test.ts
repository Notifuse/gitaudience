import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GENERATOR_VERSION } from '@gitaudience/fixtures';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedCommand } from './seed.js';

let db: TestDatabase;
let dir: string;
beforeAll(async () => {
  db = await createTestDatabase();
  dir = await mkdtemp(join(tmpdir(), 'gitaudience-seed-'));
});
afterAll(async () => {
  await db.drop();
  await rm(dir, { recursive: true, force: true });
});

function run(argv: string[], source: Record<string, string | undefined>) {
  const lines: string[] = [];
  const code = seedCommand(argv, source, {
    clock: () => new Date('2026-11-18T09:30:00.000Z'),
    print: (line) => lines.push(line),
  });
  return code.then((exit) => ({ exit, output: lines.join('\n') }));
}

describe('gitaudience seed (fiche 23)', () => {
  it('writes with the worker role, then refuses a second run without --reset, and accepts it with --reset', async () => {
    const env = { DATABASE_URL: db.url('worker') };
    const first = await run(['--scenario', 'dev', '--seed', '3'], env);
    expect(first.exit).toBe(0);
    expect(first.output).toContain('scenario dev, seed 3, now 2026-11-18T00:00:00.000Z, stage full');
    const { rows } = await db.pool('superuser').query('SELECT fixture FROM instance_settings');
    expect(rows).toEqual([
      {
        fixture: {
          scenario: 'dev',
          seed: 3,
          now: '2026-11-18T00:00:00.000Z',
          stage: 'full',
          generator_version: GENERATOR_VERSION,
        },
      },
    ]);

    const again = await run(['--scenario', 'dev', '--seed', '3'], env);
    expect(again).toEqual({ exit: 1, output: expect.stringContaining('pass --reset') });
    expect(again.output).not.toMatch(/\bat \S+:\d+/); // a message, not a stack

    expect((await run(['--scenario', 'dev', '--seed', '3', '--reset'], env)).exit).toBe(0);
    // Two full generations of the dev world (300 people, steps 1 to 9): about 8 s alone, 20 s and more in the
    // whole suite on a loaded machine; the 60 s of the int project are for the tests of one write (revue E3).
  }, 180_000);

  it('a connection lost during the generation fails the command with its error, never with an uncaught error of the client', async () => {
    const lost = await createTestDatabase();
    try {
      // Settled at once: its failure is observed whenever it comes.
      const pending = run(['--scenario', 'dev', '--seed', '4'], { DATABASE_URL: lost.url('worker') }).then(
        () => null,
        (error: unknown) => error,
      );
      const admin = lost.pool('superuser');
      // As soon as the generation writes, its connections are terminated (the database restarted).
      for (;;) {
        const { rows } = await admin.query('SELECT count(*)::int AS n FROM people');
        if (rows[0].n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // A lasting loss (revue V2 of step 15): no new connection to the database. Otherwise, when the
      // generation is between two statements, its connections idle, the pool replaces those terminated and
      // the generation ends well. Only idle connections are terminated, again and again until the command
      // ends: the worst moment, each time.
      // From another database: a database cannot refuse connections from inside itself.
      await db.pool('superuser').query(`ALTER DATABASE "${lost.name}" WITH ALLOW_CONNECTIONS false`);
      let settled = false;
      void pending.finally(() => {
        settled = true;
      });
      while (!settled) {
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle'`,
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await pending).toBeInstanceOf(Error);
    } finally {
      await lost.drop();
    }
  });

  it('refuses to run without DATABASE_URL, naming the variable', async () => {
    const result = await run(['--scenario', 'dev'], {});
    expect(result.exit).toBe(1);
    expect(result.output).toContain('DATABASE_URL');
  });

  it('--to fake-github writes the state of the fake GitHub and needs no database', async () => {
    const out = join(dir, 'world.json');
    const result = await run(['--scenario', 'dev', '--to', 'fake-github', '--out', out], {});
    expect(result.exit).toBe(0);
    const file = JSON.parse(await readFile(out, 'utf8'));
    expect(file.world.version).toBe(1);
    expect(file.world.users.length).toBeGreaterThan(250);
  });
});
