import { createHash } from 'node:crypto';
import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed } from '../seed.js';
import { buildWorld } from '../world/build.js';

const now = new Date('2026-11-18T00:00:00.000Z');

const databases: TestDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

describe('the part of fiche 22 in the writer (fiche 23, step 1)', () => {
  it('writes the agent token of each project and the read token of the primary project as AuthModule does: hash and prefix, never the token', async () => {
    const db = await createTestDatabase();
    databases.push(db);
    await runSeed(createDb(db.pool('worker')), { scenario: 'dev', seed: 1, now, stage: 'full', reset: false });
    const world = buildWorld({ scenario: 'dev', seed: 1, now, stage: 'full' });
    const sql = db.pool('superuser');

    const { rows } = await sql.query(
      `SELECT p.slug AS project_slug, t.name, t.prefix, t.hash, t.scope, t.created_at, t.last_used_at, t.revoked_at, m.email AS created_by
         FROM api_tokens t
         JOIN projects p ON p.id = t.project_id
         JOIN members m ON m.id = t.created_by
         ORDER BY t.created_at, t.id`,
    );
    const owner = world.members.find((member) => member.key === 'owner');
    const slugByRank = new Map(world.projects.map((project) => [project.rank, project.slug]));
    const ordered = [...world.tokens].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    expect(rows).toEqual(
      ordered.map((token) => ({
        project_slug: slugByRank.get(token.projectRank),
        name: token.name,
        prefix: token.secret.slice(0, 12),
        hash: createHash('sha256').update(token.secret).digest('hex'),
        scope: token.scope,
        created_at: token.createdAt,
        last_used_at: null,
        revoked_at: null,
        created_by: owner?.email,
      })),
    );
    expect(rows.map((row) => [row.project_slug, row.scope])).toEqual([
      ['orbit', 'agent'],
      ['beacon', 'agent'],
      ['orbit', 'read'],
    ]);
    for (const token of world.tokens) expect(JSON.stringify(rows)).not.toContain(token.secret);
  });
});
