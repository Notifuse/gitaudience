import type { MemberRole } from '@gitaudience/shared';

export type RoleChangeConfirmation =
  | { kind: 'none' }
  | { kind: 'self'; agentTokens: number }
  | { kind: 'other'; agentTokens: number };

export function roleChangeConfirmation(
  member: { id: number; role: MemberRole; activeAgentTokens: number },
  next: MemberRole,
  meId: number | undefined,
): RoleChangeConfirmation {
  if (next !== 'member') return { kind: 'none' };
  if (member.id === meId) return { kind: 'self', agentTokens: member.activeAgentTokens };
  if (member.role === 'owner' && member.activeAgentTokens > 0) {
    return { kind: 'other', agentTokens: member.activeAgentTokens };
  }
  return { kind: 'none' };
}
