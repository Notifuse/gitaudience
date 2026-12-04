import { describe, expect, it } from 'vitest';
import { InvalidNoTransactionMigrationError, parseMigrationFile } from './files.js';

describe('migration files marked -- no-transaction', () => {
  it.each([
    ['CREATE INDEX CONCURRENTLY IF NOT EXISTS people_login ON people (login);', 'create', 'people_login'],
    [
      'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "people_Login" ON people USING btree (login);',
      'create',
      '"people_Login"',
    ],
    ['DROP INDEX CONCURRENTLY IF EXISTS people_login;', 'drop', 'people_login'],
    ['drop index concurrently if exists public.people_login', 'drop', 'public.people_login'],
  ])('T02.11 accepts a single index statement: %s', (statement, action, name) => {
    const file = parseMigrationFile('0042_index', `-- no-transaction\n${statement}\n`);
    expect(file.noTransaction).toBe(true);
    expect(file.concurrentIndex).toEqual({ action, name });
    expect(file.statements).toHaveLength(1);
  });

  it.each([
    [
      'two statements',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS a ON t (x);\n--> statement-breakpoint\nCREATE INDEX CONCURRENTLY IF NOT EXISTS b ON t (y);',
    ],
    [
      'two statements on one chunk',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS a ON t (x); CREATE INDEX CONCURRENTLY IF NOT EXISTS b ON t (y);',
    ],
    [
      'a SET',
      "SET lock_timeout = '1min';\n--> statement-breakpoint\nCREATE INDEX CONCURRENTLY IF NOT EXISTS a ON t (x);",
    ],
    ['CREATE INDEX without IF NOT EXISTS', 'CREATE INDEX CONCURRENTLY a ON t (x);'],
    ['DROP INDEX without IF EXISTS', 'DROP INDEX CONCURRENTLY a;'],
    ['a non concurrent index', 'CREATE INDEX IF NOT EXISTS a ON t (x);'],
    ['a table', 'CREATE TABLE t (x int);'],
    ['nothing', ''],
  ])('T02.11 refuses a -- no-transaction file with %s, before any execution', (_label, body) => {
    expect(() => parseMigrationFile('0042_index', `-- no-transaction\n${body}\n`)).toThrow(
      InvalidNoTransactionMigrationError,
    );
    expect(() => parseMigrationFile('0042_index', `-- no-transaction\n${body}\n`)).toThrow(/0042_index/);
  });

  it('an ordinary file keeps all its statements and has no concurrent index', () => {
    const file = parseMigrationFile(
      '0001_x',
      'CREATE TABLE a (x int);\n--> statement-breakpoint\nCREATE TABLE b (y int);',
    );
    expect(file.noTransaction).toBe(false);
    expect(file.concurrentIndex).toBeUndefined();
    expect(file.statements).toHaveLength(2);
  });
});
