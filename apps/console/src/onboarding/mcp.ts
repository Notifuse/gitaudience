import { type ApiTokenView, mcpServerNameSchema } from '@gitaudience/shared';

/**
 * The command of step 6 (fiche 21, #108, #117): `claude mcp add -s user --transport http
 * <mcp_server_name> <PUBLIC_URL>/mcp --header "Authorization: Bearer <token>"`,
 * on two lines.
 */
export function mcpCommand(serverName: string, publicUrl: string, token: string): string {
  return `claude mcp add -s user --transport http ${serverName} ${publicUrl}/mcp \\\n  --header "Authorization: Bearer ${token}"`;
}

/** Checks `projects.mcp_server_name` (<= 56 chars, no `__`). */
export function validMcpServerName(name: string): boolean {
  return mcpServerNameSchema.safeParse(name).success;
}

/** The last active `agent` token of the project, null when none. */
export function agentTokenFollowed(tokens: readonly ApiTokenView[]): ApiTokenView | null {
  const agents = tokens.filter((token) => token.scope === 'agent');
  if (agents.length === 0) return null;
  return agents.reduce((latest, token) =>
    token.createdAt > latest.createdAt || (token.createdAt === latest.createdAt && token.id > latest.id)
      ? token
      : latest,
  );
}

export function tokenToReplace(createdId: number | null, tokens: readonly ApiTokenView[]): number | null {
  return createdId ?? agentTokenFollowed(tokens)?.id ?? null;
}
