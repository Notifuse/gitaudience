import { hkdfSync } from 'node:crypto';

/** Decode a validated master secret without Node's permissive base64 fallback. */
export function decodeSecretKey(encoded: string): Buffer {
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    throw new Error('SECRET_KEY must be 32 bytes in canonical base64');
  }
  return key;
}

/** Separate signing domains; AES-GCM continues using the unchanged master key. */
export function deriveAuthKeys(encoded: string): { login: Buffer; manifest: Buffer } {
  const master = decodeSecretKey(encoded);
  const derive = (domain: string) => Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), domain, 32));
  return { login: derive('gitaudience/auth/v1'), manifest: derive('gitaudience/github-manifest/v1') };
}
