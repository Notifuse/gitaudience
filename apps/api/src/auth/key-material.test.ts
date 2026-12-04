import { describe, expect, it } from 'vitest';
import { decodeSecretKey, deriveAuthKeys } from './key-material.js';

describe('application secret key material', () => {
  const master = Buffer.alloc(32, 7).toString('base64');

  it('T04.6 derives separate authentication and GitHub state keys without changing the encryption key', () => {
    const keys = deriveAuthKeys(master);
    expect(keys.login.toString('hex')).toBe('b6f0ecb8cd169ec01f0969b21234d559511a3e9e01d4b7c12d67790c6ed76227');
    expect(keys.manifest.toString('hex')).toBe('2e6486150637441b613f7370cee5ab889040f5ddefe9e5a45e86f18396908c1b');
    expect(keys.login).not.toEqual(keys.manifest);
    expect(decodeSecretKey(master)).toEqual(Buffer.alloc(32, 7));
  });

  it.each(['invalid', `${master}!`, Buffer.alloc(31).toString('base64')])(
    'T04.6 rejects malformed key material without disclosing it',
    (value) => {
      expect(() => decodeSecretKey(value)).toThrow('SECRET_KEY must be 32 bytes in canonical base64');
      try {
        decodeSecretKey(value);
      } catch (error) {
        expect(String(error)).not.toContain(value);
      }
    },
  );
});
