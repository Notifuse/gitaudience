import { listTargetProfiles } from '@gitaudience/db/config/read';
import {
  archiveTargetProfile,
  createTargetProfile,
  publishConfigDraft,
  saveConfigDraft,
  updateTargetProfile,
} from '@gitaudience/db/config/write';
import { worldConfig, worldP1V2Description, worldProfiles } from '../world/config.js';
import { rootMemberId } from './instance.js';
import { requirePrimaryProjectId } from './repos.js';
import { runTx, type WriterStep } from './step.js';

export const configTeamStep: WriterStep = {
  step: 8,
  fiche: '16',
  name: 'config v2 and target profiles',
  async run(ctx) {
    const { db, world, jobs } = ctx;
    const tx = runTx(ctx);
    const projectId = await requirePrimaryProjectId(db, world);
    const owner = await rootMemberId(db, world);
    const profileId = async (name: string) => {
      const profile = (await listTargetProfiles(db, projectId)).find((item) => item.name === name);
      if (profile === undefined) throw new Error(`no target profile ${name} in the base`);
      return profile.id;
    };

    const { configV2: v2At, p1V2, p3Archived, p4Created } = world.timeline;
    const draftRevision = await tx((t) => saveConfigDraft(t, projectId, { draft: worldConfig(world, 2) }, v2At));
    const published = await tx((t) =>
      publishConfigDraft(t, jobs, projectId, { publishedBy: owner, draftRevision }, v2At),
    );
    if (published.version !== 2 || published.revisedProfiles.length !== 1) {
      throw new Error(`the configuration v2 of the world reduced ${published.revisedProfiles.length} profile(s)`);
    }

    const p1 = await profileId(worldProfiles.p1.name);
    await tx((t) =>
      updateTargetProfile(
        t,
        jobs,
        projectId,
        { id: p1, profile: { ...worldProfiles.p1, description: worldP1V2Description }, publishedBy: owner },
        p1V2,
      ),
    );
    const p3 = await profileId(worldProfiles.p3.name);
    await tx((t) => archiveTargetProfile(t, jobs, projectId, p3, p3Archived));
    await tx((t) =>
      createTargetProfile(t, jobs, projectId, { profile: worldProfiles.p4, publishedBy: owner }, p4Created),
    );
  },
};
