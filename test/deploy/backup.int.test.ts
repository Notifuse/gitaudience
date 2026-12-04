import { execFile, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDb } from '@gitaudience/db';
import { afterAll, expect, it } from 'vitest';
import { makePerson } from '../factories/index.js';
import { testPasswords } from '../support/postgres/container.js';
import { createTestDatabase, type TestDatabase } from '../support/postgres/database.js';

/**
 * T22.16, the backup script of deploy/ (stack.md « Sauvegardes », fiche 22): a
 * pg_dump in the custom format of the database of GitAudience, run in the
 * Postgres container, under a dated name, that pg_restore reads back.
 */

const script = fileURLToPath(new URL('../../deploy/backup.sh', import.meta.url));
const run = promisify(execFile);

/** A command run in the Postgres container with the dump on its standard input: its standard output. */
function withDump(container: string, command: readonly string[], file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-u', 'postgres', '-i', container, ...command], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${command[0]}: ${code} ${err}`))));
    createReadStream(file).pipe(child.stdin);
  });
}

/** `pg_restore --list` of a dump, run in the Postgres container (the same version as the one that wrote it). */
function restoreList(container: string, file: string): Promise<string> {
  return withDump(container, ['pg_restore', '--list'], file);
}

let restores = 0;

/**
 * A dump restored whole (schema and data, `--exit-on-error`) into a new database of the container, then the logins
 * of its members and of its people read back; the database is dropped after.
 */
async function restoredRows(
  container: string,
  file: string,
): Promise<{ members: string[]; projects: string[]; people: string[] }> {
  restores += 1;
  const name = `gitaudience_restore_${process.pid}_${restores}`;
  await run('docker', ['exec', '-u', 'postgres', container, 'createdb', '-U', 'postgres', name]);
  try {
    await withDump(container, ['pg_restore', '-U', 'postgres', '--no-owner', '--exit-on-error', '-d', name], file);
    const read = async (query: string) =>
      (
        await run('docker', ['exec', '-u', 'postgres', container, 'psql', '-U', 'postgres', '-d', name, '-tAc', query])
      ).stdout
        .split('\n')
        .filter((line) => line !== '');
    return {
      members: await read('SELECT email FROM members ORDER BY email'),
      projects: await read('SELECT slug FROM projects ORDER BY slug'),
      people: await read('SELECT login FROM people ORDER BY login'),
    };
  } finally {
    await run('docker', ['exec', '-u', 'postgres', container, 'dropdb', '-U', 'postgres', '--if-exists', name]);
  }
}

let base: TestDatabase | undefined;
let directory: string | undefined;
afterAll(async () => {
  await base?.drop();
  if (directory !== undefined) await rm(directory, { recursive: true, force: true });
});

it('T22.16 deploy/backup.sh writes a dated dump in the custom format that pg_restore --list reads; no secret printed nor written', async () => {
  base = await createTestDatabase();
  await base.pool('superuser').query(`INSERT INTO members (email, role) VALUES ('backup@example.test', 'owner')`);
  await makePerson(createDb(base.pool('worker')), { login: 'backed-up' });
  // The test cluster, found by its port on the host (its name is gitaudience_test_…).
  const { stdout: found } = await run('docker', ['ps', '--quiet', '--filter', `publish=${base.info.port}`]);
  const container = found.trim();
  expect(container).toMatch(/^[0-9a-f]+$/);
  directory = await mkdtemp(join(tmpdir(), 'gitaudience-backup-'));

  const { stdout, stderr } = await run(script, [directory], {
    env: { ...process.env, POSTGRES_CONTAINER: container, GITAUDIENCE_DB_NAME: base.name },
  });

  const files = await readdir(directory);
  expect(files).toEqual([expect.stringMatching(/^gitaudience-\d{8}T\d{6}Z\.dump$/)]);
  const file = join(directory, files[0] ?? '');
  expect(stdout.trim()).toBe(`backup: ${file}`);
  expect(stderr).toBe('');
  // The dump holds personal data: readable by its owner only.
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const dump = await readFile(file);
  expect(dump.subarray(0, 5).toString()).toBe('PGDMP');
  for (const secret of Object.values(testPasswords)) {
    expect(stdout + stderr).not.toContain(secret);
    expect(dump.includes(secret)).toBe(false);
  }

  const list = await restoreList(container, file);
  expect(list).toMatch(/TABLE public members /);
  expect(list).toMatch(/TABLE DATA public members /);
  expect(list).toMatch(/TABLE public projects /);
  expect(list).toMatch(/TABLE DATA public projects /);
  expect(list).toMatch(/TABLE public people /);
  expect(list).toMatch(/TABLE DATA public people /);
});

it('T22.16 deploy/backup.sh twice at once in the same directory: two whole dumps, each read by pg_restore --list and restored with its data, no partial file left', async () => {
  const both = await createTestDatabase();
  const shared = await mkdtemp(join(tmpdir(), 'gitaudience-backup-'));
  try {
    await both.pool('superuser').query(`INSERT INTO members (email, role) VALUES ('backup@example.test', 'owner')`);
    await makePerson(createDb(both.pool('worker')), { login: 'backed-up' });
    const { stdout: found } = await run('docker', ['ps', '--quiet', '--filter', `publish=${both.info.port}`]);
    const container = found.trim();
    const env = { ...process.env, POSTGRES_CONTAINER: container, GITAUDIENCE_DB_NAME: both.name };
    await Promise.all([run(script, [shared], { env }), run(script, [shared], { env })]);
    const files = (await readdir(shared)).sort();
    expect(files).toHaveLength(2);
    for (const name of files) {
      expect(name).toMatch(/^gitaudience-\d{8}T\d{6}Z(-\d+)?\.dump$/);
      const file = join(shared, name);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await restoreList(container, file)).toMatch(/TABLE DATA public members /);
      const restored = await restoredRows(container, file);
      expect([name, restored.members, restored.projects.length > 0, restored.people]).toEqual([
        name,
        expect.arrayContaining(['backup@example.test']),
        true,
        ['backed-up'],
      ]);
    }
  } finally {
    await both.drop();
    await rm(shared, { recursive: true, force: true });
  }
});

it('T22.16 deploy/backup.sh refuses a database that is not an identifier (a connection string never redirects pg_dump), before any dump', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'gitaudience-backup-'));
  try {
    for (const name of [
      'host=elsewhere.example dbname=gitaudience',
      'postgres://elsewhere.example/gitaudience',
      'a-b',
      '',
    ]) {
      const failed = await run(script, [empty], {
        env: { ...process.env, POSTGRES_CONTAINER: 'gitaudience_no_such_container', GITAUDIENCE_DB_NAME: name },
      }).then(
        () => null,
        (error: unknown) => error as { code?: number; stderr?: string }, // execFile rejects with these on exit ≠ 0
      );
      expect([name, failed?.code]).toEqual([name, 1]);
      expect(failed?.stderr, name).toContain('GITAUDIENCE_DB_NAME');
    }
    expect(await readdir(empty)).toEqual([]);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});

it('T22.16 deploy/backup.sh without a Postgres container stops with an error and writes nothing', async () => {
  const empty = await mkdtemp(join(tmpdir(), 'gitaudience-backup-'));
  try {
    const failed = await run(script, [empty], {
      env: { ...process.env, POSTGRES_CONTAINER: '', COMPOSE_PROJECT_NAME: 'gitaudience_no_such_project' },
    }).then(
      () => null,
      (error: unknown) => error as { code?: number; stderr?: string }, // execFile rejects with these on exit ≠ 0
    );
    expect(failed?.code).toBe(1);
    expect(failed?.stderr).toContain('no running postgres container');
    expect(await readdir(empty)).toEqual([]);
  } finally {
    await rm(empty, { recursive: true, force: true });
  }
});
