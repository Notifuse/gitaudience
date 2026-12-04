import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';

/**
 * How the journeys reach the stack they run on (make test-e2e): the Docker
 * stack of test/e2e/stack-smoke.sh (compose project `gitaudience_e2e`), or,
 * when `E2E_DEV_DATABASE` is set, a `make dev` whose database is that one
 * (the api and the worker on the host, Postgres in the container of
 * `make dev`): to rerun one journey while the console is changed.
 */

const PROJECT = process.env.E2E_COMPOSE_PROJECT ?? 'gitaudience_e2e_v17';
const DEV_DATABASE = process.env.E2E_DEV_DATABASE;
const DEV_POSTGRES = process.env.E2E_DEV_POSTGRES_CONTAINER ?? 'gitaudience_dev_v17-postgres-1';
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** One value read in the database of the stack, as text (`psql -tA`). */
export function scalar(query: string): string {
  const args =
    DEV_DATABASE === undefined
      ? [
          'compose',
          '-p',
          PROJECT,
          'exec',
          '-T',
          '-u',
          'postgres',
          'postgres',
          'psql',
          '-U',
          'postgres',
          '-d',
          'gitaudience',
          '-tAc',
          query,
        ]
      : ['exec', '-u', 'postgres', DEV_POSTGRES, 'psql', '-U', 'postgres', '-d', DEV_DATABASE, '-tAc', query];
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

/** `gitaudience login-link <email>` (fiche 10): a login link without SMTP. */
function loginLink(email: string): string {
  if (DEV_DATABASE === undefined) {
    return execFileSync('docker', ['compose', '-p', PROJECT, 'exec', '-T', 'api', 'gitaudience', 'login-link', email], {
      encoding: 'utf8',
    });
  }
  return execFileSync('pnpm', ['--silent', '--filter', '@gitaudience/api', 'run', 'login-link:dev', email], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      POSTGRES_PASSWORD: undefined,
      DATABASE_URL:
        process.env.E2E_DEV_DATABASE_URL ?? `postgres://gitaudience:postgres-dev@localhost:55432/${DEV_DATABASE}`,
    },
  });
}

/** Logs in by a login link (the code requests of an address are limited: fiche 10). */
export async function logIn(page: Page, email: string): Promise<void> {
  // Unmount any open console screen before opening the login link so in-flight polling requests
  // from an earlier session cannot arrive afterward and overwrite the new session cookie.
  await page.goto('about:blank');
  const link = loginLink(email).match(/https?:\/\/\S+\/api\/auth\/link\?token=[A-Za-z0-9_-]+/)?.[0];
  if (link === undefined) throw new Error('gitaudience login-link printed no link');
  await page.goto(new URL(link).pathname + new URL(link).search);
}
