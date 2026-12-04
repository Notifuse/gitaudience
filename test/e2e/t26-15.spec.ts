import { createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { BADGE_SVG_URLS, CHECK_ORIGIN, EXTERNAL_VALUES_PROVISIONAL, SPONSOR_CONTACT_URL } from '@gitaudience/shared';
import { expect, test } from '@playwright/test';
import * as checkEndpoints from '../../apps/api/src/projects/check-endpoints.js';
import { TEST_CHECK_KEYPAIR, WRONG_CHECK_KEYPAIR } from '../fake-check/keys.js';

/**
 * Raw 32-byte Ed25519 public key (JWK `x`) of the production `check` service
 * (`https://check.gitaudience.com`).
 * A key rotation changes this value together with `check-endpoints.ts`.
 */
const PROD_PUBLIC_KEY_X = 'RH3R9fX7LQFKqNDziYnL1_64uB1MStGXZkqfXNguDmw';

const PROVISIONAL_MARKERS = /placeholder|provisional|provisoire|todo|fixme|example/i;

/**
 * T26.15 [e2e] (fiche 26, AGENTS.md §5 step 8):
 * Pre-merge guard that MUST fail `make check-full` as long as any provisional
 * external value remains in `BADGE_SVG_URLS`, `SPONSOR_CONTACT_URL`
 * (`packages/shared/src/check.ts`) or in the single hardcoded production
 * Ed25519 public key (`apps/api/src/projects/check-endpoints.ts`).
 */
test('T26.15 pre-merge guard: no provisional external values remain in BADGE_SVG_URLS, SPONSOR_CONTACT_URL, or the hardcoded production Ed25519 public key', async () => {
  // 1. Provisional marker in packages/shared/src/check.ts must be flipped off once final URLs are confirmed.
  expect(
    EXTERNAL_VALUES_PROVISIONAL,
    'EXTERNAL_VALUES_PROVISIONAL is still true in packages/shared/src/check.ts: confirm final BADGE_SVG_URLS and SPONSOR_CONTACT_URL before merging to main',
  ).toBe(false);

  // 2. Final HTTPS URLs under https://www.gitaudience.com/ without placeholder markers.
  expect(Object.keys(BADGE_SVG_URLS).sort()).toEqual(['compact', 'dark', 'light']);
  for (const [variant, url] of Object.entries(BADGE_SVG_URLS)) {
    expect(url, `BADGE_SVG_URLS.${variant}`).toMatch(/^https:\/\/www\.gitaudience\.com\/.+\.svg$/);
    expect(url).not.toMatch(PROVISIONAL_MARKERS);
  }
  expect(SPONSOR_CONTACT_URL).toBe('https://www.gitaudience.com/contact?topic=sponsor');

  // 3. A single hardcoded endpoint (no dev pair): https://check.gitaudience.com and the real production key.
  expect(Object.keys(checkEndpoints)).toEqual(['HARDCODED_CHECK_ENDPOINT']);
  expect(Object.keys(checkEndpoints.HARDCODED_CHECK_ENDPOINT).sort()).toEqual(['origin', 'publicKeyPem']);
  const endpoint = checkEndpoints.HARDCODED_CHECK_ENDPOINT;
  expect(endpoint.origin).toBe('https://check.gitaudience.com');
  expect(CHECK_ORIGIN).toBe(endpoint.origin);

  const prodKey = createPublicKey(endpoint.publicKeyPem);
  expect(prodKey.asymmetricKeyType, 'prod key type').toBe('ed25519');
  expect(
    prodKey.export({ format: 'jwk' }).x,
    'the hardcoded public key is not the production key of check.gitaudience.com',
  ).toBe(PROD_PUBLIC_KEY_X);
  for (const testKey of [TEST_CHECK_KEYPAIR.publicKeyPem, WRONG_CHECK_KEYPAIR.publicKeyPem]) {
    expect(createPublicKey(testKey).export({ format: 'jwk' }).x).not.toBe(PROD_PUBLIC_KEY_X);
  }

  // 4. No provisional marker nor second pair left in the source file.
  const source = await readFile(new URL('../../apps/api/src/projects/check-endpoints.ts', import.meta.url), 'utf8');
  expect(source).not.toMatch(PROVISIONAL_MARKERS);
  expect(source).not.toMatch(/checkdev/i);
  expect(source.match(/BEGIN PUBLIC KEY/g)).toHaveLength(1);
});
