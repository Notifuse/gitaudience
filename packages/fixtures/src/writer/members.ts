import { storedTokenHash } from '@gitaudience/db/auth/read';
import {
  acceptInvitation,
  createInvitation,
  recordLogin,
  setMemberLocale,
  upsertRootMember,
} from '@gitaudience/db/auth/write';
import { runTx, type WriterStep } from './step.js';

const HOUR_MS = 3_600_000;
const INVITATION_TTL_MS = 7 * 24 * HOUR_MS;

/**
 * Step 1 of the timeline, part of fiche 10: the members, as AuthModule
 * writes them. The root member is the upsert of `ROOT_EMAIL` at the first
 * start of the api; each other member is invited by it an hour before
 * joining, then accepts at its first login. Each member then chooses its
 * language. No session nor code is written: they would only expire.
 */
export const membersStep: WriterStep = {
  step: 1,
  fiche: '10',
  name: 'members',
  async run(ctx) {
    const { world } = ctx;
    const tx = runTx(ctx);
    const root = world.members.find((member) => member.isRoot);
    if (root === undefined) throw new Error('the world has no root member');
    const owner = await tx((t) => upsertRootMember(t, root.email, root.createdAt));
    await tx(async (t) => {
      await setMemberLocale(t, owner.id, root.locale);
      await recordLogin(t, owner.id, root.createdAt);
    });
    const others = world.members
      .filter((member) => !member.isRoot)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    for (const member of others) {
      if (member.invitationToken === null) throw new Error('an invited member without invitation token');
      const invitedAt = new Date(member.createdAt.getTime() - HOUR_MS);
      const token = member.invitationToken;
      await tx((t) =>
        createInvitation(
          t,
          {
            email: member.email,
            role: member.role,
            invitedBy: owner.id,
            tokenHash: storedTokenHash(token),
            expiresAt: new Date(invitedAt.getTime() + INVITATION_TTL_MS),
          },
          invitedAt,
        ),
      );
      await tx(async (t) => {
        const joined = await acceptInvitation(t, member.email, member.createdAt);
        if (joined === null) throw new Error('the invitation of a member of the world was not accepted');
        await recordLogin(t, joined.id, member.createdAt);
        await setMemberLocale(t, joined.id, member.locale);
      });
    }
  },
};
