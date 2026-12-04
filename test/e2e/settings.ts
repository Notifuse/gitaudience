import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { apiTokenCreatedViewSchema, projectViewSchema, settingsAboutViewSchema } from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { BASE_URL, ORIGIN, projectApi, seedWith } from './people.js';

/**
 * Shared helpers for v17 Project Settings › MCP agent and Instance Settings
 * journeys (`settings`, `mcp-tools`, `mcp-fallback`).
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Seeds `count` pending people on `slug` and opens enrichment (calibration launch). */
export async function peopleToEnrich(page: Page, slug: string, count: number): Promise<void> {
  seedWith('settings-seed.ts', z.object({ people: z.number() }), 'people', String(count), slug);
  const launched = await page.request.post(projectApi(slug, '/enrichment/calibration/launch'), { headers: ORIGIN });
  expect(launched.status(), await launched.text()).toBe(200);
}

/** Creates a project-scoped agent token; returns its clear secret. */
export async function agentToken(page: Page, slug: string, name: string): Promise<string> {
  const created = await page.request.post(projectApi(slug, '/tokens'), {
    headers: ORIGIN,
    data: { name, scope: 'agent' },
  });
  expect(created.status(), await created.text()).toBe(201);
  return apiTokenCreatedViewSchema.parse(await created.json()).token;
}

/** Runs the scripted fake agent against `/mcp` and parses its JSON summary. */
export function fakeAgent(token: string, ...args: string[]): { saved: unknown[]; refused: { code: string }[] } {
  const output = execFileSync(
    'pnpm',
    [
      '--silent',
      'exec',
      'tsx',
      '--conditions=gitaudience-source',
      'test/fake-agent/main.ts',
      '--url',
      `${BASE_URL}/mcp`,
      ...args,
    ],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, FAKE_AGENT_TOKEN: token } },
  );
  return z
    .object({ saved: z.array(z.unknown()), refused: z.array(z.object({ code: z.string() })) })
    .parse(JSON.parse(output.trim().split('\n').at(-1) ?? '{}'));
}

/** `GET /api/projects/:slug`, parsed with its v17 output schema. */
export async function readProject(page: Page, slug: string) {
  return projectViewSchema.parse(await (await page.request.get(projectApi(slug, ''))).json());
}

/** `GET /api/settings/about`, parsed with its v17 output schema. */
export async function readAbout(page: Page) {
  return settingsAboutViewSchema.parse(await (await page.request.get('/api/settings/about')).json());
}

/** Picks an option from an open antd Select dropdown by exact label. */
export async function pickOption(page: Page, label: string): Promise<void> {
  await page
    .locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')
    .filter({ hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) })
    .click();
}
