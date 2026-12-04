import { checkRepoUrl } from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import { CHECK_ENDPOINT } from '../infra/tokens.js';
import type { CheckEndpoint } from './check-endpoints.js';

/** Timeout of a single `GET /v1/check` call (model §3 bis, fiche 26). */
const CHECK_TIMEOUT_MS = 5_000;

export type CheckFetchResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly error: string };

/**
 * HTTP client for `check.gitaudience.com` (fiche 26, T01.11).
 * ONLY imported inside `apps/api/src/projects/` (enforced by dependency-cruiser).
 * Sends only the normalized public GitHub URL; never cookies, never `github_id`,
 * never any audience data (#60).
 */
@Injectable()
export class CheckClient {
  constructor(@Inject(CHECK_ENDPOINT) private readonly endpoint: CheckEndpoint) {}

  get publicKeyPem(): string {
    return this.endpoint.publicKeyPem;
  }

  async fetchSignedStatus(repoFullName: string, signal?: AbortSignal): Promise<CheckFetchResult> {
    const repoUrl = checkRepoUrl(repoFullName);
    const url = `${this.endpoint.origin}/v1/check?repo=${encodeURIComponent(repoUrl)}`;
    const timeoutSignal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const combinedSignal = signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]);
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'GitAudience/17',
        },
        credentials: 'omit',
        redirect: 'error',
        signal: combinedSignal,
      });
      if (!response.ok) return { ok: false, error: `http_${response.status}` };
      const body: unknown = await response.json();
      return { ok: true, body };
    } catch (error) {
      const name = error instanceof Error ? error.name : 'unknown';
      return { ok: false, error: name };
    }
  }
}
