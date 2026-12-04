import { describe, expect, it } from 'vitest';
import { agentTokenFollowed, mcpCommand, tokenToReplace, validMcpServerName } from './mcp.js';

describe('step 6 « Agent MCP » (v17, fiche 21, #108, #117)', () => {
  it('T21.18 formats claude mcp add with project server name and PUBLIC_URL/mcp', () => {
    expect(mcpCommand('gitaudience-orbit', 'https://audience.example.com', 'ga_live_abc')).toBe(
      'claude mcp add -s user --transport http gitaudience-orbit https://audience.example.com/mcp \\\n  --header "Authorization: Bearer ga_live_abc"',
    );
  });

  it('T21.18 validates v17 56-char limit and rejects __ or leading hyphen', () => {
    expect(validMcpServerName('gitaudience-orbit')).toBe(true);
    expect(validMcpServerName('a'.repeat(56))).toBe(true);
    expect(validMcpServerName('a'.repeat(57))).toBe(false);
    expect(validMcpServerName('a__b')).toBe(false);
    expect(validMcpServerName('-ga')).toBe(false);
    expect(validMcpServerName('')).toBe(false);
  });

  it('T21.18 picks latest active agent token and resolves replacement id', () => {
    const token = (id: number, scope: 'agent' | 'read', createdAt: string) => ({
      id,
      name: 'x',
      prefix: `ga_live_${id}`,
      scope,
      createdAt,
      lastUsedAt: null,
    });
    const tokens = [
      token(1, 'agent', '2026-11-25T10:00:00.000Z'),
      token(3, 'read', '2026-11-25T12:00:00.000Z'),
      token(2, 'agent', '2026-11-25T11:00:00.000Z'),
    ];
    expect(agentTokenFollowed(tokens)?.id).toBe(2);
    expect(tokenToReplace(null, tokens)).toBe(2);
    expect(tokenToReplace(7, tokens)).toBe(7);
  });
});
