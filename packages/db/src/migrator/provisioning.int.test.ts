import { databaseUrl, startPostgres } from '@test/support/postgres/container.js';
import pg from 'pg';
import { expect, it } from 'vitest';

it('T00.9 production bootstrap exposes one unprivileged application login and keeps administration local', async () => {
  const container = await startPostgres(false);
  try {
    const info = { host: container.getHost(), port: container.getPort() };
    const app = new pg.Client({ connectionString: databaseUrl(info, 'migrate', 'gitaudience') });
    await app.connect();
    try {
      expect((await app.query('SELECT current_user AS name')).rows).toEqual([{ name: 'gitaudience' }]);
      expect(
        (
          await app.query(
            'SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname=current_user',
          )
        ).rows,
      ).toEqual([
        { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false },
      ]);
      expect((await app.query('SELECT rolname FROM pg_roles WHERE rolcanlogin ORDER BY rolname')).rows).toEqual([
        { rolname: 'gitaudience' },
        { rolname: 'postgres' },
      ]);
      await app.query('CREATE EXTENSION pg_trgm');
      await app.query('CREATE EXTENSION btree_gin');
      expect(
        (
          await app.query(
            'SELECT extname FROM pg_extension WHERE extowner=(SELECT oid FROM pg_roles WHERE rolname=current_user) ORDER BY extname',
          )
        ).rows,
      ).toEqual([{ extname: 'btree_gin' }, { extname: 'pg_trgm' }]);
    } finally {
      await app.end();
    }
    const admin = new pg.Client({ connectionString: databaseUrl(info, 'superuser', 'postgres') });
    try {
      await expect(admin.connect()).rejects.toMatchObject({ code: '28000' });
    } finally {
      await admin.end();
    }
    const local = await container.exec([
      'su',
      'postgres',
      '-c',
      'psql -At -d postgres -c "SELECT rolpassword IS NULL FROM pg_authid WHERE rolname=\'postgres\'"',
    ]);
    expect(local.exitCode).toBe(0);
    expect(local.output.trim()).toBe('t');
    const hardened = await container.exec(['su', 'postgres', '-c', 'sh /gitaudience/harden-existing.sh']);
    expect(hardened.exitCode).toBe(0);
    const dump = await container.exec([
      'env',
      'PGPASSWORD=gitaudience-test',
      'pg_dump',
      '-h',
      '127.0.0.1',
      '-U',
      'gitaudience',
      '-d',
      'gitaudience',
      '-Fc',
      '-f',
      '/tmp/owner.dump',
    ]);
    expect(dump.exitCode).toBe(0);
    const createRestore = await container.exec(['su', 'postgres', '-c', 'createdb -O gitaudience owner_restore']);
    expect(createRestore.exitCode).toBe(0);
    const restore = await container.exec([
      'env',
      'PGPASSWORD=gitaudience-test',
      'pg_restore',
      '-h',
      '127.0.0.1',
      '-U',
      'gitaudience',
      '-d',
      'owner_restore',
      '--no-owner',
      '--no-privileges',
      '--exit-on-error',
      '/tmp/owner.dump',
    ]);
    expect(restore.output).not.toContain('must be owner');
    expect(restore.exitCode).toBe(0);
    await container.restart();
    const afterRestart = await container.exec([
      'env',
      'PGPASSWORD=gitaudience-test',
      'psql',
      '-h',
      '127.0.0.1',
      '-U',
      'gitaudience',
      '-d',
      'gitaudience',
      '-Atc',
      "SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm','btree_gin') ORDER BY extname",
    ]);
    expect(afterRestart.exitCode).toBe(0);
    expect(afterRestart.output.trim().split('\n')).toEqual(['btree_gin', 'pg_trgm']);
  } finally {
    await container.stop();
  }
}, 120_000);
