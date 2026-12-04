import { createPublicKey, verify } from 'node:crypto';
import {
  type CheckPayload,
  checkPayloadSchema,
  checkRepoUrl,
  type SignedCheckResponse,
  signedCheckResponseSchema,
} from '@gitaudience/shared';

/**
 * Pure cryptographic and freshness verification of signed `check.gitaudience.com`
 * responses (model §3 bis, fiche 26, T26.2–T26.4, T26.13–T26.14). Runs on
 * reception AND on every in-memory cache read.
 */

/** Maximum lifetime of a signed response on BOTH monotonic and wall clocks (48 h). */
export const CHECK_GRACE_MS = 48 * 60 * 60 * 1000;

/** Maximum allowed future clock skew for `issued_at` (+5 min). */
export const CHECK_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Maximum tolerated wall-clock rollback before immediately invalidating cache (5 min). */
export const CHECK_WALL_ROLLBACK_MS = 5 * 60 * 1000;

export interface ExpectedRepoIdentity {
  readonly repoFullName: string;
  readonly repoGithubId: number;
}

export interface VerifiedCheckEnvelope {
  readonly raw: SignedCheckResponse;
  readonly payload: CheckPayload;
  readonly issuedAtMs: number;
  readonly initialAgeMs: number;
  readonly receivedMonoMs: number;
  lastWallMs: number;
}

export type VerifyFailureReason =
  | 'invalid_envelope'
  | 'invalid_signature'
  | 'invalid_payload'
  | 'repo_mismatch'
  | 'expired'
  | 'future_issued_at'
  | 'wall_rollback'
  | 'mono_rollback';

export type VerifyReceptionResult =
  | { readonly ok: true; readonly envelope: VerifiedCheckEnvelope }
  | { readonly ok: false; readonly reason: VerifyFailureReason };

export type RevalidateResult =
  | { readonly ok: true; readonly payload: CheckPayload }
  | { readonly ok: false; readonly reason: VerifyFailureReason };

function verifyRawAndIdentity(
  raw: unknown,
  publicKeyPem: string,
  expected: ExpectedRepoIdentity,
):
  | { ok: true; signed: SignedCheckResponse; payload: CheckPayload; issuedAtMs: number }
  | { ok: false; reason: VerifyFailureReason } {
  const envelopeParsed = signedCheckResponseSchema.safeParse(raw);
  if (!envelopeParsed.success) return { ok: false, reason: 'invalid_envelope' };
  const signed = envelopeParsed.data;

  // Step 1: Ed25519 signature (strictly 64 bytes) over UTF-8 bytes of `payload` (model §3 bis).
  const signatureBytes = Buffer.from(signed.signature, 'base64url');
  if (signatureBytes.length !== 64) return { ok: false, reason: 'invalid_signature' };
  let valid = false;
  try {
    const publicKey = createPublicKey(publicKeyPem);
    valid = verify(null, Buffer.from(signed.payload, 'utf8'), publicKey, signatureBytes);
  } catch {
    return { ok: false, reason: 'invalid_signature' };
  }
  if (!valid) return { ok: false, reason: 'invalid_signature' };

  // Step 2: UTF-8 JSON decode + zod schema + repository identity (`repo` & `repo_id`).
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(signed.payload, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_payload' };
  }
  const payloadParsed = checkPayloadSchema.safeParse(decoded);
  if (!payloadParsed.success) return { ok: false, reason: 'invalid_payload' };
  const payload = payloadParsed.data;

  if (payload.repo !== checkRepoUrl(expected.repoFullName) || payload.repo_id !== expected.repoGithubId) {
    return { ok: false, reason: 'repo_mismatch' };
  }

  const issuedAtMs = Date.parse(payload.issued_at);
  if (!Number.isFinite(issuedAtMs)) return { ok: false, reason: 'invalid_payload' };

  return { ok: true, signed, payload, issuedAtMs };
}

/**
 * Verifies an incoming HTTP response from `check.gitaudience.com` at reception
 * (signature, schema, repo identity, `< 48 h` age, `issued_at <= now + 5 min`).
 */
export function verifySignedCheckResponse(input: {
  raw: unknown;
  publicKeyPem: string;
  expected: ExpectedRepoIdentity;
  nowWallMs: number;
  nowMonoMs: number;
}): VerifyReceptionResult {
  const verified = verifyRawAndIdentity(input.raw, input.publicKeyPem, input.expected);
  if (!verified.ok) return verified;

  if (verified.issuedAtMs > input.nowWallMs + CHECK_FUTURE_SKEW_MS) {
    return { ok: false, reason: 'future_issued_at' };
  }
  const ageMs = input.nowWallMs - verified.issuedAtMs;
  if (ageMs >= CHECK_GRACE_MS) {
    return { ok: false, reason: 'expired' };
  }

  return {
    ok: true,
    envelope: {
      raw: verified.signed,
      payload: verified.payload,
      issuedAtMs: verified.issuedAtMs,
      initialAgeMs: Math.max(0, ageMs),
      receivedMonoMs: input.nowMonoMs,
      lastWallMs: input.nowWallMs,
    },
  };
}

/**
 * Re-verifies an in-memory cached signed envelope on EVERY read (model §3 bis,
 * fiche 26, T26.4, T26.14): signature, repo identity, monotonic + wall `< 48 h`
 * freshness, and wall-clock rollback detection (`> 5 min`).
 */
export function revalidateCachedEnvelope(input: {
  envelope: VerifiedCheckEnvelope;
  publicKeyPem: string;
  expected: ExpectedRepoIdentity;
  nowWallMs: number;
  nowMonoMs: number;
}): RevalidateResult {
  const { envelope, nowWallMs, nowMonoMs } = input;
  const verified = verifyRawAndIdentity(envelope.raw, input.publicKeyPem, input.expected);
  if (!verified.ok) return verified;

  if (nowMonoMs < envelope.receivedMonoMs) {
    return { ok: false, reason: 'mono_rollback' };
  }
  if (nowWallMs < envelope.lastWallMs - CHECK_WALL_ROLLBACK_MS) {
    return { ok: false, reason: 'wall_rollback' };
  }
  if (verified.issuedAtMs > nowWallMs + CHECK_FUTURE_SKEW_MS) {
    return { ok: false, reason: 'future_issued_at' };
  }
  const monoElapsed = nowMonoMs - envelope.receivedMonoMs;
  if (envelope.initialAgeMs + monoElapsed >= CHECK_GRACE_MS) {
    return { ok: false, reason: 'expired' };
  }
  if (nowWallMs - verified.issuedAtMs >= CHECK_GRACE_MS) {
    return { ok: false, reason: 'expired' };
  }

  envelope.lastWallMs = Math.max(envelope.lastWallMs, nowWallMs);
  return { ok: true, payload: verified.payload };
}
