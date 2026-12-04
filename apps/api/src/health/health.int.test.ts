import type { INestApplication } from '@nestjs/common';
import { apiSource } from '@test/support/env.js';
import { databaseUrl } from '@test/support/postgres/container.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../entrypoints/api.js';
import { HEALTH_TIMEOUT_MS } from './health.js';

let db: TestDatabase;
let app: INestApplication;

beforeAll(async () => {
  db = await createTestDatabase();
  app = await bootstrapApi({ source: apiSource(db), port: 0 });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

async function healthUrl(): Promise<string> {
  return `${(await app.getUrl()).replace('[::1]', 'localhost')}/health`;
}

/** Makes this test database unreachable for the api only: the shared Postgres keeps running. */
async function cutDatabase(): Promise<void> {
  const admin = new pg.Client({ connectionString: databaseUrl(db.info, 'superuser', 'postgres') });
  await admin.connect();
  try {
    await admin.query(`ALTER DATABASE "${db.name}" ALLOW_CONNECTIONS false`);
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [db.name]);
  } finally {
    await admin.end();
  }
}

describe('GET /health', () => {
  it('T00.13 answers 200 {"status":"ok"} without a session and without any other field', async () => {
    const response = await fetch(await healthUrl());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('T00.13 answers 503 {"status":"unavailable"} within the delay when its database is unreachable, without the database error', async () => {
    await cutDatabase();
    const started = Date.now();
    const response = await fetch(await healthUrl());
    const text = await response.text();
    expect(Date.now() - started).toBeLessThan(HEALTH_TIMEOUT_MS);
    expect(response.status).toBe(503);
    expect(JSON.parse(text)).toEqual({ status: 'unavailable' });
  });
});
