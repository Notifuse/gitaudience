import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { storedTokenHash } from '@gitaudience/db/auth/read';
import { deriveAuthKeys } from './key-material.js';

/**
 * Secrets of the login (model §2.1, §5; fiche 04, threat 10): 6-digit codes
 * and link tokens are stored as an HMAC with `SECRET_KEY`, bound to their
 * kind (and to the address for a code); session and invitation tokens are
 * random (32 bytes) and stored as a SHA-256 hash. Comparisons run in constant
 * time.
 */
export class LoginSecrets {
  readonly #key: Buffer;

  constructor(sessionSecretBase64: string) {
    this.#key = deriveAuthKeys(sessionSecretBase64).login;
  }

  /** A new 6-digit code, uniformly drawn. */
  newCode(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  /** A new random token (sessions, invitations, links): 32 bytes, URL-safe. */
  newToken(): string {
    return randomBytes(32).toString('base64url');
  }

  codeHmac(email: string, code: string): string {
    return createHmac('sha256', this.#key).update(`code\n${email}\n${code}`).digest('hex');
  }

  linkHmac(token: string): string {
    return createHmac('sha256', this.#key).update(`link\n${token}`).digest('hex');
  }

  /** The stored form of a session or invitation token. */
  tokenHash(token: string): string {
    return storedTokenHash(token);
  }

  /**
   * Compared with the HMAC of the given code when the address has no valid
   * code (#83: the same work for any address); a SHA-256 HMAC is 64
   * hexadecimal characters, never all zeros in practice, and the caller
   * refuses the verification anyway when there is no code.
   */
  readonly dummyDigest = '0'.repeat(64);

  /** Constant-time comparison of two hexadecimal digests. */
  sameDigest(a: string, b: string): boolean {
    const left = Buffer.from(a, 'hex');
    const right = Buffer.from(b, 'hex');
    return left.length === right.length && timingSafeEqual(left, right);
  }
}
