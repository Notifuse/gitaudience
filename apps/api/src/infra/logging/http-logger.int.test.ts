import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pinoHttp } from 'pino-http';
import { afterEach, describe, expect, it } from 'vitest';
import { loggerOptions } from './logger.js';

let server: Server | undefined;
afterEach(async () => {
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

describe('HTTP request logs (AGENTS.md §9, fiche 04 menace 7)', () => {
  it('log the path of a request without its query string', async () => {
    const lines: string[] = [];
    // The same options as the LoggerModule of the api (app.module.ts).
    const log = pinoHttp({
      ...loggerOptions('info', 'test'),
      stream: { write: (line: string) => void lines.push(line) },
    });
    server = createServer((request, response) => {
      log(request, response);
      response.end('ok');
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo; // listen() on a TCP port gives an AddressInfo
    await fetch(`http://127.0.0.1:${port}/api/github/manifest/callback?code=123456&state=abc`);

    const line = lines.join('');
    expect(line).toContain('/api/github/manifest/callback');
    expect(line).not.toContain('123456');
    expect(line).not.toContain('state=abc');
  });
});
