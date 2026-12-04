import { findMemberByEmail } from '@gitaudience/db/auth/read';
import { openRun } from '@gitaudience/db/runs/write';
import { ONBOARDING_DONE } from '@gitaudience/shared';
import { makeGithubRepo, makeMember, makeProject } from '../factories/index.js';
import { BASE, ensureProjectPublished, NOW, person, projectIdBySlug, runSeed, type Scenario, TAG } from './seed-kit.js';

const scenarios: Record<string, Scenario> = {
  owner: async (db, email = '') => {
    const found = await findMemberByEmail(db, email);
    return { id: found?.id ?? (await makeMember(db, { email, role: 'owner' })).id };
  },
  people: async (db, count = '1', slug?: string) => {
    const projectId = await projectIdBySlug(db, slug);
    for (let index = 0; index < Number(count); index += 1) {
      await person(db, `mcp-${index}`, { projectId, name: `Mcp Person ${index} ${TAG}` }, index);
    }
    return { people: Number(count) };
  },
  // Another project on the same base (T22.15, T24.10): finished with its published configuration, or at `step`.
  'extra-project': async (db, name = 'extra', step = String(ONBOARDING_DONE)) => {
    const fullName = `acme-${TAG}/${name}`;
    const github = await makeGithubRepo(db, { fullName, githubId: 910_000_000 + BASE });
    const project = await makeProject(db, {
      slug: `${name}-${TAG}`,
      repoFullName: fullName,
      githubRepoId: github.id,
      repoGithubId: github.githubId,
      mcpServerName: `ga-${name}-${TAG}`,
      onboardingStep: Number(step),
    });
    // A finished project gets its published configuration (which also sets step 9); an unfinished one stays as is.
    if (Number(step) >= ONBOARDING_DONE) await ensureProjectPublished(db, project.id);
    return { fullName, slug: project.slug };
  },
  'running-repo': async (db) => {
    const fullName = `acme-${TAG}/running`;
    const github = await makeGithubRepo(db, { fullName, githubId: 900_000_000 + BASE });
    const project = await makeProject(db, {
      slug: `running-${TAG}`,
      repoFullName: fullName,
      githubRepoId: github.id,
      repoGithubId: github.githubId,
      mcpServerName: `ga-run-${TAG}`,
      onboardingStep: ONBOARDING_DONE,
    });
    await ensureProjectPublished(db, project.id);
    await db.transaction((tx) => openRun(tx, { projectId: project.id, kind: 'own_repo' }, NOW));
    return { fullName, slug: project.slug };
  },
};

await runSeed(scenarios);
