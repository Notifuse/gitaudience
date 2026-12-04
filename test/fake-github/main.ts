import { readFile } from 'node:fs/promises';
import { startFakeGithub } from './server.js';

// Fake GitHub for `make dev` and the e2e stack. Scenario: FAKE_GITHUB_SCENARIO
// (JSON file), or PUT /__fake/scenario at run time.
const port = Number(process.env.PORT ?? '4010');
const file = process.env.FAKE_GITHUB_SCENARIO;
const scenario = file === undefined ? {} : JSON.parse(await readFile(file, 'utf8'));
const fake = await startFakeGithub(scenario, { port, host: process.env.HOST ?? '127.0.0.1' });
process.stdout.write(`fake GitHub listening on ${fake.url}\n`);
