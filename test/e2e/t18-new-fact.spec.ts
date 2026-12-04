import { dashboardViewSchema, factDistributionSchema } from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, draftSchema, projectApi, projectUrl, publishDraft, seedWith } from './people.js';

/**
 * The dashboard (fiche 18, v17): a published fact never searched, and the KPI
 * « Enrichis » counting people in error (`new-fact` stack).
 */

const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

async function dashboard(page: Page, slug: string) {
  return dashboardViewSchema.parse(await (await page.request.get(projectApi(slug, '/reports/dashboard'))).json());
}

test.describe('Tableau de bord, fait jamais cherché (fiche 18, v17)', () => {
  test('T18.19 a published fact never searched shows « Ce fait n’a encore été cherché pour personne · {n} non cherchés »; the KPI « Enrichis » counts the people in error', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    seedWith('dashboard-seed.ts', z.object({ done: z.number(), error: z.number() }), 'enriched-and-error');
    await publishDraft(page, slug, seedWith('dashboard-seed.ts', draftSchema, 'draft-new-fact'));
    const view = await dashboard(page, slug);
    expect(view.kpis.error).toBeGreaterThan(0);
    expect(view.cards).toContain('fact:talks');
    const talks = factDistributionSchema.parse(
      await (await page.request.get(projectApi(slug, '/reports/fact?fact=talks'))).json(),
    );
    expect(talks.base).toBe(0);
    expect(talks.not_searched).toBeGreaterThan(0);
    await page.goto(projectUrl(slug, '/'));
    const n = (value: number) => value.toLocaleString('en-US');
    await expect(region(page, 'Distribution: Blog or talks')).toContainText(
      `This fact has not been searched for anyone yet · ${n(talks.not_searched)} not searched`,
    );
    const enriched = page.getByRole('group', { name: 'Enriched', exact: true });
    // Détail du chiffre clé Enrichis lu dans son Popover au focus clavier (#127).
    await expect(enriched).not.toContainText(`${n(view.kpis.error)} in error`);
    await enriched.focus();
    const enrichedPopover = page.locator('.ant-popover').filter({ hasText: `${n(view.kpis.error)} in error` });
    await expect(enrichedPopover).toBeVisible();
    await expect(enrichedPopover).toContainText(`${n(view.kpis.pending)} pending`);
  });
});
