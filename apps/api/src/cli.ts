#!/usr/bin/env node
import { loginLinkCommand } from './auth/login-link.js';
import { bootstrapApi } from './entrypoints/api.js';
import { migrateCommand } from './entrypoints/migrate.js';
import { seedCommand } from './entrypoints/seed.js';
import { formatStartupError } from './entrypoints/startup-error.js';
import { bootstrapWorker } from './entrypoints/worker.js';

/**
 * `gitaudience <migrate|api|worker|seed|login-link>`: the three entry points of the single image (fiche 00),
 * `seed` (fiche 23) and `login-link` (fiche 10).
 */
async function main(command: string | undefined): Promise<void> {
  switch (command) {
    case 'migrate':
      if (process.argv.slice(3).some((arg) => arg !== '--adopt-init'))
        throw new Error('Usage: gitaudience migrate [--adopt-init]');
      await migrateCommand(process.env, { adoptInitial: process.argv.includes('--adopt-init') });
      return;
    case 'api':
      await bootstrapApi({ source: process.env });
      return;
    case 'worker':
      await bootstrapWorker({ source: process.env });
      return;
    case 'seed':
      process.exitCode = await seedCommand(process.argv.slice(3), process.env);
      return;
    case 'login-link':
      process.exitCode = await loginLinkCommand(process.argv.slice(3), process.env);
      return;
    default:
      process.stderr.write('Usage: gitaudience <migrate|api|worker|seed|login-link>\n');
      process.exitCode = 2;
  }
}

main(process.argv[2]).catch((error: unknown) => {
  process.stderr.write(`${formatStartupError(error)}\n`);
  process.exit(1);
});
