import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Injectable } from '@nestjs/common';
import { logIn, startTestApi, TEST_PUBLIC_URL, TEST_ROOT_EMAIL, type TestApi } from '@test/support/api.js';
import { bearer, makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { McpTool, McpToolProvider } from '../mcp/mcp-tool.js';

@Injectable()
class EchoTools implements McpToolProvider {
  tools(): McpTool[] {
    return [
      {
        name: 'echo',
        description: 'Test tool: answers what it receives.',
        scope: 'agent',
        inputSchema: z.object({ text: z.string() }),
        outputSchema: z.object({ text: z.string() }),
        handler: async (input) => ({ text: input.text }),
      },
    ];
  }
}

let db: TestDatabase;
let api: TestApi;
let owner: string;
let token: string;

beforeAll(async () => {
  db = await createTestDatabase();
  token = await makeMcpToken(db);
  api = await startTestApi(db, { mcp: { toolProviders: [EchoTools] } });
  owner = await logIn(api, TEST_ROOT_EMAIL);
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

/** A request with a raw body, as a client that sends a broken JSON would. */
function rawRequest(method: string, path: string, body: string, cookie?: string): Promise<Response> {
  return fetch(`${api.base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Origin: TEST_PUBLIC_URL,
      ...(cookie === undefined ? {} : { Cookie: cookie }),
    },
    body,
  });
}

const validation = { code: 'validation', message: 'The data sent is invalid.' };

describe('request bodies (model §4.9)', () => {
  it('T00.17 a body that is not valid JSON, or a JSON string, gets validation on a public route, a configure route and /mcp', async () => {
    const routes = [
      ['POST', '/api/auth/code', undefined],
      ['PUT', '/api/config/draft', owner],
      ['POST', '/mcp', undefined],
    ] as const;
    for (const [method, path, cookie] of routes) {
      for (const body of ['{"email": ', '"abc"', 'null']) {
        const response = await rawRequest(method, path, body, cookie);
        expect(response.status, `${path} ${body}`).toBe(400);
        expect(await response.json(), `${path} ${body}`).toEqual(validation);
      }
    }
  });

  it('T00.17 a valid MCP call still goes through', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: bearer(token) } }),
    );
    try {
      const result = await client.callTool({ name: 'echo', arguments: { text: 'hello' } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ text: 'hello' });
    } finally {
      await client.close();
    }
  });
});
