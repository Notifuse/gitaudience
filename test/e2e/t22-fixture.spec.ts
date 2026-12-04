import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { asOwner, projectUrl } from './people.js';

/**
 * Fictitious data on a local base (fiche 23 « Console », fiche 22, #131): `fixture` stack
 * (`gitaudience seed --scenario dev`, seed 1). The former line of the About page is replaced by the permanent
 * banner « Generated fictitious data (scenario dev, seed 1) » (apps/console/src/locales/en/messages.po).
 */

test.describe('Fictitious data banner on a local base (fiche 23, v17)', () => {
  test('(fiche 23, #131) on a local base of the scenario dev, every screen shows « Generated fictitious data (scenario dev, seed 1) »; /settings/about leads to Settings › General without an About page', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const banner = page.getByText('Generated fictitious data (scenario dev, seed 1)');
    await page.goto(projectUrl(slug, '/'));
    await expect(banner).toBeVisible();
    await page.goto(projectUrl(slug, '/stargazers'));
    await expect(banner).toBeVisible();

    await page.goto('/settings/about');
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/general$`));
    await expect(page.getByRole('heading', { name: 'Version and license' })).toHaveCount(0);
    await expect(banner).toBeVisible();
  });
});
