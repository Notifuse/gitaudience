import type { ClientBase } from 'pg';

export class DatabaseOwnerError extends Error {
  constructor() {
    super('The PostgreSQL application account must own this database before migrate runs. Nothing was applied.');
    this.name = 'DatabaseOwnerError';
  }
}

/** Refuse an incorrectly provisioned external database before any DDL. */
export async function assertDatabaseOwner(client: ClientBase): Promise<void> {
  const { rows } = await client.query<{ owner: boolean }>(
    'SELECT datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owner FROM pg_database WHERE datname = current_database()',
  );
  if (rows[0]?.owner !== true) throw new DatabaseOwnerError();
}
