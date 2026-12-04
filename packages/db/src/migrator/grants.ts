import type { ClientBase } from 'pg';

/** Keep public access closed; the common application role owns its objects. */
export async function applyGrants(client: ClientBase): Promise<void> {
  await client.query(`DO $$ BEGIN
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  END $$`);
  await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
}
