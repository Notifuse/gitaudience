import { describe, expect, it } from 'vitest';
import { SecretBox } from './secret-box.js';

const key = Buffer.alloc(32, 7).toString('base64');
const otherKey = Buffer.alloc(32, 8).toString('base64');

/** Changes one decoded byte of a part of the sealed text (1 iv, 2 tag, 3 ciphertext), never only padding bits. */
function flipByte(sealed: string, part: 1 | 2 | 3): string {
  const parts = sealed.split('.');
  const bytes = Buffer.from(parts[part] ?? '', 'base64url');
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  parts[part] = bytes.toString('base64url');
  return parts.join('.');
}

describe('SecretBox: the secrets of the App, encrypted with SECRET_KEY (AES-256-GCM, fiche 04 line 6)', () => {
  it('T04.6 seals and opens a secret; the sealed text does not contain it and changes at each sealing', () => {
    const box = new SecretBox(key);
    const secret = '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
    const first = box.seal(secret, 'github_app.private_key');
    const second = box.seal(secret, 'github_app.private_key');
    expect(first).not.toContain('PRIVATE KEY');
    expect(first).toMatch(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(second).not.toBe(first);
    expect(box.open(first, 'github_app.private_key')).toBe(secret);
    expect(box.open(second, 'github_app.private_key')).toBe(secret);
  });

  it('T04.6 refuses another key, another column, or a sealed text changed by one byte', () => {
    const box = new SecretBox(key);
    const sealed = box.seal('client-secret', 'github_app.client_secret');
    expect(() => new SecretBox(otherKey).open(sealed, 'github_app.client_secret')).toThrow();
    expect(() => box.open(sealed, 'github_app.private_key')).toThrow();
    for (const part of [1, 2, 3] as const) {
      expect(() => box.open(flipByte(sealed, part), 'github_app.client_secret')).toThrow();
    }
    expect(() => box.open('not sealed', 'github_app.client_secret')).toThrow();
  });

  it('T04.6 a change of one byte is refused even when the last base64url character carries padding bits only', () => {
    // With this IV, the ciphertext (13 bytes) and the tag (16 bytes) both end with 'A':
    // the earlier test changed that character to 'B', which changes padding bits only,
    // so the sealed text stayed valid (about one run in four failed).
    const box = new SecretBox(key, (size) => Buffer.alloc(size, 17));
    const sealed = box.seal('client-secret', 'github_app.client_secret');
    const [, , tag, ciphertext] = sealed.split('.');
    expect(tag?.at(-1)).toBe('A');
    expect(ciphertext?.at(-1)).toBe('A');
    const paddingOnly = `${sealed.slice(0, -1)}B`;
    expect(box.open(paddingOnly, 'github_app.client_secret')).toBe('client-secret');
    expect(() => box.open(flipByte(sealed, 3), 'github_app.client_secret')).toThrow();
    expect(() => box.open(flipByte(sealed, 2), 'github_app.client_secret')).toThrow();
  });

  it('T04.6 the key must be 32 bytes, and an error never repeats the secret', () => {
    expect(() => new SecretBox(Buffer.alloc(16).toString('base64'))).toThrow();
    const box = new SecretBox(key);
    const sealed = box.seal('very-secret-value', 'github_app.webhook_secret');
    try {
      box.open(sealed, 'github_app.client_secret');
    } catch (error) {
      expect(String(error)).not.toContain('very-secret-value');
      expect(String(error)).not.toContain(key);
    }
  });
});
