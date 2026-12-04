import { expect, type Locator, type Page, type Request } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import {
  asMember,
  asOwner,
  hideEveryCase,
  IMAGE_HOST,
  navigation,
  ORIGIN,
  projectApi,
  projectUrl,
  seed,
} from './people.js';

/**
 * À revoir on the Docker stack (fiche 15, v17, #131): the list of the cases, a case opened in a drawer (previous
 * and next case, « Validate and next »), its dossier read by fact.
 */

const casesSchema = z.object({
  sam: z.string(),
  samPrefix: z.string(),
  old: z.string(),
  oldCase: z.number(),
  ted: z.string(),
});

const row = (page: Page, login: string) => page.getByRole('row', { name: `Case of @${login}`, exact: true });
const caseRows = (page: Page) => page.getByRole('row', { name: /^Case of @/ });
/** The drawer of a case (antd Drawer, motion off): a dialog named after `@login` and its reasons. */
const drawer = (page: Page) => page.getByRole('dialog');
const drawerOf = (page: Page, login: string) =>
  page.getByRole('dialog', { name: new RegExp(`^@${login.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`) });

/**
 * « Relaunch » of the bar of the cases ticked: its accessible name starts with the label of its antd icon (« reload »),
 * which also tells it from the « Relaunch » of its confirmation, from « Relaunch all » and from « Relaunch the agent ».
 */
const RELAUNCH_SELECTION = /^reload Relaunch$/;

async function login(item: Locator): Promise<string> {
  const name = (await item.getAttribute('aria-label')) ?? '';
  return name.replace(/^Case of @/, '');
}

test.describe('À revoir (fiche 15, v17)', () => {
  test('T15.18 the entry « À revoir » has no counter without a case and 3 with three; two reasons of the agent separated by a comma on the row and in the drawer; a row opens its drawer (« 1 of 3 »), Next and Previous walk the list; the dossier shows the facts (« Not found ») and the first source of findings open; a validation already made in another tab names the case and reads the queue again', async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    const slug = await asOwner(page);
    await hideEveryCase(page, slug);
    await page.reload();
    const entry = navigation(page).getByRole('link', { name: /To review/ });
    await expect(entry).toHaveText('To review');

    const cases = seed(casesSchema, 'review-cases');
    await page.reload();
    await expect(entry).toHaveText('To review3');
    await entry.click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/review$`));
    await expect(page.getByRole('heading', { level: 1, name: 'To review' })).toBeVisible();
    await expect(caseRows(page)).toHaveCount(3);
    await expect(
      row(page, cases.sam).getByText('Agent: low confidence, identity uncertain', { exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('review-en.png'), fullPage: true });

    // Un clic sur la première ligne ouvre son tiroir (« 1 of 3 ») ; suivant et précédent parcourent la liste.
    const first = await login(caseRows(page).nth(0));
    const second = await login(caseRows(page).nth(1));
    await caseRows(page).nth(0).click();
    await expect(drawerOf(page, first)).toBeVisible();
    await expect(drawer(page).getByText('1 of 3', { exact: true })).toBeVisible();
    await expect(drawer(page).getByRole('button', { name: 'Previous case' })).toBeDisabled();
    await drawer(page).getByRole('button', { name: 'Next case' }).click();
    await expect(drawerOf(page, second)).toBeVisible();
    await expect(drawer(page).getByText('2 of 3', { exact: true })).toBeVisible();
    await drawer(page).getByRole('button', { name: 'Previous case' }).click();
    await expect(drawerOf(page, first)).toBeVisible();
    await expect(drawer(page).getByText('1 of 3', { exact: true })).toBeVisible();
    await drawer(page).getByRole('button', { name: 'Close' }).click();
    await expect(drawer(page)).toBeHidden();

    // Le tiroir de Sam : ses deux motifs, le tableau des faits et la source visée par `findings` ouverte d'office.
    await row(page, cases.sam).click();
    const sam = drawerOf(page, cases.sam);
    await expect(sam.getByText('Agent: low confidence, identity uncertain', { exact: true })).toBeVisible();
    await expect(sam.getByRole('heading', { name: 'Facts' })).toBeVisible();
    await expect(sam.getByText('Not found').first()).toBeVisible();
    const team = sam.getByRole('button', { name: new RegExp(`${cases.samPrefix}\\.example/team`) });
    const about = sam.getByRole('button', { name: new RegExp(`${cases.samPrefix}\\.example/about`) });
    await expect(team).toHaveAttribute('aria-expanded', 'true');
    await expect(about).toHaveAttribute('aria-expanded', 'false');
    await expect(sam.getByText('(no notes)')).toBeVisible();
    await sam.getByRole('button', { name: 'Close' }).click();

    // Validation déjà faite ailleurs, demandée depuis le tiroir.
    await row(page, cases.old).click();
    await expect(drawerOf(page, cases.old)).toBeVisible();
    const elsewhere = await page.request.post(projectApi(slug, `/enrichments/${cases.oldCase}/validate`), {
      headers: ORIGIN,
    });
    expect(elsewhere.status()).toBe(200);
    await drawer(page)
      .getByRole('button', { name: /^Validate( and next)?$/ })
      .click();
    await expect(page.getByRole('alert')).toContainText(
      `Case of @${cases.old} · This enrichment is no longer awaiting review.`,
    );
    await expect(row(page, cases.old)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^All · 2$/ })).toBeVisible();
    await expect(entry).toHaveText('To review2');
    await expect(drawer(page)).toBeVisible();
    await expect(drawer(page).getByText(/^\d of 2$/)).toBeVisible();
    await expect(drawerOf(page, cases.old)).toHaveCount(0);
  });

  test('T15.18 « Validate and next » validates without confirmation and opens the next case, on the last case the previous one; the last case left shows « Validate » and closes the drawer', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    await hideEveryCase(page, slug);
    const cases = seed(casesSchema, 'review-cases');
    await page.goto(projectUrl(slug, '/review'));
    await expect(caseRows(page)).toHaveCount(3);
    const ordered = [
      await login(caseRows(page).nth(0)),
      await login(caseRows(page).nth(1)),
      await login(caseRows(page).nth(2)),
    ];
    expect([...ordered].sort()).toEqual([cases.sam, cases.old, cases.ted].sort());

    // Premier cas : « Validate and next » ouvre le suivant, sans fenêtre de confirmation.
    await caseRows(page).nth(0).click();
    await drawer(page).getByRole('button', { name: 'Validate and next' }).click();
    await expect(page.getByRole('tooltip').filter({ hasText: 'Validate this enrichment?' })).toHaveCount(0);
    await expect(row(page, ordered[0] ?? '')).toHaveCount(0);
    await expect(drawerOf(page, ordered[1] ?? '')).toBeVisible();
    await expect(drawer(page).getByText('1 of 2', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^All · 2$/ })).toBeVisible();

    // Dernier cas de la liste : la validation ouvre le précédent.
    await drawer(page).getByRole('button', { name: 'Next case' }).click();
    await expect(drawerOf(page, ordered[2] ?? '')).toBeVisible();
    await drawer(page).getByRole('button', { name: 'Validate and next' }).click();
    await expect(row(page, ordered[2] ?? '')).toHaveCount(0);
    await expect(drawerOf(page, ordered[1] ?? '')).toBeVisible();
    await expect(drawer(page).getByText('1 of 1', { exact: true })).toBeVisible();

    // Dernier cas restant : « Validate » ferme le tiroir.
    await expect(drawer(page).getByRole('button', { name: 'Validate and next' })).toHaveCount(0);
    await drawer(page).getByRole('button', { name: 'Validate', exact: true }).click();
    await expect(drawer(page)).toBeHidden();
    await expect(page.getByText('Nothing to review.')).toBeVisible();
  });

  test('T15.16 a case opened in its drawer, a source with an image unfolded: the image is never loaded, its address is shown, « Open image » opens it without referrer; nothing of an image set aside', async ({
    page,
    context,
  }) => {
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
    const one = seed(z.object({ login: z.string(), prefix: z.string() }), 'review-image');
    await page.goto(projectUrl(slug, '/review'));
    await expect(row(page, one.login)).toBeVisible();
    expect(toImages).toHaveLength(0);
    await row(page, one.login).click();
    const item = drawerOf(page, one.login);
    await expect(item.getByRole('heading', { name: 'Sources' })).toBeVisible();
    expect(toImages).toHaveLength(0);

    // La source qui a une image, dépliée par sa ligne.
    await item.getByRole('button', { name: new RegExp(`${one.prefix}\\.example/about`) }).click();
    const address = `https://${IMAGE_HOST}/${one.prefix}/portrait.jpg`;
    await expect(item.getByText(`Image: ${address}`, { exact: true })).toBeVisible();
    await expect(page.locator(`img[src*="${IMAGE_HOST}"]`)).toHaveCount(0);
    expect(toImages).toHaveLength(0);
    const open = item.getByRole('link', { name: 'Open image' });
    await expect(open).toHaveCount(1);
    await expect(open).toHaveAttribute('href', address);
    await expect(open).toHaveAttribute('target', '_blank');
    await expect(open).toHaveAttribute('rel', 'noopener noreferrer');

    // L'autre source, dont l'image a été écartée : ni adresse, ni lien, ni bouton, ni motif.
    await item.getByRole('button', { name: new RegExp(`${one.prefix}\\.example/team`) }).click();
    await expect(item.getByText('rejected.jpg')).toHaveCount(0);
    await expect(item.getByText(/invalid/i)).toHaveCount(0);
    await expect(item.getByRole('link', { name: 'Open image' })).toHaveCount(0);
    expect(toImages).toHaveLength(0);

    await item.getByRole('button', { name: new RegExp(`${one.prefix}\\.example/about`) }).click();
    const [tab] = await Promise.all([
      context.waitForEvent('page'),
      item.getByRole('link', { name: 'Open image' }).click(),
    ]);
    await tab.waitForLoadState();
    expect(tab.url()).toBe(address);
    expect(opened).toHaveLength(1);
    expect(Object.keys(opened[0] ?? {}).map((name) => name.toLowerCase())).not.toContain('referer');
    await tab.close();
    expect(toImages).toHaveLength(1);
  });

  test('T15.18 a member sees neither « Valider », nor « Masquer », nor « Relancer l’agent », on the rows nor in the drawer; a click on a row opens the drawer with its navigation', async ({
    page,
  }) => {
    const slug = await asMember(page);
    const one = seed(z.object({ login: z.string() }), 'review-member');
    await page.goto(projectUrl(slug, '/review'));
    await expect(row(page, one.login)).toBeVisible();
    for (const name of ['Validate', 'Hide', 'Relaunch the agent', 'Validate and next']) {
      await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await expect(page.getByRole('link', { name: 'Correct', exact: true })).toHaveCount(0);
    await row(page, one.login).click();
    const item = drawerOf(page, one.login);
    await expect(item.getByRole('heading', { name: 'Facts' })).toBeVisible();
    await expect(item.getByRole('button', { name: 'Previous case' })).toBeVisible();
    await expect(item.getByRole('button', { name: 'Next case' })).toBeVisible();
    for (const name of ['Validate', 'Hide', 'Relaunch the agent', 'Validate and next']) {
      await expect(item.getByRole('button', { name, exact: true })).toHaveCount(0);
    }
    await expect(item.getByRole('link', { name: 'Correct', exact: true })).toHaveCount(0);
  });

  test('T15.18 a case opened by its link among several, once validated from its drawer, is neither shown nor actionable; the others stay', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const cases = seed(casesSchema, 'review-cases');
    await page.goto(projectUrl(slug, `/review?case=${cases.oldCase}`));
    const old = drawerOf(page, cases.old);
    await expect(old.getByRole('heading', { name: 'Facts' })).toBeVisible();
    await expect(caseRows(page).first()).toHaveAttribute('aria-label', `Case of @${cases.old}`);
    await page.route('**/api/projects/*/enrichments/*', async (route) => {
      if (route.request().method() === 'GET') await new Promise((done) => setTimeout(done, 2500));
      await route.continue();
    });
    await old.getByRole('button', { name: /^Validate( and next)?$/ }).click();
    await expect(row(page, cases.old)).toHaveCount(0, { timeout: 1500 });
    await expect(old).toHaveCount(0, { timeout: 1500 });
    await expect(row(page, cases.sam)).toBeVisible();
    await page.waitForTimeout(500);
    await expect(row(page, cases.old)).toHaveCount(0);
  });

  test('the addresses of a dossier stay text until /api/settings/about is read (fictitious data or not, fiche 23)', async ({
    page,
  }) => {
    const slug = await asMember(page);
    const one = seed(z.object({ login: z.string(), prefix: z.string() }), 'review-image');
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    await page.route('**/api/settings/about', async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(projectUrl(slug, '/review'));
    await row(page, one.login).click();
    const item = drawerOf(page, one.login);
    await expect(item.getByRole('heading', { name: 'Sources' })).toBeVisible();
    const source = `${one.prefix}.example/about`;
    await item.getByRole('button', { name: new RegExp(`${one.prefix}\\.example/about`) }).click();
    await expect(item.getByText(source, { exact: true }).first()).toBeVisible();
    await expect(item.getByRole('link', { name: source, exact: true })).toHaveCount(0);
    release();
    await expect(item.getByRole('link', { name: source, exact: true }).first()).toBeVisible();
  });

  test('T15.18 back by the link of a case already decided: its buttons do not come back from the detail read before', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const slug = await asOwner(page);
    const cases = seed(casesSchema, 'review-cases');
    await page.goto(projectUrl(slug, `/review?case=${cases.oldCase}`));
    const old = drawerOf(page, cases.old);
    await expect(old.getByRole('heading', { name: 'Facts' })).toBeVisible();
    await page.route('**/api/projects/*/enrichments/*', async (route) => {
      if (route.request().method() === 'GET') await new Promise((done) => setTimeout(done, 6000));
      await route.continue();
    });
    await old.getByRole('button', { name: /^Validate( and next)?$/ }).click();
    await expect(row(page, cases.old)).toHaveCount(0, { timeout: 1500 });
    // The drawer moved to the next case; it is closed before leaving the page.
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Stargazers', exact: true })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/review\\?case=${cases.oldCase}$`));
    await expect(row(page, cases.sam)).toBeVisible();
    await expect(row(page, cases.old)).toHaveCount(0, { timeout: 1000 });
    await expect(old).toHaveCount(0, { timeout: 1000 });
    await page.waitForTimeout(6000);
    await expect(row(page, cases.old)).toHaveCount(0);
    await expect(old).toHaveCount(0);
  });

  test('T15.18 a quick return to À revoir after a decision: the queue read before does not show the case again while it is read anew', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await asOwner(page);
    const cases = seed(casesSchema, 'review-cases');
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: /To review/ })
      .click();
    await expect(row(page, cases.old)).toBeVisible();
    await page.route(/\/api\/projects\/[^/]+\/(review\?|enrichments\/[0-9]+$)/, async (route) => {
      if (route.request().method() === 'GET') await new Promise((done) => setTimeout(done, 6000));
      await route.continue();
    });
    await row(page, cases.old).getByRole('button', { name: 'Validate' }).click();
    await page
      .getByRole('tooltip')
      .filter({ hasText: 'Validate this enrichment?' })
      .getByRole('button', { name: 'Validate' })
      .click();
    await expect(row(page, cases.old)).toHaveCount(0, { timeout: 1500 });
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Stargazers', exact: true })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('heading', { level: 1, name: 'To review' })).toBeVisible();
    await expect(row(page, cases.sam)).toBeVisible();
    await expect(row(page, cases.old)).toHaveCount(0, { timeout: 1000 });
    await page.waitForTimeout(6000);
    await expect(row(page, cases.old)).toHaveCount(0);
  });

  test('T15.18 /review?case=<id> of a case out of the first page opens its drawer with the case at the top of the list; ?case= of a validated case or of another project opens nothing', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const slug = await asOwner(page);
    const many = seed(
      z.object({ far: z.string(), farCase: z.number(), doneCase: z.number(), otherCase: z.number() }),
      'review-many',
    );
    await page.goto(projectUrl(slug, `/review?case=${many.farCase}`));
    await expect(drawerOf(page, many.far)).toBeVisible();
    await expect(drawer(page).getByText(/^1 of \d+$/)).toBeVisible();
    await expect(caseRows(page).first()).toHaveAttribute('aria-label', `Case of @${many.far}`);
    await drawer(page).getByRole('button', { name: 'Close' }).click();

    for (const id of [many.doneCase, many.otherCase]) {
      await page.goto(projectUrl(slug, `/review?case=${id}`));
      await expect(caseRows(page).first()).toBeVisible();
      await page.waitForTimeout(1000);
      await expect(drawer(page)).toHaveCount(0);
    }
    await hideEveryCase(page, slug);
  });
  test('T15.23 « Relaunch » relaunches the cases ticked and « Relaunch all » the whole queue shown, each after a confirmation under its button that gives the number of cases; the queue is read again', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const slug = await asOwner(page);
    await hideEveryCase(page, slug);
    const cases = seed(casesSchema, 'review-cases');
    await page.goto(projectUrl(slug, '/review'));
    await expect(caseRows(page)).toHaveCount(3);

    // Deux cas cochés : la barre de la sélection, puis « Relaunch » et sa confirmation sous le bouton.
    await page.getByRole('checkbox', { name: `Select the case of @${cases.sam}` }).check();
    await page.getByRole('checkbox', { name: `Select the case of @${cases.ted}` }).check();
    await expect(page.getByText('2 selected on this page', { exact: true })).toBeVisible();
    const relaunchSelection = page.getByRole('button', { name: RELAUNCH_SELECTION });
    await relaunchSelection.click();
    const askSelection = page.getByRole('tooltip').filter({ hasText: 'Relaunch the 2 selected cases?' });
    await expect(askSelection).toBeVisible();
    const button = await relaunchSelection.boundingBox();
    const bubble = await askSelection.boundingBox();
    expect((bubble?.y ?? 0) >= (button?.y ?? 0) + (button?.height ?? 0) - 1).toBe(true);
    await askSelection.getByRole('button', { name: 'Relaunch', exact: true }).click();
    await expect(page.getByText('Bulk action finished.')).toBeVisible();
    await expect(row(page, cases.sam)).toHaveCount(0);
    await expect(row(page, cases.ted)).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^All · 1$/ })).toBeVisible();

    // « Relaunch all » : la file affichée entière, par une passe suivie jusqu'à sa fin.
    const relaunchAll = page.getByRole('button', { name: 'Relaunch all' });
    await relaunchAll.click();
    const askAll = page.getByRole('tooltip').filter({ hasText: 'Relaunch the 1 case of this list?' });
    await expect(askAll).toBeVisible();
    const allButton = await relaunchAll.boundingBox();
    const allBubble = await askAll.boundingBox();
    expect((allBubble?.y ?? 0) >= (allButton?.y ?? 0) + (allButton?.height ?? 0) - 1).toBe(true);
    await askAll.getByRole('button', { name: 'Relaunch', exact: true }).click();
    await expect(page.getByText('Bulk action finished.')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Nothing to review.')).toBeVisible();
    await expect(relaunchAll).toBeDisabled();
    const person = await page.request.get(projectApi(slug, '/review?filter=all&page=1'));
    expect(((await person.json()) as { counts: { all: number } }).counts.all).toBe(0);
  });

  test('T15.23 the box of the header ticks the page shown, then « Select all {n} cases » aims at the whole queue beyond the page', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const slug = await asOwner(page);
    await hideEveryCase(page, slug);
    seed(
      z.object({ far: z.string(), farCase: z.number(), doneCase: z.number(), otherCase: z.number() }),
      'review-many',
    );
    await page.goto(projectUrl(slug, '/review'));
    await expect(caseRows(page)).toHaveCount(50);
    await page.getByRole('checkbox', { name: 'Select all', exact: true }).check();
    await expect(page.getByText('50 selected on this page', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Select all 52 cases' }).click();
    await expect(page.getByText('All 52 cases selected', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: RELAUNCH_SELECTION }).click();
    const ask = page.getByRole('tooltip').filter({ hasText: 'Relaunch the 52 selected cases?' });
    await expect(ask).toBeVisible();
    await ask.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Relaunch all' }).click();
    await expect(page.getByRole('tooltip').filter({ hasText: 'Relaunch the 52 cases of this list?' })).toBeVisible();
    await hideEveryCase(page, slug);
  });

  test('T15.23 a member has neither boxes nor « Relaunch all »', async ({ page }) => {
    const member = await asMember(page);
    const one = seed(z.object({ login: z.string() }), 'review-member');
    await page.goto(projectUrl(member, '/review'));
    await expect(row(page, one.login)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Relaunch all' })).toHaveCount(0);
    await expect(page.getByRole('checkbox')).toHaveCount(0);
  });
});
