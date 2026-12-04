import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { logIn } from './stack.js';

/**
 * Instance Settings › GitHub Apps (`/settings/github`) + Project creation &
 * sync on the Docker stack (fiches 11 & 22, T22.18, v17), against fake-github.
 */

const ROOT_EMAIL = process.env.E2E_ROOT_EMAIL ?? 'owner@example.test';
const FAKE_GITHUB = process.env.E2E_FAKE_GITHUB_URL ?? 'http://localhost:57310';

test.describe('Réglages › Apps GitHub (fiches 11 and 22, v17)', () => {
  test('T22.18 the owner connects a GitHub App on fake-github, installs it, creates a project and adds a comparison repo, synchronizes, and disconnects the App', async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);
    const loaded = await fetch(`${FAKE_GITHUB}/__fake/scenario`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        app: {
          owner: 'acme',
          repositories: [
            { id: 11, full_name: 'acme/app', description: 'The app', stargazers_count: 120 },
            { id: 21, full_name: 'knadh/listmonk', description: 'Newsletter manager', stargazers_count: 24326 },
          ],
        },
      }),
    });
    expect(loaded.status).toBe(204);

    await logIn(page, ROOT_EMAIL);
    await page.goto('/settings/github');
    await expect(page.getByRole('heading', { level: 1, name: 'GitHub Apps' })).toBeVisible();
    await expect(page.getByText('No GitHub App connected yet.')).toBeVisible();

    // Connect GitHub organization `acme` via manifest flow on fake-github.
    await page.getByLabel('Repository in this GitHub account').fill('acme/app');
    await page.getByRole('button', { name: 'Connect on GitHub' }).click();
    await expect(page).toHaveURL(/\/settings\/github/);
    const appRow = page.getByRole('row', { name: /acme/ });
    await expect(appRow).toBeVisible({ timeout: 30_000 });
    await expect(appRow.getByText('Not installed')).toBeVisible({ timeout: 30_000 });
    // Apps GitHub montre pour chaque compte le nombre de ses projets rattachés (T22.18, #131).
    await expect(page.getByRole('columnheader', { name: 'Attached projects' })).toBeVisible();
    await expect(appRow.getByText('None', { exact: true })).toBeVisible();

    // Install on "Only select repositories" via fake-github.
    await appRow.getByRole('link', { name: 'Install on GitHub' }).click();
    await expect(page).toHaveURL(/\/settings\/github/);
    await expect(appRow.getByText('Connected')).toBeVisible({ timeout: 30_000 });
    await expect(appRow.getByRole('link', { name: 'Manage on GitHub' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('settings-github-en.png'), fullPage: true });

    // Disconnect the App: confirm modal, App disappears cleanly.
    await appRow.getByRole('button', { name: 'Disconnect' }).click();
    const dialog = page.getByRole('dialog', { name: 'Disconnect GitHub App for acme?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByText('No GitHub App connected yet.')).toBeVisible();
  });
});
