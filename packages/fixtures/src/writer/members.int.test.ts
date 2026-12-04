import { createHash } from 'node:crypto';
import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed } from '../seed.js';
import { buildWorld } from '../world/build.js';

const now = new Date('2026-11-18T00:00:00.000Z');
const HOUR = 3_600_000;

const databases: TestDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

describe('the part of fiche 10 in the writer (fiche 23, step 1)', () => {
  it('writes the members of the world as the api does: the root owner by the upsert, the other by an accepted invitation', async () => {
    const db = await createTestDatabase();
    databases.push(db);
    await runSeed(createDb(db.pool('worker')), { scenario: 'dev', seed: 1, now, stage: 'full', reset: false });
    const world = buildWorld({ scenario: 'dev', seed: 1, now, stage: 'full' });
    const sql = db.pool('superuser');

    const { rows: members } = await sql.query(
      'SELECT email, role, is_root, locale, status, created_at, last_login_at FROM members ORDER BY id',
    );
    expect(members).toEqual(
      world.members.map((member) => ({
        email: member.email,
        role: member.role,
        is_root: member.isRoot,
        locale: member.locale,
        status: 'active',
        created_at: member.createdAt,
        last_login_at: member.createdAt,
      })),
    );
    expect(members).toHaveLength(2);
    expect(new Set(members.map((member) => member.locale))).toEqual(new Set(['en', 'fr']));

    const invited = world.members.filter((member) => !member.isRoot);
    const { rows: invitations } = await sql.query(
      `SELECT i.email, i.role, i.token_hash, i.expires_at, i.accepted_at, i.revoked_at, m.email AS invited_by
         FROM invitations i JOIN members m ON m.id = i.invited_by ORDER BY i.id`,
    );
    expect(invitations).toEqual(
      invited.map((member) => ({
        email: member.email,
        role: member.role,
        token_hash: createHash('sha256')
          .update(member.invitationToken ?? '')
          .digest('hex'),
        expires_at: new Date(member.createdAt.getTime() - HOUR + 7 * 24 * HOUR),
        accepted_at: member.createdAt,
        revoked_at: null,
        invited_by: world.members.find((member) => member.isRoot)?.email,
      })),
    );
    const { rows: secrets } = await sql.query('SELECT count(*)::int AS n FROM sessions, login_codes');
    expect(secrets).toEqual([{ n: 0 }]);
  });
});
