import type { MemberListView, MemberRole } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input, Select, Skeleton } from 'antd';
import { type FormEvent, useState } from 'react';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { errorText, muted, pillNeutral, pillOk, small } from '../../components/ui.js';
import { type RoleChangeConfirmation, roleChangeConfirmation } from '../../members/demotion.js';
import { aboutQuery, membersQuery, refreshMembers } from '../../projects/queries.js';
import { isDemoMode } from '../../projects/tabs.js';
import { Banner } from '../onboarding/ui.js';
import {
  ConfirmDialog,
  consoleLocale,
  memberRow,
  SettingsBoxTitle,
  SettingsLayout,
  SettingsPageHeader,
  settingsCard,
  settingsShell,
  useRefusal,
} from './ui.js';

type MemberRow = MemberListView['members'][number];

/**
 * Settings › Users (`/settings/users` or `/p/:slug/settings/users`, fiches 10 & 22, T22.12; formerly Members):
 * Active members and pending invitations across all projects. Token counts and
 * demotion/removal revocations apply across all projects of the instance.
 */
export function SettingsUsersPage() {
  const { t, i18n } = useLingui();
  const locale = consoleLocale(i18n.locale);
  const refusal = useRefusal();
  const queryClient = useQueryClient();

  const me = useQuery(meQuery);
  const about = useQuery(aboutQuery);
  const list = useQuery(membersQuery);
  const isOwner = me.data?.role === 'owner';
  const isDemo = isDemoMode(null, about.data);

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<MemberRole>('member');
  const [demoteConfirm, setDemoteConfirm] = useState<{
    member: MemberRow;
    confirmation: Exclude<RoleChangeConfirmation, { kind: 'none' }>;
  } | null>(null);
  const [removeTarget, setRemoveTarget] = useState<MemberRow | null>(null);
  const [revokeInvTarget, setRevokeInvTarget] = useState<{ id: number; email: string } | null>(null);
  const [roleError, setRoleError] = useState<unknown>(null);

  const invite = useMutation({
    mutationFn: () => api.invite(inviteEmail.trim(), inviteRole, locale),
    onSuccess: async () => {
      setInviteEmail('');
      await refreshMembers(queryClient);
    },
  });

  const changeRole = useMutation({
    mutationFn: ({ id, role }: { id: number; role: MemberRole }) => api.changeRole(id, role),
    onMutate: () => setRoleError(null),
    onSuccess: async () => {
      await Promise.all([refreshMembers(queryClient), queryClient.invalidateQueries({ queryKey: meQuery.queryKey })]);
    },
    onError: setRoleError,
  });

  const removeMember = useMutation({
    mutationFn: (id: number) => api.removeMember(id),
    onSuccess: () => refreshMembers(queryClient),
  });

  const revokeInvitation = useMutation({
    mutationFn: (id: number) => api.revokeInvitation(id),
    onSuccess: () => refreshMembers(queryClient),
  });

  const submitInvite = (event: FormEvent) => {
    event.preventDefault();
    if (inviteEmail.trim() === '' || invite.isPending) return;
    invite.mutate();
  };

  const handleRoleChange = (member: MemberRow, nextRole: MemberRole) => {
    const confirmation = roleChangeConfirmation(member, nextRole, me.data?.id);
    if (confirmation.kind === 'none') {
      changeRole.mutate({ id: member.id, role: nextRole });
    } else {
      setDemoteConfirm({ member, confirmation });
    }
  };

  const members = list.data?.members ?? [];
  const invitations = list.data?.invitations ?? [];
  const address = demoteConfirm?.member.email ?? '';

  return (
    <SettingsLayout active="users">
      <main className={settingsShell}>
        <SettingsPageHeader
          title={<Trans>Users</Trans>}
          subtitle={<Trans>Roles and active MCP token counts apply across all projects of this instance.</Trans>}
        />

        {isDemo ? (
          <Banner kind="info">
            <span className={small}>
              <Trans>Users cannot be modified on this demonstration instance.</Trans>
            </span>
          </Banner>
        ) : null}

        <section className={`${settingsCard} flex flex-col gap-3.5`}>
          {roleError !== null ? (
            <Banner kind="warn">
              <span className={small}>{refusal(roleError)}</span>
            </Banner>
          ) : null}

          {list.isPending ? (
            <Skeleton active />
          ) : (
            <div className="flex flex-col gap-2">
              {members.map((member) => {
                const isSelf = member.id === me.data?.id;
                return (
                  <div key={member.id} className={memberRow}>
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-2 font-medium text-base-content">
                        <span>{member.email}</span>
                        {isSelf ? (
                          <span className={pillOk}>
                            <Trans>You</Trans>
                          </span>
                        ) : null}
                        {member.activeAgentTokens > 0 ? (
                          <span className={pillNeutral}>
                            <Plural
                              value={member.activeAgentTokens}
                              one="# active agent token across all projects"
                              other="# active agent tokens across all projects"
                            />
                          </span>
                        ) : null}
                      </span>
                      <span className={`${small} ${muted}`}>
                        {member.role === 'owner' ? <Trans>Owner</Trans> : <Trans>Member</Trans>}
                      </span>
                    </span>

                    <span className="flex items-center gap-2">
                      {isOwner && !isDemo ? (
                        <>
                          <Select
                            size="small"
                            aria-label={t`Role of ${member.email}`}
                            value={member.role}
                            disabled={changeRole.isPending}
                            onChange={(nextRole: MemberRole) => handleRoleChange(member, nextRole)}
                            className="w-[120px]"
                            options={[
                              { value: 'owner', label: t`Owner` },
                              { value: 'member', label: t`Member` },
                            ]}
                          />
                          {isSelf ? null : (
                            <Button size="small" danger onClick={() => setRemoveTarget(member)}>
                              <Trans>Remove</Trans>
                            </Button>
                          )}
                        </>
                      ) : null}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {isOwner && !isDemo ? (
          <section className={`${settingsCard} flex flex-col gap-3.5`}>
            <SettingsBoxTitle
              title={<Trans>Invite a user</Trans>}
              description={<Trans>Invited users gain access to all finished projects on this instance.</Trans>}
            />

            <form onSubmit={submitInvite} className="flex max-w-[600px] flex-wrap items-center gap-2">
              <Input
                type="email"
                className="min-w-[220px] flex-1"
                placeholder="teammate@company.com"
                aria-label={t`Email address to invite`}
                value={inviteEmail}
                onChange={(event) => {
                  setInviteEmail(event.target.value);
                  invite.reset();
                }}
              />
              <Select
                aria-label={t`Role`}
                value={inviteRole}
                onChange={(role: MemberRole) => setInviteRole(role)}
                className="w-[130px]"
                options={[
                  { value: 'member', label: t`Member` },
                  { value: 'owner', label: t`Owner` },
                ]}
              />
              <Button
                type="primary"
                htmlType="submit"
                disabled={inviteEmail.trim() === '' || invite.isPending}
                loading={invite.isPending}
              >
                <Trans>Send invitation</Trans>
              </Button>
            </form>

            {invite.isError ? (
              <span role="alert" className={errorText}>
                {refusal(invite.error)}
              </span>
            ) : null}

            {invitations.length > 0 ? (
              <div className="flex flex-col gap-2 pt-1">
                <span className={`${small} font-medium text-base-content/70`}>
                  <Trans>Pending invitations</Trans>
                </span>
                {invitations.map((inv) => (
                  <div key={inv.id} className={memberRow}>
                    <span className="flex flex-col">
                      <span className="font-medium text-base-content">{inv.email}</span>
                      <span className={`${small} ${muted}`}>
                        {inv.role === 'owner' ? <Trans>Owner</Trans> : <Trans>Member</Trans>}
                      </span>
                    </span>
                    <Button size="small" danger onClick={() => setRevokeInvTarget({ id: inv.id, email: inv.email })}>
                      <Trans>Revoke</Trans>
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Demotion confirmation preserving T22.12 exact strings + multi-project scope */}
        {demoteConfirm === null ? null : (
          <ConfirmDialog
            title={t`Make ${address} a member?`}
            lines={[
              demoteConfirm.confirmation.kind === 'self' ? (
                <Trans key="self-loss">
                  You will lose owner permissions across all projects (projects, configuration, review and settings).
                </Trans>
              ) : (
                <Trans key="other-loss">This person will lose owner permissions across all projects.</Trans>
              ),
              ...(demoteConfirm.confirmation.agentTokens > 0
                ? [
                    demoteConfirm.confirmation.kind === 'self' ? (
                      <Plural
                        key="self-tokens"
                        value={demoteConfirm.confirmation.agentTokens}
                        one="Your agent-scope MCP token will be revoked."
                        other="Your # agent-scope MCP tokens will be revoked."
                      />
                    ) : (
                      <Plural
                        key="other-tokens"
                        value={demoteConfirm.confirmation.agentTokens}
                        one="Their agent-scope MCP token will be revoked."
                        other="Their # agent-scope MCP tokens will be revoked."
                      />
                    ),
                  ]
                : []),
            ]}
            action={t`Make member`}
            onConfirm={() => changeRole.mutateAsync({ id: demoteConfirm.member.id, role: 'member' })}
            onClose={() => setDemoteConfirm(null)}
          />
        )}

        {removeTarget === null ? null : (
          <ConfirmDialog
            title={t`Remove ${removeTarget.email}?`}
            lines={[t`Their sessions and all their MCP tokens across all projects will be revoked immediately.`]}
            action={t`Remove`}
            onConfirm={() => removeMember.mutateAsync(removeTarget.id)}
            onClose={() => setRemoveTarget(null)}
          />
        )}

        {revokeInvTarget === null ? null : (
          <ConfirmDialog
            title={t`Revoke invitation for ${revokeInvTarget.email}?`}
            lines={[t`The invitation link will stop working immediately.`]}
            action={t`Revoke`}
            onConfirm={() => revokeInvitation.mutateAsync(revokeInvTarget.id)}
            onClose={() => setRevokeInvTarget(null)}
          />
        )}
      </main>
    </SettingsLayout>
  );
}
