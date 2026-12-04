import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { palette } from '../../apps/console/src/theme/palette.js';
import { test } from './coverage-fixture.js';
import { asOwner, projectUrl, seedWith } from './people.js';

/**
 * Global dashboard cross-filters (fiche 18, T18.26, #129):
 * sticky filter bar, FactCard click-to-filter + cross-faceting + scroll-to-top
 * only on add, `+ Add filter` popover (lazy `/people/labels`, company facts,
 * text `contains` < 3 alphanum validation + public email + `known`, `labels`,
 * `recent_alternative_star`), GeoSection without `All the roles` + « Filter on
 * this country », enriched project filtered to 0 enriched (no Day 1 swap),
 * reload persistence (`?filter=&period=`), project switch reset, and surgical
 * multi-criteria URL pruning of obsolete filters.
 */

const reportSeed = <T>(schema: z.ZodType<T>, ...args: string[]) => seedWith('reports-seed.ts', schema, ...args);

const kpi = (page: Page, label: string) => page.getByRole('group', { name: label, exact: true });

const scrollY = (page: Page) => page.evaluate<number>('window.scrollY');

function hexToRgb(hex: string): string {
  const clean = hex.replace('#', '');
  const channel = (start: number) => Number.parseInt(clean.slice(start, start + 2), 16);
  return `rgb(${channel(0)}, ${channel(2)}, ${channel(4)})`;
}

test.describe('Filtres globaux croisés du tableau de bord (fiche 18, #129)', () => {
  test('T18.26 parcours complet : barres FactCard, facettes croisées, scroll-to-top à l’ajout seul, + Add filter (lazy labels, text contains/email/known, company, labels, recent star), GeoSection pays, filtré sans enrichis, sticky, persistance URL, reset projet et purge multi-critères obsolètes', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await asOwner(page);
    const data = reportSeed(
      z.object({ slug: z.string(), otherSlug: z.string(), compareId: z.number() }),
      'dashboard-filters',
    );

    const labelRequests: string[] = [];
    const repoReportRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/people/labels')) labelRequests.push(req.url());
      if (req.url().includes('/reports/repo')) repoReportRequests.push(req.url());
    });

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(projectUrl(data.slug, '/'));
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
    await expect(kpi(page, 'Unique stargazers')).toContainText('41');
    await expect(kpi(page, 'Enriched')).toContainText('36');

    // Zéro appel GET /reports/repo depuis le tableau de bord (cohorts intégrées dans dashboard) et zéro appel /people/labels avant ouverture du popover.
    expect(repoReportRequests).toEqual([]);
    expect(labelRequests).toEqual([]);

    const filterBar = page.getByTestId('dashboard-filter-bar');
    await expect(filterBar).toBeVisible();
    await expect(filterBar.locator('a[href*="/stargazers"]')).toHaveCount(0);

    // 1. Clic sur une barre de FactCard (Distribution: Roles -> CTO / tech lead) :
    // pastille violette `primary` (#132), retour en haut de page (`scrollY === 0`),
    // mise à jour de tous les blocs, carte source conservant ses barres en facette croisée :
    // ligne active en `primary-light`, libellé `primary-text` 600, barre `primary` ; autres barres en
    // `primaryTint200` à pleine opacité, textes inchangés (`docs/identite-graphique.md` §4.5, exception 2).
    const rolesCard = page.getByRole('region', { name: 'Distribution: Roles', exact: true });
    await rolesCard.scrollIntoViewIfNeeded();
    const scrolledBeforeClick = await scrollY(page);
    expect(scrolledBeforeClick).toBeGreaterThan(0);

    // Vérifie que la barre reste sticky en haut de la fenêtre après défilement.
    const filterBarBox = await filterBar.boundingBox();
    expect(filterBarBox).not.toBeNull();
    expect(filterBarBox?.y ?? -1).toBeGreaterThanOrEqual(-1);
    expect(filterBarBox?.y ?? 99).toBeLessThanOrEqual(2);

    const ctoBar = rolesCard.getByRole('button', { name: /CTO \/ tech lead/ });
    await ctoBar.click();

    const rolesChip = filterBar.getByTestId('dashboard-chip-fact:roles');
    await expect(rolesChip).toContainText('Roles: CTO / tech lead');
    // Pastille active en `primary` (palette.ts).
    await expect(rolesChip).toHaveCSS('background-color', hexToRgb(palette.primary));
    await expect.poll(() => scrollY(page)).toBe(0);
    await expect(kpi(page, 'Unique stargazers')).toContainText('14');
    await expect(kpi(page, 'Enriched')).toContainText('14');

    // Facette croisée : la carte source garde toutes ses barres, barre active marquée aria-pressed="true"
    // (fond `primary-light`, libellé `primary-text` 600, barre `primary`) ; les autres barres en `primaryTint200`,
    // à pleine opacité, libellé inchangé.
    await expect(ctoBar).toHaveAttribute('aria-pressed', 'true');
    await expect(ctoBar).toHaveCSS('background-color', hexToRgb(palette.primaryLight));
    await expect(ctoBar.locator('span').first()).toHaveCSS('color', hexToRgb(palette.primaryText));
    await expect(ctoBar.locator('span').first()).toHaveCSS('font-weight', '600');
    await expect(ctoBar.locator('[data-bar-fill]')).toHaveCSS('background-color', hexToRgb(palette.primary));
    const founderBar = rolesCard.getByRole('button', { name: /Founder \/ indie/ });
    await expect(founderBar).toBeVisible();
    await expect(founderBar).toHaveAttribute('aria-pressed', 'false');
    await expect(founderBar.locator('[data-bar-fill]')).toHaveCSS('background-color', hexToRgb(palette.primaryTint200));
    await expect(founderBar.locator('[data-bar-fill]')).toHaveCSS('opacity', '1');
    await expect(founderBar.locator('span').first()).toHaveCSS('opacity', '1');
    await expect(founderBar.locator('span').first()).toHaveCSS('color', hexToRgb(palette.baseContent));

    // 2. Deuxième clic sur une autre barre de la même carte -> cumul OU + scroll top.
    await rolesCard.scrollIntoViewIfNeeded();
    expect(await scrollY(page)).toBeGreaterThan(0);
    await founderBar.click();
    await expect(rolesChip).toContainText('Roles: CTO / tech lead, Founder / indie');
    await expect.poll(() => scrollY(page)).toBe(0);
    await expect(kpi(page, 'Unique stargazers')).toContainText('24');

    // 3. Re-clic pour décocher une barre active -> retrait SANS forcer le scroll.
    await rolesCard.scrollIntoViewIfNeeded();
    const yBeforeUncheck = await scrollY(page);
    expect(yBeforeUncheck).toBeGreaterThan(100);
    await ctoBar.click();
    await expect(rolesChip).toContainText('Roles: Founder / indie');
    expect(await scrollY(page)).toBeGreaterThan(50);

    // 4. `+ Add filter` : chargement paresseux de `/people/labels`, recherche, fait company, fait text (contains < 3 alphanum, email public, known), labels, recent_alternative_star.
    const addFilterBtn = filterBar.getByRole('button', { name: 'Add filter', exact: true });
    await addFilterBtn.click();
    const dialog = page.getByRole('dialog', { name: 'Add filter', exact: true });
    await expect(dialog).toBeVisible();
    await expect.poll(() => labelRequests.length).toBeGreaterThan(0);

    // Ajout d'un fait `company` (Company size -> 11–50) : bouton Clear all apparaît dès 2 filtres.
    await dialog.getByRole('searchbox', { name: 'Search a filter…' }).fill('Company size');
    await dialog.getByRole('button', { name: 'Company size', exact: true }).click();
    await dialog.getByRole('checkbox', { name: '11–50', exact: true }).click();
    await expect(filterBar.getByTestId('dashboard-chip-fact:company_size')).toContainText('Company size: 11–50');
    await expect(filterBar.getByRole('button', { name: 'Clear all', exact: true })).toBeVisible();

    // Retrait via `×` sur une pastille en restant scrollé -> ne force pas le scroll.
    const yBeforeChipRemove = await scrollY(page);
    expect(yBeforeChipRemove).toBeGreaterThan(50);
    await filterBar.getByRole('button', { name: /Remove filter Company size/ }).click();
    await expect(filterBar.getByTestId('dashboard-chip-fact:company_size')).toHaveCount(0);
    expect(await scrollY(page)).toBeGreaterThan(50);

    // Fait `text` (`Headline`) : validation < 3 alphanumériques puis recherche d'un email public, puis bascule Known.
    await addFilterBtn.click();
    await dialog.getByRole('searchbox', { name: 'Search a filter…' }).fill('Headline');
    await dialog.getByRole('button', { name: 'Headline', exact: true }).click();
    const containsInput = dialog.getByRole('textbox', { name: 'Contains text…' });
    await containsInput.fill('ab');
    await expect(dialog.getByText('At least 3 letters or digits', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Apply', exact: true })).toBeDisabled();

    await containsInput.fill('alice@acme.example');
    await expect(dialog.getByText('At least 3 letters or digits', { exact: true })).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(filterBar.getByTestId('dashboard-chip-fact:headline')).toContainText(
      'Headline: contains “alice@acme.example”',
    );
    // Retrouve Alice Cloud (via retrait temporaire de roles pour isoler Headline seul).
    await filterBar.getByRole('button', { name: /Remove filter Roles/ }).click();
    await expect(kpi(page, 'Unique stargazers')).toContainText('1');
    await expect(page.getByRole('region', { name: 'Latest stargazers', exact: true })).toContainText('Alice Cloud');

    // Bascule Known sur le fait `text` : efface `contains` et filtre sur les personnes avec Headline connu (6).
    await filterBar.getByTestId('dashboard-chip-fact:headline').getByRole('button').first().click();
    await dialog.getByRole('checkbox', { name: 'Known', exact: true }).click();
    await expect(filterBar.getByTestId('dashboard-chip-fact:headline')).toContainText('Headline: known');
    await expect(kpi(page, 'Unique stargazers')).toContainText('6');

    // Ajout d'une étiquette (`vip`) et d'une étoile récente sur un concurrent.
    await dialog.getByRole('button', { name: 'Back', exact: true }).click();
    await dialog.getByRole('button', { name: 'Labels', exact: true }).click();
    await dialog.getByRole('checkbox', { name: 'vip', exact: true }).click();
    await expect(filterBar.getByTestId('dashboard-chip-labels')).toContainText('Label: vip');
    await expect(kpi(page, 'Unique stargazers')).toContainText('4');

    await dialog.getByRole('button', { name: 'Back', exact: true }).click();
    await dialog.getByRole('button', { name: 'Recent star on a competitor', exact: true }).click();
    await dialog.getByRole('radio', { name: 'Yes (last 30 days)', exact: true }).click();
    await expect(filterBar.getByTestId('dashboard-chip-recent_alternative_star')).toContainText(
      'Recent star on a competitor: yes',
    );
    await page.keyboard.press('Escape');

    // Clear all retire tous les filtres sans forcer le scroll.
    await rolesCard.scrollIntoViewIfNeeded();
    const yBeforeClearAll = await scrollY(page);
    expect(yBeforeClearAll).toBeGreaterThan(50);
    await filterBar.getByRole('button', { name: 'Clear all', exact: true }).click();
    await expect(filterBar.locator('[data-testid^="dashboard-chip-"]')).toHaveCount(0);
    expect(await scrollY(page)).toBeGreaterThan(50);
    await expect(kpi(page, 'Unique stargazers')).toContainText('41');

    // 5. GeoSection : absence de `All the roles`, clic sur un pays ouvre ses villes,
    // clic sur « Filter on this country » ajoute la pastille Pays, remonte en haut de page et filtre le tableau de bord.
    const geo = page.getByRole('region', { name: 'Geography', exact: true });
    await geo.scrollIntoViewIfNeeded();
    await expect(geo.getByRole('combobox')).toHaveCount(0);
    await expect(geo.getByText('All the roles')).toHaveCount(0);

    const countriesCard = geo.getByRole('region', { name: 'Countries', exact: true });
    await countriesCard.getByRole('button', { name: /France/ }).click();
    await expect(countriesCard.getByText('Cities · France', { exact: true })).toBeVisible();
    await expect(countriesCard.getByText('Paris', { exact: true })).toBeVisible();

    await countriesCard.getByRole('button', { name: 'Filter on this country', exact: true }).click();
    await expect(filterBar.getByTestId('dashboard-chip-countries')).toContainText('Country: France');
    await expect.poll(() => scrollY(page)).toBe(0);
    await expect(kpi(page, 'Unique stargazers')).toContainText('18');
    await expect(kpi(page, 'Enriched')).toContainText('18');

    // 6. Persistance au rechargement (`?filter=&period=`).
    const audienceCard = page.getByRole('region', { name: 'Audience', exact: true });
    await audienceCard.getByRole('button', { name: 'Last 90 days', exact: true }).click();
    await expect(page).toHaveURL(/period=90d/);
    await expect(page).toHaveURL(/filter=/);

    await page.reload();
    await expect(filterBar.getByTestId('dashboard-chip-countries')).toContainText('Country: France');
    await expect(
      page
        .getByRole('region', { name: 'Audience', exact: true })
        .getByRole('button', { name: 'Last 90 days', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');

    // 7. Projet déjà enrichi filtré sur un sous-ensemble sans enrichi (`Country: Japan` -> 5 pending, 0 enriched) :
    // pas de bascule Jour 1 (KPI reste « People with an identified employer » = 0), FactCard affiche l'état vide filtré,
    // et les faits restent actifs dans `+ Add filter`.
    await page.goto(projectUrl(data.slug, `/?filter=${encodeURIComponent(JSON.stringify({ countries: ['JP'] }))}`));
    await expect(kpi(page, 'Unique stargazers')).toContainText('5');
    await expect(kpi(page, 'Enriched')).toContainText('0');
    await expect(kpi(page, 'People with an identified employer')).toContainText('0');
    await expect(kpi(page, 'Declared companies')).toHaveCount(0);
    await expect(
      page
        .getByRole('region', { name: 'Distribution: Roles', exact: true })
        .getByText('No enriched person matches these filters.', { exact: true }),
    ).toBeVisible();
    await addFilterBtn.click();
    await expect(dialog.getByRole('button', { name: 'Roles', exact: true })).toBeEnabled();
    await page.keyboard.press('Escape');

    // 8. Réinitialisation au changement de projet.
    await page
      .getByTestId('project-tabs')
      .getByRole('link', { name: `acme/${data.otherSlug}` })
      .click();
    await expect(page).toHaveURL(new RegExp(`/p/${data.otherSlug}/?$`));
    await expect(filterBar.locator('[data-testid^="dashboard-chip-"]')).toHaveCount(0);

    // 9. Purge multi-critères d'une URL contenant 2 filtres obsolètes + 1 critère valide sans écran cassé.
    const mixedObsolete = {
      facts: {
        gone_fact: { values: ['x'] },
        roles: { values: ['cto'] },
      },
      profiles: {
        '999999': { min: 'high' },
      },
    };
    await page.goto(projectUrl(data.slug, `/?filter=${encodeURIComponent(JSON.stringify(mixedObsolete))}`));
    await expect(
      page.getByText('One or more filters in the URL are no longer in the configuration and were removed.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(filterBar.getByTestId('dashboard-chip-fact:roles')).toContainText('Roles: CTO / tech lead');
    await expect(filterBar.locator('[data-testid^="dashboard-chip-"]')).toHaveCount(1);
    await expect(kpi(page, 'Unique stargazers')).toContainText('14');
    await expect(filterBar.locator('a[href*="/stargazers"]')).toHaveCount(0);
  });
});
