import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { apiTokenCreatedViewSchema, dashboardViewSchema, reviewQueueViewSchema } from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, BASE_URL, ORIGIN, projectApi, projectUrl, seedWith } from './people.js';

/**
 * « Jour 1 » et retouches du tableau de bord (fiche 18, v17, #127) sur la pile `day1` :
 * Entreprises déclarées jusqu'au premier enrichissement par le faux agent sur /mcp,
 * puis Personnes avec employeur identifié ; détails des KPI en Popover, lien « {n} à revoir »
 * en haut à droite de la carte Enrichis, infobulle de portée sur le sélecteur de période,
 * absence de ligne de portée, et carte Profils visés épurée avec Popover sur chaque barre.
 */

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

async function dashboard(page: Page, slug: string) {
  return dashboardViewSchema.parse(await (await page.request.get(projectApi(slug, '/reports/dashboard'))).json());
}

const kpi = (page: Page, label: string) => page.getByRole('group', { name: label, exact: true });

test.describe('Tableau de bord, jour 1 (fiche 18, v17)', () => {
  test('T18.18 day 1 KPI swap, KPI Popovers, period tooltip, to-review corner link, no scope line, and Target profiles Popover (#127)', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const slug = await asOwner(page);
    seedWith('dashboard-seed.ts', z.object({ people: z.number() }), 'declared-companies');
    seedWith('dashboard-seed.ts', z.object({ repo: z.number() }), 'sync-done');
    const before = await dashboard(page, slug);
    expect(before.kpis.enriched).toBe(0);
    expect(before.kpis.declaredCompanies).toBeGreaterThan(0);
    const n = (value: number) => value.toLocaleString('en-US');

    await page.goto(projectUrl(slug, '/'));
    const declaredKpi = kpi(page, 'Declared companies');
    await expect(declaredKpi).toContainText(n(before.kpis.declaredCompanies));
    await expect(kpi(page, 'People with an identified employer')).toHaveCount(0);

    // La ligne de portée sous le titre du tableau de bord est absente (#127).
    await expect(page.getByText(/unique stargazers including/i)).toHaveCount(0);
    await expect(page.getByText(/no stargazer enriched/i)).toHaveCount(0);

    // Détail du chiffre clé dans un Popover au focus clavier (absent sous le chiffre).
    await expect(declaredKpi).not.toContainText('confirmed later by the enrichment');
    await declaredKpi.focus();
    await expect(page.locator('.ant-popover').filter({ hasText: 'confirmed later by the enrichment' })).toBeVisible();

    // Sélecteur de période en segments compacts dans la carte Audience, sans l'ancienne infobulle (#128).
    const audienceCard = page.getByRole('region', { name: 'Audience', exact: true });
    const periodGroup = audienceCard.getByRole('group', { name: 'Period', exact: true });
    await expect(periodGroup).toBeVisible();
    await expect(periodGroup.getByRole('button', { name: 'Last 12 months', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByRole('link', { name: 'See the enrichment' })).toHaveCount(0);

    let releaseReads = () => {};
    const allValidated = new Promise<void>((done) => {
      releaseReads = done;
    });
    await page.route(/\/api\/projects\/[^/]+\/reports\/dashboard(\?|$)/, async (route) => {
      await allValidated;
      await route.continue();
    });

    const launched = await page.request.post(projectApi(slug, '/enrichment/calibration/launch'), { headers: ORIGIN });
    expect(launched.status(), await launched.text()).toBe(200);
    const created = await page.request.post(projectApi(slug, '/tokens'), {
      headers: ORIGIN,
      data: { name: 'Fake agent', scope: 'agent' },
    });
    expect(created.status(), await created.text()).toBe(201);
    const token = apiTokenCreatedViewSchema.parse(await created.json()).token;
    execFileSync(
      'pnpm',
      [
        '--silent',
        'exec',
        'tsx',
        '--conditions=gitaudience-source',
        'test/fake-agent/main.ts',
        '--url',
        `${BASE_URL}/mcp`,
        '--limit',
        '3',
        '--employer',
        'Initech',
        '--domain',
        'initech.example',
      ],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, FAKE_AGENT_TOKEN: token } },
    );
    const queue = reviewQueueViewSchema.parse(
      await (await page.request.get(projectApi(slug, '/review?filter=all&page=1'))).json(),
    );

    // Quand des fiches sont à revoir, le lien « {n} to review » apparaît dans le coin haut droit de la carte Enrichis (#127).
    if (queue.items.length > 0) {
      const reviewCheckPage = await page.context().newPage();
      await reviewCheckPage.goto(projectUrl(slug, '/'));
      const reviewLink = kpi(reviewCheckPage, 'Enriched').getByRole('link', {
        name: `${queue.items.length} to review`,
      });
      await expect(reviewLink).toBeVisible();
      await expect(reviewLink).toHaveAttribute('href', `/p/${slug}/review`);
      await reviewCheckPage.close();
    }

    for (const item of queue.items) {
      const validated = await page.request.post(projectApi(slug, `/enrichments/${item.enrichmentId}/validate`), {
        headers: ORIGIN,
      });
      expect(validated.status(), await validated.text()).toBe(200);
    }
    releaseReads();
    const after = await dashboard(page, slug);
    expect(after.kpis.enriched).toBe(3);
    expect(after.kpis.withEmployer).toBe(3);
    const withEmployer = n(after.kpis.withEmployer);
    const share = `${Math.round((after.kpis.withEmployer / after.kpis.audience) * 100)} %`;

    const employerKpi = kpi(page, 'People with an identified employer');
    await expect(employerKpi.getByText(withEmployer, { exact: true })).toBeVisible({
      timeout: 20_000,
    });
    await expect(
      page
        .getByRole('region', { name: 'Distribution: Roles', exact: true })
        .getByText(`Base: enriched people asked for this fact (${n(after.kpis.enriched)})`),
    ).toBeVisible({ timeout: 20_000 });

    // Détail du KPI employeur lu dans son Popover au focus clavier (#127).
    await expect(employerKpi).not.toContainText('distinct companies');
    await employerKpi.focus();
    await expect(
      page.locator('.ant-popover').filter({ hasText: `${share} of the 3 excluding suspects · 1 distinct companies` }),
    ).toBeVisible();
    await expect(kpi(page, 'Declared companies')).toHaveCount(0);

    await expect(page.getByText('Getting started', { exact: true })).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByText('calibration launched on the whole audience', { exact: false })).toHaveCount(0);

    // Carte « Profils visés » : pas de sous-titre « Base : audience », 6 colonnes visibles, Popover au focus sur la barre (#127).
    const profiles = page.getByRole('region', { name: 'Target profiles', exact: true });
    await expect(profiles).toBeVisible();
    await expect(profiles.getByText(/Base:\s*audience/i)).toHaveCount(0);
    for (const column of ['High', 'Medium', 'Low', 'Unknown', 'To recompute', 'Not scored']) {
      await expect(profiles.getByRole('columnheader', { name: column, exact: true })).toBeVisible();
    }
    const firstBar = profiles.getByRole('button').first();
    await firstBar.focus();
    const barPopover = page
      .locator('.ant-popover')
      .filter({ hasText: 'To recompute' })
      .filter({ hasText: 'Not scored' });
    await expect(barPopover).toBeVisible();
  });
});
