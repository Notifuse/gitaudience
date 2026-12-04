import type { INestApplication } from '@nestjs/common';
import { Controller, Delete, Get, Module, Patch, Post, Put } from '@nestjs/common';
import { apiSource } from '@test/support/env.js';
import { bearer, makeMcpToken } from '@test/support/mcp.js';
import { createTestDatabase, type TestDatabase } from '@test/support/postgres/database.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bootstrapApi } from '../../entrypoints/api.js';
import { RouteAction } from './route-action.js';

const PUBLIC_URL = 'https://audience.example.test';

/** Test probe: a route of each method under /api/*, which counts the calls that reach it. */
const reached: string[] = [];

@Controller('api/probe')
class ProbeController {
  @Get()
  @RouteAction('public', 'read')
  get(): { ok: true } {
    reached.push('GET');
    return { ok: true };
  }

  @Post()
  @RouteAction('public', 'write')
  post(): { ok: true } {
    reached.push('POST');
    return { ok: true };
  }

  @Put()
  @RouteAction('public', 'write')
  put(): { ok: true } {
    reached.push('PUT');
    return { ok: true };
  }

  @Patch()
  @RouteAction('public', 'write')
  patch(): { ok: true } {
    reached.push('PATCH');
    return { ok: true };
  }

  @Delete()
  @RouteAction('public', 'write')
  remove(): { ok: true } {
    reached.push('DELETE');
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

let db: TestDatabase;
let app: INestApplication;
let base: string;
let token: string;

beforeAll(async () => {
  db = await createTestDatabase();
  token = await makeMcpToken(db);
  app = await bootstrapApi({
    source: apiSource(db, { PUBLIC_URL }),
    port: 0,
    imports: [ProbeModule],
  });
  base = (await app.getUrl()).replace('[::1]', 'localhost');
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(() => {
  reached.length = 0;
});

const writes = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

describe('Origin check (fiche 04, menace 11)', () => {
  it.each(writes)(
    'T04.18 %s under /api/* without Origin is refused by forbidden_origin (403), and reaches nothing',
    async (method) => {
      const response = await fetch(`${base}/api/probe`, { method });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        code: 'forbidden_origin',
        message: "This request's origin is not allowed.",
      });
      expect(reached).toEqual([]);
    },
  );

  it.each(writes)(
    'T04.18 %s under /api/* with an Origin other than PUBLIC_URL is refused by forbidden_origin (403)',
    async (method) => {
      for (const origin of [
        'https://evil.example.test',
        'http://audience.example.test',
        'https://audience.example.test:8443',
        'null',
      ]) {
        const response = await fetch(`${base}/api/probe`, { method, headers: { Origin: origin } });
        expect(response.status, origin).toBe(403);
        expect(await response.json(), origin).toMatchObject({ code: 'forbidden_origin' });
      }
      expect(reached).toEqual([]);
    },
  );

  it.each(writes)('T04.18 %s under /api/* with the Origin of PUBLIC_URL passes', async (method) => {
    const response = await fetch(`${base}/api/probe`, { method, headers: { Origin: PUBLIC_URL } });
    expect(response.status).toBeLessThan(300);
    expect(reached).toEqual([method]);
  });

  it('T04.18 a GET under /api/* needs no Origin', async () => {
    const response = await fetch(`${base}/api/probe`);
    expect(response.status).toBe(200);
    expect(reached).toEqual(['GET']);
  });

  it('T04.18 a /mcp request without Origin is not refused for that reason', async () => {
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...bearer(token),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '0' } },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain('forbidden_origin');
  });
});
