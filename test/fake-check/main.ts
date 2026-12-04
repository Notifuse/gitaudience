import { readFile } from 'node:fs/promises';
import { type FakeCheckOptions, startFakeCheck } from './server.js';

/**
 * Standalone fake `check.gitaudience.com` server for `make dev` and e2e stacks
 * (AGENTS.md §3, §7, fiche 23, fiche 26). Never packaged into the production
 * image.
 *
 * Default repos match the `dev` fixture scenario (`packages/fixtures/src/scenarios/dev.ts`):
 * - `neravo/orbit` (repoId 3_000_000_000_001, ownerId 4_000_000_000_001): `badge`
 * - `neravo/beacon` (repoId 3_000_000_000_002, ownerId 4_000_000_000_001): `free`
 *
 * When `FAKE_CHECK_TLS_CERT` and `FAKE_CHECK_TLS_KEY` are set (e2e stack),
 * also listens on `FAKE_CHECK_HTTPS_PORT` (default 443) over TLS while keeping
 * the HTTP port `PORT` open for `/__fake/*` control endpoints and Playwright.
 */
const port = Number(process.env.FAKE_CHECK_PORT ?? process.env.PORT ?? '4020');
const host = process.env.HOST ?? '127.0.0.1';
const scenarioFile = process.env.FAKE_CHECK_SCENARIO;
const publicOrigin = process.env.FAKE_CHECK_PUBLIC_ORIGIN?.replace(/\/+$/, '');

const defaultSponsor =
  publicOrigin === undefined || publicOrigin === ''
    ? undefined
    : {
        name: 'Notifuse',
        logo_url: `${publicOrigin}/logos/notifuse.svg`,
        tagline: 'Open-source emailing tool by the creator of GitAudience',
        url: 'https://notifuse.com',
      };

const defaultScenario: FakeCheckOptions = {
  repos: {
    'neravo/orbit': {
      repoId: 3_000_000_000_001,
      ownerId: 4_000_000_000_001,
      stargazerCount: 250,
      status: 'badge',
    },
    'neravo/beacon': {
      repoId: 3_000_000_000_002,
      ownerId: 4_000_000_000_001,
      stargazerCount: 50,
      status: 'free',
    },
  },
  ...(defaultSponsor === undefined ? {} : { sponsor: defaultSponsor }),
};

const freeScenario: FakeCheckOptions = {
  repos: {},
  ...(defaultSponsor === undefined ? {} : { sponsor: defaultSponsor }),
};

const scenario: FakeCheckOptions =
  scenarioFile === undefined || scenarioFile === '' || scenarioFile === 'dev'
    ? defaultScenario
    : scenarioFile === 'free'
      ? freeScenario
      : (JSON.parse(await readFile(scenarioFile, 'utf8')) as FakeCheckOptions);

const certFile = process.env.FAKE_CHECK_TLS_CERT;
const keyFile = process.env.FAKE_CHECK_TLS_KEY;
const alsoHttps =
  certFile !== undefined && certFile !== '' && keyFile !== undefined && keyFile !== ''
    ? {
        options: {
          cert: await readFile(certFile),
          key: await readFile(keyFile),
        },
        port: Number(process.env.FAKE_CHECK_HTTPS_PORT ?? '443'),
        host,
      }
    : undefined;

const fake = await startFakeCheck({
  ...scenario,
  port,
  host,
  ...(alsoHttps === undefined ? {} : { alsoHttps }),
});
process.stdout.write(
  `fake check listening on ${fake.origin}${alsoHttps === undefined ? '' : ` and https://${host}:${alsoHttps.port}`}\n`,
);
