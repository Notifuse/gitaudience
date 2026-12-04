import { UPDATES_MAX_BODY_BYTES, UPDATES_UPGRADE_URL } from '@gitaudience/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type FakeCheckReleaseEntry, type FakeCheckServer, startFakeCheck } from './server.js';

const CATALOG: FakeCheckReleaseEntry[] = [
  {
    version: '1.10.0',
    released_at: '2026-12-03',
    security: false,
    security_note: '',
    summary: 'EN 1.10 summary',
    highlights: ['EN highlight 1', 'EN highlight 2'],
    before_upgrade: ['EN before upgrade'],
    changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.10.0',
    translations: {
      fr: {
        summary: 'Résumé FR 1.10',
        highlights: [], // Empty → fallback to EN
      },
    },
  },
  {
    version: '1.9.1',
    released_at: '2026-11-26',
    security: true,
    security_note: 'EN security note',
    summary: 'EN 1.9.1 summary',
    highlights: ['EN sec fix'],
    before_upgrade: [],
    changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.9.1',
    translations: {
      fr: {
        security_note: 'Note sécurité FR',
      },
    },
  },
  {
    version: '1.9.0',
    released_at: '2026-11-18',
    security: false,
    security_note: '',
    summary: 'EN 1.9.0 summary',
    highlights: ['EN 1.9.0'],
    before_upgrade: [],
    changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.9.0',
  },
];

let server: FakeCheckServer;

beforeAll(async () => {
  server = await startFakeCheck({ updatesCatalog: CATALOG });
});

afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  server.clearRequests();
  server.setUpdatesCatalog(CATALOG);
  server.setUpdatesFailure(null);
});

describe('T26.18 /v1/updates HTTP contract on test/fake-check (fiche 26, #153)', () => {
  it('T26.18 handles CORS OPTIONS preflight (204), rejects GET (405 + Allow), rejects oversized body (413) and malformed/invalid inputs (400)', async () => {
    const opt = await fetch(`${server.origin}/v1/updates`, { method: 'OPTIONS' });
    expect(opt.status).toBe(204);
    expect(opt.headers.get('access-control-allow-origin')).toBe('*');
    expect(opt.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect(opt.headers.get('access-control-allow-headers')).toBe('Content-Type');
    expect(opt.headers.get('access-control-max-age')).toBe('86400');
    expect(opt.headers.get('x-content-type-options')).toBe('nosniff');

    const get = await fetch(`${server.origin}/v1/updates`, { method: 'GET' });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST, OPTIONS');
    expect(get.headers.get('access-control-allow-origin')).toBe('*');
    expect(get.headers.get('cache-control')).toBe('no-store');

    const big = await fetch(`${server.origin}/v1/updates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ version: '1.9.0', timezone: 'x'.repeat(UPDATES_MAX_BODY_BYTES) }),
    });
    expect(big.status).toBe(413);
    expect(big.headers.get('access-control-allow-origin')).toBe('*');

    for (const badBody of [
      '{not-json',
      'null',
      '[]',
      JSON.stringify({ version: '01.9.0' }),
      JSON.stringify({ version: '1.9.0-rc.1' }),
      JSON.stringify({ version: '1.9.0', locale: 42 }),
      JSON.stringify({ version: '1.9.0', timezone: [] }),
    ]) {
      const res = await fetch(`${server.origin}/v1/updates`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: badBody,
      });
      expect(res.status, badBody).toBe(400);
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    }
  });

  it('T26.18 compares SemVer numerically (1.10.0 > 1.9.0) and falls back field-by-field to English', async () => {
    const res = await fetch(`${server.origin}/v1/updates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ version: '1.9.0', locale: 'fr', timezone: 'Europe/Paris' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.json()).toEqual({
      current: '1.9.0',
      latest: '1.10.0',
      update_available: true,
      behind: 2,
      security: true,
      upgrade_url: UPDATES_UPGRADE_URL,
      releases: [
        {
          version: '1.10.0',
          released_at: '2026-12-03',
          security: false,
          security_note: '',
          summary: 'Résumé FR 1.10',
          highlights: ['EN highlight 1', 'EN highlight 2'],
          before_upgrade: ['EN before upgrade'],
          changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.10.0',
        },
        {
          version: '1.9.1',
          released_at: '2026-11-26',
          security: true,
          security_note: 'Note sécurité FR',
          summary: 'EN 1.9.1 summary',
          highlights: ['EN sec fix'],
          before_upgrade: [],
          changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v1.9.1',
        },
      ],
    });
  });
});
