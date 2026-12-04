import { createPublicKey } from 'node:crypto';
import { signCheckPayload, TEST_CHECK_KEYPAIR, WRONG_CHECK_KEYPAIR } from '@test/fake-check/keys.js';
import { describe, expect, it } from 'vitest';
import * as checkEndpoints from './check-endpoints.js';
import { HARDCODED_CHECK_ENDPOINT } from './check-endpoints.js';
import {
  CHECK_FUTURE_SKEW_MS,
  CHECK_GRACE_MS,
  CHECK_WALL_ROLLBACK_MS,
  revalidateCachedEnvelope,
  verifySignedCheckResponse,
} from './check-verifier.js';

const BASE_WALL = Date.parse('2026-11-28T12:00:00.000Z');
const EXPECTED = { repoFullName: 'Acme/Orbit', repoGithubId: 42_001 };
/** JWK `x` (base64url raw key) of the production `check` public key. */
const PROD_PUBLIC_KEY_X = 'RH3R9fX7LQFKqNDziYnL1_64uB1MStGXZkqfXNguDmw';

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    repo: 'https://github.com/acme/orbit',
    repo_id: 42_001,
    owner_id: 7_001,
    stargazer_count: 1_200,
    status: 'badge',
    issued_at: new Date(BASE_WALL).toISOString(),
    ...overrides,
  };
}

describe('CheckVerifier (model §3 bis, fiche 26)', () => {
  it('T26.3 accepts a validly Ed25519-signed response matching repo, repo_id and freshness', () => {
    const raw = signCheckPayload(validPayload());
    const result = verifySignedCheckResponse({
      raw,
      publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
      expected: EXPECTED,
      nowWallMs: BASE_WALL + 10_000,
      nowMonoMs: 1_000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.envelope.payload.status).toBe('badge');
    expect(result.envelope.initialAgeMs).toBe(10_000);
    expect(result.envelope.receivedMonoMs).toBe(1_000);
  });

  it('T26.2 rejects unsigned, wrong-key, tampered-payload, malformed and invalid-schema responses', () => {
    const signed = signCheckPayload(validPayload());
    const tamperedPayload = Buffer.from(JSON.stringify(validPayload({ status: 'sponsor' })), 'utf8').toString(
      'base64url',
    );
    const wrongKey = signCheckPayload(validPayload(), WRONG_CHECK_KEYPAIR.privateKey);
    const invalidSchema = signCheckPayload({ repo: 'https://github.com/acme/orbit', status: 'badge' });

    const cases: Array<[string, unknown, string]> = [
      ['unsigned', { payload: signed.payload }, 'invalid_envelope'],
      ['extra field', { ...signed, extra: 1 }, 'invalid_envelope'],
      ['short signature', { payload: signed.payload, signature: 'AAAA' }, 'invalid_signature'],
      ['wrong key', wrongKey, 'invalid_signature'],
      ['tampered payload', { payload: tamperedPayload, signature: signed.signature }, 'invalid_signature'],
      ['invalid schema', invalidSchema, 'invalid_payload'],
    ];
    for (const [label, raw, expectedReason] of cases) {
      const res = verifySignedCheckResponse({
        raw,
        publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
        expected: EXPECTED,
        nowWallMs: BASE_WALL,
        nowMonoMs: 0,
      });
      expect(res, label).toEqual({ ok: false, reason: expectedReason });
    }
  });

  it('T26.3 rejects mismatched repo URL, mismatched repo_id, expired >= 48 h and future issued_at > +5 min', () => {
    const wrongRepo = signCheckPayload(validPayload({ repo: 'https://github.com/acme/other' }));
    const wrongRepoId = signCheckPayload(validPayload({ repo_id: 99_999 }));
    const expired = signCheckPayload(validPayload({ issued_at: new Date(BASE_WALL - CHECK_GRACE_MS).toISOString() }));
    const tooFuture = signCheckPayload(
      validPayload({ issued_at: new Date(BASE_WALL + CHECK_FUTURE_SKEW_MS + 1_000).toISOString() }),
    );
    const withinFutureSkew = signCheckPayload(
      validPayload({ issued_at: new Date(BASE_WALL + CHECK_FUTURE_SKEW_MS - 1_000).toISOString() }),
    );

    expect(
      verifySignedCheckResponse({
        raw: wrongRepo,
        publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
        expected: EXPECTED,
        nowWallMs: BASE_WALL,
        nowMonoMs: 0,
      }),
    ).toEqual({ ok: false, reason: 'repo_mismatch' });

    expect(
      verifySignedCheckResponse({
        raw: wrongRepoId,
        publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
        expected: EXPECTED,
        nowWallMs: BASE_WALL,
        nowMonoMs: 0,
      }),
    ).toEqual({ ok: false, reason: 'repo_mismatch' });

    expect(
      verifySignedCheckResponse({
        raw: expired,
        publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
        expected: EXPECTED,
        nowWallMs: BASE_WALL,
        nowMonoMs: 0,
      }),
    ).toEqual({ ok: false, reason: 'expired' });

    expect(
      verifySignedCheckResponse({
        raw: tooFuture,
        publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
        expected: EXPECTED,
        nowWallMs: BASE_WALL,
        nowMonoMs: 0,
      }),
    ).toEqual({ ok: false, reason: 'future_issued_at' });

    expect(
      verifySignedCheckResponse({
        raw: withinFutureSkew,
        publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
        expected: EXPECTED,
        nowWallMs: BASE_WALL,
        nowMonoMs: 0,
      }).ok,
    ).toBe(true);
  });

  it('T26.14 revalidation enforces monotonic 48 h expiry with frozen wall clock and rejects > 5 min wall-clock rollback', () => {
    const raw = signCheckPayload(validPayload({ issued_at: new Date(BASE_WALL - 60_000).toISOString() }));
    const received = verifySignedCheckResponse({
      raw,
      publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
      expected: EXPECTED,
      nowWallMs: BASE_WALL,
      nowMonoMs: 1_000,
    });
    expect(received.ok).toBe(true);
    if (!received.ok) return;

    // 1. Advancing monotonic clock to 48h while wall clock stays frozen expires the envelope.
    const almostExpired = revalidateCachedEnvelope({
      envelope: received.envelope,
      publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
      expected: EXPECTED,
      nowWallMs: BASE_WALL,
      nowMonoMs: 1_000 + CHECK_GRACE_MS - 60_001,
    });
    expect(almostExpired.ok).toBe(true);

    const monoExpired = revalidateCachedEnvelope({
      envelope: received.envelope,
      publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
      expected: EXPECTED,
      nowWallMs: BASE_WALL,
      nowMonoMs: 1_000 + CHECK_GRACE_MS - 60_000,
    });
    expect(monoExpired).toEqual({ ok: false, reason: 'expired' });

    // 2. Small wall rollback (<= 5 min) is tolerated, rollback > 5 min immediately invalidates.
    const smallRollback = revalidateCachedEnvelope({
      envelope: received.envelope,
      publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
      expected: EXPECTED,
      nowWallMs: BASE_WALL - CHECK_WALL_ROLLBACK_MS,
      nowMonoMs: 2_000,
    });
    expect(smallRollback.ok).toBe(true);

    const largeRollback = revalidateCachedEnvelope({
      envelope: received.envelope,
      publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
      expected: EXPECTED,
      nowWallMs: BASE_WALL - CHECK_WALL_ROLLBACK_MS - 1,
      nowMonoMs: 3_000,
    });
    expect(largeRollback).toEqual({ ok: false, reason: 'wall_rollback' });

    // 3. Transfer changes expected repoFullName -> immediately fails repo_mismatch.
    const transferred = revalidateCachedEnvelope({
      envelope: received.envelope,
      publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem,
      expected: { repoFullName: 'Other/Orbit', repoGithubId: 42_001 },
      nowWallMs: BASE_WALL,
      nowMonoMs: 4_000,
    });
    expect(transferred).toEqual({ ok: false, reason: 'repo_mismatch' });
  });

  it('T00.19 the image knows a single hardcoded check endpoint: https://check.gitaudience.com and its production Ed25519 public key', () => {
    expect(Object.keys(checkEndpoints)).toEqual(['HARDCODED_CHECK_ENDPOINT']);
    expect(Object.keys(HARDCODED_CHECK_ENDPOINT).sort()).toEqual(['origin', 'publicKeyPem']);
    expect(HARDCODED_CHECK_ENDPOINT.origin).toBe('https://check.gitaudience.com');
    const prodKey = createPublicKey(HARDCODED_CHECK_ENDPOINT.publicKeyPem);
    expect(prodKey.asymmetricKeyType).toBe('ed25519');
    // Raw 32-byte public key of the production `check` service (decision #138).
    expect(prodKey.export({ format: 'jwk' }).x).toBe(PROD_PUBLIC_KEY_X);
    expect(HARDCODED_CHECK_ENDPOINT.publicKeyPem).not.toBe(TEST_CHECK_KEYPAIR.publicKeyPem);
  });

  it('T00.19 the production public key is really used: a response signed by the fake-check test key is accepted with the test key and refused with the production key', () => {
    const raw = signCheckPayload(validPayload());
    const verify = (publicKeyPem: string) =>
      verifySignedCheckResponse({
        raw,
        publicKeyPem,
        expected: EXPECTED,
        nowWallMs: BASE_WALL + 10_000,
        nowMonoMs: 1_000,
      });
    expect(verify(TEST_CHECK_KEYPAIR.publicKeyPem).ok).toBe(true);
    expect(verify(HARDCODED_CHECK_ENDPOINT.publicKeyPem)).toEqual({ ok: false, reason: 'invalid_signature' });

    // The other way round: a response signed by another key is refused by both.
    const other = signCheckPayload(validPayload(), WRONG_CHECK_KEYPAIR.privateKey);
    for (const publicKeyPem of [HARDCODED_CHECK_ENDPOINT.publicKeyPem, TEST_CHECK_KEYPAIR.publicKeyPem]) {
      expect(
        verifySignedCheckResponse({
          raw: other,
          publicKeyPem,
          expected: EXPECTED,
          nowWallMs: BASE_WALL + 10_000,
          nowMonoMs: 1_000,
        }),
      ).toEqual({ ok: false, reason: 'invalid_signature' });
    }
  });
});
