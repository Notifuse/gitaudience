import { createDb } from '@gitaudience/db';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runSeed } from '../seed.js';
import { buildWorld, worldProjectPeople } from '../world/build.js';
import { writerSteps } from './writer.js';

const now = new Date('2026-11-18T00:00:00.000Z');

const databases: TestDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.drop()));
});

describe('the part of fiche 11 in the writer (fiche 23, step 2)', () => {
  it('writes the projects and their compare_repos as the api adds them and github.repo_lookup completes them; no GitHub App', async () => {
    const db = await createTestDatabase();
    databases.push(db);
    const result = await runSeed(
      createDb(db.pool('worker')),
      {
        scenario: 'dev',
        seed: 1,
        now,
        stage: 'full',
        reset: false,
      },
      writerSteps.filter((step) => step.step <= 2),
    );
    const world = buildWorld({ scenario: 'dev', seed: 1, now, stage: 'full' });
    const sql = db.pool('superuser');

    const { rows: projectRows } = await sql.query(
      `SELECT p.slug, p.repo_full_name, p.repo_owner_github_id::text AS owner_github_id,
              p.stargazer_count_api, p.created_at, p.mcp_server_name,
              g.github_id::text AS catalog_github_id, g.full_name AS catalog_full_name, g.description, g.topics,
              g.stargazer_count, g.meta_updated_at
         FROM projects p JOIN github_repos g ON g.id = p.github_repo_id ORDER BY p.id`,
    );
    expect(projectRows).toHaveLength(world.projects.length);
    for (const [idx, project] of world.projects.entries()) {
      const row = projectRows[idx];
      const repo = project.ownRepo;
      expect(row.slug).toBe(project.slug);
      expect(row.repo_full_name).toBe(repo.fullName);
      expect(row.owner_github_id).toBe(String(project.ownerGithubId));
      expect(row.mcp_server_name).toBe(project.mcpServerName);
      expect(row.catalog_github_id).toBe(String(repo.githubId));
      expect(row.catalog_full_name).toBe(repo.fullName);
      expect(row.description).toBe(repo.description);
      expect(row.topics).toEqual([...new Set(repo.topics)].sort());
      expect(row.meta_updated_at).toEqual(repo.addedAt);
      let active = 0;
      for (const person of worldProjectPeople(world, project)) {
        for (const star of person.ownStars) {
          if (star.repo !== repo.key || star.starredAt > repo.addedAt) continue;
          if (star.removedAt === null || star.removedAt > repo.addedAt) active += 1;
        }
      }
      expect(row.stargazer_count_api).toBe(repo.stargazerCountApi ?? active);
      expect(row.stargazer_count).toBe(row.stargazer_count_api);
    }

    const { rows: compares } = await sql.query(
      `SELECT p.slug AS project_slug, c.full_name, c.github_id::text AS github_id,
              g.github_id::text AS catalog_github_id, g.stargazer_count
         FROM compare_repos c
         JOIN projects p ON p.id = c.project_id
         JOIN github_repos g ON g.id = c.github_repo_id
         ORDER BY p.id, c.id`,
    );
    const expectedCompares = world.projects.flatMap((project) =>
      [...project.compareRepos]
        .sort((a, b) => a.addedAt.getTime() - b.addedAt.getTime() || a.key.localeCompare(b.key))
        .map((repo) => ({
          project_slug: project.slug,
          full_name: repo.fullName,
          github_id: String(repo.githubId),
          catalog_github_id: String(repo.githubId),
          stargazer_count: world.catalog.byGithubId(repo.githubId)?.stargazerCount,
        })),
    );
    expect(compares).toEqual(expectedCompares);

    const { rows: counts } = await sql.query(
      `SELECT (SELECT count(*)::int FROM github_apps) AS apps, (SELECT count(*)::int FROM github_installations) AS installations,
              (SELECT count(*)::int FROM alerts) AS alerts`,
    );
    expect(counts).toEqual([{ apps: 0, installations: 0, alerts: 0 }]);
    expect(result.steps).toContain('2:repos');
  });
});
