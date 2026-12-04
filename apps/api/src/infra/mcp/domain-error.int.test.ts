import { DomainError } from '@gitaudience/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Controller, Get, type INestApplication, Inject, Injectable, Module } from '@nestjs/common';
import { apiSource } from '@test/support/env.js';
import { bearer, makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bootstrapApi } from '../../entrypoints/api.js';
import { RouteAction } from '../auth/route-action.js';
import type { McpTool, McpToolProvider } from './mcp-tool.js';

// A probe service shared by REST and MCP, as business services will be (fiche 01).
@Injectable()
class ProbeService {
  startSync(): never {
    throw new DomainError('sync_running');
  }
}

@Controller('api/probe')
class ProbeController {
  constructor(@Inject(ProbeService) private readonly service: ProbeService) {}

  @Get()
  @RouteAction('public', 'read')
  start(): never {
    return this.service.startSync();
  }
}

@Injectable()
class ProbeTools implements McpToolProvider {
  constructor(@Inject(ProbeService) private readonly service: ProbeService) {}

  tools(): McpTool[] {
    const probe: McpTool = {
      name: 'probe_sync',
      description: 'Test tool: raises sync_running.',
      scope: 'agent',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      handler: async () => this.service.startSync(),
    };
    const crash: McpTool = {
      name: 'probe_crash',
      description: 'Test tool: raises an unexpected error carrying internal details.',
      scope: 'agent',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      handler: async () => {
        throw new Error('duplicate key value (email)=(someone@example.test) violates people_email_key');
      },
    };
    return [probe, crash];
  }
}

@Module({ providers: [ProbeService], controllers: [ProbeController], exports: [ProbeService] })
class ProbeModule {}

let db: TestDatabase;
let app: INestApplication;
let baseUrl: string;
let token: string;

beforeAll(async () => {
  db = await createTestDatabase();
  token = await makeMcpToken(db);
  app = await bootstrapApi({
    source: apiSource(db),
    port: 0,
    imports: [ProbeModule],
    mcp: { imports: [ProbeModule], toolProviders: [ProbeTools] },
  });
  baseUrl = await app.getUrl();
});

afterAll(async () => {
  await app.close();
  await db.drop();
});

describe('DomainError at the frontiers', () => {
  it('T01.6 a DomainError raised by a service gives the same code in REST and in MCP', async () => {
    const rest = await fetch(`${baseUrl}/api/probe`);
    expect(rest.status).toBe(409);
    const restBody: unknown = await rest.json();
    expect(restBody).toEqual({ code: 'sync_running', message: 'A sync of this repository is already running.' });

    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: bearer(token) } }),
    );
    try {
      const result = await client.callTool({ name: 'probe_sync', arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual(restBody);
    } finally {
      await client.close();
    }
  });

  it('an unexpected error gives the agent a generic error, never its message', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: bearer(token) } }),
    );
    try {
      const result = await client.callTool({ name: 'probe_crash', arguments: {} });
      expect(result.isError).toBe(true);
      const text = JSON.stringify(result);
      expect(text).not.toContain('someone@example.test');
      expect(text).not.toContain('people_email_key');
      expect(result.content).toEqual([{ type: 'text', text: 'Internal server error' }]);
    } finally {
      await client.close();
    }
  });
});
