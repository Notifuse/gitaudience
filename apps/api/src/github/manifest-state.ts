import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type GithubOwnerType,
  githubLoginSchema,
  githubOwnerTypes,
  githubRules,
  type ManifestReturnTarget,
  manifestReturnTargets,
} from '@gitaudience/shared';
import { z } from 'zod';
import { deriveAuthKeys } from '../auth/key-material.js';

const statePayloadSchema = z.strictObject({
  m: z.number().int().positive(),
  l: githubLoginSchema,
  t: z.enum(githubOwnerTypes),
  r: z.enum(manifestReturnTargets),
  e: z.number().int().positive(),
  n: z.string().min(1),
});

export interface ManifestStateInput {
  memberId: number;
  ownerLogin: string;
  ownerType: GithubOwnerType;
  returnTo: ManifestReturnTarget;
}

export interface VerifiedManifestState {
  ownerLogin: string;
  ownerType: GithubOwnerType;
  returnTo: ManifestReturnTarget;
}

/**
 * Signed `state` of the GitHub App manifest flow (fiche 11): binds the return
 * of GitHub to the member, target account (`ownerLogin`, `ownerType`) and
 * allowlisted `returnTo` (`/projects/new` or `/settings/github`) for one hour.
 * HMAC-SHA256 with a key derived from `SECRET_KEY`; verified in constant time.
 */
export class ManifestState {
  readonly #key: Buffer;

  constructor(sessionSecretBase64: string) {
    this.#key = deriveAuthKeys(sessionSecretBase64).manifest;
  }

  private sign(payload: string): Buffer {
    return createHmac('sha256', this.#key).update(payload).digest();
  }

  issue(input: ManifestStateInput, now: Date): string {
    const payload = Buffer.from(
      JSON.stringify({
        m: input.memberId,
        l: input.ownerLogin,
        t: input.ownerType,
        r: input.returnTo,
        e: now.getTime() + githubRules.manifestStateTtlMs,
        n: randomBytes(16).toString('base64url'),
      }),
    ).toString('base64url');
    return `${payload}.${this.sign(payload).toString('base64url')}`;
  }

  private parseSigned(state: string): z.infer<typeof statePayloadSchema> | null {
    const [payload, signature, ...rest] = state.split('.');
    if (payload === undefined || signature === undefined || rest.length > 0) return null;
    const expected = this.sign(payload);
    const given = Buffer.from(signature, 'base64url');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const json: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      const parsed = statePayloadSchema.safeParse(json);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /** Returns the verified target account and allowlisted `returnTo`, or null if invalid/expired/wrong member. */
  verify(state: string, memberId: number, now: Date): VerifiedManifestState | null {
    const parsed = this.parseSigned(state);
    if (parsed === null || parsed.m !== memberId || parsed.e <= now.getTime()) return null;
    return { ownerLogin: parsed.l, ownerType: parsed.t, returnTo: parsed.r };
  }
}
