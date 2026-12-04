import { CHECK_ORIGIN } from '@gitaudience/shared';

/**
 * Hardcoded `(origin, Ed25519 public key)` pair of the `check` service
 * (model §3 bis, fiche 26, #119, #138, T00.19). It is the only one the image
 * knows: no environment variable, mounted file or CLI flag can supply another
 * URL or public key. Local development and tests inject `test/fake-check`
 * through the `checkEndpoint` option, from test code only (T01.11).
 */
export interface CheckEndpoint {
  readonly origin: string;
  readonly publicKeyPem: string;
}

/** `https://check.gitaudience.com` and its production Ed25519 public key (SPKI PEM). */
export const HARDCODED_CHECK_ENDPOINT: CheckEndpoint = {
  origin: CHECK_ORIGIN,
  publicKeyPem: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEARH3R9fX7LQFKqNDziYnL1/64uB1MStGXZkqfXNguDmw=
-----END PUBLIC KEY-----`,
};
