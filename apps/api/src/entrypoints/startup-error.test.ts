import { DatabaseOwnerError, ModifiedMigrationError, QueuePolicyMismatchError } from '@gitaudience/db/migrator';
import { InvalidEnvError } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { formatStartupError } from './startup-error.js';

describe('start-up errors printed by the CLI', () => {
  it('prints the message only for the known start-up errors', () => {
    const known = [
      new InvalidEnvError(['SECRET_KEY'], 'SECRET_KEY: required'),
      new DatabaseOwnerError(),
      new ModifiedMigrationError('init'),
      new QueuePolicyMismatchError('github.manifest_exchange', 'exclusive', 'standard'),
    ];
    for (const error of known) expect(formatStartupError(error)).toBe(error.message);
  });

  it('prints the stack of an unexpected error', () => {
    const error = new TypeError('cannot read properties of undefined');
    expect(formatStartupError(error)).toBe(error.stack);
    expect(formatStartupError('plain')).toBe('plain');
  });
});
