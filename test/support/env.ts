import type { TestDatabase } from './postgres/database.js';

const smtp = {
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_USERNAME: 'test',
  SMTP_PASSWORD: 'test',
  SMTP_FROM_EMAIL: 'noreply@example.test',
  SMTP_FROM_NAME: 'GitAudience',
  SMTP_USE_TLS: 'false',
};

/** SMTP variables without which a process refuses to start (fiche 00). */
export const smtpRequiredVariables = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_FROM_EMAIL'];

/** Fixed 32-byte secrets in base64 (as `openssl rand -base64 32`), test only. */
export const testSessionSecret = Buffer.alloc(32, 2).toString('base64');
export const testSecretKey = Buffer.alloc(32, 2).toString('base64');

/** Environment of the api process for a test database (role gitaudience). */
export function apiSource(db: TestDatabase, overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: db.url('api'),
    PUBLIC_URL: 'http://localhost:3000',
    ROOT_EMAIL: 'owner@example.test',
    SECRET_KEY: testSessionSecret,
    LOG_LEVEL: 'silent',
    ...smtp,
    ...overrides,
  };
}

/** Environment of the worker process for a test database (role gitaudience). */
export function workerSource(db: TestDatabase, overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: db.url('worker'),
    PUBLIC_URL: 'http://localhost:3000',
    SECRET_KEY: testSecretKey,
    LOG_LEVEL: 'silent',
    ...smtp,
    ...overrides,
  };
}

/** Environment of the api process in demo mode (`DEMO_MODE=true`, fiche 23): no ROOT_EMAIL, SECRET_KEY or SMTP. */
export function demoApiSource(db: TestDatabase, overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: db.url('api'),
    PUBLIC_URL: 'http://localhost:3000',
    DEMO_MODE: 'true',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

/** Environment of the worker process in demo mode (`DEMO_MODE=true`, fiche 23): no SECRET_KEY or SMTP. */
export function demoWorkerSource(db: TestDatabase, overrides: Record<string, string | undefined> = {}) {
  return {
    DATABASE_URL: db.url('worker'),
    PUBLIC_URL: 'http://localhost:3000',
    DEMO_MODE: 'true',
    DEMO_SEED: '1',
    DEMO_RESET_CRON: '0 4 * * *',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}
