import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findInvariantViolations } from './invariants.js';
import { runSeed } from './seed.js';
import { buildWorld } from './world/build.js';
import type { World } from './world/types.js';
import { RecordingJobSink } from './writer/jobs.js';
import { dailyPassesStep } from './writer/sync.js';
import { runWriter, writerSteps } from './writer/writer.js';

let db: TestDatabase;
let world: World;
const now = new Date('2026-11-18T00:00:00Z');
beforeAll(async () => {
  db = await createTestDatabase();
  ({ world } = await runSeed(createDb(db.pool('worker')), {
    scenario: 'dev',
    seed: 1,
    now,
    stage: 'full',
    people: 60,
    reset: false,
  }));
});
afterAll(async () => {
  await db.drop();
});
const gaps = () => findInvariantViolations(createDb(db.pool('worker')), { kind: 'generated', world });

describe('T23.6 exact generated stars', () => {
  it('dev 60 passes without altering public or historic counts', async () => {
    expect(await gaps()).toEqual([]);
    expect((await db.pool('superuser').query('SELECT count(*)::int AS n FROM excluded_people')).rows[0]?.n).toBe(3);
  });

  it('detects one additional lost star on each project repository, including the last incomplete pass', async () => {
    const sql = db.pool('superuser');
    const { rows } = await sql.query<{ id: number; full_name: string; status: string }>(
      `SELECT p.id, p.repo_full_name AS full_name,
              (SELECT status FROM sync_runs WHERE project_id = p.id AND kind = 'own_repo' ORDER BY started_at DESC, id DESC LIMIT 1) AS status
         FROM projects p ORDER BY p.id`,
    );
    expect(rows.map((row) => row.status).sort()).toEqual(['complete', 'incomplete']);
    for (const repo of rows) {
      const changed = await sql.query<{ id: string }>(
        'UPDATE stars SET removed_at = $1 WHERE id = (SELECT id FROM stars WHERE project_id = $2 AND removed_at IS NULL ORDER BY id LIMIT 1) RETURNING id',
        [now, repo.id],
      );
      try {
        expect(changed.rowCount).toBe(1);
        expect(await gaps()).toContainEqual(
          expect.stringMatching(new RegExp(`repository ${repo.full_name}: missing active star`)),
        );
      } finally {
        await sql.query('UPDATE stars SET removed_at = NULL WHERE id = $1', [changed.rows[0]?.id]);
      }
    }
  });

  it('the real fixture writer writes no lot when the first lot fails', async () => {
    const fresh = await createTestDatabase();
    try {
      const base = buildWorld({ scenario: 'dev', seed: 1, now, people: 60 });
      const firstProject = base.projects[0];
      if (firstProject === undefined) throw new Error('no project');
      const repo = firstProject.ownRepo;
      const targetIndex = firstProject.personOffset + firstProject.personCount - 1;
      const incident = { projectRank: firstProject.rank, repo: repo.key, at: now, failedLot: 1 };
      const projects = base.projects.map((project, idx) =>
        idx === 0 ? { ...project, syncIncidents: [incident] } : project,
      );
      const world: World = {
        ...base,
        projects,
        syncIncidents: [incident],
        person: (i) =>
          i === targetIndex
            ? {
                ...base.person(i),
                goneAt: null,
                profileChange: null,
                ownStars: [{ repo: repo.key, starredAt: new Date(now.getTime() - 30 * 60_000), removedAt: null }],
              }
            : base.person(i),
      };
      const ctx = { db: createDb(fresh.pool('worker')), world, jobs: new RecordingJobSink() };
      await runWriter(
        ctx,
        writerSteps.filter((step) => step.step <= 3),
      );
      await dailyPassesStep.run(ctx);
      const { rows } = await fresh
        .pool('superuser')
        .query<{ n: number }>(
          'SELECT count(*)::int AS n FROM stars s JOIN people p ON p.id = s.person_id WHERE p.github_id = $1',
          [world.person(targetIndex).githubId],
        );
      expect(rows[0]?.n).toBe(0);
    } finally {
      await fresh.drop();
    }
  });
});
