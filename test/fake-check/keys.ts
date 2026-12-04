import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import type { CheckPayload, SignedCheckResponse } from '@gitaudience/shared';

/**
 * Ephemeral Ed25519 keypairs for `test/fake-check` (integration, e2e and
 * `make dev`). Completely separate from the hardcoded production key in
 * `apps/api/src/projects/check-endpoints.ts`.
 */
export interface CheckKeyPair {
  readonly publicKeyPem: string;
  readonly privateKey: KeyObject;
}

/** DER PKCS#8 header for a 32-byte Ed25519 private key seed. */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/**
 * Fixed test-only Ed25519 keypair so `test/fake-check/main.ts` and
 * `test/dev/cli.ts` share the exact same public key across processes in
 * `make dev` without needing an env variable. NEVER used in production.
 */
const DEV_SEED = Buffer.from('f1a2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex');
const devPrivateKey = createPrivateKey({
  key: Buffer.concat([ED25519_PKCS8_PREFIX, DEV_SEED]),
  format: 'der',
  type: 'pkcs8',
});
const devPublicKeyPem = createPublicKey(devPrivateKey).export({ type: 'spki', format: 'pem' }).toString();

export const TEST_CHECK_KEYPAIR: CheckKeyPair = {
  publicKeyPem: devPublicKeyPem,
  privateKey: devPrivateKey,
};

function createKeyPair(): CheckKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

/** A second distinct keypair for wrong-key / tampering tests (`T26.2`, `T26.3`). */
export const WRONG_CHECK_KEYPAIR: CheckKeyPair = createKeyPair();

/**
 * Encodes and signs a `CheckPayload` into a `SignedCheckResponse` (model §3 bis,
 * fiche 26): Ed25519 signature over `Buffer.from(payloadBase64Url, 'utf8')`.
 */
export function signCheckPayload(
  payload: CheckPayload | Record<string, unknown>,
  privateKey: KeyObject = TEST_CHECK_KEYPAIR.privateKey,
): SignedCheckResponse {
  const payloadBase64Url = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signatureBytes = sign(null, Buffer.from(payloadBase64Url, 'utf8'), privateKey);
  return {
    payload: payloadBase64Url,
    signature: signatureBytes.toString('base64url'),
  };
}
