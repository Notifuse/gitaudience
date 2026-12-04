import { personViewSchema } from '@gitaudience/shared';
import { expect, type Locator, type Page, type Request } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asMember, asOwner, IMAGE_HOST, ORIGIN, projectApi, projectUrl, seed } from './people.js';

/**
 * The fiche of a stargazer on the Docker stack (fiche 20, v17).
 */

const ids = z.object({ id: z.number() });

async function openFiche(page: Page, slug: string, id: number, name: string): Promise<void> {
  await page.goto(projectUrl(slug, `/people/${id}`));
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

async function fiche(page: Page, slug: string, id: number) {
  return personViewSchema.parse(await (await page.request.get(projectApi(slug, `/people/${id}`))).json());
}

const profile = (page: Page) => page.getByRole('region', { name: 'GitHub profile' });

/** Leaves the record (a drawer over the page) by the « Stargazers » link of its title. */
async function leaveToStargazers(page: Page): Promise<void> {
  await page.getByRole('dialog').getByRole('link', { name: 'Stargazers', exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
}

/** Opens « Add filter » › « Labels » on Stargazers. */
async function openLabels(page: Page): Promise<void> {
  await page.getByTestId('stargazers-filter-bar').getByRole('button', { name: 'Add filter' }).click();
  await page
    .getByRole('dialog', { name: 'Add filter' })
    .getByRole('button', { name: /^Labels/ })
    .click();
}

/** The drawer of an enrichment opened by « View » of History (over the record, itself a drawer). */
const topDrawer = (page: Page) => page.getByRole('dialog', { name: /^Enrichment( to review)?(\s|$)/ });

/** Unfolds the source `…example/team` of a dossier read by fact (its notes show only when it is open). */
async function unfoldTeam(scope: Locator, prefix: string): Promise<void> {
  const team = scope.getByRole('button', { name: new RegExp(`${prefix}\\.example/team`) }).first();
  if ((await team.getAttribute('aria-expanded')) !== 'true') await team.click();
  await expect(team).toHaveAttribute('aria-expanded', 'true');
}

test.describe('The fiche of a stargazer (fiche 20, v17)', () => {
  test('T20.8 without an organization, no line « Orgs publiques »; with organizations, the line lists their logins', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const people = seed(z.object({ withOrgs: z.number(), noOrgs: z.number() }), 'person-orgs');
    await openFiche(page, slug, people.noOrgs, 'Nina Noorgs');
    await expect(profile(page).getByText('Location', { exact: true })).toBeVisible();
    await expect(profile(page).getByText('Public orgs', { exact: true })).toHaveCount(0);

    await openFiche(page, slug, people.withOrgs, 'Oscar Orgs');
    await expect(profile(page).getByText('Public orgs', { exact: true })).toBeVisible();
    await expect(profile(page).getByRole('link', { name: 'acme-labs' })).toHaveAttribute(
      'href',
      'https://github.com/acme-labs',
    );
    await expect(profile(page).getByRole('link', { name: 'gophers-paris' })).toBeVisible();
  });

  test('T20.16 Enrichment tab, dossier read by fact: a source with an image unfolded by its line or by its chip in the facts table: the image is never loaded, its address is shown, « Open image » opens it without referrer; nothing of an image set aside', async ({
    page,
    context,
  }, testInfo) => {
    const toImages: Request[] = [];
    context.on('request', (request) => {
      if (new URL(request.url()).hostname === IMAGE_HOST) toImages.push(request);
    });
    const opened: Array<Record<string, string>> = [];
    await context.route(`https://${IMAGE_HOST}/**`, async (route) => {
      opened.push(route.request().headers());
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'image' });
    });
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number(), prefix: z.string() }), 'person-image');
    await openFiche(page, slug, one.id, 'Iris Image');
    await expect(page.getByRole('tab', { name: 'Enrichment' })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('heading', { name: 'Research dossier' })).toBeVisible();
    const dossier = page.getByRole('main');
    await expect(dossier.getByRole('heading', { name: 'Facts', level: 4 })).toBeVisible();
    const address = `https://${IMAGE_HOST}/${one.prefix}/portrait.jpg`;
    const about = dossier.getByRole('button', { name: new RegExp(`${one.prefix}\\.example/about`) });
    const team = dossier.getByRole('button', { name: new RegExp(`${one.prefix}\\.example/team`) });
    expect(toImages).toHaveLength(0);

    // Dépliée par sa ligne.
    await about.click();
    await expect(about).toHaveAttribute('aria-expanded', 'true');
    await expect(dossier.getByText(`Image: ${address}`, { exact: true })).toBeVisible();
    await expect(page.locator(`img[src*="${IMAGE_HOST}"]`)).toHaveCount(0);
    expect(toImages).toHaveLength(0);
    const open = dossier.getByRole('link', { name: 'Open image' });
    await expect(open).toHaveCount(1);
    await expect(open).toHaveAttribute('href', address);
    await expect(open).toHaveAttribute('target', '_blank');
    await expect(open).toHaveAttribute('rel', 'noopener noreferrer');

    // L'autre source, dont l'image a été écartée : ni adresse, ni lien, ni bouton, ni motif.
    await team.click();
    await expect(team).toHaveAttribute('aria-expanded', 'true');
    await expect(dossier.getByText('rejected.jpg')).toHaveCount(0);
    await expect(dossier.getByText(/invalid/i)).toHaveCount(0);
    await expect(dossier.getByRole('link', { name: 'Open image' })).toHaveCount(0);

    // Dépliée par sa pastille dans le tableau des faits.
    await dossier.getByRole('button', { name: 's1', exact: true }).first().click();
    await expect(about).toHaveAttribute('aria-expanded', 'true');
    await expect(dossier.getByText(`Image: ${address}`, { exact: true })).toBeVisible();
    await expect(page.locator(`img[src*="${IMAGE_HOST}"]`)).toHaveCount(0);
    expect(toImages).toHaveLength(0);
    await page.screenshot({ path: testInfo.outputPath('stargazer-en.png'), fullPage: true });

    const [tab] = await Promise.all([
      context.waitForEvent('page'),
      dossier.getByRole('link', { name: 'Open image' }).click(),
    ]);
    await tab.waitForLoadState();
    expect(tab.url()).toBe(address);
    expect(opened).toHaveLength(1);
    expect(Object.keys(opened[0] ?? {}).map((name) => name.toLowerCase())).not.toContain('referer');
    await tab.close();
    expect(toImages).toHaveLength(1);
  });

  test('E21 a dossier read before the removal of an address never shows it again', async ({ page }) => {
    test.setTimeout(60_000);
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number(), email: z.string(), prefix: z.string() }), 'person-image');
    await openFiche(page, slug, one.id, 'Iris Image');
    await page.getByRole('tab', { name: /History/ }).click();
    await page.getByRole('button', { name: 'View' }).first().click();
    const drawer = topDrawer(page);
    await unfoldTeam(drawer, one.prefix);
    await expect(drawer.getByText(`The team page of Acme; contact: ${one.email}.`)).toBeVisible();
    await drawer.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('tab', { name: 'Enrichment' }).click();

    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog', { name: 'Remove address' }).getByRole('button', { name: 'Remove address' }).click();
    await expect(page.getByText('Address removed.', { exact: true })).toBeVisible();
    await unfoldTeam(page.getByRole('main'), one.prefix);
    await expect(page.getByText('The team page of Acme; contact: [email removed].')).toBeVisible();
    await page.route('**/api/projects/*/enrichments/*', async (route) => {
      await new Promise((done) => setTimeout(done, 2000));
      await route.continue();
    });
    await page.getByRole('tab', { name: /History/ }).click();
    await page.getByRole('button', { name: 'View' }).first().click();
    await expect(topDrawer(page)).toBeVisible();
    await expect(page.getByText(one.email)).toHaveCount(0, { timeout: 1000 });
    await unfoldTeam(topDrawer(page), one.prefix);
    await expect(topDrawer(page).getByText('The team page of Acme; contact: [email removed].')).toBeVisible();
    await expect(page.getByText(one.email)).toHaveCount(0);
  });

  test('the note typed while a write answers is kept: the answer of an older write never erases it', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number() }), 'person-plain');
    await page.route('**/api/projects/*/people/*/notes', async (route) => {
      await new Promise((done) => setTimeout(done, 1500));
      await route.continue();
    });
    await openFiche(page, slug, one.id, 'Paul Plain');
    const note = page.getByLabel('Notes (free text, visible to the team)');
    await note.fill('Met at the');
    const first = page.waitForResponse((response) => response.url().includes('/notes'));
    await note.blur();
    await note.focus();
    await note.press('End');
    await page.keyboard.type(' meetup');
    await first;
    await expect(note).toHaveValue('Met at the meetup');
    await expect(page.getByText('Note saved.', { exact: true })).toHaveCount(0);
    await note.blur();
    await expect(page.getByText('Note saved.', { exact: true })).toBeVisible();
    await expect(note).toHaveValue('Met at the meetup');
    expect((await fiche(page, slug, one.id)).notes[0]?.body).toBe('Met at the meetup');
  });

  test('T20.18 the relaunch of a person with an « à revoir » asks a confirmation, « Annuler » changes nothing; « Voir dans À revoir » opens the case', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number(), reviewCase: z.number() }), 'person-review');
    await openFiche(page, slug, one.id, 'Ruth Review');
    await expect(page.getByRole('link', { name: 'New enrichment to review' })).toBeVisible();
    await page.getByRole('button', { name: 'Relaunch enrichment' }).click();
    const ask = page.getByRole('dialog', { name: 'Relaunch the enrichment?' });
    await expect(ask).toContainText(
      'The enrichment to review will be hidden. The person goes back in the queue; the current enrichment stays in the history.',
    );
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await expect(ask).toHaveCount(0);
    const after = await fiche(page, slug, one.id);
    expect(after.enrichState).toBe('to_review');
    expect(after.enrichments.filter((enrichment) => enrichment.reviewState === 'to_review')).toHaveLength(1);

    await page.getByRole('tab', { name: /History/ }).click();
    await page.getByRole('button', { name: 'View' }).first().click();
    await expect(topDrawer(page).getByText('Enrichment to review', { exact: true }).first()).toBeVisible();
    await page.getByRole('link', { name: 'See in To review' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/review\\?case=${one.reviewCase}$`));
    const item = page.getByRole('dialog', { name: /^@pf-review-/ });
    await expect(item.getByRole('heading', { name: 'Facts' })).toBeVisible();
  });

  test('T20.18 for a person pending, « Relancer l’enrichissement » is disabled', async ({ page }) => {
    const slug = await asOwner(page);
    const one = seed(ids, 'person-plain');
    await openFiche(page, slug, one.id, 'Paul Plain');
    const relaunch = page.getByRole('button', { name: 'Relaunch enrichment' });
    await expect(relaunch).toBeDisabled();
    // Its tooltip (text in the Lingui catalogs, #134): « Relaunch: already waiting for enrichment. », then « Owner only ».
    await relaunch.locator('..').hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip.getByText('Relaunch: already waiting for enrichment.', { exact: true })).toBeVisible();
    await expect(tooltip.getByText('Owner only', { exact: true })).toBeVisible();
    await page.mouse.move(0, 0);
  });

  test('T20.20 in the browser: Gravatar answers 404, then the GitHub avatar of the numeric id is shown over the initials; GitHub failing too, the initials stay', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seed(ids, 'person-avatar');
    const asked: string[] = [];
    // A 1×1 transparent PNG: the image of GitHub, answered here (the host is never resolved, playwright.config.ts).
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    await page.route(/^https:\/\/gravatar\.com\/avatar\//, async (route) => {
      asked.push(route.request().url());
      await route.fulfill({ status: 404, body: '' });
    });
    await page.route(/^https:\/\/avatars\.githubusercontent\.com\/u\//, async (route) => {
      asked.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'image/png', body: png });
    });
    await openFiche(page, slug, one.id, 'Ava Avatar');
    const github = page.locator('img[src^="https://avatars.githubusercontent.com/u/"]').first();
    await expect(github).toHaveClass(/opacity-100/);
    expect(asked[0]).toMatch(/^https:\/\/gravatar\.com\/avatar\/[0-9a-f]{64}\?d=404&s=128$/);
    expect(asked.some((url) => url.startsWith('https://avatars.githubusercontent.com/u/'))).toBe(true);
    expect(asked.join(' ')).not.toContain('ava-');

    // GitHub failing too (a new page: the failed Gravatar is remembered in the session), the initials alone.
    await page.unroute(/^https:\/\/avatars\.githubusercontent\.com\/u\//);
    await page.route(/^https:\/\/avatars\.githubusercontent\.com\/u\//, (route) => route.fulfill({ status: 404 }));
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Ava Avatar' })).toBeVisible();
    await expect(page.getByText('AA', { exact: true }).first()).toBeVisible();
    const remote = 'img[src^="https://avatars.githubusercontent.com/"], img[src^="https://gravatar.com/"]';
    await expect(page.locator(remote)).toHaveCount(0);
  });

  test('T20.18 marking suspect shows « Marqué à la main » and « Revenir à la règle automatique », which sets suspect_override back to null', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seed(ids, 'person-plain');
    await openFiche(page, slug, one.id, 'Paul Plain');
    await page.getByRole('button', { name: 'Mark as suspect' }).click();
    await expect(page.getByText('Set manually', { exact: true })).toBeVisible();
    expect((await fiche(page, slug, one.id)).suspectOverride).toBe(true);
    await page.getByRole('button', { name: 'Use the automatic rule' }).click();
    await expect(page.getByText('Set manually', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Mark as suspect' })).toBeVisible();
    expect((await fiche(page, slug, one.id)).suspectOverride).toBeNull();
  });

  test('the correction of a `company` list, employer unknown: « porte sur l’employeur » without a name, then « ou » before « Inconnu »', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seed(ids, 'person-plain');
    await openFiche(page, slug, one.id, 'Paul Plain');
    await page
      .getByRole('row')
      .filter({ hasText: 'Competing tool used' })
      .getByRole('button', { name: 'Correct' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Correct Competing tool used' });
    await expect(dialog.getByText('List · applies to the employer', { exact: true })).toBeVisible();
    await expect(dialog.getByText('or', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Unknown (clears the values)' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
  });

  test('T20.18 a login that is not the one of the person is refused and deletes nothing; the right login leads to the list with « Fiche de @{login} supprimée. »', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number(), login: z.string() }), 'person-plain');
    await openFiche(page, slug, one.id, 'Paul Plain');
    await page.getByRole('button', { name: 'Delete and never process again' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete and never process again' });
    await dialog.getByLabel('Login').fill(one.login.slice(0, -1));
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(dialog.getByRole('alert')).toHaveText(`This login does not match this person: type ${one.login}.`);
    expect((await page.request.get(projectApi(slug, `/people/${one.id}`))).status()).toBe(200);
    await dialog.getByLabel('Login').fill(one.login);
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/stargazers\\?deleted=${one.login}$`));
    await expect(page.getByText(`Profile of @${one.login} deleted.`, { exact: true })).toBeVisible();
    expect((await page.request.get(projectApi(slug, `/people/${one.id}`))).status()).toBe(404);
  });

  test('T20.18 a member sees neither « Corriger », nor « Relancer l’enrichissement », nor « Supprimer et ne plus traiter », nor « Retirer » of an email', async ({
    page,
  }) => {
    const slug = await asMember(page);
    const one = seed(z.object({ id: z.number(), email: z.string() }), 'person-image');
    await openFiche(page, slug, one.id, 'Iris Image');
    await expect(page.getByText(one.email, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Copy' })).toBeVisible();
    for (const name of [
      'Correct',
      'Relaunch enrichment',
      'Delete and never process again',
      'Remove',
      'Mark as suspect',
    ]) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await expect(page.getByLabel('Notes (free text, visible to the team)')).toBeEditable();
  });

  test('E21 the fiche left before the answer of the removal: the dossiers read before are read anew, without the address', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number(), email: z.string(), prefix: z.string() }), 'person-image');
    await openFiche(page, slug, one.id, 'Iris Image');
    await page.getByRole('tab', { name: /History/ }).click();
    await page.getByRole('button', { name: 'View' }).first().click();
    await unfoldTeam(topDrawer(page), one.prefix);
    await expect(topDrawer(page).getByText(`The team page of Acme; contact: ${one.email}.`)).toBeVisible();
    await topDrawer(page).getByRole('button', { name: 'Close' }).click();
    await page.getByRole('tab', { name: 'Enrichment' }).click();

    await page.route('**/api/projects/*/people/*/emails/remove', async (route) => {
      await new Promise((done) => setTimeout(done, 1500));
      await route.continue();
    });
    const answer = page.waitForResponse((response) => response.url().includes('/emails/remove'));
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog', { name: 'Remove address' }).getByRole('button', { name: 'Remove address' }).click();
    await leaveToStargazers(page);
    await expect(page).toHaveURL(/\/stargazers/);
    expect((await answer).status()).toBe(200);

    await page.route('**/api/projects/*/enrichments/*', async (route) => {
      await new Promise((done) => setTimeout(done, 2000));
      await route.continue();
    });
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1, name: 'Iris Image' })).toBeVisible();
    await page.getByRole('tab', { name: /History/ }).click();
    await page.getByRole('button', { name: 'View' }).first().click();
    await expect(topDrawer(page)).toBeVisible();
    await expect(page.getByText(one.email)).toHaveCount(0, { timeout: 1000 });
    await unfoldTeam(topDrawer(page), one.prefix);
    await expect(topDrawer(page).getByText('The team page of Acme; contact: [email removed].')).toBeVisible();
    await expect(page.getByText(one.email)).toHaveCount(0);
  });

  test('E21 the catalogue of the labels and the segments read before never show the address removed', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number(), email: z.string() }), 'person-image');
    const label = `write to ${one.email}`;
    expect(
      (
        await page.request.post(projectApi(slug, `/people/${one.id}/labels`), { headers: ORIGIN, data: { label } })
      ).status(),
    ).toBe(200);
    const segment = await page.request.post(projectApi(slug, '/saved-filters'), {
      headers: ORIGIN,
      data: { name: `Contacts of ${one.email}`, filter: { countries: ['FR'] } },
    });
    expect(segment.status()).toBe(201);
    await openFiche(page, slug, one.id, 'Iris Image');
    await leaveToStargazers(page);
    await openLabels(page);
    await expect(page.getByRole('dialog', { name: 'Add filter' }).getByText(label)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: new RegExp(`^Contacts of ${one.email}`) })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1, name: 'Iris Image' })).toBeVisible();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog', { name: 'Remove address' }).getByRole('button', { name: 'Remove address' }).click();
    await expect(page.getByText('Address removed.', { exact: true })).toBeVisible();

    await page.route(/\/api\/projects\/[^/]+\/(people\/labels|saved-filters)$/, async (route) => {
      await new Promise((done) => setTimeout(done, 2500));
      await route.continue();
    });
    await leaveToStargazers(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
    await openLabels(page);
    await expect(page.getByText(one.email)).toHaveCount(0, { timeout: 1000 });
    await expect(page.getByRole('dialog', { name: 'Add filter' }).getByText('write to [email removed]')).toBeVisible();
    await expect(page.getByText(one.email)).toHaveCount(0);
  });

  test('E21 a read of the fiche begun before the removal and answered after it never brings the address back', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const one = seed(z.object({ id: z.number(), email: z.string() }), 'person-image');
    await openFiche(page, slug, one.id, 'Iris Image');
    await expect(page.getByText(one.email, { exact: true })).toBeVisible();
    let hold = true;
    let delivered: () => void = () => undefined;
    const late = new Promise<void>((done) => {
      delivered = done;
    });
    await page.route(`**/api/projects/*/people/${one.id}`, async (route) => {
      if (route.request().method() !== 'GET' || !hold) return route.continue();
      hold = false;
      const response = await route.fetch();
      await new Promise((done) => setTimeout(done, 3000));
      await route.fulfill({ response }).catch(() => undefined);
      delivered();
    });
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))");
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog', { name: 'Remove address' }).getByRole('button', { name: 'Remove address' }).click();
    await expect(page.getByText('Address removed.', { exact: true })).toBeVisible();
    await expect(page.getByText(one.email, { exact: true })).toHaveCount(0);
    await late;
    await page.waitForTimeout(500);
    await expect(page.getByText(one.email, { exact: true })).toHaveCount(0);
  });
});
