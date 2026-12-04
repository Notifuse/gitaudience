import { findMemberByEmail, storedTokenHash } from '@gitaudience/db/auth/read';
import { createApiToken } from '@gitaudience/db/auth/write';
import { tokenDisplayPrefix } from '@gitaudience/shared';
import { ensureFixtureProjects } from './repos.js';
import { runTx, type WriterStep } from './step.js';

export const tokensStep: WriterStep = {
  step: 1,
  fiche: '22',
  name: 'tokens',
  async run(ctx) {
    const { db, world } = ctx;
    const tx = runTx(ctx);
    const projectIds = await ensureFixtureProjects(db, world, tx);
    const idsByRank = new Map<number, number>();
    for (const project of world.projects) {
      const id = projectIds.get(project.slug);
      if (id !== undefined) idsByRank.set(project.rank, id);
    }
    const tokens = [...world.tokens].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const token of tokens) {
      const projectId = idsByRank.get(token.projectRank);
      if (projectId === undefined) throw new Error(`a token of project ${token.projectRank} without its project`);
      const creator = world.members.find((member) => member.key === token.createdBy);
      if (creator === undefined) throw new Error('a token of the world without its member');
      await tx(async (t) => {
        const member = await findMemberByEmail(t, creator.email);
        if (member === null) throw new Error('the member of a token of the world was not written');
        const created = await createApiToken(
          t,
          {
            projectId,
            name: token.name,
            prefix: tokenDisplayPrefix(token.secret),
            hash: storedTokenHash(token.secret),
            scope: token.scope,
            createdBy: member.id,
          },
          token.createdAt,
        );
        if ('refusal' in created)
          throw new Error(`the member of a token of the world cannot create it: ${created.refusal}`);
      });
    }
  },
};
