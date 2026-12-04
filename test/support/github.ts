import type { Executor } from '@gitaudience/db';
import { SecretBox } from '../../apps/api/src/crypto/secret-box.js';
import { SEALED_PRIVATE_KEY } from '../../apps/api/src/github-client/app-access.js';
import { makeGithubApp } from '../factories/github.js';
import type { FakeGithub } from '../fake-github/server.js';
import { testSecretKey } from './env.js';

/** The SecretBox of the test worker (its SECRET_KEY). */
export const testSecretBox = new SecretBox(testSecretKey);

/**
 * A `ready` App whose private key is the fake GitHub's, sealed with the test
 * SECRET_KEY: the worker can sign its JWT and the fake checks it.
 */
export function makeReadyApp(db: Executor, fake: FakeGithub, overrides: Parameters<typeof makeGithubApp>[1] = {}) {
  return makeGithubApp(db, {
    appId: 424_242,
    ownerGithubId: 900_001,
    ownerLogin: 'acme',
    slug: 'gitaudience-acme',
    privateKey: testSecretBox.seal(fake.appPem, SEALED_PRIVATE_KEY),
    ...overrides,
  });
}

/** Collects the log lines of a process (`logDestination`). */
export function logSink(): { lines: string[]; destination: { write(line: string): void } } {
  const lines: string[] = [];
  return { lines, destination: { write: (line: string) => void lines.push(line) } };
}
