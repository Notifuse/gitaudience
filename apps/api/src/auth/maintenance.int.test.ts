import { createDb } from '@gitaudience/db';
import { authRules } from '@gitaudience/shared';
import type { INestApplicationContext } from '@nestjs/common';
import { makeInvitation, makeLoginCode, makeMember, makeSession } from '@test/factories/index.js';
import { TestClock } from '@test/support/api.js';
import { workerSource } from '@test/support/env.js';
import { makeJob, runJobTwice } from '@test/support/jobs.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapWorker } from '../entrypoints/worker.js';
import { AuthMaintenance } from './maintenance.js';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-11-17T03:00:00.000Z');

let db: TestDatabase;
let sql: pg.Pool;
let worker: INestApplicationContext;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('migrate');
  worker = await bootstrapWorker({ source: workerSource(db), clock: new TestClock(NOW) });
});
afterAll(async () => {
  await worker.close();
  await db.drop();
});

function ago(ms: number): Date {
  return new Date(NOW.getTime() - ms);
}

async function ids(table: 'login_codes' | 'sessions' | 'invitations' | 'members'): Promise<number[]> {
  const { rows } = await sql.query<{ id: number }>(`SELECT id FROM ${table} ORDER BY id`);
  return rows.map((row) => row.id);
}

describe('maintenance.purge (fiche 03, fiche 10, #83)', () => {
  it('T10.12 deletes the codes and links expired for more than 24 h, the expired sessions and the invitations expired for more than 30 days; keeps the rest; a second run changes nothing', async () => {
    const tx = createDb(db.pool('migrate'));
    const member = await makeMember(tx);
    const oldCode = await makeLoginCode(tx, { expiresAt: ago(25 * HOUR), consumedAt: ago(25 * HOUR) });
    const oldLink = await makeLoginCode(tx, { kind: 'link', expiresAt: ago(25 * HOUR) });
    const recentCode = await makeLoginCode(tx, { expiresAt: ago(23 * HOUR) });
    const liveCode = await makeLoginCode(tx, { expiresAt: new Date(NOW.getTime() + 5 * 60_000) });
    const expiredSession = await makeSession(tx, { memberId: member.id, expiresAt: NOW });
    const liveSession = await makeSession(tx, { memberId: member.id, expiresAt: new Date(NOW.getTime() + DAY) });
    const oldAccepted = await makeInvitation(tx, {
      invitedBy: member.id,
      expiresAt: ago(31 * DAY),
      acceptedAt: ago(37 * DAY),
    });
    const oldRevoked = await makeInvitation(tx, {
      invitedBy: member.id,
      expiresAt: ago(31 * DAY),
      revokedAt: ago(36 * DAY),
    });
    const oldPending = await makeInvitation(tx, { invitedBy: member.id, expiresAt: ago(31 * DAY) });
    const recentInvitation = await makeInvitation(tx, { invitedBy: member.id, expiresAt: ago(29 * DAY) });
    const members = await ids('members');

    const handler = worker.get(AuthMaintenance);
    await runJobTwice((job) => handler.purge(job), makeJob('maintenance.purge', {}));

    expect(await ids('login_codes')).toEqual([recentCode.id, liveCode.id]);
    expect(await ids('sessions')).toEqual([liveSession.id]);
    expect(await ids('invitations')).toEqual([recentInvitation.id]);
    expect(await ids('members')).toEqual(members);
    for (const gone of [oldCode, oldLink]) expect(await ids('login_codes')).not.toContain(gone.id);
    expect(await ids('sessions')).not.toContain(expiredSession.id);
    for (const gone of [oldAccepted, oldRevoked, oldPending]) expect(await ids('invitations')).not.toContain(gone.id);
  });

  it('T10.12 the worker declares the schedule 0 3 * * * (UTC) of maintenance.purge', async () => {
    const { rows } = await sql.query<{ cron: string; timezone: string | null }>(
      `SELECT cron, timezone FROM pgboss.schedule WHERE name = 'maintenance.purge'`,
    );
    expect(rows).toEqual([{ cron: authRules.purge.cron, timezone: 'UTC' }]);
  });
});
