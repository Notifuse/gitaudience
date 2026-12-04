import { dashboardViewSchema } from '@gitaudience/shared';
import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { asOwner, projectApi, projectUrl } from './people.js';

/**
 * Empty states of the dashboard (fiche 18, T18.19, v17) on the `empty` stack.
 */

test.describe('Tableau de bord, états vides (fiche 18, v17)', () => {
  test('T18.19 on a base without comparison repository, star nor person, every card shows its empty state', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const view = dashboardViewSchema.parse(
      await (await page.request.get(projectApi(slug, '/reports/dashboard'))).json(),
    );
    expect(view.kpis.stargazers).toBe(0);
    expect(view.scope.compare).toHaveLength(0);
    await page.goto(projectUrl(slug, '/'));
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();

    const region = (name: string) => page.getByRole('region', { name, exact: true });
    await expect(region('Overlap with compared repos')).toContainText(
      'No comparison repository: add some in Settings › Compared repos.',
    );
    await expect(
      region('Overlap with compared repos').getByRole('link', { name: 'Settings › Compared repos' }),
    ).toHaveAttribute('href', `/p/${slug}/settings/competitors`);
    const curve = region('Audience');
    await expect(curve.getByText('No star history available for this repository yet.')).toBeVisible();
    await expect(curve.getByRole('link', { name: 'See project settings' })).toHaveAttribute(
      'href',
      `/p/${slug}/settings/general`,
    );
    await expect(region('Top companies').getByText('No person with an identified employer yet.')).toBeVisible();
    await expect(region('Top countries')).toHaveCount(0);
    await expect(region('Geography').getByText('No located stargazer for this filter.')).toBeVisible();
    await expect(region('Latest stargazers').getByText('No stargazers yet.')).toBeVisible();
    const roles = region('Distribution: Roles');
    await expect(roles.getByText('Not determined', { exact: true })).toBeVisible();
    await expect(roles.getByRole('status', { name: 'Loading the card' })).toHaveCount(0);
  });
});
