import { describe, expect, it } from 'vitest';
import { API_TOKEN_PREFIX, bearerTokenOf, tokenCreateSchema, tokenDisplayPrefix } from './tokens.js';

describe('MCP tokens (fiche 22, fiche 04 line 12)', () => {
  it('names a token on one line, 1 to 80 characters, trimmed, with the scope agent or read', () => {
    expect(tokenCreateSchema.parse({ name: '  laptop agent ', scope: 'agent' })).toEqual({
      name: 'laptop agent',
      scope: 'agent',
    });
    expect(tokenCreateSchema.parse({ name: 'questions', scope: 'read' }).scope).toBe('read');
    for (const name of ['', '   ', 'a\nb', 'a\u2028b', 'x'.repeat(81)]) {
      expect(tokenCreateSchema.safeParse({ name, scope: 'agent' }).success, name).toBe(false);
    }
    expect(tokenCreateSchema.safeParse({ name: 'n', scope: 'admin' }).success).toBe(false);
    expect(tokenCreateSchema.safeParse({ name: 'n', scope: 'read', extra: true }).success).toBe(false);
  });

  it('shows the beginning of the token only: ga_live_ and 4 characters', () => {
    expect(tokenDisplayPrefix(`${API_TOKEN_PREFIX}7f3cAbCdEf`)).toBe('ga_live_7f3c');
  });

  it('reads the token of an Authorization header in the Bearer scheme only', () => {
    expect(bearerTokenOf('Bearer ga_live_abc')).toBe('ga_live_abc');
    expect(bearerTokenOf('bearer   ga_live_abc ')).toBe('ga_live_abc');
    for (const header of [undefined, '', 'Bearer', 'Bearer ', 'Basic ga_live_abc', 'ga_live_abc', 'Bearer a b']) {
      expect(bearerTokenOf(header), String(header)).toBeNull();
    }
    expect(bearerTokenOf(`Bearer ${'x'.repeat(201)}`)).toBeNull();
  });
});
