import type { Executor } from '@gitaudience/db';
import {
  countActiveApiTokensByCreator,
  findValidInvitationByTokenHash,
  type InvitationRow,
  type MemberRow,
  readActiveMembers,
  readPendingInvitations,
} from '@gitaudience/db/auth/read';
import {
  createInvitation,
  lockMember,
  removeMember,
  revokeInvitation,
  setMemberRole,
} from '@gitaudience/db/auth/write';
import {
  type ApiEnv,
  authRules,
  DomainError,
  type InvitationCreate,
  type InvitationView,
  invitationViewSchema,
  type MemberListView,
  type MemberRole,
  memberListViewSchema,
} from '@gitaudience/shared';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { MailOutbox } from '../infra/mail/mail.module.js';
import { CLOCK, DB, ENV } from '../infra/tokens.js';
import { invitationEmail } from './emails.js';
import { LoginSecrets } from './secrets.js';

function invitationView(invitation: InvitationRow): InvitationView {
  return invitationViewSchema.parse({
    id: invitation.id,
    email: invitation.email,
    role: invitation.role,
    expiresAt: invitation.expiresAt.toISOString(),
  });
}

/** The link of an invitation: the login screen of the console, which fills in the address. */
export function invitationLink(publicUrl: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, '')}/login?invitation=${encodeURIComponent(token)}`;
}

/**
 * Members of the instance (fiche 10, model §2.1): invitations (7 days, the
 * email sent by the api itself), role changes (read again at the next
 * request), removals (sessions deleted). The root member (`ROOT_EMAIL`) can
 * be neither removed nor demoted: `root_member_protected`.
 */
@Injectable()
export class MembersService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENV) private readonly env: Pick<ApiEnv, 'PUBLIC_URL'>,
    @Inject(LoginSecrets) private readonly secrets: LoginSecrets,
    @Optional() @Inject(MailOutbox) private readonly outbox?: MailOutbox,
  ) {}

  async invite(invitedBy: MemberRow, input: InvitationCreate): Promise<InvitationView> {
    if (this.outbox === undefined) throw new DomainError('demo_read_only');
    const now = this.clock.now();
    const token = this.secrets.newToken();
    const invitation = await this.uow.run(({ tx }) =>
      createInvitation(
        tx,
        {
          email: input.email,
          role: input.role,
          invitedBy: invitedBy.id,
          tokenHash: this.secrets.tokenHash(token),
          expiresAt: new Date(now.getTime() + authRules.invitationTtlMs),
        },
        now,
      ),
    );
    this.outbox.deliverLater(
      invitationEmail(input.email, invitationLink(this.env.PUBLIC_URL, token), input.locale),
      'invitation',
    );
    return invitationView(invitation);
  }

  /** Réglages › Membres (fiche 22): the active members, the root first, then the pending invitations. */
  async list(): Promise<MemberListView> {
    const [members, invitations, tokens] = await Promise.all([
      readActiveMembers(this.db),
      readPendingInvitations(this.db, this.clock.now()),
      countActiveApiTokensByCreator(this.db),
    ]);
    return memberListViewSchema.parse({
      members: members.map(({ id, email, role, isRoot }) => ({
        id,
        email,
        role,
        isRoot,
        activeTokens: tokens.get(id)?.active ?? 0,
        activeAgentTokens: tokens.get(id)?.agent ?? 0,
      })),
      invitations: invitations.map(invitationView),
    });
  }

  async revokeInvitation(id: number): Promise<void> {
    const now = this.clock.now();
    const revoked = await this.uow.run(({ tx }) => revokeInvitation(tx, id, now));
    if (!revoked) throw new DomainError('not_found');
  }

  /** The address an invitation link fills in; `not_found` for an unknown, used, revoked or expired link. */
  async invitationAddress(token: string): Promise<{ email: string }> {
    const invitation = await findValidInvitationByTokenHash(this.db, this.secrets.tokenHash(token), this.clock.now());
    if (invitation === null) throw new DomainError('not_found');
    return { email: invitation.email };
  }

  /** A role change; demoting an owner revokes its agent tokens in the same transaction (#89). */
  async changeRole(memberId: number, role: MemberRole): Promise<void> {
    const now = this.clock.now();
    await this.uow.run(async ({ tx }) => {
      const member = await lockMember(tx, memberId);
      if (member === null || member.status !== 'active') throw new DomainError('not_found');
      if (member.isRoot && role !== 'owner') throw new DomainError('root_member_protected');
      await setMemberRole(tx, memberId, role, now);
    });
  }

  async remove(memberId: number): Promise<void> {
    const now = this.clock.now();
    await this.uow.run(async ({ tx }) => {
      const member = await lockMember(tx, memberId);
      if (member === null) throw new DomainError('not_found');
      if (member.isRoot) throw new DomainError('root_member_protected');
      await removeMember(tx, memberId, now);
    });
  }
}
