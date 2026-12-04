import { dashboardViewSchema } from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, ORIGIN, projectApi, projectUrl, seedAt, seedWith } from './people.js';

/**
 * Fiche 18, Recoupement d'audience et section Géographie sur le tableau de bord
 * (v17, #128) : chaque test utilise son propre projet achevé écrit par `reports-seed.ts`.
 */

const reportSeed = <T>(schema: z.ZodType<T>, ...args: string[]) => seedWith('reports-seed.ts', schema, ...args);

/**
 * A report card by the start of the name of its heading: the heading also carries its description (« i » tooltip
 * content), so its accessible name goes on after the title.
 */
const card = (page: Page, title: string | RegExp) => {
  const name =
    typeof title === 'string' ? new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`) : title;
  return page.locator('section').filter({ has: page.getByRole('heading', { name }) });
};

test('T18.20 Rôles et indice sur Audience overlap (#149) : indice masqué sous 30 à sa place, tri par indice brut, égalité par l’ordre des options, indice indéfini avant Non déterminé, zéro appel /reports/repo ni /reports/fact', async ({
  page,
}) => {
  await asOwner(page);
  const data = reportSeed(z.object({ slug: z.string(), own: z.number(), compare: z.number() }), 'distinguish');
  const forbiddenCalls: string[] = [];
  page.on('request', (req) => {
    const url = req.url();
    if (
      url.includes(`/api/projects/${data.slug}/reports/repo`) ||
      url.includes(`/api/projects/${data.slug}/reports/fact`)
    ) {
      forbiddenCalls.push(url);
    }
  });
  await page.goto(projectUrl(data.slug, '/overlap'));
  await expect(page.getByRole('heading', { name: 'Audience overlap', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Overlap matrix' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Those who also star / })).toHaveCount(0);

  const rolesCard = card(page, /^Distribution: Roles,/);
  await expect(rolesCard).toBeVisible();
  const rows = rolesCard.locator('[data-role-row]');
  await expect(rows).toHaveCount(6);
  const labels = await rows.evaluateAll((all) =>
    all.map((row) => row.querySelector('[data-role-label]')?.textContent ?? ''),
  );
  expect(labels).toEqual([
    'Backend developer',
    'Founder / indie',
    'CTO / tech lead',
    'Frontend developer',
    'Full-stack',
    'Not determined',
  ]);
  const backendIndex = rows.nth(0).locator('[data-role-index]');
  await expect(backendIndex).toHaveText('—');
  const backendTrigger = backendIndex.getByRole('button');
  const hiddenTip = page
    .getByRole('tooltip')
    .filter({ hasText: 'Index hidden: fewer than 30 people in one of the two groups' });
  await backendTrigger.focus();
  await expect(hiddenTip).toBeVisible();
  // Avec un premier déclencheur focalisé et un second survolé simultanément, une seule touche `Échap` ferme les deux (aucun stopPropagation bloquant).
  const fullstackTrigger = rows.nth(4).locator('[data-role-index]').getByRole('button');
  await fullstackTrigger.hover();
  await expect(hiddenTip).toHaveCount(2);
  await expect(hiddenTip.nth(0)).toBeVisible();
  await expect(hiddenTip.nth(1)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(hiddenTip.nth(0)).toBeHidden();
  await expect(hiddenTip.nth(1)).toBeHidden();
  await expect(backendTrigger).toBeFocused();
  await backendTrigger.blur();
  await page.mouse.move(0, 0);
  const backendTip = hiddenTip.first();
  await backendTrigger.hover();
  await expect(backendTip).toBeVisible();
  // Le pointeur peut passer sur l'infobulle `—`, et `Échap` la ferme même lorsque le focus est ailleurs (WCAG 1.4.13).
  await backendTip.hover();
  await expect(backendTip).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(backendTip).toBeHidden();
  await page.mouse.move(0, 0);
  await expect(rows.nth(1).locator('[data-role-index]')).toHaveText('1.3 ×');
  await expect(rows.nth(2).locator('[data-role-index]')).toHaveText('1.0 ×');
  await expect(rows.nth(3).locator('[data-role-index]')).toHaveText('1.0 ×');
  await expect(rows.nth(4).locator('[data-role-index]')).toHaveText('—');
  await expect(rows.nth(5).locator('[data-role-index]')).toHaveText('');
  expect(forbiddenCalls).toEqual([]);
});

test('T18.20 Rôles sur Audience overlap sans stargazer en commun (#149) : état vide dédié', async ({ page }) => {
  await asOwner(page);
  const alone = reportSeed(z.object({ slug: z.string(), own: z.number(), compare: z.number() }), 'no-common');
  await page.goto(projectUrl(alone.slug, '/overlap'));
  const rolesCard = card(page, /^Distribution: Roles,/);
  await expect(rolesCard).toBeVisible();
  await expect(rolesCard.getByText(/No stargazer in common for /)).toBeVisible();
});

test('T18.20 Overlap : la première intersection envoyée par défaut, lien vers le tableau de bord filtré et 3 topics sur 20 (#149)', async ({
  page,
}) => {
  await asOwner(page);
  const light = reportSeed(
    z.object({ slug: z.string(), own: z.number(), compare: z.number(), compareName: z.string() }),
    'compare-light',
  );
  const overlapRequest = () => page.waitForRequest((request) => request.url().includes('/reports/overlap'));

  const request = overlapRequest();
  await page.goto(projectUrl(light.slug, `/overlap?repos=${light.compare}`));
  const query = new URL((await request).url()).searchParams;
  expect(query.get('repos')).toBe(String(light.compare));
  expect(query.get('selected')).toBe(String(light.compare));
  await expect(page.getByRole('heading', { name: 'Audience overlap', level: 1 })).toBeVisible();
  const intersections = card(page, /^Intersections with /);
  await expect(intersections).toBeVisible();
  await expect(page.getByRole('group', { name: 'Stars (public number)', exact: true })).toHaveCount(0);

  const top = card(page, 'Repositories most starred by your audience');
  const row = top.getByRole('row').filter({ hasText: light.compareName });
  await expect(row).toBeVisible();
  await expect(row.getByRole('listitem')).toHaveText(['topic-1', 'topic-2', 'topic-3']);
  await expect(row.getByText('Compared', { exact: true })).toBeVisible();

  // Le lien « See all » de People ouvre /p/:slug/stargazers en repos.mode = 'all' et exclut le stargazer à liste masquée (@cl-hidden).
  const peopleCard = card(page, /^People · /);
  const seeAllLink = peopleCard.getByRole('link', { name: 'See all', exact: true });
  const seeAllHref = await seeAllLink.getAttribute('href');
  expect(JSON.parse(new URL(seeAllHref ?? '', 'http://localhost').searchParams.get('filter') ?? '{}')).toEqual({
    repos: { mode: 'all', ids: [light.compare] },
  });
  await seeAllLink.click();
  await expect(page).toHaveURL(new RegExp(`/p/${light.slug}/stargazers\\?filter=`));
  await expect(page.getByText('3 people in this segment')).toBeVisible();
  await expect(page.getByText('@cl-hidden')).toHaveCount(0);

  // Retour sur Overlap : le lien « Filter dashboard » est un vrai <a href> et ouvre le tableau de bord pré-filtré sur l'intersection active.
  await page.goto(projectUrl(light.slug, `/overlap?repos=${light.compare}`));
  const filterDashboard = card(page, /^Intersections with /).getByRole('link', {
    name: 'Filter dashboard',
    exact: true,
  });
  await expect(filterDashboard).toBeVisible();
  const rawHref = await filterDashboard.getAttribute('href');
  expect(rawHref).not.toBeNull();
  expect(JSON.parse(new URL(rawHref ?? '', 'http://localhost').searchParams.get('filter') ?? '{}')).toEqual({
    repos: { mode: 'all', ids: [light.compare] },
  });
  await filterDashboard.click();
  await expect(page).toHaveURL(new RegExp(`/p/${light.slug}/?\\?filter=`));
  const dashboardUrl = new URL(page.url());
  expect(JSON.parse(dashboardUrl.searchParams.get('filter') ?? '{}')).toEqual({
    repos: { mode: 'all', ids: [light.compare] },
  });
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  const compareShort = light.compareName.split('/')[1] ?? light.compareName;
  await expect(page.getByTestId('dashboard-chip-repos')).toContainText(`Compared repos: all of ${compareShort}`);
  await expect(page.getByRole('group', { name: 'Unique stargazers', exact: true })).toContainText('3');

  // Un concurrent pas encore trouvé sur GitHub (`githubId === null`) n'affiche aucun ratio sur Overlap et ouvre un tableau de bord filtré valide en 200.
  const pending = reportSeed(
    z.object({ slug: z.string(), pendingId: z.number(), pendingShort: z.string() }),
    'compare-pending',
  );
  await page.goto(projectUrl(pending.slug, `/overlap?repos=${pending.pendingId}`));
  const pendingIntersections = card(page, /^Intersections with /);
  await expect(pendingIntersections).toBeVisible();
  const pendingButton = pendingIntersections.getByRole('button', { name: new RegExp(pending.pendingShort) });
  await expect(pendingButton).toBeVisible();
  await expect(pendingButton).not.toContainText(new RegExp(`of ${pending.pendingShort}`));
  const pendingDashResponse = page.waitForResponse(
    (res) => res.url().includes(`/api/projects/${pending.slug}/reports/dashboard`) && res.url().includes('filter='),
  );
  await pendingIntersections.getByRole('link', { name: 'Filter dashboard', exact: true }).click();
  expect((await pendingDashResponse).status()).toBe(200);
  await expect(page).toHaveURL(new RegExp(`/p/${pending.slug}/?\\?filter=`));
  expect(JSON.parse(new URL(page.url()).searchParams.get('filter') ?? '{}')).toEqual({
    repos: { mode: 'all', ids: [pending.pendingId] },
  });
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();
  await expect(page.getByTestId('dashboard-chip-repos')).toContainText(
    `Compared repos: all of ${pending.pendingShort}`,
  );
  await expect(page.getByRole('group', { name: 'Unique stargazers', exact: true })).toContainText('0');

  // Retour sur Overlap puis décochage de la dernière puce de « Compared repositories » : n'envoie ni repos ni selected sur GET /reports/overlap,
  // masque Intersections, Roles et People tout en gardant Combinations, et survit au rechargement de la page.
  await page.goto(projectUrl(light.slug, `/overlap?repos=${light.compare}`));
  await expect(page.getByRole('heading', { name: /^Intersections with / })).toBeVisible();
  const chipBar = page.locator('main > div').filter({ has: page.getByText('Compared repositories', { exact: true }) });
  const pivotRequest = overlapRequest();
  await chipBar.getByRole('button', { name: new RegExp(compareShort) }).click();
  const pivotQuery = new URL((await pivotRequest).url()).searchParams;
  expect(pivotQuery.get('repos')).toBeNull();
  expect(pivotQuery.get('selected')).toBeNull();
  await expect(page.getByRole('heading', { name: 'Combinations of repositories' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Intersections with / })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Distribution: Roles,/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^People · / })).toHaveCount(0);

  const reloadRequest = overlapRequest();
  await page.reload();
  const reloadQuery = new URL((await reloadRequest).url()).searchParams;
  expect(reloadQuery.get('repos')).toBeNull();
  expect(reloadQuery.get('selected')).toBeNull();
  await expect(page.getByRole('heading', { name: 'Combinations of repositories' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Intersections with / })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Distribution: Roles,/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^People · / })).toHaveCount(0);
});

test('T18.20 Géographie sur le tableau de bord : 29 personnes localisées, l’avis et la seule liste des pays ; 30, la carte et les régions', async ({
  page,
}) => {
  await asOwner(page);
  const small = reportSeed(z.object({ slug: z.string(), repo: z.number() }), 'geo', '29');
  const full = reportSeed(z.object({ slug: z.string(), repo: z.number() }), 'geo', '30');

  await page.goto(projectUrl(small.slug, '/'));
  const smallGeo = page.getByRole('region', { name: 'Geography', exact: true });
  await expect(
    smallGeo.getByText('Fewer than 30 located people: list of countries instead of the map and the regions.'),
  ).toBeVisible();
  await expect(smallGeo.getByRole('region', { name: 'Countries', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Distribution by region' })).toHaveCount(0);
  await expect(smallGeo.getByRole('img', { name: 'Map in tiles of the stargazers by country' })).toHaveCount(0);

  await page.goto(projectUrl(full.slug, '/'));
  const fullAudience = page.getByRole('region', { name: 'Audience', exact: true });
  const fullGeo = page.getByRole('region', { name: 'Geography', exact: true });
  await expect(fullAudience.getByRole('heading', { name: 'Distribution by region' })).toBeVisible();
  await expect(fullGeo.getByRole('heading', { name: 'Distribution by region' })).toHaveCount(0);
  await expect(fullGeo.getByRole('img', { name: 'Map in tiles of the stargazers by country' })).toBeVisible();
  await expect(fullGeo.getByRole('region', { name: 'Countries', exact: true })).toBeVisible();
  await expect(fullGeo.getByText('Fewer than 30 located people', { exact: false })).toHaveCount(0);
});

async function readAgain(page: Page): Promise<void> {
  await page.evaluate("window.dispatchEvent(new Event('visibilitychange'))");
}

test('T18.20 redirections /repos, /repos/:id et /geo (#128) ; retrait d’un repo concurrent pendant la consultation d’Overlap', async ({
  page,
}) => {
  const defaultSlug = await asOwner(page);
  const stackNow = dashboardViewSchema.parse(
    await (await page.request.get(projectApi(defaultSlug, '/reports/dashboard'))).json(),
  ).computedAt;
  const light = seedAt(
    stackNow,
    'reports-seed.ts',
    z.object({ slug: z.string(), own: z.number(), compare: z.number(), compareName: z.string() }),
    'compare-light',
  );

  await page.goto(projectUrl(light.slug, '/repos'));
  await expect(page).toHaveURL(new RegExp(`/p/${light.slug}/?$`));
  await expect(page.getByRole('heading', { name: 'Dashboard', level: 1 })).toBeVisible();

  await page.goto(projectUrl(light.slug, '/geo'));
  await expect(page).toHaveURL(new RegExp(`/p/${light.slug}/?$`));

  await page.goto(projectUrl(light.slug, `/repos/${light.compare}`));
  await expect(page).toHaveURL(new RegExp(`/p/${light.slug}/overlap$`));
  await expect(page.getByRole('heading', { name: 'Audience overlap', level: 1 })).toBeVisible();

  const removed = await page.request.delete(projectApi(light.slug, `/compare-repos/${light.compare}`), {
    headers: ORIGIN,
  });
  expect(removed.status(), await removed.text()).toBe(204);
  await readAgain(page);
  await expect(page.getByText('No comparison repository yet:', { exact: false })).toBeVisible({ timeout: 10_000 });
});

test('T18.20 Géographie sur le tableau de bord (#129) : retrait du sélecteur local « All the roles », refus 400 sur ?role= et ?repo=, et réactivité au filtre global', async ({
  page,
}) => {
  const slug = await asOwner(page);
  await page.goto(projectUrl(slug, '/'));
  const geo = page.getByRole('region', { name: 'Geography', exact: true });
  await expect(geo).toBeVisible();
  await expect(geo.getByRole('combobox')).toHaveCount(0);
  await expect(geo.getByText('All the roles')).toHaveCount(0);

  const legacyRole = await page.request.get(projectApi(slug, '/reports/geo?role=cto'));
  expect(legacyRole.status()).toBe(400);
  const legacyRepo = await page.request.get(projectApi(slug, '/reports/geo?repo=1'));
  expect(legacyRepo.status()).toBe(400);
});

test('T18.20 Géographie sur le tableau de bord : sous 30 personnes localisées, la liste montre tous les pays, au-delà de dix', async ({
  page,
}) => {
  await asOwner(page);
  const eleven = reportSeed(z.object({ slug: z.string(), repo: z.number() }), 'geo-countries', '11');
  await page.goto(projectUrl(eleven.slug, '/'));
  const geo = page.getByRole('region', { name: 'Geography', exact: true });
  await expect(
    geo.getByText('Fewer than 30 located people: list of countries instead of the map and the regions.'),
  ).toBeVisible();
  const countries = geo.getByRole('region', { name: 'Countries', exact: true });
  for (const name of [
    'France',
    'Germany',
    'United States',
    'United Kingdom',
    'Spain',
    'Italy',
    'Netherlands',
    'Belgium',
    'Portugal',
    'Sweden',
    'Japan',
  ]) {
    await expect(countries.getByText(name, { exact: true }), name).toBeVisible();
  }
});

test('T18.27 Overlap retouches (#130) : pas de puce pivot, combinaisons nommées, maintien en place sans scroll reset, tiroir Stargazers sans animation avec pagination, Open in Stargazers et restitution du focus', async ({
  page,
}) => {
  await asOwner(page);
  const data = reportSeed(
    z.object({
      slug: z.string(),
      pivotName: z.string(),
      compareA: z.number(),
      compareAName: z.string(),
      compareB: z.number(),
      compareBName: z.string(),
    }),
    'overlap-drawer',
  );

  const peopleRequests: string[] = [];
  const enrichmentRequests: string[] = [];
  const legacyReportRequests: string[] = [];
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes(`/api/projects/${data.slug}/people`)) peopleRequests.push(url);
    if (url.includes(`/api/projects/${data.slug}/enrichment`)) enrichmentRequests.push(url);
    if (
      url.includes(`/api/projects/${data.slug}/reports/repo`) ||
      url.includes(`/api/projects/${data.slug}/reports/fact`)
    ) {
      legacyReportRequests.push(url);
    }
  });

  await page.goto(projectUrl(data.slug, `/overlap?repos=${data.compareA},${data.compareB}&selected=${data.compareA}`));
  await expect(page.getByRole('heading', { name: 'Audience overlap', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: /^Distribution: Roles,/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Distribution: Company size' })).toHaveCount(0);

  // 1. Zéro appel /people, /enrichment, /reports/repo ni /reports/fact tant que le tiroir est fermé (#149).
  expect(peopleRequests).toEqual([]);
  expect(enrichmentRequests).toEqual([]);
  expect(legacyReportRequests).toEqual([]);

  // 2. Barre « Compared repositories » sans puce pivot non cliquable.
  const pivotShort = data.pivotName.split('/')[1] ?? data.pivotName;
  const compareAShort = data.compareAName.split('/')[1] ?? data.compareAName;
  const compareBShort = data.compareBName.split('/')[1] ?? data.compareBName;
  const chipBar = page.locator('main > div').filter({ has: page.getByText('Compared repositories', { exact: true }) });
  await expect(chipBar).toHaveCount(1);
  await expect(chipBar.locator('button[title="Pivot repository"]')).toHaveCount(0);
  await expect(chipBar.getByRole('button', { name: new RegExp(`^${pivotShort}`) })).toHaveCount(0);
  await expect(chipBar.getByRole('button', { name: new RegExp(compareAShort) })).toBeVisible();
  await expect(chipBar.getByRole('button', { name: new RegExp(compareBShort) })).toBeVisible();

  // 3. Combinaisons nommées : une ligne par combinaison observée, nommée en texte (noms courts joints par « + »,
  // « Only X » pour le pivot seul), nom complet en title, détail au survol, plus de matrice de points.
  const upset = card(page, 'Combinations of repositories');
  await expect(upset.locator('[data-upset-dot]')).toHaveCount(0);
  const combinations = [
    { label: `${pivotShort} + ${compareAShort}`, full: `${data.pivotName} + ${data.compareAName}` },
    {
      label: `${pivotShort} + ${compareAShort} + ${compareBShort}`,
      full: `${data.pivotName} + ${data.compareAName} + ${data.compareBName}`,
    },
    { label: `Only ${pivotShort}`, full: data.pivotName },
  ];
  for (const { label, full } of combinations) {
    const row = upset.getByRole('button', {
      name: new RegExp(`^${label.replaceAll('+', '\\+')} · \\d+ people · \\d+\\.\\d %$`),
    });
    await expect(row, label).toBeVisible();
    const name = row.locator('[data-upset-label]');
    await expect(name).toHaveText(label);
    await expect(name).toHaveAttribute('title', full);
    await expect(row.locator('[data-upset-bar]')).toBeVisible();
  }
  const pairRow = upset.getByRole('button', {
    name: new RegExp(`^${pivotShort} \\+ ${compareAShort} · \\d+ people · \\d+\\.\\d %$`),
  });
  await expect(pairRow).toContainText(/\d+ · \d+\.\d %/);
  await pairRow.evaluate((element) => element.scrollIntoView({ block: 'center' }));
  const detailText = page.getByText(/^\d+ people in exactly this combination$/);
  const popover = page.locator('.ant-popover').filter({ has: detailText });
  await pairRow.focus();
  await expect(detailText).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(detailText).toBeHidden();
  await expect(pairRow).toBeFocused();
  await pairRow.blur();
  await pairRow.hover();
  await expect(detailText).toBeVisible();
  // Le pointeur peut entrer dans le détail sans le fermer, et `Échap` le ferme même sans focus sur le déclencheur (WCAG 1.4.13).
  await expect(popover).toHaveCSS('opacity', '1');
  await detailText.hover();
  await expect(detailText).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(detailText).toBeHidden();
  await page.mouse.move(0, 0);

  // 4. Changement d'intersection sans démontage ni réinitialisation du scroll.
  // The page is scrolled while the target button stays in view (a click never needs to scroll to it).
  await page.locator('main').evaluate((element) => element.setAttribute('data-keep-mounted', '1'));
  const intersections = card(page, /^Intersections with /);
  const switchTo = intersections.getByRole('button', { name: new RegExp(`${pivotShort} ∩ ${compareBShort}`) });
  const top = await switchTo.evaluate(
    (element) => element.getBoundingClientRect().top + (element.ownerDocument.defaultView?.scrollY ?? 0),
  );
  await page.evaluate(`window.scrollTo(0, ${Math.max(40, Math.round(top - 120))})`);
  const scrollBefore = await page.evaluate<number>('window.scrollY');
  expect(scrollBefore).toBeGreaterThan(0);
  await switchTo.click();
  await expect(
    page.getByRole('heading', { name: new RegExp(`Distribution: Roles, ${pivotShort} ∩ ${compareBShort}`) }),
  ).toBeVisible();
  await expect(page.locator('main')).toHaveAttribute('data-keep-mounted', '1');
  const scrollAfterSwitch = await page.evaluate<number>('window.scrollY');
  expect(Math.abs(scrollAfterSwitch - scrollBefore)).toBeLessThan(80);

  // Revenir sur compareA (55 founders -> 2 pages dans le tiroir) en conservant le scroll > 0.
  await intersections.getByRole('button', { name: new RegExp(`${pivotShort} ∩ ${compareAShort}`) }).click();
  await expect(
    page.getByRole('heading', { name: new RegExp(`Distribution: Roles, ${pivotShort} ∩ ${compareAShort}`) }),
  ).toBeVisible();

  // 5. OverlapPeople conserve son lien direct vers la liste.
  const overlapPeople = card(page, /^People · /);
  const seeAll = overlapPeople.getByRole('link', { name: 'See all', exact: true });
  await expect(seeAll).toBeVisible();
  await expect(seeAll).toHaveAttribute('href', /\/stargazers\?/);

  // 6. Clic sur une barre de OverlapRoles -> tiroir aperçu instantané (sans animation), pagination, Escape restitue focus et scroll.
  const rolesCard = card(page, /^Distribution: Roles,/);
  const founderButton = rolesCard.getByRole('button', { name: /^Founder \/ indie(?! · Index)/ });
  await expect(founderButton).toHaveAttribute('aria-haspopup', 'dialog');
  expect(await founderButton.getAttribute('aria-pressed')).toBeNull();

  const scrollBeforeDrawer = await page.evaluate<number>('window.scrollY');
  expect(scrollBeforeDrawer).toBeGreaterThan(0);
  await founderButton.click();

  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  await expect(page.locator('.ant-drawer-content-wrapper')).not.toHaveClass(/ant-slide/);
  const viewport = page.viewportSize();
  const drawerBox = await drawer.boundingBox();
  expect(viewport).not.toBeNull();
  expect(drawerBox).not.toBeNull();
  if (viewport !== null && drawerBox !== null) {
    // The preview drawer is sized `min(1160px, 92vw)` (#130, amended by #132).
    expect(Math.abs(drawerBox.width - Math.min(1160, viewport.width * 0.92))).toBeLessThanOrEqual(2);
  }
  await expect(drawer).toContainText('Founder / indie');
  await expect(drawer).toContainText(`${pivotShort} ∩ ${compareAShort}`);
  await expect(drawer.getByRole('checkbox', { name: 'Select all' })).toHaveCount(0);
  await expect(drawer.getByText('1–50 of 55 · suspects excluded')).toBeVisible();

  const openInStargazers = drawer.getByRole('link', { name: 'Open in Stargazers' });
  await expect(openInStargazers).toBeVisible();
  const href = await openInStargazers.getAttribute('href');
  expect(href).toContain(`/p/${data.slug}/stargazers`);
  expect(href).toContain('filter=');

  // Pagination dans le tiroir vers la page 2.
  await drawer.getByRole('button', { name: 'Next page' }).click();
  await expect(drawer.getByText('51–55 of 55 · suspects excluded')).toBeVisible();
  expect(enrichmentRequests).toEqual([]);

  // Fermeture par Escape : restitue le focus au bouton déclencheur et conserve le scroll.
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(founderButton).toBeFocused();
  const scrollAfterEscape = await page.evaluate<number>('window.scrollY');
  expect(Math.abs(scrollAfterEscape - scrollBeforeDrawer)).toBeLessThan(20);

  // 7. Clic sur un second rôle à ≤ 50 personnes (CTO / tech lead, 10) -> tiroir sans pagination + Open in Stargazers avec même total.
  const ctoButton = rolesCard.getByRole('button', { name: /^CTO \/ tech lead(?! · Index)/ });
  await expect(ctoButton).toHaveAttribute('aria-haspopup', 'dialog');
  expect(await ctoButton.getAttribute('aria-pressed')).toBeNull();
  await ctoButton.click();

  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText('CTO / tech lead');
  await expect(drawer.getByText('1–10 of 10 · suspects excluded')).toBeVisible();
  await expect(drawer.getByRole('navigation', { name: 'Pages' })).toHaveCount(0);

  await drawer.getByRole('link', { name: 'Open in Stargazers' }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${data.slug}/stargazers`));
  await expect(page.getByText('10 people in this segment')).toBeVisible();

  // 8. Retour sur Overlap « All 3 » : « See all » de People applique repos.mode = 'all' sur [compareA, compareB] (10 personnes conjonctives, contre 55 sur compareA seul).
  await page.goto(projectUrl(data.slug, `/overlap?repos=${data.compareA},${data.compareB}&selected=all`));
  await expect(page.getByRole('heading', { name: /^People · All 3/ })).toBeVisible();
  const seeAllThree = card(page, /^People · /).getByRole('link', { name: 'See all', exact: true });
  const seeAllThreeHref = await seeAllThree.getAttribute('href');
  expect(JSON.parse(new URL(seeAllThreeHref ?? '', 'http://localhost').searchParams.get('filter') ?? '{}')).toEqual({
    repos: { mode: 'all', ids: [data.compareA, data.compareB] },
  });
  await seeAllThree.click();
  await expect(page).toHaveURL(new RegExp(`/p/${data.slug}/stargazers\\?filter=`));
  await expect(page.getByText('10 people in this segment')).toBeVisible();
  await expect(page.getByText('@ovd-ab-hidden')).toHaveCount(0);
});
