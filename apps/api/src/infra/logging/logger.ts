import { maskEmails, maskEmailsDeep } from '@gitaudience/shared';
import { type Logger, type LoggerOptions, pino } from 'pino';

/**
 * Fields never written to the logs (AGENTS.md §9): secrets, tokens, login
 * codes and emails. pino's wildcard matches one level, so top-level keys,
 * one level down and the HTTP headers are listed.
 */
const sensitiveKeys = [
  'token',
  'code',
  'secret',
  'private_key',
  'password',
  'email',
  'SECRET_KEY',
  'POSTGRES_PASSWORD',
  'DATABASE_URL',
];

export const redactPaths: string[] = [
  'authorization',
  'cookie',
  'set-cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  // The page that sent the request: its query can hold a token (invitation link of fiche 10).
  'req.headers.referer',
  'res.headers["set-cookie"]',
  ...sensitiveKeys,
  ...sensitiveKeys.map((key) => `*.${key}`),
  '*.payload.emails',
  'payload.emails',
  // (v16, #108, #109; model §4.7, fiche 04 threat 7) the capabilities of the sub-agents and the addresses of a dossier.
  ...['crawl_capability', 'decide_capability', 'capability'].flatMap((key) => [key, `*.${key}`]),
  'crawl_dossier.emails',
  '*.crawl_dossier.emails',
  // #145: the queries of the web searches of the crawler.
  'crawl_dossier.searches',
  '*.crawl_dossier.searches',
];

/**
 * A request is logged by its path only: a query string can carry a code or a
 * token (manifest callback of fiche 11), and pino's redaction cannot mask
 * part of a string (fiche 04, threat 7).
 */
export function serializeRequest(request: Record<string, unknown>): Record<string, unknown> {
  const { query: _query, url, ...rest } = request;
  if (typeof url !== 'string') return maskEmailsDeep(rest);
  // Decode each segment before masking: international domains and even the local part can be percent-encoded.
  const path = url
    .split('?', 1)[0]
    ?.split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        // A malformed escape must neither break logging nor expose an unparseable segment.
        return '[invalid path segment]';
      }
    })
    .join('/');
  return maskEmailsDeep({ ...rest, url: path });
}

/** The longest message of an error kept in the logs. */
const MESSAGE_MAX = 300;
/** A SQLSTATE: five digits or capital letters. */
const SQLSTATE = /^[0-9A-Z]{5}$/;
/** The metadata of a PostgreSQL error kept in the logs: names of objects, never a value (no `detail`, `where`, `hint`). */
const DATABASE_FIELDS = ['constraint', 'table', 'column', 'schema', 'dataType', 'routine'] as const;

function codeOf(error: Error): string | number | undefined {
  const code: unknown = 'code' in error ? error.code : undefined;
  return typeof code === 'string' || typeof code === 'number' ? code : undefined;
}

/** A query wrapped by Drizzle (`DrizzleQueryError`): its message holds the text of the query and its params. */
function isWrappedQuery(error: Error): boolean {
  return 'query' in error && 'params' in error;
}

function isDatabaseError(error: Error): boolean {
  const code = codeOf(error);
  return typeof code === 'string' && SQLSTATE.test(code);
}

/**
 * The message of a database error, cut before its first value: PostgreSQL
 * quotes a value after `:` or between quotes (`invalid input syntax for type
 * uuid: "…"`, `Key (…)=(…)`); what comes before is the kind of the error.
 */
function databaseMessage(message: string): string {
  const cut = message.search(/[:"(=]/);
  return (cut === -1 ? message : message.slice(0, cut)).trim().slice(0, MESSAGE_MAX);
}

/** The frames of a stack, without its first lines (they repeat the message). */
function framesOf(stack: string | undefined): string | undefined {
  if (stack === undefined) return undefined;
  const frames = stack.split('\n').filter((line) => /^\s+at /.test(line));
  return frames.length === 0 ? undefined : maskEmails(frames.join('\n'));
}

/**
 * Errors are logged by a list of allowed metadata (fiche 04, threat 7;
 * revue de l'étape 4): the class, a safe message, the frames of the stack,
 * the code (SQLSTATE, DomainError) under `errorCode` (`*.code` masks
 * `err.code`), the names of the constraint, table and column of a database
 * error, and its cause. Never the text of a query, its params, the `detail`
 * of PostgreSQL nor any other field: a failed query can carry a dossier and
 * its emails. The message of a query wrapped by Drizzle is replaced, the
 * message of a database error cut before its first value, any other message
 * masked of its addresses and bounded.
 */
export function serializeError(error: unknown, depth = 0): unknown {
  if (!(error instanceof Error)) return typeof error === 'object' && error !== null ? { type: 'unknown' } : error;
  const serialized: Record<string, unknown> = { type: error.constructor.name };
  if (isWrappedQuery(error)) serialized.message = 'Failed query';
  else if (isDatabaseError(error)) serialized.message = databaseMessage(error.message);
  else serialized.message = maskEmails(error.message).slice(0, MESSAGE_MAX);
  const stack = framesOf(error.stack);
  if (stack !== undefined) serialized.stack = stack;
  const code = codeOf(error);
  if (code !== undefined) serialized.errorCode = code;
  for (const field of DATABASE_FIELDS) {
    const value: unknown = field in error ? (error as unknown as Record<string, unknown>)[field] : undefined; // a read of a known field
    if (typeof value === 'string') serialized[field] = value;
  }
  if (error.cause !== undefined && depth < 3) serialized.cause = serializeError(error.cause, depth + 1);
  return serialized;
}

export function loggerOptions(level: string, name: string): LoggerOptions {
  return {
    name,
    level,
    redact: { paths: redactPaths, censor: '[redacted]' },
    serializers: { req: serializeRequest, err: (error: unknown) => serializeError(error) },
  };
}

export function createLogger(level: string, name: string, destination?: pino.DestinationStream): Logger {
  return destination === undefined ? pino(loggerOptions(level, name)) : pino(loggerOptions(level, name), destination);
}
