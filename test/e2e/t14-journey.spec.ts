import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  apiTokenCreatedViewSchema,
  enrichmentScreenViewSchema,
  projectViewSchema,
  reviewQueueViewSchema,
} from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, BASE_URL, ORIGIN, projectApi, projectUrl, seedWith } from './people.js';

/**
 * T14.15 (fiche 14, v17): complete journey with the scripted fake agent
 * (`test/fake-agent`: capabilities, `save_dossier`, `get_dossier`) on its own
 * stack (`enrichment-journey`): calibration drawn on Enrichment, processed by
 * the agent, launched on the whole audience, newcomers enriched, visible in
 * Stargazers, and `subagentMode = 'tools'` proven on the project.
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

async function screen(page: Page, slug: string) {
  return enrichmentScreenViewSchema.parse(await (await page.request.get(projectApi(slug, '/enrichment'))).json());
}

/** Runs the fake agent until `next_people` returns nobody; returns its summary. */
function runAgent(token: string) {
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
    ],
    { cwd: ROOT, encoding: 'utf8', env: { ...process.env, FAKE_AGENT_TOKEN: token } },
  );
  return z
    .object({ saved: z.array(z.object({ login: z.string() })), refused: z.array(z.unknown()) })
    .parse(JSON.parse(output.trim().split('\n').at(-1) ?? '{}'));
}

/** Validates any randomly sampled review cases (fiche 15). */
async function validateEveryCase(page: Page, slug: string) {
  const queue = reviewQueueViewSchema.parse(
    await (await page.request.get(projectApi(slug, '/review?filter=all&page=1'))).json(),
  );
  for (const item of queue.items) {
    const validated = await page.request.post(projectApi(slug, `/enrichments/${item.enrichmentId}/validate`), {
      headers: ORIGIN,
    });
    expect(validated.status(), await validated.text()).toBe(200);
  }
}

test.describe('Enrichissement, parcours complet (fiche 14, v17)', () => {
  test('T14.15 the calibration drawn, processed by the fake agent, launched, then the newcomers enriched: visible in the list, the tools of the sub-agents proven', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const slug = await asOwner(page);
    const audience = seedWith(
      'enrichment-seed.ts',
      z.object({ people: z.number(), first: z.string() }),
      'audience',
      '6',
    );
    const created = await page.request.post(projectApi(slug, '/tokens'), {
      headers: ORIGIN,
      data: { name: 'Fake agent', scope: 'agent' },
    });
    expect(created.status(), await created.text()).toBe(201);
    const token = apiTokenCreatedViewSchema.parse(await created.json()).token;

    // Draw calibration from the Enrichment screen.
    await page.goto(projectUrl(slug, '/enrichment'));
    await page.getByRole('button', { name: 'Draw again', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Calibration: 6 recent stargazers' })).toBeVisible();

    // Fake agent processes the 6 calibration people and nobody else while calibrating.
    const calibration = runAgent(token);
    expect(calibration.refused).toEqual([]);
    expect(calibration.saved).toHaveLength(6);
    await validateEveryCase(page, slug);
    await expect(page.getByText('6 / 6 processed', { exact: true })).toBeVisible({ timeout: 20_000 });

    // Two newcomers wait while calibrating: agent is not served them.
    const newcomers = seedWith('enrichment-seed.ts', z.object({ people: z.number() }), 'audience', '2');
    expect(newcomers.people).toBe(2);
    expect(runAgent(token).saved).toHaveLength(0);

    // Launch on the whole audience, then enrich newcomers.
    await page.getByRole('button', { name: 'Launch on the whole audience', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Launch on the whole audience?' })
      .getByRole('button', { name: 'Launch' })
      .click();
    await expect(page.getByText(/^Launched on the whole audience on /)).toBeVisible();
    const launched = runAgent(token);
    expect(launched.saved).toHaveLength(2);
    await validateEveryCase(page, slug);
    const after = await screen(page, slug);
    expect(after.progress).toMatchObject({ audience: 8, enriched: 8, pending: 0 });
    await expect(page.getByRole('table', { name: 'Latest enrichments' }).getByRole('row')).toHaveCount(9, {
      timeout: 20_000,
    });

    // All 8 enriched people appear as Enriched on Stargazers.
    const enriched = [...calibration.saved, ...launched.saved].map((saved) => saved.login);
    expect(new Set(enriched).size).toBe(8);
    expect(enriched).toContain(audience.first);
    await page.goto(projectUrl(slug, '/stargazers'));
    for (const login of enriched) {
      await expect(page.getByRole('row').filter({ hasText: login }).getByText('Enriched'), login).toBeVisible();
    }

    // Sub-agent tools verified on the project (model §4.1, #108, v17).
    const project = projectViewSchema.parse(await (await page.request.get(projectApi(slug, ''))).json());
    expect(project.subagentMode).toBe('tools');
    expect(project.subagentToolsCheckedAt).not.toBeNull();
  });
});
