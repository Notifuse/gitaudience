import { codeOf, freshIp, startTestApi, type TestApi } from '@test/support/api.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let db: TestDatabase;
let sql: pg.Pool;
const apis: TestApi[] = [];

beforeEach(async () => {
  db = await createTestDatabase();
  sql = db.pool('migrate');
});
afterEach(async () => {
  await Promise.all(apis.splice(0).map((api) => api.close()));
  await db.drop();
});

async function start(rootEmail: string): Promise<TestApi> {
  const api = await startTestApi(db, { env: { ROOT_EMAIL: rootEmail } });
  apis.push(api);
  return api;
}

async function restart(rootEmail: string): Promise<TestApi> {
  await apis.pop()?.close();
  return start(rootEmail);
}

async function members() {
  const { rows } = await sql.query<{ email: string; role: string; is_root: boolean; status: string }>(
    'SELECT email, role, is_root, status FROM members ORDER BY id',
  );
  return rows;
}

describe('first owner (fiche 10, model §2.1)', () => {
  it('T04.8 on an empty base, ROOT_EMAIL is the only member, an owner, and the only address that receives a code', async () => {
    const api = await start('First@Example.test');
    expect(await members()).toEqual([{ email: 'first@example.test', role: 'owner', is_root: true, status: 'active' }]);
    for (const email of ['first@example.test', 'intruder@example.test']) {
      expect((await api.request('POST', '/api/auth/code', { body: { email }, ip: freshIp() })).status).toBe(202);
    }
    await api.mailsSent();
    expect(api.mailer.sent.map((message) => message.to)).toEqual(['first@example.test']);
    const code = codeOf(api.mailer.sent[0]);
    const verified = await api.request('POST', '/api/auth/verify', { body: { email: 'first@example.test', code } });
    expect(await verified.json()).toMatchObject({ email: 'first@example.test', role: 'owner', isRoot: true });
  });

  it('T10.5 a new ROOT_EMAIL after a restart is owner and is_root; the former one stays owner without is_root; one more restart changes nothing', async () => {
    await start('a@example.test');
    await restart('b@example.test');
    const expected = [
      { email: 'a@example.test', role: 'owner', is_root: false, status: 'active' },
      { email: 'b@example.test', role: 'owner', is_root: true, status: 'active' },
    ];
    expect(await members()).toEqual(expected);
    const { rows: before } = await sql.query('SELECT * FROM members ORDER BY id');
    await restart('b@example.test');
    const { rows: after } = await sql.query('SELECT * FROM members ORDER BY id');
    expect(after).toEqual(before);
  });

  it('T10.5 a ROOT_EMAIL that was a removed member becomes an active owner again', async () => {
    await sql.query(`INSERT INTO members (email, role, status) VALUES ('back@example.test', 'member', 'removed')`);
    await start('back@example.test');
    expect(await members()).toEqual([{ email: 'back@example.test', role: 'owner', is_root: true, status: 'active' }]);
  });
});
