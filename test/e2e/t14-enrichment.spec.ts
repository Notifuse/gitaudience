import { enrichmentPrompt, enrichmentScreenViewSchema, requalifyViewSchema } from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asMember, asOwner, ORIGIN, projectApi, projectUrl, publish, seedWith } from './people.js';
import { scalar } from './stack.js';

/**
 * The screen Enrichissement (fiche 14, T14.41, v17) on the `enrichment` stack.
 */

async function screen(page: Page, slug: string) {
  return enrichmentScreenViewSchema.parse(await (await page.request.get(projectApi(slug, '/enrichment'))).json());
}

const fullDay = (iso: string) =>
  new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));

const launch = (page: Page) => page.getByRole('button', { name: 'Launch on the whole audience', exact: true });
const redraw = (page: Page) => page.getByRole('button', { name: 'Draw again', exact: true });
const requalify = (page: Page) => page.getByRole('button', { name: 'Requalify', exact: true });

test.describe('Enrichissement (fiche 14, v17)', () => {
  test.describe.configure({ mode: 'serial' });

  test('T14.41 the screen Enrichissement: before the draw, an empty draw, the draw, the launch and its confirmation, a draw refused from an older tab, a pass without target, a read in error, the view of a member', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    const slug = await asOwner(page);
    await page.goto(projectUrl(slug, '/enrichment'));
    await expect(page.getByRole('heading', { name: 'Enrichment', level: 1 })).toBeVisible();
    await expect(
      page.getByText(
        'The calibration has not been drawn yet: it will be at the end of the first sync of your repository.',
      ),
    ).toBeVisible();

    await page.route(/\/api\/projects\/[^/]+\/enrichment$/, (route) => route.abort());
    await page.reload();
    await expect(page.getByText('The enrichment state could not be read.')).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText('Check your connection, then try again.')).toBeVisible();
    await page.unroute(/\/api\/projects\/[^/]+\/enrichment$/);
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByText('The calibration has not been drawn yet', { exact: false })).toBeVisible();

    await redraw(page).click();
    await expect(page.getByText('No stargazer to draw yet.')).toBeVisible();
    expect((await screen(page, slug)).calibration.drawn).toBe(false);

    seedWith('enrichment-seed.ts', z.object({ people: z.number() }), 'audience', '12');
    await redraw(page).click();
    await expect(page.getByRole('heading', { name: 'Calibration: 12 recent stargazers' })).toBeVisible();
    await expect(page.getByText('0 / 12 processed', { exact: true })).toBeVisible();
    await expect(page.getByText('No stargazer to draw yet.')).toHaveCount(0);
    const drawn = await screen(page, slug);
    expect(drawn.calibration).toMatchObject({ drawn: true, count: 12 });
    // 10 rows per page: 10 on the first page, the 2 others on the second (12 drawn, header row included).
    const calibrationTable = page.getByRole('table', { name: 'Calibration: 12 recent stargazers' });
    await expect(calibrationTable.getByRole('row')).toHaveCount(11);
    await page.locator('.ant-pagination-item-2').click();
    await expect(calibrationTable.getByRole('row')).toHaveCount(3);
    await page.locator('.ant-pagination-item-1').click();
    await expect(calibrationTable.getByRole('row')).toHaveCount(11);

    await asMember(page);
    await page.goto(projectUrl(slug, '/'));
    await page.getByRole('link', { name: /3\. Calibration/ }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/enrichment$`));
    await expect(page.getByRole('heading', { name: 'Calibration: 12 recent stargazers' })).toBeVisible();
    await expect(launch(page)).toHaveCount(0);
    await expect(redraw(page)).toHaveCount(0);
    await expect(page.getByText('Launch on the whole audience, draw again and requalify: Owner')).toBeVisible();

    await asOwner(page);
    const older = await context.newPage();
    await older.goto(projectUrl(slug, '/enrichment'));
    await expect(redraw(older)).toBeVisible();

    await page.goto(projectUrl(slug, '/enrichment'));
    await launch(page).click();
    const confirm = page.getByRole('dialog', { name: 'Launch on the whole audience?' });
    await expect(
      confirm.getByText(
        'The agent will then process all pending stargazers, the new ones first. The calibration stays readable, but there is no going back to this phase.',
      ),
    ).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(confirm).toHaveCount(0);
    expect((await screen(page, slug)).phase).toBe('calibration');
    await launch(page).click();
    await page
      .getByRole('dialog', { name: 'Launch on the whole audience?' })
      .getByRole('button', { name: 'Launch' })
      .click();
    await expect(page.getByText(/^Launched on the whole audience on /)).toBeVisible();
    const opened = await screen(page, slug);
    expect(opened.phase).toBe('open');
    await expect(page.getByText(`Launched on the whole audience on ${fullDay(opened.openedAt ?? '')}`)).toBeVisible();
    await expect(launch(page)).toHaveCount(0);
    await expect(redraw(page)).toHaveCount(0);

    await redraw(older).click();
    await expect(older.getByText('The calibration has already been launched: the page is reloading.')).toBeVisible();
    await expect(older.getByText(/^Launched on the whole audience on /)).toBeVisible();
    await expect(redraw(older)).toHaveCount(0);
    await expect(launch(older)).toHaveCount(0);
    await older.close();

    await expect(
      page.getByText(
        'Nobody to requalify: every current enrichment matches the published configuration and the current target profiles.',
      ),
    ).toBeVisible();
    const empty = await page.request.post(projectApi(slug, '/enrichment/requalify'), {
      headers: ORIGIN,
      data: { all: true },
    });
    expect(empty.status(), await empty.text()).toBe(202);
    expect(requalifyViewSchema.parse(await empty.json()).expected).toBe(0);
    await page.reload();
    await expect(page.getByText('Nobody needed requalifying: nothing was put back in the queue.')).toBeVisible();

    const enriched = seedWith('enrichment-seed.ts', z.object({ id: z.number() }), 'enriched');
    expect((await (await page.request.get(projectApi(slug, `/people/${enriched.id}`))).json()).enrichState).toBe(
      'done',
    );
    await publish(page, slug, 'draft-v2');
    expect((await screen(page, slug)).requalify.total).toBe(1);
    await page.goto(projectUrl(slug, '/enrichment'));
    await expect(page.getByRole('heading', { name: '1 person to requalify' })).toBeVisible();
    await expect(page.getByText('Configuration published since their enrichment')).toBeVisible();
    await expect(requalify(page)).toBeVisible();

    await asMember(page);
    await page.goto(projectUrl(slug, '/enrichment'));
    await expect(page.getByRole('heading', { name: '1 person to requalify' })).toBeVisible();
    // Member without actions: « Requalify » is shown disabled (#131 layout), never usable.
    await expect(requalify(page)).toBeDisabled();
    await expect(redraw(page)).toHaveCount(0);

    await asOwner(page);
    await page.goto(projectUrl(slug, '/enrichment'));
    await requalify(page).click();
    await expect
      .poll(async () => (await screen(page, slug)).lastRequalification?.status, { timeout: 30_000 })
      .toBe('complete');
    await expect(
      page.getByText(
        'Nobody to requalify: every current enrichment matches the published configuration and the current target profiles.',
      ),
    ).toBeVisible({ timeout: 20_000 });

    const launchCard = page.getByRole('region', { name: 'Launch the agent' });
    // Without an agent connected: the link of the header of the card and the one of « Set up your agent in … ».
    const mcpLinks = launchCard.getByRole('link', { name: 'Settings › MCP agent' });
    await expect(mcpLinks).toHaveCount(2);
    for (const index of [0, 1]) {
      await expect(mcpLinks.nth(index)).toHaveAttribute('href', projectUrl(slug, '/settings/mcp'));
    }
    await expect(launchCard.getByRole('button', { name: 'Copy prompt' })).toHaveCount(0);

    const created = await page.request.post(projectApi(slug, '/tokens'), {
      headers: ORIGIN,
      data: { name: 'Enrichment agent', scope: 'agent' },
    });
    expect(created.status()).toBe(201);
    const { token } = z.object({ token: z.string() }).parse(await created.json());
    const init = await page.request.post('/mcp', {
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } },
      },
    });
    expect(init.status()).toBe(200);
    await expect(launchCard.getByRole('button', { name: 'Copy prompt' })).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new DOMException('denied', 'NotAllowedError')) },
      });
    });
    await launchCard.getByRole('button', { name: 'Copy prompt' }).click();
    await expect(launchCard.getByRole('button', { name: 'Copy prompt' })).toBeVisible();
    await expect(launchCard.getByRole('button', { name: 'Copied' })).toHaveCount(0);

    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.reload();
    await expect(launchCard.getByRole('button', { name: 'Copy prompt' })).toBeVisible({ timeout: 15_000 });
    await expect(launchCard.getByTestId('mcp-launch-prompt')).toHaveText(enrichmentPrompt(slug, 'en'));
    await expect(page.getByTestId('mcp-launch-prompt')).toHaveCount(1);
    await launchCard.getByRole('button', { name: 'Copy prompt' }).click();
    await expect(launchCard.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(String(await page.evaluate('navigator.clipboard.readText()'))).toBe(enrichmentPrompt(slug, 'en'));
    await expect(launchCard.getByText(/^MCP tools: verified once/)).toBeVisible();

    // Live polling transitions on `projects` without reload.
    scalar(`UPDATE projects SET subagent_mode = 'fallback' WHERE slug = '${slug}'`);
    await expect(launchCard.getByText('MCP tools: fallback mode')).toBeVisible({ timeout: 10_000 });
    scalar(`UPDATE projects SET subagent_mode = 'tools', subagent_tools_checked_at = now() WHERE slug = '${slug}'`);
    await expect(
      launchCard.getByText(
        'MCP tools verified: get_person, save_dossier and get_dossier were called on the same lock.',
      ),
    ).toBeVisible({ timeout: 10_000 });
    scalar(
      `UPDATE projects SET subagent_mode = NULL, subagent_tools_checked_at = NULL, subagent_tools_missing_at = now() WHERE slug = '${slug}'`,
    );
    await expect(launchCard.getByText('The research agent does not have its MCP tools')).toBeVisible({
      timeout: 10_000,
    });
    const renamed = await page.request.put(projectApi(slug, '/mcp-server-name'), {
      headers: ORIGIN,
      data: { mcp_server_name: 'ga-renamed' },
    });
    expect(renamed.status()).toBe(200);
    await expect(launchCard.getByText(/^MCP tools: verified once/)).toBeVisible({ timeout: 10_000 });
  });
});
