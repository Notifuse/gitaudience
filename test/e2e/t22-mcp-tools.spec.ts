import { readFile } from 'node:fs/promises';
import { configStateViewSchema } from '@gitaudience/shared';
import { expect, type Locator, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { agentFileLink, expectAgentFile } from './onboarding.js';
import { asMember, asOwner, projectApi, projectUrl, seedWith } from './people.js';
import { agentToken, fakeAgent, peopleToEnrich, readProject } from './settings.js';

/**
 * Réglages › Agent MCP (`/p/:slug/settings/mcp`, fiche 22, T22.15, #131) on the `mcp-tools` stack: the header
 * in 5 states and the 5 setup steps. States 1 (not connected), 2 (waiting for the first stargazer) and 3 (MCP tools
 * verified) on project A; project B of the same base stays at state 1; project C with a read-only token only;
 * the rename of the MCP server on A at state 3; the member view. States 4 and 5 run on the `mcp-fallback` stack.
 */

const NOT_CONNECTED = 'Not connected yet';
const WAITING = 'Your agent is connected, waiting for its first stargazer';
const VERIFIED = 'Your agent is connected';

async function openMcp(page: Page, slug: string): Promise<Locator> {
  await page.goto(projectUrl(slug, '/settings/mcp'));
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'MCP agent' })).toBeVisible();
  return main;
}

/** One of the five setup steps, by its title. */
const step = (main: Locator, title: string | RegExp) => main.locator('li[data-step-status]').filter({ hasText: title });
const TOKEN_STEP = 'Create an agent token';
const SERVER_STEP = /Register the MCP server in/;
const FILES_STEP = 'Install the two sub-agents';

/** The title of the header (state of the connection). */
const header = (main: Locator, title: string) => main.getByText(title, { exact: true });

async function downloadFile(page: Page, main: Locator, name: string): Promise<string> {
  const link = await agentFileLink(page, name, main);
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  expect(download.suggestedFilename()).toBe(name);
  const path = await download.path();
  return readFile(path, 'utf8');
}

/** Opens a step when it is folded (a ticked step shows only its title and result). */
async function unfold(main: Locator, title: string | RegExp): Promise<void> {
  const folded = step(main, title);
  const summary = folded.locator('summary').first();
  if ((await summary.count()) > 0 && (await folded.locator('details[open]').count()) === 0) await summary.click();
}

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

const projectRef = z.object({ fullName: z.string(), slug: z.string() });

test.describe('Réglages › Agent MCP, states 1 to 3 (fiche 22, v17)', () => {
  test.describe.configure({ mode: 'serial' });

  test('T22.15 project A: state 1 then token, state 2, state 3 with its date, project B stays at state 1; rename on state 3 changes the command and files without publishing and brings state 1 back until the agent calls again (state 2); revoking the only agent token brings state 1', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const slug = await asOwner(page);
    const other = seedWith('settings-seed.ts', projectRef, 'extra-project', 'bproj');
    await peopleToEnrich(page, slug, 3);

    // État 1 : 4 étapes restantes, étape 2 courante.
    const main = await openMcp(page, slug);
    await expect(header(main, NOT_CONNECTED)).toBeVisible();
    await expect(main.getByText(/^4 steps left\./)).toBeVisible();
    await expect(step(main, TOKEN_STEP)).toHaveAttribute('data-step-status', 'current');
    await expect(step(main, SERVER_STEP)).toHaveAttribute('data-step-status', 'todo');
    // Ni liste « Outils exposés », ni tiroir des sous-agents (#131).
    await expect(main.getByText(/Exposed tools/i)).toHaveCount(0);
    await expect(main.getByRole('button', { name: 'Sub-agent settings' })).toHaveCount(0);

    // Création d'un token agent : étape 2 cochée, étape 3 courante, dépliée, avec le token dans la commande.
    await main.getByLabel('Agent token name').fill('Fake agent');
    await main.getByRole('button', { name: 'Create agent token' }).click();
    await expect(step(main, TOKEN_STEP)).toHaveAttribute('data-step-status', 'done');
    await expect(step(main, TOKEN_STEP)).toContainText('Fake agent');
    await expect(step(main, SERVER_STEP)).toHaveAttribute('data-step-status', 'current');
    const command = main.getByTestId('mcp-command');
    await expect(command).toBeVisible();
    const token = ((await command.textContent()) ?? '').match(/ga_live_[A-Za-z0-9_-]{43}/)?.[0];
    if (token === undefined) throw new Error('no token in the command of step 3');
    await expect(header(main, NOT_CONNECTED)).toBeVisible();

    // Une requête du faux agent (sans configuration à lire pour l'instant) : état 2, étape 3 cochée.
    const listed = await page.request.post('/mcp', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(listed.status()).toBe(200);
    await expect(header(main, WAITING)).toBeVisible({ timeout: 20_000 });
    await expect(step(main, SERVER_STEP)).toHaveAttribute('data-step-status', 'done');
    await expect(step(main, FILES_STEP)).toHaveAttribute('data-step-status', 'current');
    expect((await readProject(page, slug)).subagentMode).toBeNull();

    // Lot complet : état 3 avec sa date, étape 4 cochée.
    const lot = fakeAgent(token, '--limit', '2');
    expect(lot.saved.length, JSON.stringify(lot)).toBe(2);
    const proven = await readProject(page, slug);
    expect(proven.subagentMode).toBe('tools');
    expect(proven.subagentToolsCheckedAt).not.toBeNull();
    await expect(header(main, VERIFIED)).toBeVisible({ timeout: 20_000 });
    await expect(main.getByText(/its MCP tools were verified/)).toBeVisible();
    await expect(step(main, FILES_STEP)).toHaveAttribute('data-step-status', 'done');
    await expect(step(main, FILES_STEP).getByText(/^MCP tools verified /)).toBeVisible();

    // Le projet B de la même base reste à l'état 1.
    const mainB = await openMcp(page, other.slug);
    await expect(header(mainB, NOT_CONNECTED)).toBeVisible();
    await expect(step(mainB, TOKEN_STEP)).toHaveAttribute('data-step-status', 'current');

    // Renommage sur l'état 3 : commande et fichiers changent sans publication, état 1 (étape 3 courante).
    const again = await openMcp(page, slug);
    await expect(header(again, VERIFIED)).toBeVisible();
    await expect(step(again, FILES_STEP)).toHaveAttribute('data-step-status', 'done');
    await unfold(again, FILES_STEP);
    const beforeCrawler = await downloadFile(page, again, 'gitaudience-crawler.md');
    const beforeDecider = await downloadFile(page, again, 'gitaudience-decider.md');
    expect(beforeCrawler).toContain('mcp__gitaudience__get_person');
    expect(beforeDecider).toContain('mcp__gitaudience__get_dossier');
    const versions = configStateViewSchema.parse(await (await page.request.get(projectApi(slug, '/config'))).json())
      .versions.length;

    await again.locator('summary', { hasText: /^Advanced$/ }).click();
    await again.getByLabel('MCP server name').fill('ga-e2e');
    await again.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(header(again, NOT_CONNECTED)).toBeVisible({ timeout: 20_000 });
    await expect(step(again, SERVER_STEP)).toHaveAttribute('data-step-status', 'current');
    await expect(again.getByTestId('mcp-command')).toContainText('ga-e2e');
    await unfold(again, FILES_STEP);
    await expectAgentFile(page, 'ga-e2e-crawler.md', again);
    const afterCrawler = await downloadFile(page, again, 'ga-e2e-crawler.md');
    const afterDecider = await downloadFile(page, again, 'ga-e2e-decider.md');
    expect(afterCrawler).toContain('mcp__ga-e2e__get_person');
    expect(afterCrawler).not.toContain('mcp__gitaudience__');
    expect(afterDecider).toContain('mcp__ga-e2e__get_dossier');
    expect(
      configStateViewSchema.parse(await (await page.request.get(projectApi(slug, '/config'))).json()).versions,
    ).toHaveLength(versions);
    const renamed = await readProject(page, slug);
    expect(renamed.mcpServerName).toBe('ga-e2e');
    expect(renamed.subagentMode).toBeNull();
    expect(renamed.subagentToolsCheckedAt).toBeNull();

    // Une requête du faux agent après le renommage, moins d'une minute après son usage précédent : état 2 aussitôt.
    const relisted = await page.request.post('/mcp', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(relisted.status()).toBe(200);
    await expect(header(again, WAITING)).toBeVisible({ timeout: 20_000 });

    // Un nom refusé ne s'enregistre pas.
    const reloaded = await openMcp(page, slug);
    await reloaded.locator('summary', { hasText: /^Advanced$/ }).click();
    await expect(reloaded.getByLabel('MCP server name')).toHaveValue('ga-e2e');
    await reloaded.getByLabel('MCP server name').fill('a__b');
    await expect(reloaded.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    expect((await readProject(page, slug)).mcpServerName).toBe('ga-e2e');

    // Révocation du seul token agent : état 1, étape 2 courante.
    await reloaded
      .getByRole('row', { name: /Fake agent/ })
      .getByRole('button', { name: 'Revoke' })
      .click();
    await page
      .getByRole('dialog', { name: 'Revoke token “Fake agent”?' })
      .getByRole('button', { name: 'Revoke' })
      .click();
    await expect(reloaded.getByRole('row', { name: /Fake agent/ })).toHaveCount(0);
    await expect(header(reloaded, NOT_CONNECTED)).toBeVisible();
    await expect(step(reloaded, TOKEN_STEP)).toHaveAttribute('data-step-status', 'current');
    const revoked = await page.request.post('/mcp', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    });
    expect(revoked.status()).toBe(401);
  });

  test('T22.15 project C: a read token used on /mcp leaves state 1 without ticking steps 2 nor 3; creating a read token shows its banner (token, Copy connection command, Copy read-only prompt), without agent file nor skill', async ({
    page,
  }) => {
    await asOwner(page);
    const project = seedWith('settings-seed.ts', projectRef, 'extra-project', 'cproj');
    const main = await openMcp(page, project.slug);
    await expect(header(main, NOT_CONNECTED)).toBeVisible();

    await main.getByRole('button', { name: 'New read-only token' }).click();
    await main.getByLabel('Read-only token name').fill('Weekly report');
    await main.getByRole('button', { name: 'Create read-only token' }).click();
    const banner = main.getByText(/Token “Weekly report” created/).locator('..');
    await expect(banner).toBeVisible();
    await expect(banner.getByRole('button', { name: 'Copy token' })).toBeVisible();
    await expect(banner.getByRole('button', { name: 'Copy connection command' })).toBeVisible();
    await expect(banner.getByRole('button', { name: 'Copy read-only prompt' })).toBeVisible();
    // The read token registers its own server name next to the agent one (user-level config, #139).
    const { mcpServerName } = await readProject(page, project.slug);
    await banner.getByRole('button', { name: 'Copy connection command' }).click();
    expect(String(await page.evaluate('navigator.clipboard.readText()'))).toContain(`${mcpServerName}-read `);
    await expect(banner.getByTestId('read-mcp-remove-help')).toContainText(
      `claude mcp remove -s user ${mcpServerName}-read`,
    );
    await banner.getByRole('button', { name: 'Copy read-only prompt' }).click();
    expect(String(await page.evaluate('navigator.clipboard.readText()'))).toContain(`${mcpServerName}-read `);
    await expect(banner.getByRole('link', { name: /^Download / })).toHaveCount(0);
    await expect(banner.getByText(/skill/i)).toHaveCount(0);
    const secret = ((await banner.getByTestId('created-token-secret').textContent()) ?? '').trim();
    expect(secret).toMatch(/^ga_live_[A-Za-z0-9_-]{43}$/);

    const listed = await page.request.post('/mcp', {
      headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(listed.status()).toBe(200);
    const reloaded = await openMcp(page, project.slug);
    await expect(reloaded.getByRole('row', { name: /Weekly report/ })).toContainText('Used');
    await expect(header(reloaded, NOT_CONNECTED)).toBeVisible();
    await expect(step(reloaded, TOKEN_STEP)).toHaveAttribute('data-step-status', 'current');
    await expect(step(reloaded, SERVER_STEP)).toHaveAttribute('data-step-status', 'todo');
  });

  test('T22.15 a member sees the steps read only: no client switch, « Only an owner can create an agent token. », neither « New read-only token » nor « Revoke », server name not editable; GET /api/projects/:slug renders subagentMode', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    await agentToken(page, slug, 'Owner agent');
    const before = await readProject(page, slug);
    expect(before).toHaveProperty('subagentMode');
    await asMember(page);
    const main = await openMcp(page, slug);

    const tabs = main.getByRole('tablist', { name: 'MCP client' });
    const other = tabs.getByRole('tab', { selected: false }).first();
    await other.click();
    await expect(page.getByRole('dialog', { name: /Switch MCP client to/ })).toHaveCount(0);
    expect((await readProject(page, slug)).agentClient).toBe(before.agentClient);

    await expect(main.getByRole('row', { name: /Owner agent/ })).toBeVisible();
    await unfold(main, TOKEN_STEP);
    await expect(main.getByText('Only an owner can create an agent token.')).toBeVisible();
    await expect(main.getByRole('button', { name: 'New read-only token' })).toHaveCount(0);
    await expect(main.getByRole('button', { name: 'Revoke' })).toHaveCount(0);
    await main.locator('summary', { hasText: /^Advanced$/ }).click();
    await expect(main.getByLabel('MCP server name')).toBeDisabled();
    await expect(main.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  });
});
