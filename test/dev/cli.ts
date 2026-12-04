#!/usr/bin/env node
import { bootstrapApi } from '../../apps/api/src/entrypoints/api.js';
import { formatStartupError } from '../../apps/api/src/entrypoints/startup-error.js';
import { bootstrapWorker } from '../../apps/api/src/entrypoints/worker.js';
import { TEST_CHECK_KEYPAIR } from '../fake-check/keys.js';

/**
 * Local development CLI (`make dev`, AGENTS.md §3, §7, fiche 00, fiche 26).
 * Lives outside `apps/api/src` and is NEVER included in the production image.
 * Passes `checkEndpoint` pointing to the local `test/fake-check` server into
 * `bootstrapApi` and `bootstrapWorker` so `apps/api/src/cli.ts` stays sealed.
 */
async function main(command: string | undefined): Promise<void> {
  const origin = (process.env.FAKE_CHECK_URL ?? 'http://127.0.0.1:4020').replace(/\/+$/, '');
  const checkEndpoint = { origin, publicKeyPem: TEST_CHECK_KEYPAIR.publicKeyPem };

  switch (command) {
    case 'api':
      await bootstrapApi({ source: process.env, checkEndpoint });
      return;
    case 'worker':
      await bootstrapWorker({ source: process.env, checkEndpoint });
      return;
    default:
      process.stderr.write('Usage: dev-cli <api|worker>\n');
      process.exitCode = 2;
  }
}

main(process.argv[2]).catch((error: unknown) => {
  process.stderr.write(`${formatStartupError(error)}\n`);
  process.exit(1);
});
