import type { Executor } from '@gitaudience/db';
import { upsertRepoMetadata } from '@gitaudience/db/catalog/write';
import { repoOwner } from '@gitaudience/db/github/read';
import { addCompareRepo, recordCompareRepoLookup } from '@gitaudience/db/github/write';
import { readProjects } from '@gitaudience/db/projects/read';
import { createProject } from '@gitaudience/db/projects/write';
import { worldProjectPeople } from '../world/build.js';
import { worldHighlightedReports } from '../world/config.js';
import type { World, WorldProject, WorldRepo } from '../world/types.js';
import { type RunTx, runTx, type WriterStep } from './step.js';

export function publicStarCount(world: World, project: WorldProject, repo: WorldRepo, at: Date): number {
  if (repo.mode === 'compare') return world.catalog.byGithubId(repo.githubId)?.stargazerCount ?? 0;
  if (repo.stargazerCountApi !== null) return repo.stargazerCountApi;
  let active = 0;
  for (const person of worldProjectPeople(world, project)) {
    for (const star of person.ownStars) {
      if (star.repo !== repo.key || star.starredAt > at) continue;
      if (star.removedAt === null || star.removedAt > at) active += 1;
    }
  }
  return active;
}

/** Ensures every project of the world exists in `projects` (step 1) and returns `slug -> projectId`. */
export async function ensureFixtureProjects(
  db: Executor,
  world: World,
  tx: RunTx = (fn) => db.transaction(fn),
): Promise<Map<string, number>> {
  const existing = await readProjects(db);
  const ids = new Map<string, number>(existing.map((row) => [row.slug, row.id]));
  for (const project of world.projects) {
    if (ids.has(project.slug)) continue;
    const repo = project.ownRepo;
    const stargazerCount = publicStarCount(world, project, repo, repo.addedAt);
    const created = await tx(async (t) => {
      const githubRepoId = await upsertRepoMetadata(
        t,
        {
          githubId: repo.githubId,
          fullName: repo.fullName,
          description: repo.description,
          topics: repo.topics,
          stargazerCount,
        },
        repo.addedAt,
      );
      return createProject(
        t,
        {
          slug: project.slug,
          githubRepoId,
          repoOwnerGithubId: project.ownerGithubId,
          repoOwnerLogin: repoOwner(repo.fullName),
          repoFullName: repo.fullName,
          stargazerCountApi: stargazerCount,
          aiGoals: ['customers'],
          mcpServerName: project.mcpServerName,
          highlightedReports: worldHighlightedReports,
        },
        repo.addedAt,
      );
    });
    ids.set(project.slug, created.id);
  }
  return ids;
}

/** Returns the database id of the world's primary project. */
export async function requirePrimaryProjectId(db: Executor, world: World): Promise<number> {
  const primary = world.projects.find((project) => project.primary) ?? world.projects[0];
  if (primary === undefined) throw new Error('the world has no project');
  const rows = await readProjects(db);
  const found = rows.find((row) => row.slug === primary.slug);
  if (found === undefined) throw new Error(`the primary project ${primary.slug} was not written`);
  return found.id;
}

export const reposStep: WriterStep = {
  step: 2,
  fiche: '11',
  name: 'repos',
  async run(ctx) {
    const { db, world } = ctx;
    const tx = runTx(ctx);
    const ids = await ensureFixtureProjects(db, world, tx);
    for (const project of world.projects) {
      const projectId = ids.get(project.slug);
      if (projectId === undefined) throw new Error(`the project ${project.slug} was not written`);
      const ordered = [...project.compareRepos].sort(
        (a, b) => a.addedAt.getTime() - b.addedAt.getTime() || a.key.localeCompare(b.key),
      );
      for (const repo of ordered) {
        const stargazerCount = publicStarCount(world, project, repo, repo.addedAt);
        const added = await tx((t) => addCompareRepo(t, projectId, { fullName: repo.fullName }, repo.addedAt));
        if (!added.created) throw new Error(`project ${project.slug} follows ${repo.fullName} twice`);
        await tx(async (t) => {
          const githubRepoId = await upsertRepoMetadata(
            t,
            {
              githubId: repo.githubId,
              fullName: repo.fullName,
              description: repo.description,
              topics: repo.topics,
              stargazerCount,
            },
            repo.addedAt,
          );
          const recorded = await recordCompareRepoLookup(t, added.id, {
            githubId: repo.githubId,
            githubRepoId,
            fullName: repo.fullName,
          });
          if (recorded.result !== 'recorded') throw new Error(`the lookup of ${repo.fullName} was not recorded`);
        });
      }
    }
  },
};
