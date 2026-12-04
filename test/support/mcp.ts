import { createDb } from '@gitaudience/db';
import { storedTokenHash } from '@gitaudience/db/auth/read';
import { makeApiToken } from '../factories/access.js';
import type { TestDatabase } from './postgres/database.js';

let counter = 0;

/**
 * A valid MCP token of the test database (fiche 22: stored as its SHA-256
 * hash), for the tests that call /mcp: the token guard refuses any request
 * without one (model §4.1).
 */
export async function makeMcpToken(
  db: TestDatabase,
  scope: 'agent' | 'read' = 'agent',
  projectId?: number,
): Promise<string> {
  counter += 1;
  const token = `ga_live_test${String(counter).padStart(4, '0')}${'x'.repeat(35)}`;
  await makeApiToken(createDb(db.pool('worker')), {
    ...(projectId === undefined ? {} : { projectId }),
    scope,
    hash: storedTokenHash(token),
    prefix: token.slice(0, 12),
  });
  return token;
}

/** The headers of a /mcp request with this token. */
export function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}
