import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { seedWith } from './people.js';
import { logIn } from './stack.js';

/**
 * Instance-wide Settings on the Docker stack (fiche 22, v17, #127, #131, #153):
 * sidebar footer (installed version, no « Source code » link nor language
 * switcher), the former addresses `/settings/about` and `/settings/members`
 * (About was removed, Members became Users), `/instance` no longer exists,
 * and member invitation on `/settings/users`.
 */

const ROOT_EMAIL = process.env.E2E_ROOT_EMAIL ?? 'owner@example.test';

/** The application sidebar (the settings sidebar is another `aside`). */
const appSidebar = (page: Page) =>
  page.getByRole('complementary').filter({ has: page.getByRole('navigation', { name: 'Main navigation' }) });

test.describe('Instance Settings (fiche 22, v17)', () => {
  test.describe.configure({ mode: 'serial' });

  test('T22.2 sidebar footer shows the installed version without Source code link nor language switcher; /settings/about leads to the first usable project General or to /settings/github; /settings/members leads to /settings/users; /instance no longer exists', async ({
    page,
  }, testInfo) => {
    await logIn(page, ROOT_EMAIL);

    // Sans projet utilisable : /settings/about aboutit à /settings/github.
    const usable = await (await page.request.get('/api/projects')).json();
    if (Array.isArray(usable.projects) && usable.projects.length === 0) {
      await page.goto('/settings/about');
      await expect(page).toHaveURL(/\/settings\/github$/);
      await expect(page.getByRole('heading', { level: 1, name: 'GitHub Apps' })).toBeVisible();
    } else {
      await page.goto('/settings/github');
    }

    // Pied de barre latérale : version installée discrète (aucun lien « Source code »
    // ni sélecteur de langue, #127, #131, #153 ; le widget de mise à jour est vérifié par T26.17).
    const sidebar = appSidebar(page);
    await expect(sidebar.getByText(/^v\d/)).toBeVisible();
    await expect(sidebar.getByRole('link', { name: 'Source code' })).toHaveCount(0);
    await expect(sidebar.getByTestId('language-switch')).toHaveCount(0);
    await expect(sidebar.getByRole('button', { name: /^(EN|FR|DE|ES|PT-BR|中文|English|Français)$/ })).toHaveCount(0);

    // Avec un projet achevé et non bloqué : /settings/about aboutit à son General.
    // A finished project with its published configuration, written in the database (no onboarding page involved).
    const { slug } = seedWith('settings-seed.ts', z.object({ slug: z.string() }), 'extra-project', 'usable');
    await page.goto('/settings/about');
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/general$`));
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Version and license' })).toHaveCount(0);
    await expect(main.getByLabel('Source code URL')).toHaveCount(0);
    await expect(main.getByText(/AGPL/i)).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('settings-general-en.png'), fullPage: true });

    // Members est devenu Users.
    await page.goto('/settings/members');
    await expect(page).toHaveURL(/\/settings\/users$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Users' })).toBeVisible();
    await expect(appSidebar(page).getByRole('link', { name: 'Source code' })).toHaveCount(0);

    // L'ancienne page `/instance` n'existe plus (redirigée hors `/instance`).
    await page.goto('/instance');
    await expect(page).not.toHaveURL(/\/instance\/?$/);
  });

  test('the owner invites a user on /settings/users', async ({ page }) => {
    await logIn(page, ROOT_EMAIL);
    await page.goto('/settings/users');
    const main = page.getByRole('main');
    await expect(main).toContainText(ROOT_EMAIL);
    await expect(main.getByRole('heading', { name: 'Invite a user' })).toBeVisible();
    await main.getByLabel('Email address to invite').fill('newcomer@example.test');
    await main.getByRole('button', { name: 'Send invitation' }).click();
    await expect(main).toContainText('newcomer@example.test');
    await expect(main).toContainText('Pending invitations');
  });
});
