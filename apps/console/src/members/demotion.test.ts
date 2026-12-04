import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { roleChangeConfirmation } from './demotion.js';

const me = 7;
const owner = (activeAgentTokens: number, id = 12) => ({ id, role: 'owner' as const, activeAgentTokens });

async function catalogText(locale: 'en' | 'fr'): Promise<string> {
  return readFile(new URL(`../locales/${locale}/messages.po`, import.meta.url), 'utf8');
}

describe('confirmation of a demotion (fiche 22, #89)', () => {
  it('T22.12 an owner who demotes themselves always confirms, with their agent tokens: 0, 1 or N', () => {
    expect(roleChangeConfirmation(owner(0, me), 'member', me)).toEqual({ kind: 'self', agentTokens: 0 });
    expect(roleChangeConfirmation(owner(1, me), 'member', me)).toEqual({ kind: 'self', agentTokens: 1 });
    expect(roleChangeConfirmation(owner(3, me), 'member', me)).toEqual({ kind: 'self', agentTokens: 3 });
  });

  it('T22.12 demoting another owner confirms only when they have agent tokens: 0 (none), 1 or N', () => {
    expect(roleChangeConfirmation(owner(0), 'member', me)).toEqual({ kind: 'none' });
    expect(roleChangeConfirmation(owner(1), 'member', me)).toEqual({ kind: 'other', agentTokens: 1 });
    expect(roleChangeConfirmation(owner(4), 'member', me)).toEqual({ kind: 'other', agentTokens: 4 });
    expect(roleChangeConfirmation(owner(2), 'owner', me)).toEqual({ kind: 'none' });
  });

  it('T22.12 the texts of the confirmation are in the catalogs, singular and plural, and « Your MCP tokens stay active. » is gone', async () => {
    const fr = await catalogText('fr');
    for (const text of [
      'Votre token MCP de scope agent sera révoqué.',
      'Vos # tokens MCP de scope agent seront révoqués.',
      'Son token MCP de scope agent sera révoqué.',
      'Ses # tokens MCP de scope agent seront révoqués.',
      'Passer {address} en membre ?',
      'Passer en membre',
    ]) {
      expect(fr).toContain(text);
    }
    const en = await catalogText('en');
    for (const text of [
      'Your agent-scope MCP token will be revoked.',
      'Your # agent-scope MCP tokens will be revoked.',
      'Their agent-scope MCP token will be revoked.',
      'Their # agent-scope MCP tokens will be revoked.',
      'Make {address} a member?',
      'Make member',
    ]) {
      expect(en).toContain(text);
    }
    expect(fr).not.toContain('restent actifs');
    expect(en).not.toContain('stay active.');
  });
});
