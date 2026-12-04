import { projectViewSchema } from '@gitaudience/shared';
import { expect } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, ORIGIN, projectApi, projectUrl, seedWith } from './people.js';

/**
 * The dashboard on the Docker stack (fiche 18, v17): alerts banner, E21 cache
 * invalidation, and Customize (the highlighted cards).
 */

test.describe('Tableau de bord (fiche 18, v17)', () => {
  test('T18.19 with an alert of each kind, the banner stacks them, each with its title and its link', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const seeded = seedWith('dashboard-seed.ts', z.object({ repo: z.string() }), 'alerts');
    await page.goto(projectUrl(slug, '/'));
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
    const alert = (title: string, text: string) =>
      page.getByRole('status').filter({ hasText: title }).filter({ hasText: text });
    const lines: Array<[string, string, string, string]> = [
      [
        'Incomplete sync',
        `${seeded.repo}: 41 stargazers read out of 44.`,
        'See project settings',
        `/p/${slug}/settings/general`,
      ],
      [
        'Repository not accessible',
        `${seeded.repo}-gone can no longer be read by the GitHub App`,
        'See project settings',
        `/p/${slug}/settings/general`,
      ],
      [
        'Repository not found',
        `${seeded.repo}-missing does not exist on GitHub or is not public`,
        'See comparison repositories',
        `/p/${slug}/settings/competitors`,
      ],
      [
        'Installation to fix',
        'The GitHub App is installed on “All repositories”',
        'See GitHub Apps',
        '/settings/github',
      ],
      [
        'Installation suspended',
        'The installation of the GitHub App is suspended',
        'See GitHub Apps',
        '/settings/github',
      ],
      ['App not created', 'GitHub did not create the App', 'See GitHub Apps', '/settings/github'],
    ];
    for (const [title, text, linkLabel, href] of lines) {
      const line = alert(title, text).first();
      await expect(line).toBeVisible();
      await expect(line.getByRole('link', { name: linkLabel })).toHaveAttribute('href', href);
    }
  });

  test('E21 the dashboard and Entreprises read before the removal of an address never show it again', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seedWith(
      'dashboard-seed.ts',
      z.object({ id: z.number(), email: z.string(), name: z.string(), tag: z.string() }),
      'address-employer',
    );
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await nav.getByRole('link', { name: 'Companies', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Search for a company' }).fill(one.tag);
    await expect(page.getByText(one.email).first()).toBeVisible();
    await nav.getByRole('link', { name: 'Dashboard', exact: true }).click();
    const latest = page.getByRole('region', { name: 'Latest stargazers' });
    await expect(latest.getByText(one.email)).toBeVisible();
    // Au plus 5 lignes, avatar initiales sans image distante sur données fictives, ligne entière cliquable vers le tiroir (#128, #130).
    expect(await latest.locator('tbody tr').count()).toBeLessThanOrEqual(5);
    await expect(latest.locator('img')).toHaveCount(0);
    // Clicking anywhere on the row opens the record in a drawer over the dashboard (#130), without leaving it.
    await latest.getByRole('row').filter({ hasText: one.name }).getByText(one.name).click();
    const record = page.getByRole('dialog').filter({ hasText: one.email });
    await expect(record.getByText(one.name).first()).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/?$`));
    await record.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog', { name: 'Remove address' }).getByRole('button', { name: 'Remove address' }).click();
    await expect(page.getByText('Address removed.', { exact: true })).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

    await page.route(/\/api\/projects\/[^/]+\/(reports\/dashboard|companies)(\?|\/|$)/, async (route) => {
      await new Promise((done) => setTimeout(done, 2500));
      await route.continue();
    });
    await nav.getByRole('link', { name: 'Dashboard', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
    await expect(page.getByText(one.email)).toHaveCount(0, { timeout: 1000 });
    await expect(page.getByRole('region', { name: 'Latest stargazers' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(one.email)).toHaveCount(0);
    await nav.getByRole('link', { name: 'Companies', exact: true }).click();
    await expect(page.getByText(one.email)).toHaveCount(0, { timeout: 1000 });
    await page.getByRole('searchbox', { name: 'Search for a company' }).fill(one.tag);
    await expect(page.getByText('[email removed]').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(one.email)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/companies`));
  });

  test('« Personnaliser les cartes » opened while the configuration is read keeps the facts highlighted', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const before = projectViewSchema.parse(
      await (await page.request.get(projectApi(slug, ''))).json(),
    ).highlightedReports;
    const put = (reports: string[]) =>
      page.request.put(projectApi(slug, '/highlighted-reports'), {
        headers: ORIGIN,
        data: { highlighted_reports: reports },
      });
    expect((await put(['fact:roles', 'overlap'])).status()).toBe(200);
    try {
      await page.route(/\/api\/projects\/[^/]+\/config$/, async (route) => {
        await new Promise((done) => setTimeout(done, 2500));
        await route.continue();
      });
      await page.goto(projectUrl(slug, '/'));
      await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
      await page.getByRole('button', { name: 'Customize', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Customize', exact: true });
      await expect(dialog.getByRole('checkbox', { name: 'Distribution: Roles' })).toBeChecked();
      await expect(dialog.getByRole('checkbox', { name: 'Overlap with compared repos' })).toBeChecked();
      await expect(dialog.getByRole('checkbox', { name: 'Top companies' })).not.toBeChecked();
    } finally {
      expect((await put(before ?? [])).status()).toBe(200);
    }
  });
});
