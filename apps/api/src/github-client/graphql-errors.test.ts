import { describe, expect, it } from 'vitest';
import { graphqlErrorSummary } from './github-client.js';

describe('the GraphQL errors of GitHub in the logs (fiche 12)', () => {
  it('gives each type with its path, list indexes as *, without duplicates nor messages', () => {
    expect(
      graphqlErrorSummary([
        { type: 'FORBIDDEN', path: ['repository', 'stargazers', 'edges', 3, 'node', 'organizations'] },
        { type: 'FORBIDDEN', path: ['repository', 'stargazers', 'edges', 7, 'node', 'organizations'] },
        { type: 'NOT_FOUND' },
        {},
      ]),
    ).toBe('FORBIDDEN at repository.stargazers.edges.*.node.organizations; NOT_FOUND; UNKNOWN');
  });
});

describe('an answer of GitHub its schema refuses, in the logs (fiche 12)', () => {
  it('gives the paths refused and the GraphQL errors, never a value', async () => {
    const { z } = await import('zod');
    const { schemaErrorSummary } = await import('./github-client.js');
    const schema = z.object({ data: z.object({ items: z.array(z.object({ orgs: z.object({ n: z.number() }) })) }) });
    const data = {
      data: { items: [{ orgs: { n: 1 } }, { orgs: null }, { orgs: null }] },
      errors: [{ type: 'FORBIDDEN', path: ['items', 1, 'orgs'], message: 'secret-login is hidden' }],
    };
    const parsed = schema.safeParse(data);
    if (parsed.success) throw new Error('expected a refusal');
    const summary = schemaErrorSummary(parsed.error, data);
    expect(summary).toBe('schema refused data.items.*.orgs; FORBIDDEN at items.*.orgs');
    expect(summary).not.toContain('secret-login');
  });
});
