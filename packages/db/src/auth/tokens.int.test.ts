import { makeProject } from '@test/factories/index.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, type Executor } from '../client.js';
import { countActiveApiTokensByCreator } from './read.js';
import {
  type CreateApiTokenResult,
  createApiToken,
  lockMember,
  removeMember,
  setMemberRole,
  touchApiToken,
} from './write.js';

/** Fiche 22, #88: tokens of a removed member, `last_used_at`, at the level of the queries. */

const NOW = new Date('2026-11-18T09:00:00.000Z');

let db: TestDatabase;
let sql: pg.Pool;
let api: Executor;
let projectId: number;
let secondProjectId: number;

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('superuser');
  api = createDb(db.pool('api'));
});
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await sql.query(
    'TRUNCATE api_tokens, sessions, invitations, members, projects, github_repos RESTART IDENTITY CASCADE',
  );
  projectId = (await makeProject(createDb(db.pool('worker')), { slug: 'orbit', repoFullName: 'acme/orbit' })).id;
  secondProjectId = (await makeProject(createDb(db.pool('worker')), { slug: 'beacon', repoFullName: 'acme/beacon' }))
    .id;
});

let counter = 0;

async function addMember(email: string): Promise<number> {
  const { rows } = await sql.query<{ id: number }>(
    `INSERT INTO members (email, role) VALUES ($1, 'owner') RETURNING id`,
    [email],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('no member');
  return id;
}

function newToken(createdBy: number, scope: 'agent' | 'read' = 'agent', pid = projectId) {
  counter += 1;
  return {
    projectId: pid,
    name: `Agent ${counter}`,
    prefix: 'ga_live_test',
    hash: `hash-${counter}`.padEnd(64, '0'),
    scope,
    createdBy,
  };
}

/** The token row of a creation that must succeed. */
function created(result: CreateApiTokenResult) {
  if (!('row' in result)) throw new Error(`not created: ${result.refusal}`);
  return result.row;
}

async function revokedAtOf(id: number): Promise<Date | null | undefined> {
  const { rows } = await sql.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM api_tokens WHERE id = $1', [
    id,
  ]);
  return rows[0]?.revoked_at;
}

async function activeTokensOf(memberId: number): Promise<number> {
  const { rows } = await sql.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM api_tokens WHERE created_by = $1 AND revoked_at IS NULL',
    [memberId],
  );
  return rows[0]?.n ?? 0;
}

/** Waits until a backend of the database waits on a lock (no clock, no fixed delay). */
async function someoneWaitsOnALock(): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const { rows } = await sql.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('no backend waits on a lock');
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe('tokens of a member (#88)', () => {
  it('T22.7 removing a member revokes the tokens they created across all projects, keeps the date of a token already revoked, and leaves the tokens of others', async () => {
    const leaving = await addMember('leaving@example.test');
    const staying = await addMember('staying@example.test');
    const first = created(await createApiToken(api, newToken(leaving, 'agent', projectId), NOW));
    const second = created(await createApiToken(api, newToken(leaving, 'read', secondProjectId), NOW));
    const already = created(await createApiToken(api, newToken(leaving, 'agent', projectId), NOW));
    const other = created(await createApiToken(api, newToken(staying, 'agent', secondProjectId), NOW));
    const earlier = new Date('2026-11-01T00:00:00.000Z');
    await sql.query('UPDATE api_tokens SET revoked_at = $1 WHERE id = $2', [earlier, already.id]);

    expect(await countActiveApiTokensByCreator(api)).toEqual(
      new Map([
        [leaving, { active: 2, agent: 1 }],
        [staying, { active: 1, agent: 1 }],
      ]),
    );

    await createDb(db.pool('api')).transaction(async (tx) => {
      await lockMember(tx, leaving);
      await removeMember(tx, leaving, NOW);
    });

    const { rows } = await sql.query<{ id: number; revoked_at: Date | null }>(
      'SELECT id, revoked_at FROM api_tokens ORDER BY id',
    );
    expect(rows).toEqual([
      { id: first.id, revoked_at: NOW },
      { id: second.id, revoked_at: NOW },
      { id: already.id, revoked_at: earlier },
      { id: other.id, revoked_at: null },
    ]);
    expect(await countActiveApiTokensByCreator(api)).toEqual(new Map([[staying, { active: 1, agent: 1 }]]));
  });

  it('T22.7 a token is never created for a member who is not active', async () => {
    const gone = await addMember('gone@example.test');
    await sql.query(`UPDATE members SET status = 'removed' WHERE id = $1`, [gone]);
    expect(await createApiToken(api, newToken(gone), NOW)).toEqual({ refusal: 'unauthenticated' });
    expect(await activeTokensOf(gone)).toBe(0);
  });

  it('T22.7 removal first, creation waiting on the member: the creation is refused', async () => {
    const member = await addMember('race-a@example.test');
    const removalHolds = gate();
    const removed = gate();
    const removing = createDb(db.pool('api')).transaction(async (tx) => {
      await lockMember(tx, member);
      await removeMember(tx, member, NOW);
      removed.open();
      await removalHolds.promise;
    });
    // The removal holds the row of the member: the creation waits for it.
    await removed.promise;
    const creating = createDb(db.pool('worker')).transaction((tx) => createApiToken(tx, newToken(member), NOW));
    await someoneWaitsOnALock();
    removalHolds.open();
    await removing;
    expect(await creating).toEqual({ refusal: 'unauthenticated' });
    expect(await activeTokensOf(member)).toBe(0);
  });

  it('T22.7 creation first, removal waiting on the member: the new token is revoked by the removal', async () => {
    const member = await addMember('race-b@example.test');
    const creationHolds = gate();
    const created = gate();
    const creating = createDb(db.pool('api')).transaction(async (tx) => {
      const row = await createApiToken(tx, newToken(member), NOW);
      created.open();
      await creationHolds.promise;
      return row;
    });
    // The creation holds the row of its creator: the removal waits for it.
    await created.promise;
    const removing = createDb(db.pool('worker')).transaction(async (tx) => {
      await lockMember(tx, member);
      await removeMember(tx, member, NOW);
    });
    await someoneWaitsOnALock();
    creationHolds.open();
    expect(await creating).toHaveProperty('row');
    await removing;
    expect(await activeTokensOf(member)).toBe(0);
  });
});

describe('demotion of an owner (#89)', () => {
  it('T22.11 demoting an owner revokes their active agent tokens across all projects only: read tokens, a token already revoked and the tokens of others stay as they are', async () => {
    const demoted = await addMember('demoted@example.test');
    const other = await addMember('other@example.test');
    const agentA = created(await createApiToken(api, newToken(demoted, 'agent', projectId), NOW));
    const agentB = created(await createApiToken(api, newToken(demoted, 'agent', secondProjectId), NOW));
    const read = created(await createApiToken(api, newToken(demoted, 'read', projectId), NOW));
    const already = created(await createApiToken(api, newToken(demoted, 'agent', secondProjectId), NOW));
    const others = created(await createApiToken(api, newToken(other, 'agent', projectId), NOW));
    const earlier = new Date('2026-11-01T00:00:00.000Z');
    await sql.query('UPDATE api_tokens SET revoked_at = $1 WHERE id = $2', [earlier, already.id]);
    expect((await countActiveApiTokensByCreator(api)).get(demoted)).toEqual({ active: 3, agent: 2 });

    await createDb(db.pool('api')).transaction(async (tx) => {
      await lockMember(tx, demoted);
      await setMemberRole(tx, demoted, 'member', NOW);
    });

    expect(await revokedAtOf(agentA.id)).toEqual(NOW);
    expect(await revokedAtOf(agentB.id)).toEqual(NOW);
    expect(await revokedAtOf(read.id)).toBeNull();
    expect(await revokedAtOf(already.id)).toEqual(earlier);
    expect(await revokedAtOf(others.id)).toBeNull();
    expect((await countActiveApiTokensByCreator(api)).get(demoted)).toEqual({ active: 1, agent: 0 });

    // Back to owner: nothing comes back.
    await createDb(db.pool('api')).transaction(async (tx) => {
      await lockMember(tx, demoted);
      await setMemberRole(tx, demoted, 'owner', NOW);
    });
    expect(await revokedAtOf(agentA.id)).toEqual(NOW);
    expect(await revokedAtOf(agentB.id)).toEqual(NOW);
  });

  it('T22.11 owner to owner revokes nothing', async () => {
    const owner = await addMember('stays-owner@example.test');
    const agent = created(await createApiToken(api, newToken(owner), NOW));
    await createDb(db.pool('api')).transaction(async (tx) => {
      await lockMember(tx, owner);
      await setMemberRole(tx, owner, 'owner', NOW);
    });
    expect(await revokedAtOf(agent.id)).toBeNull();
  });

  it('T22.11 a member gets no token: forbidden_role, without a row', async () => {
    const member = await addMember('plain-member@example.test');
    await sql.query(`UPDATE members SET role = 'member' WHERE id = $1`, [member]);
    expect(await createApiToken(api, newToken(member), NOW)).toEqual({ refusal: 'forbidden_role' });
    expect(await createApiToken(api, newToken(member, 'read'), NOW)).toEqual({ refusal: 'forbidden_role' });
    expect(await activeTokensOf(member)).toBe(0);
  });

  it('T22.11 creation of an agent token first, demotion waiting on the member: the new token is revoked by the demotion', async () => {
    const member = await addMember('race-c@example.test');
    const creationHolds = gate();
    const createdGate = gate();
    const creating = createDb(db.pool('api')).transaction(async (tx) => {
      const result = await createApiToken(tx, newToken(member), NOW);
      createdGate.open();
      await creationHolds.promise;
      return result;
    });
    await createdGate.promise;
    const demoting = createDb(db.pool('worker')).transaction(async (tx) => {
      await lockMember(tx, member);
      await setMemberRole(tx, member, 'member', NOW);
    });
    await someoneWaitsOnALock();
    creationHolds.open();
    const token = created(await creating);
    await demoting;
    expect(await revokedAtOf(token.id)).toEqual(NOW);
    expect(await activeTokensOf(member)).toBe(0);
  });

  it('T22.11 demotion first, creation waiting on the member: the creation is refused (forbidden_role), without a row', async () => {
    const member = await addMember('race-d@example.test');
    const demotionHolds = gate();
    const demoted = gate();
    const demoting = createDb(db.pool('api')).transaction(async (tx) => {
      await lockMember(tx, member);
      await setMemberRole(tx, member, 'member', NOW);
      demoted.open();
      await demotionHolds.promise;
    });
    await demoted.promise;
    const creating = createDb(db.pool('worker')).transaction((tx) => createApiToken(tx, newToken(member), NOW));
    await someoneWaitsOnALock();
    demotionHolds.open();
    await demoting;
    expect(await creating).toEqual({ refusal: 'forbidden_role' });
    const { rows } = await sql.query<{ n: number }>('SELECT count(*)::int AS n FROM api_tokens WHERE created_by = $1', [
      member,
    ]);
    expect(rows[0]?.n).toBe(0);
  });
});

describe('last_used_at (#88)', () => {
  it('T22.8 is written at the first use, then at most once a minute; never for a revoked token', async () => {
    const member = await addMember('agent@example.test');
    const token = created(await createApiToken(api, newToken(member), NOW));
    const lastUsed = async () =>
      (await sql.query<{ last_used_at: Date | null }>('SELECT last_used_at FROM api_tokens WHERE id = $1', [token.id]))
        .rows[0]?.last_used_at;

    expect(await touchApiToken(api, token.id, NOW)).toBe(true);
    expect(await lastUsed()).toEqual(NOW);
    const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
    expect(await touchApiToken(api, token.id, later(59))).toBe(false);
    expect(await lastUsed()).toEqual(NOW);
    expect(await touchApiToken(api, token.id, later(60))).toBe(true);
    expect(await lastUsed()).toEqual(later(60));

    await sql.query('UPDATE api_tokens SET revoked_at = $1 WHERE id = $2', [later(61), token.id]);
    expect(await touchApiToken(api, token.id, later(600))).toBe(false);
    expect(await lastUsed()).toEqual(later(60));
  });

  it('T22.13 is written at once, within the minute, when the MCP server of the project was renamed since the last use (#131)', async () => {
    const member = await addMember('rename@example.test');
    const token = created(await createApiToken(api, newToken(member), NOW));
    const lastUsed = async () =>
      (await sql.query<{ last_used_at: Date | null }>('SELECT last_used_at FROM api_tokens WHERE id = $1', [token.id]))
        .rows[0]?.last_used_at;
    const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

    expect(await touchApiToken(api, token.id, NOW)).toBe(true);
    await sql.query('UPDATE projects SET mcp_server_name_changed_at = $1 WHERE id = $2', [later(10), projectId]);
    expect(await touchApiToken(api, token.id, later(20))).toBe(true);
    expect(await lastUsed()).toEqual(later(20));
    // Once written after the rename, the minute applies again.
    expect(await touchApiToken(api, token.id, later(30))).toBe(false);
    expect(await lastUsed()).toEqual(later(20));
    await sql.query('UPDATE projects SET mcp_server_name_changed_at = NULL WHERE id = $1', [projectId]);
  });
});
