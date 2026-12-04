import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { asOwner, projectUrl } from './people.js';

/**
 * Entreprises before the first computation (fiche 17, T17.17), on the `empty` stack.
 */
test('T17.17 on a base without any row `companies`: « Aucune entreprise calculée pour l’instant. »', async ({
  page,
}, testInfo) => {
  const slug = await asOwner(page);
  await page.goto(projectUrl(slug, '/companies'));
  await expect(page.getByRole('heading', { level: 1, name: 'Companies' })).toBeVisible();
  await expect(
    page.getByText('Employers of the stargazers of your repository, normalised by domain.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'No company yet' })).toBeVisible();
  await expect(page.getByText('No company computed yet.', { exact: true })).toBeVisible();
  await expect(
    page.getByText("The list fills in when companies are first computed, from your stargazers' employers.", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear the filters' })).toHaveCount(0);
  await expect(page.getByText('No company has a value for this fact yet.', { exact: true })).toHaveCount(2);
  await page.screenshot({ path: testInfo.outputPath('companies-empty-en.png'), fullPage: true });
});

test('T17.17 the address of a company that no longer exists shows « Cette entreprise n’existe plus. » in the panel, even without any company', async ({
  page,
}) => {
  const slug = await asOwner(page);
  await page.goto(projectUrl(slug, '/companies/gone-company.example'));
  await expect(page.getByRole('heading', { level: 1, name: 'Companies' })).toBeVisible();
  await expect(
    page.getByRole('dialog', { name: 'Company details' }).getByText('This company no longer exists.', {
      exact: true,
    }),
  ).toBeVisible();
});
