import { targetProfileViewSchema } from '@gitaudience/shared';
import { expect, type Page } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, draftSchema, ORIGIN, projectApi, projectUrl, publish, publishDraft, seedWith } from './people.js';

/**
 * Entreprises on the Docker stack (fiche 17, T17.17, v17), with the filter bar of the screen (« Add filter »,
 * a chip per active filter, « At least 2 stargazers »). The list query also carries `page_size` (the size picked
 * under the list), left out of the comparisons of keys below.
 */

const seeded = z.object({ tag: z.string(), acme: z.string(), solo: z.string(), best: z.string() });
const searchBox = (page: Page) => page.getByRole('searchbox', { name: 'Search for a company' });
const company = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`^${name}`) });
const atLeastTwo = (page: Page) => page.getByRole('checkbox', { name: 'At least 2 stargazers' });

function listRequest(page: Page, slug: string) {
  return page.waitForRequest((request) => new URL(request.url()).pathname === projectApi(slug, '/companies'));
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The keys of a list query, without `page_size`. */
const queryKeys = (query: URLSearchParams) => [...query.keys()].filter((key) => key !== 'page_size');

/** Opens « Add filter » and the step of a fact of the company. */
async function openFactStep(page: Page, fact: string): Promise<void> {
  await page.getByTestId('companies-filter-bar').getByRole('button', { name: 'Add filter' }).click();
  const popover = page.getByRole('dialog', { name: 'Add filter' });
  await popover.getByRole('button', { name: fact, exact: true }).click();
}

test.describe('Entreprises (fiche 17, v17)', () => {
  test('T17.17 at the opening « Au moins 2 stargazers » is unticked (single-stargazer companies appear); ticked, the query carries min=2; the best stargazer of a profile named with 80 characters cuts it by « … » on its line and gives the full name on hover', async ({
    page,
  }, testInfo) => {
    const slug = await asOwner(page);
    const run = Date.now().toString(36);
    const name = `Profile ${run} · founders and CTOs of small companies who sell tools to developers`
      .slice(0, 80)
      .padEnd(80, '.');
    expect(name).toHaveLength(80);
    const created = await page.request.post(projectApi(slug, '/config/profiles'), {
      headers: ORIGIN,
      data: { name, description: 'The profile of T17.17.', focus: [{ fact_key: 'roles' }] },
    });
    expect(created.status(), await created.text()).toBe(201);
    const profile = targetProfileViewSchema.parse(await created.json());
    try {
      const data = seedWith('companies-seed.ts', seeded, 'companies', String(profile.id), String(profile.version));
      const opening = listRequest(page, slug);
      await page.goto(projectUrl(slug, '/companies'));
      // « At least 2 stargazers » is unticked by default: no `min` param, single-stargazer companies are shown.
      expect(new URL((await opening).url()).searchParams.get('min')).toBeNull();
      await expect(page.getByRole('heading', { level: 1, name: 'Companies' })).toBeVisible();
      await expect(atLeastTwo(page)).not.toBeChecked();

      await searchBox(page).fill(data.tag);
      await expect(company(page, data.acme)).toBeVisible();
      await expect(company(page, data.solo)).toBeVisible();
      const ticked = listRequest(page, slug);
      await atLeastTwo(page).click();
      await expect(atLeastTwo(page)).toBeChecked();
      expect(new URL((await ticked).url()).searchParams.get('min')).toBe('2');
      await expect(company(page, data.acme)).toBeVisible();
      await expect(company(page, data.solo)).toHaveCount(0);
      const unticked = listRequest(page, slug);
      await atLeastTwo(page).click();
      await expect(atLeastTwo(page)).not.toBeChecked();
      expect(new URL((await unticked).url()).searchParams.get('min')).toBeNull();
      await expect(company(page, data.solo)).toBeVisible();

      const row = page.getByRole('row').filter({ has: company(page, data.acme) });
      await expect(row.getByText(data.best, { exact: true })).toBeVisible();
      await expect(row.getByText('High', { exact: true })).toBeVisible();
      const cut = row.getByTitle(name, { exact: true });
      await expect(cut).toHaveText(name);
      const style = await cut.evaluate((element) => {
        const css = element.ownerDocument.defaultView?.getComputedStyle(element);
        if (css === undefined || css === null) throw new Error('no window');
        return {
          overflows: element.scrollWidth > element.clientWidth,
          textOverflow: css.textOverflow,
          whiteSpace: css.whiteSpace,
          oneLine: element.getBoundingClientRect().height < 2 * Number.parseFloat(css.lineHeight || '20'),
        };
      });
      expect(style).toEqual({ overflows: true, textOverflow: 'ellipsis', whiteSpace: 'nowrap', oneLine: true });
      await page.screenshot({ path: testInfo.outputPath('companies-en.png'), fullPage: true });
    } finally {
      const archived = await page.request.post(projectApi(slug, `/config/profiles/${profile.id}/archive`), {
        headers: ORIGIN,
      });
      expect(archived.status(), await archived.text()).toBe(200);
    }
  });

  test('T17.17 with a search and a fact filter active together, on the page 2, without result: « Aucun résultat pour cette recherche et ces filtres. », and « Effacer les filtres » empties the search, takes the filter away and gives the list at the page 1', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const data = seedWith('companies-seed.ts', seeded, 'companies');
    const facts = encodeURIComponent(JSON.stringify({ industry: 'saas' }));
    await page.goto(projectUrl(slug, `/companies?q=${data.tag}&facts=${facts}&min=2`));
    await expect(company(page, data.acme)).toBeVisible();
    await expect(atLeastTwo(page)).toBeChecked();
    const second = listRequest(page, slug);
    await page.goto(projectUrl(slug, `/companies?q=${data.tag}&facts=${facts}&min=2&page=2`));
    expect(new URL((await second).url()).searchParams.get('page')).toBe('2');
    await expect(page.getByText('No results for this search and these filters.', { exact: true })).toBeVisible();
    await expect(searchBox(page)).toHaveValue(data.tag);
    await expect(page.getByRole('button', { name: /^Industry: SaaS/ })).toBeVisible();

    const cleared = listRequest(page, slug);
    await page.getByRole('button', { name: 'Clear the filters' }).click();
    const query = new URL((await cleared).url()).searchParams;
    // « Clear the filters » resets « At least 2 stargazers » to unticked (no `min` param).
    expect(queryKeys(query)).toEqual([]);
    expect(query.get('min')).toBeNull();
    await expect(atLeastTwo(page)).not.toBeChecked();
    expect(query.has('q')).toBe(false);
    expect(query.has('fact.industry')).toBe(false);
    expect(query.has('page')).toBe(false);
    await expect(searchBox(page)).toHaveValue('');
    await expect(page.getByRole('button', { name: /^Industry:/ })).toHaveCount(0);
    await expect(page.getByText('No results for this search and these filters.', { exact: true })).toHaveCount(0);
    await expect(page.locator('tbody').getByRole('button').first()).toBeVisible();
    const address = new URL(page.url());
    expect(address.pathname).toBe(projectUrl(slug, '/companies'));
    expect([...address.searchParams.keys()]).toEqual([]);
  });

  test('T17.17 a filter on a fact a publication removed shows « Ce filtre ne correspond plus à la configuration publiée. » near it, and can be taken away', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const data = seedWith('companies-seed.ts', seeded, 'companies');
    const config = seedWith('companies-seed.ts', z.object({ draft: z.string() }), 'draft-no-industry');
    try {
      await publishDraft(page, slug, draftSchema.parse(JSON.parse(config.draft)));
      const facts = encodeURIComponent(JSON.stringify({ industry: 'saas' }));
      await page.goto(projectUrl(slug, `/companies?q=${data.tag}&facts=${facts}`));
      await expect(
        page.getByRole('alert').filter({ hasText: 'This filter no longer matches the published configuration.' }),
      ).toBeVisible();
      await expect(company(page, data.acme)).toHaveCount(0);
      const retried = listRequest(page, slug);
      await page.getByRole('button', { name: /^Remove filter / }).click();
      expect(new URL((await retried).url()).searchParams.has('fact.industry')).toBe(false);
      await expect(company(page, data.acme)).toBeVisible();
      expect(new URL(page.url()).searchParams.has('facts')).toBe(false);
    } finally {
      await publish(page, slug, 'draft-full');
    }
  });

  test('T17.17 the options of a filter follow the keyboard: « Add filter », then the fact, the arrows pick the next option', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const data = seedWith('companies-seed.ts', seeded, 'companies');
    await page.goto(projectUrl(slug, `/companies?q=${data.tag}`));
    await expect(company(page, data.acme)).toBeVisible();
    await openFactStep(page, 'Industry');
    const options = page.getByRole('dialog', { name: 'Add filter' }).getByRole('radio');
    await expect(options.first()).toBeVisible();
    await options.first().focus();
    await page.keyboard.press('Space');
    const first = (await options.first().locator('xpath=ancestor::label').textContent())?.trim() ?? '';
    expect(first).not.toBe('');
    await expect(page.getByRole('button', { name: new RegExp(`^Industry: ${escapeRe(first)}`) })).toBeVisible();
    await page.keyboard.press('ArrowDown');
    const second = (await options.nth(1).locator('xpath=ancestor::label').textContent())?.trim() ?? '';
    expect(second).not.toBe('');
    await expect(options.nth(1)).toBeChecked();
    await expect(page.getByRole('button', { name: new RegExp(`^Industry: ${escapeRe(second)}`) })).toBeVisible();
    expect(new URL(page.url()).searchParams.get('facts')).toContain('industry');
  });

  test('T17.17 a filter on an option a publication removed shows « Ce filtre ne correspond plus à la configuration publiée. »', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    const data = seedWith('companies-seed.ts', seeded, 'companies');
    const config = seedWith('companies-seed.ts', z.object({ draft: z.string() }), 'draft-no-gaming');
    try {
      await publishDraft(page, slug, draftSchema.parse(JSON.parse(config.draft)));
      const facts = encodeURIComponent(JSON.stringify({ industry: 'gaming' }));
      await page.goto(projectUrl(slug, `/companies?q=${data.tag}&facts=${facts}`));
      await expect(
        page.getByRole('alert').filter({ hasText: 'This filter no longer matches the published configuration.' }),
      ).toBeVisible();
      await expect(company(page, data.solo)).toHaveCount(0);
    } finally {
      await publish(page, slug, 'draft-full');
    }
  });
});
