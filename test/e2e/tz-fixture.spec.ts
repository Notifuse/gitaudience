import { expect, type Request } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { asOwner, IMAGE_HOST, projectApi, projectUrl, seed } from './people.js';

/**
 * Dossiers and person links on fictitious data (fiches 15, 20, 23, v17):
 * `fixture` stack (`gitaudience seed --scenario dev`, seed 1).
 * Covers T15.16, T20.16, and T23.23 (zero external links from person/enrichment
 * fields, zero image_url, zero person image requests, values rendered as plain text).
 */

test.describe('Fictitious data (fiches 15, 20, 23, v17)', () => {
  test('T15.16 T20.16 with fictitious data: neither address of an image, nor link, nor button, in the drawer of À revoir and on the fiche, sources unfolded', async ({
    page,
    context,
  }) => {
    const toImages: Request[] = [];
    context.on('request', (request) => {
      if (new URL(request.url()).hostname === IMAGE_HOST) toImages.push(request);
    });
    const slug = await asOwner(page);
    const review = seed(z.object({ login: z.string(), prefix: z.string() }), 'review-image');
    const person = seed(z.object({ id: z.number(), prefix: z.string() }), 'person-image');

    // À revoir : le tiroir du cas, ses deux sources dépliées l'une après l'autre.
    await page.goto(projectUrl(slug, '/review'));
    await page.getByRole('row', { name: `Case of @${review.login}`, exact: true }).click();
    const item = page.getByRole('dialog', { name: new RegExp(`^@${review.login}(\\s|$)`) });
    await expect(item.getByRole('heading', { name: 'Sources' })).toBeVisible();
    for (const path of ['about', 'team']) {
      const source = item.getByRole('button', { name: new RegExp(`${review.prefix}\\.example/${path}`) });
      await source.click();
      await expect(source).toHaveAttribute('aria-expanded', 'true');
      await expect(item.getByText(/Image: /)).toHaveCount(0);
      await expect(item.getByText(IMAGE_HOST)).toHaveCount(0);
      await expect(item.getByRole('link', { name: 'Open image' })).toHaveCount(0);
    }

    // La fiche : onglet Enrichissement, dossier lu par fait, sources dépliées.
    await page.goto(projectUrl(slug, `/people/${person.id}`));
    await expect(page.getByText('Fictitious person', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Research dossier' })).toBeVisible();
    for (const path of ['about', 'team']) {
      const source = page
        .getByRole('main')
        .getByRole('button', { name: new RegExp(`${person.prefix}\\.example/${path}`) });
      await source.click();
      await expect(source).toHaveAttribute('aria-expanded', 'true');
      await expect(page.getByText(/Image: /)).toHaveCount(0);
      await expect(page.getByText(IMAGE_HOST)).toHaveCount(0);
      await expect(page.getByRole('link', { name: 'Open image' })).toHaveCount(0);
    }
    await expect(page.getByRole('link', { name: 'Open on GitHub' })).toHaveCount(0);
    expect(toImages).toHaveLength(0);
  });

  test('T23.23 on a fixture dev instance, a fictitious person fiche and list render zero external links from person/enrichment fields, zero image_url, and zero person image requests', async ({
    page,
    context,
  }) => {
    const externalImages: string[] = [];
    context.on('request', (request) => {
      const url = new URL(request.url());
      if (
        url.hostname.endsWith('.example') ||
        url.hostname === 'avatars.githubusercontent.com' ||
        url.hostname === 'gravatar.com' ||
        url.hostname.endsWith('.gravatar.com') ||
        url.hostname === 'github.com'
      ) {
        externalImages.push(request.url());
      }
    });

    const slug = await asOwner(page);
    // Find a generated dev person who has Twitter, blog/website, emails, public accounts, and dossier sources.
    const itemSchema = z.object({ personId: z.number(), login: z.string(), emails: z.array(z.string()) });
    const candidates: z.infer<typeof itemSchema>[] = [];
    for (let pageNum = 1; pageNum <= 5; pageNum += 1) {
      const listRes = await page.request.get(projectApi(slug, `/people?page=${pageNum}`));
      expect(listRes.status()).toBe(200);
      const listJson = z.object({ items: z.array(itemSchema), total: z.number() }).parse(await listRes.json());
      candidates.push(...listJson.items);
      if (listJson.items.length === 0 || candidates.length >= listJson.total) break;
    }

    let richPerson: {
      personId: number;
      login: string;
      twitter: string | null;
      blog: string | null;
      emails: string[];
      publicAccountUrl: string | null;
      sourceUrl: string;
    } | null = null;
    let bestScore = -1;
    for (const candidate of candidates) {
      if (candidate.emails.length === 0) continue;
      const pRes = await page.request.get(projectApi(slug, `/people/${candidate.personId}`));
      if (pRes.status() !== 200) continue;
      const p = (await pRes.json()) as {
        personId: number;
        login: string;
        twitter: string | null;
        blog: string | null;
        emails: { email: string }[];
        dossier: { sources: { url: string }[]; publicAccounts: { url: string }[] } | null;
      };
      if (p.dossier === null || p.dossier.sources.length === 0) continue;
      const hasBlog = p.blog !== null && p.blog !== '' && p.blog.startsWith('http');
      const score =
        (p.twitter !== null ? 2 : 0) +
        (hasBlog ? 2 : 0) +
        (p.emails.length >= 2 ? 2 : 1) +
        (p.dossier.publicAccounts.length > 0 ? 2 : 0);
      if (score > bestScore) {
        bestScore = score;
        richPerson = {
          personId: p.personId,
          login: p.login,
          twitter: p.twitter,
          blog: hasBlog ? p.blog : null,
          emails: p.emails.map((e) => e.email),
          publicAccountUrl: p.dossier.publicAccounts[0]?.url ?? null,
          sourceUrl: p.dossier.sources[0]?.url ?? '',
        };
        if (score === 8) break;
      }
    }
    expect(richPerson).not.toBeNull();
    if (richPerson === null) return;

    // Check list screen: no external links for person/enrichment fields.
    await page.goto(projectUrl(slug, `/stargazers?q=${encodeURIComponent(richPerson.login)}`));
    await expect(page.getByRole('heading', { level: 1, name: 'Stargazers' })).toBeVisible();
    const listHrefs = await page
      .locator('main a[href]')
      .evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
    for (const href of listHrefs) {
      expect(href).not.toMatch(/^(mailto:|https?:\/\/(github\.com|twitter\.com|x\.com)|https?:\/\/[^/]*\.example)/i);
    }

    // Check person fiche: values rendered as plain text, zero outgoing links from person/enrichment fields, zero images.
    await page.goto(projectUrl(slug, `/people/${richPerson.personId}`));
    await expect(page.getByText('Fictitious person', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Research dossier' })).toBeVisible();
    // Dossier lu par fait : la première source dépliée montre son adresse (en texte).
    const firstSource = page.locator('main [id^="src-"] > button').first();
    if ((await firstSource.getAttribute('aria-expanded')) !== 'true') await firstSource.click();
    await expect(firstSource).toHaveAttribute('aria-expanded', 'true');

    const mainHrefs = await page
      .locator('main a[href]')
      .evaluateAll((links) => links.map((a) => a.getAttribute('href') ?? ''));
    for (const href of mainHrefs) {
      expect(href, `unexpected external link on fixture person fiche: ${href}`).not.toMatch(
        /^(mailto:|https?:\/\/(github\.com|twitter\.com|x\.com)|https?:\/\/[^/]*\.example)/i,
      );
    }
    await expect(page.locator('main img')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open on GitHub' })).toHaveCount(0);
    await expect(page.getByText(/Image: /)).toHaveCount(0);

    // Values appear as plain text.
    for (const email of richPerson.emails) {
      await expect(page.locator('main').getByText(email).first()).toBeVisible();
    }
    if (richPerson.twitter !== null) {
      await expect(page.locator('main').getByText(`@${richPerson.twitter}`).first()).toBeVisible();
    }
    if (richPerson.blog !== null) {
      const bareBlog = richPerson.blog.replace(/^https?:\/\//i, '').replace(/\/$/, '');
      await expect(page.locator('main').getByText(bareBlog, { exact: false }).first()).toBeVisible();
    }
    if (richPerson.publicAccountUrl !== null) {
      const bareAccount = richPerson.publicAccountUrl.replace(/^https?:\/\//i, '').replace(/\/$/, '');
      await expect(page.locator('main').getByText(bareAccount, { exact: false }).first()).toBeVisible();
    }
    const bareSource = richPerson.sourceUrl.replace(/^https?:\/\//i, '').replace(/\/$/, '');
    await expect(page.locator('main').getByText(bareSource, { exact: false }).first()).toBeVisible();
    expect(externalImages).toEqual([]);
  });
});
