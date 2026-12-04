import { expect } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, projectApi, projectUrl, seed } from './people.js';

/**
 * Bulk label regression test (fiche 19, v17): Apply labels the people selected
 * when the modal opened, even if a debounced search refreshes the list meanwhile.
 */

test('fiche 19: « Appliquer » of « Ajouter une étiquette » labels the people selected when the window opened, even if the list changed meanwhile', async ({
  page,
}) => {
  const slug = await asOwner(page);
  const people = seed(z.object({ tag: z.string() }), 'list-labels');
  await page.clock.install();
  await page.goto(projectUrl(slug, '/stargazers'));
  await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
  const name = `Alma Alpha ${people.tag}`;
  await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.getByRole('searchbox', { name: 'Search' }).fill(people.tag);
  await page.getByRole('checkbox', { name: `Select ${name}` }).click();
  await page.getByRole('button', { name: 'Add a label' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a label' });
  await dialog.getByLabel('Label').fill(`alpha-${people.tag}`);
  const asked = page.waitForRequest((request) =>
    request.url().includes(`${projectApi(slug, '/people')}?q=${people.tag}`),
  );
  await page.clock.runFor(1_000);
  await page.clock.resume();
  await asked;
  await expect(page.getByText(/selected on this page/)).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByRole('link', { name, exact: true }).locator('xpath=ancestor::tr')).toContainText(
    `alpha-${people.tag}`,
  );
});
