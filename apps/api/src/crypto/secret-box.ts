import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import { decodeSecretKey } from '../auth/key-material.js';

const VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Encryption of the secrets of the GitHub App with `SECRET_KEY` (fiche 04,
 * line 6; fiche 11): AES-256-GCM, a new 96-bit IV for each sealing, the
 * column as additional authenticated data (a sealed value moved to another
 * column does not open). Sealed form: `v1.<iv>.<tag>.<ciphertext>`, each
 * part in base64url. Worker only: CryptoModule holds the key.
 */
export class SecretBox {
  readonly #key: Buffer;

  /** `random` gives the IV; injected in tests only (AGENTS.md §8), `randomBytes` otherwise. */
  constructor(
    secretKeyBase64: string,
    private readonly random: (size: number) => Buffer = randomBytes,
  ) {
    const key = decodeSecretKey(secretKeyBase64);
    this.#key = key;
  }

  /** `purpose` names the column, e.g. `github_app.private_key`. */
  seal(plaintext: string, purpose: string): string {
    const iv = this.random(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(Buffer.from(purpose, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
  }

  /** Throws when the value was not sealed by this key for this column, or was changed; the error names neither. */
  open(sealed: string, purpose: string): string {
    const [version, iv, tag, ciphertext, ...rest] = sealed.split('.');
    if (version !== VERSION || iv === undefined || tag === undefined || ciphertext === undefined || rest.length > 0) {
      throw new Error('SecretBox: not a sealed value');
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#key, Buffer.from(iv, 'base64url'), {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(purpose, 'utf8'));
      decipher.setAuthTag(Buffer.from(tag, 'base64url'));
      return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('SecretBox: the value does not open with this key for this column');
    }
  }
}
