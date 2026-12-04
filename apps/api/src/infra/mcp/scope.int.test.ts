import { storedTokenHash } from '@gitaudience/db/auth/read';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Injectable } from '@nestjs/common';
import { startTestApi, type TestApi } from '@test/support/api.js';
import { bearer, makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { installedVersion } from '../../instance/version.js';
import type { McpCaller, McpTool, McpToolProvider } from './mcp-tool.js';

/** Fiche 22, model §4.1 (#88): the tools of /mcp by scope, their input and output schemas, serverInfo. */

/** The calls that reached a tool, with the caller it received. */
const calls: Array<{ tool: string; caller: McpCaller }> = [];

const echoOutput = z.object({ echo: z.string(), nested: z.object({ value: z.number() }) });

@Injectable()
class ScopedProbes implements McpToolProvider {
  tools(): McpTool[] {
    const agent: McpTool<z.ZodObject<{ text: z.ZodString }>, typeof echoOutput> = {
      name: 'probe_agent',
      description: 'Test tool of the agent scope: echoes its text.',
      scope: 'agent',
      inputSchema: z.object({ text: z.string().max(20) }),
      outputSchema: echoOutput,
      handler: async (input, caller) => {
        calls.push({ tool: 'probe_agent', caller });
        // Fields outside the output schema, at the root and nested: they never reach the client.
        const result = {
          echo: input.text,
          email: 'someone@example.test',
          nested: { value: 1, email: 'x@example.test' },
        };
        return result;
      },
    };
    const read: McpTool = {
      name: 'probe_read',
      description: 'Test tool of the read scope.',
      scope: 'read',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      handler: async (_input, caller) => {
        calls.push({ tool: 'probe_read', caller });
        return { ok: true };
      },
    };
    const broken: McpTool = {
      name: 'probe_broken_output',
      description: 'Test tool whose result its own schema refuses.',
      scope: 'agent',
      inputSchema: z.object({}),
      outputSchema: z.object({ required: z.string() }),
      handler: async (_input, caller) => {
        calls.push({ tool: 'probe_broken_output', caller });
        const result = { required: 1, other: 'internal detail' };
        // A result its own schema refuses (`required` is not a string): the probe of the generic error.
        return result;
      },
    };
    return [agent, read, broken];
  }
}

let db: TestDatabase;
let sql: pg.Pool;
let api: TestApi;
let agentToken: string;
let readToken: string;

async function tokenId(token: string): Promise<number> {
  const { rows } = await sql.query<{ id: number }>('SELECT id FROM api_tokens WHERE hash = $1', [
    storedTokenHash(token),
  ]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('unknown token');
  return id;
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${api.base}/mcp`), { requestInit: { headers: bearer(token) } }),
  );
  return client;
}

async function withClient<T>(token: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = await connect(token);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.pool('migrate');
  api = await startTestApi(db, { mcp: { toolProviders: [ScopedProbes] } });
  agentToken = await makeMcpToken(db, 'agent');
  readToken = await makeMcpToken(db, 'read');
});
afterAll(async () => {
  await api.close();
  await db.drop();
});
beforeEach(async () => {
  calls.length = 0;
});

describe('tools of /mcp by scope (#88, model §4.1)', () => {
  it('T22.10 each token lists only the tools of its scope', async () => {
    const agentTools = await withClient(agentToken, (client) => client.listTools());
    expect(agentTools.tools.map((tool) => tool.name).sort()).toEqual(['probe_agent', 'probe_broken_output']);
    const probe = agentTools.tools.find((tool) => tool.name === 'probe_agent');
    expect(probe?.inputSchema).toMatchObject({ type: 'object', properties: { text: { type: 'string' } } });
    const readTools = await withClient(readToken, (client) => client.listTools());
    expect(readTools.tools.map((tool) => tool.name)).toEqual(['probe_read']);
  });

  it('T22.10 a tool of the other scope gets forbidden_scope without being called', async () => {
    const fromRead = await withClient(readToken, (client) =>
      client.callTool({ name: 'probe_agent', arguments: { text: 'hi' } }),
    );
    const forbidden = { code: 'forbidden_scope', message: "This token's scope does not allow this tool." };
    expect(fromRead.isError).toBe(true);
    expect(fromRead.structuredContent).toEqual(forbidden);
    expect(fromRead.content).toEqual([{ type: 'text', text: JSON.stringify(forbidden) }]);
    const fromAgent = await withClient(agentToken, (client) => client.callTool({ name: 'probe_read', arguments: {} }));
    expect(fromAgent.structuredContent).toEqual(forbidden);
    expect(calls).toEqual([]);
  });

  it('T22.10 the tool receives the id, project and scope of the token', async () => {
    await withClient(agentToken, (client) => client.callTool({ name: 'probe_agent', arguments: { text: 'a' } }));
    await withClient(readToken, (client) => client.callTool({ name: 'probe_read', arguments: {} }));
    const { rows } = await sql.query<{ id: number; project_id: number }>('SELECT id, project_id FROM api_tokens');
    const byId = new Map(rows.map((r) => [r.id, r.project_id]));
    const agentId = await tokenId(agentToken);
    const readId = await tokenId(readToken);
    const agentProjectId = byId.get(agentId);
    const readProjectId = byId.get(readId);
    expect(agentProjectId).toBeDefined();
    expect(readProjectId).toBeDefined();
    expect(calls).toEqual([
      { tool: 'probe_agent', caller: { tokenId: agentId, projectId: agentProjectId, scope: 'agent' } },
      { tool: 'probe_read', caller: { tokenId: readId, projectId: readProjectId, scope: 'read' } },
    ]);
  });

  it('T22.10 an unknown name gets a JSON-RPC InvalidParams error', async () => {
    await withClient(agentToken, async (client) => {
      await expect(client.callTool({ name: 'next_people', arguments: {} })).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("T22.10 (revue de l'étape 4) the error of an unknown name has a fixed message: the name received is never echoed", async () => {
    await withClient(agentToken, async (client) => {
      const error = await client.callTool({ name: 'lena@acme.example', arguments: {} }).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: -32602 });
      expect(String((error as Error).message)).not.toContain('lena');
      expect(String((error as Error).message)).toContain('Unknown tool');
    });
  });

  it('T22.10 an invalid input gets validation without calling the tool', async () => {
    const result = await withClient(agentToken, (client) =>
      client.callTool({ name: 'probe_agent', arguments: { text: 'x'.repeat(21) } }),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: 'validation' });
    expect(calls).toEqual([]);
  });

  it('T22.10 the result is parsed by its output schema: an email at the root or nested never reaches the client', async () => {
    const result = await withClient(agentToken, (client) =>
      client.callTool({ name: 'probe_agent', arguments: { text: 'hello' } }),
    );
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ echo: 'hello', nested: { value: 1 } });
    expect(JSON.stringify(result)).not.toContain('example.test');
  });

  it('T22.10 a result its schema refuses gets the generic error, with nothing of the result', async () => {
    const result = await withClient(agentToken, (client) =>
      client.callTool({ name: 'probe_broken_output', arguments: {} }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: 'Internal server error' }]);
    expect(JSON.stringify(result)).not.toContain('internal detail');
    expect(calls.map((call) => call.tool)).toEqual(['probe_broken_output']);
  });

  it('T22.10 initialize gives the name and the installed version, and nothing else', async () => {
    const info = await withClient(readToken, async (client) => client.getServerVersion());
    expect(info).toEqual({ name: 'gitaudience', version: installedVersion() });
  });
});
