import { describe, expect, it } from 'vitest';
import { codeRequestSchema, codeVerifySchema, roleActions, roleAllows } from './auth.js';

describe('role matrix (model §2.1)', () => {
  it('gives the member the reading, notes, labels and export rows, and the owner every row', () => {
    const memberRows = Object.keys(roleActions).filter((action) =>
      roleAllows('member', action as keyof typeof roleActions),
    );
    expect(memberRows.sort()).toEqual(['annotate', 'export', 'read', 'self']);
    for (const action of Object.keys(roleActions)) {
      expect(roleAllows('owner', action as keyof typeof roleActions), action).toBe(true);
    }
  });
});

describe('login schemas (fiche 10)', () => {
  it('stores an address trimmed and in lower case', () => {
    expect(codeRequestSchema.parse({ email: '  Someone@Example.TEST ' })).toEqual({ email: 'someone@example.test' });
  });

  it('refuses a malformed address and a code that is not 6 digits', () => {
    expect(codeRequestSchema.safeParse({ email: 'not an address' }).success).toBe(false);
    for (const code of ['12345', '1234567', 'abcdef', '12 456']) {
      expect(codeVerifySchema.safeParse({ email: 'a@example.test', code }).success, code).toBe(false);
    }
    expect(codeVerifySchema.parse({ email: 'a@example.test', code: ' 012345 ' }).code).toBe('012345');
  });
});
