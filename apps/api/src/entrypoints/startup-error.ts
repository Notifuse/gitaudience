import {
  DatabaseOwnerError,
  InitialMigrationHistoryError,
  ModifiedMigrationError,
  QueuePolicyMismatchError,
} from '@gitaudience/db/migrator';
import { InvalidEnvError } from '@gitaudience/shared';

const knownStartupErrors = [
  InitialMigrationHistoryError,
  InvalidEnvError,
  DatabaseOwnerError,
  ModifiedMigrationError,
  QueuePolicyMismatchError,
];

/**
 * What the CLI prints when a command fails: the message of a known start-up
 * error (it names a variable, a role or a migration, never a secret value),
 * the stack of anything else.
 */
export function formatStartupError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  if (knownStartupErrors.some((type) => error instanceof type)) return error.message;
  return error.stack ?? error.message;
}
