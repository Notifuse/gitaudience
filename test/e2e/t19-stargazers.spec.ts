import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import {
  asMember,
  asOwner,
  bulkStatus,
  ORIGIN,
  projectApi,
  projectUrl,
  publish,
  removeEveryLabel,
  seed,
} from './people.js';

/**
 * Stargazers on the Docker stack (fiche 19, T19.20, v17), with the filter bar of the screen: « Add filter » opens a
 * popover (a list of filters, then the step of one filter), each active filter is a chip, « Clear all » on the same
 * line, the sort in a select on the right.
 */

const rows = (page: Page) => page.locator('tbody tr');
const person = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
const searchBox = (page: Page) => page.getByRole('searchbox', { name: 'Search' });

async function openList(page: Page, slug: string): Promise<void> {
  await page.goto(projectUrl(slug, '/stargazers'));
  await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
}

const filterBar = (page: Page) => page.getByTestId('stargazers-filter-bar');
const popover = (page: Page) => page.getByRole('dialog', { name: 'Add filter' });

/** Opens « Add filter », then the step of one filter (`Labels`, `Country`, `Enrichment`, a fact…). */
async function openFilter(page: Page, name: string): Promise<void> {
  if ((await popover(page).count()) === 0) {
    await filterBar(page).getByRole('button', { name: 'Add filter' }).click();
  }
  await popover(page)
    .getByRole('button', { name: new RegExp(`^${name}`) })
    .click();
}

/** Closes the popover of « Add filter » (Escape). */
async function closeFilter(page: Page): Promise<void> {
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
}

async function tick(page: Page, name: string | RegExp): Promise<void> {
  const box = popover(page).getByRole('checkbox', typeof name === 'string' ? { name, exact: true } : { name });
  await box.click();
  await expect(box).toBeChecked();
}

/** The chip of an active filter (its body; its « × » is « Remove filter … »). */
const chip = (page: Page, text: string | RegExp) =>
  filterBar(page).getByRole('button', typeof text === 'string' ? { name: text, exact: true } : { name: text });

async function label(page: Page, name: string, text: string): Promise<void> {
  const dialog = page.getByRole('dialog', { name: 'Add a label' });
  await expect(dialog).toHaveCount(0);
  await page.getByRole('checkbox', { name: `Select ${name}` }).click();
  await page.getByRole('button', { name: 'Add a label' }).click();
  const input = dialog.getByLabel('Label');
  await input.fill(text);
  await expect(input).toHaveValue(text);
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('Bulk action finished.', { exact: true })).toBeVisible();
}

test.describe('Stargazers (fiche 19, v17)', () => {
  test('T19.20 the label filter: « Aucune étiquette pour l’instant. » before any label; two labels show the people of one or the other, the chip names both', async ({
    page,
  }, testInfo) => {
    const slug = await asOwner(page);
    await removeEveryLabel(page, slug);
    const people = seed(z.object({ tag: z.string() }), 'list-labels');
    await openList(page, slug);
    await openFilter(page, 'Labels');
    await expect(popover(page).getByText('No labels yet.', { exact: true })).toBeVisible();
    await closeFilter(page);

    await searchBox(page).fill(people.tag);
    await expect(rows(page)).toHaveCount(3);
    await label(page, `Alma Alpha ${people.tag}`, `alpha-${people.tag}`);
    await label(page, `Bruno Beta ${people.tag}`, `beta-${people.tag}`);
    await filterBar(page).getByRole('button', { name: 'Clear all' }).click();
    await expect(searchBox(page)).toHaveValue('');

    // « Au moins une » des étiquettes choisies (`Multiple choices = OR`).
    await openFilter(page, 'Labels');
    await expect(popover(page).getByText('Multiple choices = OR')).toBeVisible();
    await tick(page, `alpha-${people.tag}`);
    await tick(page, `beta-${people.tag}`);
    await closeFilter(page);
    await expect(chip(page, `Label: alpha-${people.tag}, beta-${people.tag}`)).toBeVisible();
    await expect(person(page, `Alma Alpha ${people.tag}`)).toBeVisible();
    await expect(person(page, `Bruno Beta ${people.tag}`)).toBeVisible();
    await expect(person(page, `Gina Gamma ${people.tag}`)).toHaveCount(0);
    await expect(rows(page)).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath('stargazers-labels-en.png'), fullPage: true });
  });

  test('T19.20 a search without result, then a filter without result, show « Aucun résultat … » and « Effacer les filtres »; with a search and two filters, on the page 2, « Tout effacer » empties the search, takes the two filters away and gives the whole list at the page 1', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const people = seed(z.object({ search: z.string() }), 'list-pages');
    await openList(page, slug);
    const empty = page.getByText('No results for this search and these filters.', { exact: true });
    await searchBox(page).fill(`zzqq${people.search}`);
    await expect(empty).toBeVisible();
    await page.getByRole('button', { name: 'Clear the filters' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/stargazers$`));
    await expect(empty).toHaveCount(0);
    await openFilter(page, 'Enrichment');
    await tick(page, 'Error');
    await closeFilter(page);
    await expect(empty).toBeVisible();
    await page.getByRole('button', { name: 'Clear the filters' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/stargazers$`));

    await searchBox(page).fill(people.search);
    await expect(page.getByText('1–50 of 72 · suspects excluded')).toBeVisible();
    await openFilter(page, 'Country');
    await tick(page, /^France\b/);
    await closeFilter(page);
    await expect(page.getByText('1–50 of 66 · suspects excluded')).toBeVisible();
    await openFilter(page, 'Enrichment');
    await tick(page, 'Pending');
    await closeFilter(page);
    await expect(page.getByText('1–50 of 60 · suspects excluded')).toBeVisible();
    await page.getByRole('navigation', { name: 'Pages' }).getByRole('button', { name: '2', exact: true }).click();
    await expect(page.getByText('51–60 of 60 · suspects excluded')).toBeVisible();
    await expect(rows(page)).toHaveCount(10);
    await expect(searchBox(page)).toHaveValue(people.search);
    await expect(chip(page, 'Country: France')).toBeVisible();
    await expect(chip(page, 'Enrichment: Pending')).toBeVisible();
    expect(new URL(page.url()).searchParams.get('page')).toBe('2');
    await expect(page.getByRole('button', { name: 'Clear the filters' })).toHaveCount(0);
    await filterBar(page).getByRole('button', { name: 'Clear all' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/stargazers$`));
    expect(new URL(page.url()).searchParams.has('q')).toBe(false);
    expect(new URL(page.url()).searchParams.has('filter')).toBe(false);
    await expect(searchBox(page)).toHaveValue('');
    await expect(chip(page, /^Country:/)).toHaveCount(0);
    await expect(chip(page, /^Enrichment:/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: '1', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(rows(page)).toHaveCount(50);
  });

  test('T19.20 a removed option ticked shows « (retiré) » and the list stays served; a segment that cites a fact removed has « Invalide » and its reason; a filter on a fact removed by a publication made in another tab shows « La configuration a changé … » with « Tout effacer »', async ({
    page,
    context,
  }) => {
    test.setTimeout(60_000);
    const slug = await asOwner(page);
    await publish(page, slug, 'draft-full');
    const student = seed(z.object({ name: z.string(), tag: z.string() }), 'list-removed');
    await openList(page, slug);
    await openFilter(page, 'Employment');
    await tick(page, 'Employee');
    await closeFilter(page);
    await expect(chip(page, 'Employment: Employee')).toBeVisible();
    const segmentName = `Employees ${student.tag}`;
    await filterBar(page).getByRole('button', { name: 'Save segment' }).click();
    const dialog = page.getByRole('dialog', { name: 'Save segment' });
    await dialog.getByLabel('Segment name').fill(segmentName);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Segment saved.', { exact: true })).toBeVisible();

    const other = await context.newPage();
    await other.goto(projectUrl(slug, '/'));
    await other.bringToFront();
    await publish(other, slug, 'draft-v2');
    await other.close();
    await page.bringToFront();
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))");
    await expect(
      page.getByText('The configuration has changed: this filter or sort is no longer valid.'),
    ).toBeVisible();
    await expect(page.getByText('Employment (removed)')).toBeVisible();
    await page.getByRole('row').getByRole('button', { name: 'Clear all' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/stargazers$`));
    await expect(page.getByText('The configuration has changed: this filter or sort is no longer valid.')).toHaveCount(
      0,
    );

    const segment = page.getByRole('button', { name: new RegExp(`^${segmentName}`) });
    await expect(segment).toContainText('Invalid');
    await segment.click();
    await expect(page.locator('main').getByRole('tooltip')).toHaveText(
      'The filter refers to removed items (Employment (removed))',
    );
    // The reason closes by a second click on the segment.
    await segment.click();
    await expect(page.locator('main').getByRole('tooltip')).toHaveCount(0);

    await openFilter(page, 'Roles');
    await tick(page, 'Student (removed)');
    await closeFilter(page);
    await expect(chip(page, 'Roles: Student (removed)')).toBeVisible();
    await expect(person(page, student.name)).toBeVisible();
    await expect(page.getByText('The configuration has changed: this filter or sort is no longer valid.')).toHaveCount(
      0,
    );
  });

  test('T19.20 an action in bulk on every result of a filter that has no one left shows « Aucune personne à traiter. »', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const people = seed(z.object({ search: z.string() }), 'list-bulk');
    await openList(page, slug);
    await searchBox(page).fill(people.search);
    await expect(page.getByText('1–50 of 60 · suspects excluded')).toBeVisible();
    await page.getByRole('checkbox', { name: 'Select all' }).click();
    await expect(page.getByText('50 selected on this page', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Select all 60 results' }).click();
    await expect(page.getByText('All 60 results selected', { exact: true })).toBeVisible();

    const marked = await page.request.post(projectApi(slug, '/people/bulk/suspect'), {
      headers: ORIGIN,
      data: { target: { all: true, q: people.search } },
    });
    expect(marked.status()).toBe(202);
    const { runId } = z.object({ runId: z.number() }).parse(await marked.json());
    await expect.poll(() => bulkStatus(page, slug, runId), { timeout: 60_000 }).toBe('complete');

    await page.getByRole('button', { name: 'Mark as suspect' }).click();
    await expect(page.getByText('No one to process.', { exact: true })).toBeVisible();
  });

  test('« Aucun de » chosen before the first comparison repository is kept when one is ticked', async ({ page }) => {
    const slug = await asOwner(page);
    const people = seed(
      z.object({ repo: z.string(), starred: z.string(), other: z.string(), search: z.string() }),
      'list-repos',
    );
    await openList(page, slug);
    await searchBox(page).fill(people.search);
    await expect(rows(page)).toHaveCount(2);
    await openFilter(page, 'Compared repos');
    await popover(page).getByRole('combobox', { name: 'Compared repos' }).selectOption('none');
    await tick(page, people.repo);
    await closeFilter(page);
    const repoName = people.repo.split('/').at(-1) ?? people.repo;
    await expect(chip(page, new RegExp(`^Compared repos: none of (\\S+/)?${repoName}$`))).toBeVisible();
    await expect(person(page, people.other)).toBeVisible();
    await expect(person(page, people.starred)).toHaveCount(0);
  });

  test('the chip of a slice of an ordered `choice` reads « de {from} à {to} » after its label, in lower case', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const filter = { facts: { company_size: { range: { from: '11-50', to: '51-200' } } } };
    await page.goto(projectUrl(slug, `/stargazers?filter=${encodeURIComponent(JSON.stringify(filter))}`));
    await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
    await expect(page.getByText(/^Company size: from 11–50 to 51–200/)).toBeVisible();
  });

  test('T19.3 the export: a member downloads without the emails by default; ticking « Include emails » adds the Emails column (emails=true)', async ({
    page,
  }) => {
    const slug = await asMember(page);
    await openList(page, slug);
    const dialog = page.getByRole('dialog', { name: 'Export CSV' });
    const header = async (): Promise<{ url: string; columns: string[] }> => {
      const request = page.waitForRequest('**/api/projects/*/export.csv**');
      const download = page.waitForEvent('download');
      await dialog.getByRole('button', { name: 'Download CSV' }).click();
      const url = (await request).url();
      const path = await (await download).path();
      if (path === null) throw new Error('missing downloaded CSV path');
      const first =
        readFileSync(path, 'utf8')
          .replace(/^\uFEFF/, '')
          .split('\r\n')[0] ?? '';
      return { url, columns: first.split(',') };
    };

    await page.getByRole('button', { name: 'Export CSV' }).click();
    const box = dialog.getByRole('checkbox', { name: 'Include emails' });
    await expect(box).not.toBeChecked();
    const plain = await header();
    expect(new URL(plain.url).searchParams.get('emails')).toBe('false');
    expect(plain.columns).not.toContain('Emails');
    await expect(dialog).toHaveCount(0);

    await page.getByRole('button', { name: 'Export CSV' }).click();
    await expect(box).not.toBeChecked();
    await box.check();
    const withEmails = await header();
    expect(new URL(withEmails.url).searchParams.get('emails')).toBe('true');
    expect(withEmails.columns.slice(0, 5)).toEqual(['GitHub ID', 'Login', 'Name', 'GitHub profile', 'Emails']);
  });

  test('the export: a refusal of the export itself keeps its window open on its words; closing the window cancels it', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    await openList(page, slug);
    await page.route('**/api/projects/*/export.csv**', (route) =>
      route.fulfill({ status: 400, json: { code: 'validation', message: 'The data sent is invalid.' } }),
    );
    await page.getByRole('button', { name: 'Export CSV' }).click();
    const dialog = page.getByRole('dialog', { name: 'Export CSV' });
    await dialog.getByRole('button', { name: 'Download CSV' }).click();
    await expect(dialog.getByRole('alert')).toContainText(
      'Export rejected: the configuration has changed and this filter or sort is no longer valid.',
    );
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.unroute('**/api/projects/*/export.csv**');

    let downloads = 0;
    page.on('download', () => {
      downloads += 1;
    });
    let answered: () => void = () => undefined;
    const late = new Promise<void>((done) => {
      answered = done;
    });
    await page.route('**/api/projects/*/export.csv**', async (route) => {
      await new Promise((done) => setTimeout(done, 1500));
      await route.fulfill({ status: 200, contentType: 'text/csv', body: 'GitHub ID\r\n' }).catch(() => undefined);
      answered();
    });
    await page.getByRole('button', { name: 'Export CSV' }).click();
    await dialog.getByRole('button', { name: 'Download CSV' }).click();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    // « Save segment » shows once a filter is active.
    await openFilter(page, 'Suspects');
    await popover(page).getByText('Suspects only', { exact: true }).click();
    await expect(chip(page, 'Suspects only')).toBeVisible();
    if ((await popover(page).count()) > 0) await closeFilter(page);
    await filterBar(page).getByRole('button', { name: 'Save segment' }).click();
    const save = page.getByRole('dialog', { name: 'Save segment' });
    await expect(save).toBeVisible();
    await late;
    await page.waitForTimeout(500);
    await expect(save).toBeVisible();
    expect(downloads).toBe(0);
  });

  test('« jour 1 »: the filters of facts and profiles and the sort by a score wait for the first enrichment, then open on the screen', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    let enriched = 0;
    await page.route('**/api/projects/*/enrichment', async (route) => {
      const response = await route.fetch();
      const view = z.looseObject({ progress: z.looseObject({ enriched: z.number() }) }).parse(await response.json());
      await route.fulfill({ response, json: { ...view, progress: { ...view.progress, enriched } } });
    });
    await page.clock.install();
    await openList(page, slug);
    await filterBar(page).getByRole('button', { name: 'Add filter' }).click();
    const roles = popover(page).getByRole('button', { name: /^Roles/ });
    await expect(roles).toBeDisabled();
    await expect(roles).toContainText('After the first enrichment');
    await closeFilter(page);
    const sort = filterBar(page).getByRole('combobox', { name: 'Sort' });
    await sort.click();
    const sortList = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)');
    await expect(sortList.getByText('Sort by score: after the enrichment')).toBeVisible();
    await expect(sortList.getByRole('option', { name: /^Sort: score for/ }).first()).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await page.keyboard.press('Escape');

    enriched = 1;
    await page.clock.fastForward(31_000);
    await filterBar(page).getByRole('button', { name: 'Add filter' }).click();
    await expect(popover(page).getByRole('button', { name: /^Roles/ })).toBeEnabled();
    await closeFilter(page);
    await sort.click();
    await expect(sortList.getByText('Sort by score: after the enrichment')).toHaveCount(0);
    await expect(sortList.getByRole('option', { name: /^Sort: score for/ }).first()).not.toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('the export: leaving the list while an export runs (the back button) cancels it: nothing is downloaded', async ({
    page,
  }) => {
    await asOwner(page);
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Stargazers', exact: true })
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
    let downloads = 0;
    page.on('download', () => {
      downloads += 1;
    });
    let answered: () => void = () => undefined;
    const late = new Promise<void>((done) => {
      answered = done;
    });
    await page.route('**/api/projects/*/export.csv**', async (route) => {
      await new Promise((done) => setTimeout(done, 1500));
      await route.fulfill({ status: 200, contentType: 'text/csv', body: 'GitHub ID\r\n' }).catch(() => undefined);
      answered();
    });
    await page.getByRole('button', { name: 'Export CSV' }).click();
    await page.getByRole('dialog', { name: 'Export CSV' }).getByRole('button', { name: 'Download CSV' }).click();
    await page.goBack();
    await expect(page).not.toHaveURL(/\/stargazers/);
    await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
    await late;
    await page.waitForTimeout(500);
    expect(downloads).toBe(0);
  });

  test('resting the pointer on the « Person » cell shows the summary of the current enrichment, read from the record', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const list = z
      .object({ items: z.array(z.object({ personId: z.number(), login: z.string(), enrichState: z.string() })) })
      .parse(await (await page.request.get(projectApi(slug, '/people?page_size=50'))).json());
    const target = list.items.find((item) => item.enrichState === 'done') ?? list.items[0];
    if (target === undefined) throw new Error('the seed has no stargazer');
    const record = z
      .object({
        currentEnrichmentId: z.number().nullable(),
        enrichments: z.array(z.object({ enrichmentId: z.number(), summary: z.string() })),
      })
      .parse(await (await page.request.get(projectApi(slug, `/people/${target.personId}`))).json());
    const current = record.enrichments.find((e) => e.enrichmentId === record.currentEnrichmentId);

    await openList(page, slug);
    await searchBox(page).fill(target.login);
    // The list reloads on the search: hovering a row about to be replaced would never reach the new one.
    await expect(rows(page)).toHaveCount(1);
    const handle = rows(page)
      .filter({ hasText: `@${target.login}` })
      .first()
      .getByText(`@${target.login}`, { exact: true })
      .first();
    await expect(handle).toBeVisible();
    await handle.hover();
    const bubble = page.locator('.ant-popover:not(.ant-popover-hidden)');
    await expect(bubble.getByText('Summary', { exact: true })).toBeVisible();
    if (current === undefined) await expect(bubble.getByText('Not enriched yet', { exact: true })).toBeVisible();
    else await expect(bubble).toContainText(current.summary.slice(0, 40));
  });
});
