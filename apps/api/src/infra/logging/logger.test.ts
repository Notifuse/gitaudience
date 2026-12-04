import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

function capture(): { lines: string[]; stream: { write(line: string): void } } {
  const lines: string[] = [];
  return { lines, stream: { write: (line: string) => void lines.push(line) } };
}

describe('logger redaction (AGENTS.md §9)', () => {
  it('masks fully encoded and international email addresses in paths, even beside malformed escapes', () => {
    for (const path of [
      '/api/people/1/labels/alice%40ex%C3%A4mple.com',
      '/api/people/1/labels/%61%6c%69%63%65%40example%2ecom',
      '/api/people/1/labels/alice%40ex%C3%A4mple.com/%zz',
    ]) {
      const { lines, stream } = capture();
      createLogger('info', 'test', stream).info({ req: { url: path } }, 'request');
      expect(lines.join('')).not.toContain('alice');
      expect(lines.join('')).not.toContain('%61%6c%69%63%65');
      expect(lines.join('')).toContain('/api/people/1/labels/');
    }
  });
  it('T20.6 masks an email carried by an annotation URL and its decoded route parameter', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', 'test', stream);
    logger.info(
      { req: { url: '/api/people/1/labels/alice%40acme.example', params: { label: 'alice@acme.example' } } },
      'request',
    );
    expect(lines.join('')).not.toContain('alice');
    expect(lines.join('')).toContain('/api/people/1/labels/');
  });
  it('masks secrets, tokens, codes, emails and auth headers', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', 'test', stream);
    logger.info(
      {
        authorization: 'Bearer ga_live_abc',
        code: '123456',
        token: 't',
        login: { email: 'someone@example.test', code: '654321' },
        app: { secret: 's', private_key: 'k', password: 'p' },
        enrichment: { payload: { emails: ['a@example.test'] } },
        req: {
          headers: {
            authorization: 'Bearer x',
            cookie: 'session=y',
            referer: 'https://audience.example.test/login?invitation=tok_secret',
          },
        },
        res: { headers: { 'set-cookie': 'session=z' } },
        repo: 'owner/name',
      },
      'event',
    );
    const line = lines.join('');
    for (const value of [
      'ga_live_abc',
      '123456',
      '654321',
      'someone@example.test',
      'a@example.test',
      'session=',
      'tok_secret',
    ]) {
      expect(line).not.toContain(value);
    }
    expect(line).toContain('owner/name');
    expect(line).toContain('[redacted]');
  });

  it('T04.7 (v16, #108) masks the capabilities of the sub-agents and the addresses of a dossier, at the root and one level down', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', 'test', stream);
    logger.info(
      {
        crawl_capability: 'capCrawlRootxxxxxxxxxxxx',
        input: {
          crawl_capability: 'capCrawlNestedxxxxxxxxxx',
          decide_capability: 'capDecideNestedxxxxxxxxx',
          capability: 'capPlainNestedxxxxxxxxxx',
          crawl_dossier: { emails: [{ email: 'lena@acme.example', source_url: 'https://acme.example/' }] },
        },
        decide_capability: 'capDecideRootxxxxxxxxxxx',
        crawl_dossier: { emails: [{ email: 'root@acme.example' }], sources: [] },
        lock_id: '00000000-0000-4000-a000-000000000001',
      },
      'event',
    );
    const line = lines.join('');
    for (const value of ['capCrawlRoot', 'capCrawlNested', 'capDecideNested', 'capPlainNested', 'capDecideRoot']) {
      expect(line).not.toContain(value);
    }
    expect(line).not.toContain('lena@acme.example');
    expect(line).not.toContain('root@acme.example');
    expect(line).toContain('00000000-0000-4000-a000-000000000001');
  });

  it('T04.31 (#145) masks the queries of the web searches of a dossier, at the root and one level down', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', 'test', stream);
    logger.info(
      {
        input: { crawl_dossier: { searches: [{ query: 'Nested-Query-Lumora', used: true }], sources: [] } },
        crawl_dossier: { searches: [{ query: 'Root-Query-Lumora', used: false }], sources: [] },
      },
      'event',
    );
    const line = lines.join('');
    expect(line).not.toContain('Nested-Query-Lumora');
    expect(line).not.toContain('Root-Query-Lumora');
  });

  it('keeps the code of an error (SQLSTATE, DomainError) under errorCode, while *.code stays masked', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', 'test', stream);
    const sqlError = Object.assign(new Error('permission denied for table people'), { code: '42501' });
    logger.error({ err: sqlError, login: { code: '654321' } }, 'query failed');
    const entry = JSON.parse(lines.join(''));
    expect(entry.err.errorCode).toBe('42501');
    expect(entry.err.message).toBe('permission denied for table people');
    expect(JSON.stringify(entry)).not.toContain('654321');
  });

  it('T04.7 (v16) a database error is logged by its metadata only: class, SQLSTATE, constraint; never its query, its params, its detail nor an address of its message', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', 'test', stream);
    const dossier = JSON.stringify({ emails: [{ email: 'lena@acme.example', source_url: 'https://acme.example/' }] });
    const cause = Object.assign(
      new Error('insert or update on table "lock_dossiers" violates foreign key constraint'),
      {
        name: 'error',
        severity: 'ERROR',
        code: '23503',
        constraint: 'lock_dossiers_lock_fk',
        table: 'lock_dossiers',
        detail: 'Key (person_id)=(7) is not present; lena@acme.example',
        where: 'SQL statement with lena@acme.example',
      },
    );
    class DrizzleQueryError extends Error {
      constructor(
        readonly query: string,
        readonly params: unknown[],
        override readonly cause: unknown,
      ) {
        super(`Failed query: ${query}\nparams: ${params.join(',')}`);
      }
    }
    const error = new DrizzleQueryError('insert into "lock_dossiers" values ($1, $2)', [7, dossier], cause);
    logger.error({ err: error }, 'tool failed');
    const line = lines.join('');
    expect(line).not.toContain('lena');
    expect(line).not.toContain('acme.example');
    expect(line).not.toContain('insert into');
    expect(line).not.toContain('Key (person_id)');
    const entry = JSON.parse(line);
    expect(entry.err.type).toBe('DrizzleQueryError');
    expect(entry.err.message).toBe('Failed query');
    expect(entry.err.cause).toMatchObject({
      errorCode: '23503',
      constraint: 'lock_dossiers_lock_fk',
      table: 'lock_dossiers',
    });
    expect(Object.keys(entry.err)).not.toContain('params');
    expect(entry.err.stack).not.toContain('Failed query');
  });

  it('T04.7 (v16) the message of a database error is cut before any quoted value, and the message of another error is masked of its addresses', () => {
    const { lines, stream } = capture();
    const logger = createLogger('info', 'test', stream);
    const sqlError = Object.assign(new Error('invalid input syntax for type uuid: "lena@acme.example"'), {
      code: '22P02',
    });
    logger.error({ err: sqlError }, 'query failed');
    logger.error({ err: new Error('could not reach lena@acme.example') }, 'other');
    const [first, second] = lines.map((line) => JSON.parse(line));
    expect(first.err.message).toBe('invalid input syntax for type uuid');
    expect(second.err.message).toBe('could not reach [email hidden]');
    expect(lines.join('')).not.toContain('lena@acme.example');
  });
});
