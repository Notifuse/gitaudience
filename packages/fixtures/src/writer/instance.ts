import { findMemberByEmail } from '@gitaudience/db/auth/read';
import { publishInitialConfig, saveConfigDraft } from '@gitaudience/db/config/write';
import { setInstanceName } from '@gitaudience/db/instance/write';
import { lockProject, setProjectHighlightedReports, setProjectOnboardingStep } from '@gitaudience/db/projects/write';
import { ONBOARDING_DONE, ONBOARDING_PUBLISHED_STEP } from '@gitaudience/shared';
import { worldConfig, worldHighlightedReports, worldProfiles } from '../world/config.js';
import type { World } from '../world/types.js';
import { ensureFixtureProjects } from './repos.js';
import { runTx, type WriterStep } from './step.js';

const MINUTE_MS = 60 * 1000;

export async function rootMemberId(db: Parameters<typeof findMemberByEmail>[0], world: World): Promise<number> {
  const root = world.members.find((member) => member.isRoot);
  if (root === undefined) throw new Error('the world has no root member');
  const member = await findMemberByEmail(db, root.email);
  if (member === null) throw new Error('the root member is not written yet (members come first)');
  return member.id;
}

export const onboardingStep: WriterStep = {
  step: 1,
  fiche: '21',
  name: 'onboarding',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    await tx((t) => setInstanceName(t, world.instance.name, world.timeline.install));
    const projectIds = await ensureFixtureProjects(db, world, tx);
    const publishedAt = world.timeline.configV1;
    const drafted = new Date(publishedAt.getTime() - 10 * MINUTE_MS);
    const owner = await rootMemberId(db, world);
    for (const project of world.projects) {
      const projectId = projectIds.get(project.slug);
      if (projectId === undefined) throw new Error(`the project ${project.slug} was not written`);
      await tx((t) => setProjectHighlightedReports(t, projectId, worldHighlightedReports));
      const draftRevision = await tx((t) =>
        saveConfigDraft(
          t,
          projectId,
          {
            draft: { ...worldConfig(world, 1), draft_profiles: [worldProfiles.p1, worldProfiles.p2, worldProfiles.p3] },
            draftRevision: 0,
          },
          drafted,
        ),
      );
      await tx(async (t) => {
        await lockProject(t, projectId);
        await publishInitialConfig(t, jobs, projectId, { publishedBy: owner, draftRevision }, publishedAt);
        await setProjectOnboardingStep(t, projectId, ONBOARDING_PUBLISHED_STEP);
      });
      await tx((t) => setProjectOnboardingStep(t, projectId, ONBOARDING_DONE));
    }
  },
};
