import { DomainError, EMAIL_MASK } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { runTool } from './mcp-tool.js';

/** The MCP adapter (model §4.1, #69, #93): the filter of the emails on results and errors, text and structured content. */
describe('runTool', () => {
  it('T04.20 masks an address in a nested string of a result, in its text and its structured content', async () => {
    const result = await runTool(
      async () => ({ person: { bio: 'lena.martin+gh@acme.example', orgs: ['git@acme.example:)'] } }),
      () => undefined,
    );
    const text = JSON.stringify(result);
    expect(text).not.toContain('lena.martin');
    expect(text).not.toContain('acme.example');
    expect(result.structuredContent).toEqual({ person: { bio: EMAIL_MASK, orgs: [`${EMAIL_MASK}:)`] } });
  });

  it('T04.20 masks an address in the message and the details of an error', async () => {
    const result = await runTool(
      async () => {
        throw new DomainError('validation', { issues: [{ path: 'emails.0', message: 'andré@acme.example' }] });
      },
      () => undefined,
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('andré');
    expect(result.structuredContent).toMatchObject({ details: { issues: [{ message: EMAIL_MASK }] } });
  });
});
