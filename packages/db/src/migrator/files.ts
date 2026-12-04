import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

const journalSchema = z.object({
  entries: z.array(z.object({ idx: z.number().int(), tag: z.string().min(1), breakpoints: z.boolean() })),
});

/** The single statement of a `-- no-transaction` file (model §8). */
export interface ConcurrentIndex {
  action: 'create' | 'drop';
  /** The index name as written in the file (quoted or not, maybe schema-qualified for a drop). */
  name: string;
}

export interface MigrationFile {
  tag: string;
  hash: string;
  /** Marked `-- no-transaction`: a single CREATE or DROP INDEX CONCURRENTLY (model §8). */
  noTransaction: boolean;
  /** Set for a `-- no-transaction` file. */
  concurrentIndex?: ConcurrentIndex;
  statements: string[];
}

/** A `-- no-transaction` file that is not a single index statement: refused before any migration runs. */
export class InvalidNoTransactionMigrationError extends Error {
  constructor(tag: string) {
    super(
      `Migration ${tag} is marked -- no-transaction but does not hold a single ` +
        '"CREATE INDEX CONCURRENTLY IF NOT EXISTS" or "DROP INDEX CONCURRENTLY IF EXISTS" statement ' +
        '(model §8). Nothing was applied.',
    );
    this.name = 'InvalidNoTransactionMigrationError';
  }
}

const NO_TRANSACTION = /^\s*--\s*no-transaction\s*$/m;
const BREAKPOINT = '--> statement-breakpoint';
const IDENTIFIER = '(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)';
const CREATE_INDEX = new RegExp(
  `^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+CONCURRENTLY\\s+IF\\s+NOT\\s+EXISTS\\s+(${IDENTIFIER})\\s+ON\\s+[^;]+;?$`,
  'is',
);
const DROP_INDEX = new RegExp(
  `^DROP\\s+INDEX\\s+CONCURRENTLY\\s+IF\\s+EXISTS\\s+(${IDENTIFIER}(?:\\.${IDENTIFIER})?)\\s*;?$`,
  'is',
);

function withoutComments(statement: string): string {
  return statement.replace(/^\s*--.*$/gm, '').trim();
}

function concurrentIndexOf(tag: string, statements: readonly string[]): ConcurrentIndex {
  const [only, ...rest] = statements.map(withoutComments);
  if (only === undefined || rest.length > 0) throw new InvalidNoTransactionMigrationError(tag);
  const created = CREATE_INDEX.exec(only);
  if (created?.[1] !== undefined) return { action: 'create', name: created[1] };
  const dropped = DROP_INDEX.exec(only);
  if (dropped?.[1] !== undefined) return { action: 'drop', name: dropped[1] };
  throw new InvalidNoTransactionMigrationError(tag);
}

/** Parses one migration file; a `-- no-transaction` file must be a single index statement. */
export function parseMigrationFile(tag: string, sql: string): MigrationFile {
  const statements = sql
    .split(BREAKPOINT)
    .map((statement) => statement.trim())
    .filter((statement) => withoutComments(statement) !== '');
  const hash = createHash('sha256').update(sql).digest('hex');
  if (!NO_TRANSACTION.test(sql)) return { tag, hash, noTransaction: false, statements };
  return { tag, hash, noTransaction: true, concurrentIndex: concurrentIndexOf(tag, statements), statements };
}

/**
 * Reads the migrations listed in drizzle-kit's journal, in order. A malformed
 * `-- no-transaction` file stops here, before any migration is applied.
 */
export async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const journal = journalSchema.parse(JSON.parse(await readFile(join(dir, 'meta', '_journal.json'), 'utf8')));
  const entries = [...journal.entries].sort((a, b) => a.idx - b.idx);
  const files: MigrationFile[] = [];
  for (const entry of entries) {
    files.push(parseMigrationFile(entry.tag, await readFile(join(dir, `${entry.tag}.sql`), 'utf8')));
  }
  return files;
}

/** Tag of the last migration shipped with this image. */
export async function latestMigrationTag(dir: string): Promise<string> {
  const files = await readMigrations(dir);
  const last = files.at(-1);
  if (last === undefined) throw new Error(`No migration found in ${dir}`);
  return last.tag;
}
