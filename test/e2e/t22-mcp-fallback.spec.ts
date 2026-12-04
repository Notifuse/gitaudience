import { expect, type Locator, type Page } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { asOwner, projectUrl } from './people.js';
import { agentToken, fakeAgent, peopleToEnrich, readProject } from './settings.js';

/**
 * Réglages › Agent MCP, states 5 (sub-agent tools missing), 4 (fallback) and 3 (MCP tools verified) on the
 * `mcp-fallback` stack (fiche 22, T22.15, #131): a base of its own, where no lot ran before.
 */

const MISSING = 'The sub-agents cannot reach their tools';
const FALLBACK = 'Your agent enriches in fallback mode';
const VERIFIED = 'Your agent is connected';

async function openMcp(page: Page, slug: string): Promise<Locator> {
  await page.goto(projectUrl(slug, '/settings/mcp'));
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'MCP agent' })).toBeVisible();
  return main;
}

const header = (main: Locator, title: string) => main.getByText(title, { exact: true });
const advanced = (main: Locator) => main.locator('summary', { hasText: /^Advanced$/ }).locator('..');

test.describe('Réglages › Agent MCP, fallback and missing tools (fiche 22, v17)', () => {
  test('T22.15 dossier_missing gives state 5 with Advanced open; a fallback lot gives state 4 without date; a complete lot promotes to state 3 with its date; a later fallback changes nothing', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const slug = await asOwner(page);
    await peopleToEnrich(page, slug, 6);
    const token = await agentToken(page, slug, 'Fake agent');
    const main = await openMcp(page, slug);

    // État 5 : outils des sous-agents absents, « Advanced » ouvert.
    const without = fakeAgent(token, '--limit', '1', '--no-dossier');
    expect(without.refused.map((refusal) => refusal.code)).toEqual(['dossier_missing']);
    const absent = await readProject(page, slug);
    expect(absent.subagentMode).toBeNull();
    expect(absent.subagentToolsMissingAt).not.toBeNull();
    await expect(header(main, MISSING)).toBeVisible({ timeout: 20_000 });
    const opened = await openMcp(page, slug);
    await expect(header(opened, MISSING)).toBeVisible();
    await expect(advanced(opened)).toHaveAttribute('open', '');
    await expect(opened.getByLabel('MCP server name')).toBeVisible();

    // État 4 après un repli abouti, sans date.
    const repli = fakeAgent(token, '--limit', '1', '--fallback');
    expect(repli.saved.length, JSON.stringify(repli)).toBe(1);
    const inFallback = await readProject(page, slug);
    expect(inFallback.subagentMode).toBe('fallback');
    expect(inFallback.subagentToolsCheckedAt).toBeNull();
    await expect(header(opened, FALLBACK)).toBeVisible({ timeout: 20_000 });
    await expect(header(opened, MISSING)).toHaveCount(0);
    await expect(opened.getByText(/MCP tools verified/)).toHaveCount(0);
    await expect(opened.getByText(/were verified/)).toHaveCount(0);

    // État 3 après un lot complet (promotion `fallback` → `tools`), avec sa date.
    const complete = fakeAgent(token, '--limit', '1');
    expect(complete.saved.length, JSON.stringify(complete)).toBe(1);
    const promoted = await readProject(page, slug);
    expect(promoted.subagentMode).toBe('tools');
    expect(promoted.subagentToolsCheckedAt).not.toBeNull();
    await expect(header(opened, VERIFIED)).toBeVisible({ timeout: 20_000 });
    await expect(opened.getByText(/its MCP tools were verified/)).toBeVisible();
    await expect(header(opened, FALLBACK)).toHaveCount(0);

    // Un nouveau repli ne change plus rien.
    const again = fakeAgent(token, '--limit', '1', '--fallback');
    expect(again.saved.length, JSON.stringify(again)).toBe(1);
    const unchanged = await readProject(page, slug);
    expect(unchanged.subagentMode).toBe('tools');
    expect(unchanged.subagentToolsCheckedAt).toBe(promoted.subagentToolsCheckedAt);
    const reloaded = await openMcp(page, slug);
    await expect(header(reloaded, VERIFIED)).toBeVisible();
    await expect(header(reloaded, FALLBACK)).toHaveCount(0);
  });
});
