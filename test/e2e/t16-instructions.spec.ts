import { readFile } from 'node:fs/promises';
import {
  configExportSchema,
  configStateViewSchema,
  configVersionViewSchema,
  projectViewSchema,
  type TargetProfileInput,
  targetProfileViewSchema,
} from '@gitaudience/shared';
import { type Browser, expect, type Page } from '@playwright/test';
import { sampleCustomersConfig } from '../support/sample-config.js';
import { test } from './coverage-fixture.js';
import { agentFileLink, expectAgentFile, openProfile, openSection } from './onboarding.js';
import { asMember, asOwner, draftSchema, ORIGIN, projectApi, projectUrl, publishDraft, seed } from './people.js';

/**
 * Consignes (fiche 16, v17, Réglages v2 #131) on the `instructions` stack: `/p/:slug/settings/instructions`
 * (`/p/:slug/instructions` redirects there), with its floating bar « {count} unpublished change(s) »,
 * « Discard » and « Save version {N+1} ». Every test starts from the base configuration published, no draft,
 * no active profile, and MCP server name `gitaudience`.
 */

async function config(page: Page, slug: string) {
  return configStateViewSchema.parse(await (await page.request.get(projectApi(slug, '/config'))).json());
}

async function publishedVersion(page: Page, slug: string): Promise<number> {
  return (await config(page, slug)).published?.version ?? 0;
}

async function startFrom(page: Page): Promise<string> {
  const slug = await asOwner(page);
  const discarded = await page.request.delete(projectApi(slug, '/config/draft'), { headers: ORIGIN });
  expect(discarded.status()).toBe(204);
  for (const profile of (await config(page, slug)).profiles.filter((item) => item.archivedAt === null)) {
    const archived = await page.request.post(projectApi(slug, `/config/profiles/${profile.id}/archive`), {
      headers: ORIGIN,
    });
    expect(archived.status(), await archived.text()).toBe(200);
  }
  await publishDraft(page, slug, seed(draftSchema, 'draft-full'));
  const named = await page.request.put(projectApi(slug, '/mcp-server-name'), {
    headers: ORIGIN,
    data: { mcp_server_name: 'gitaudience' },
  });
  expect(named.status(), await named.text()).toBe(200);
  expect((await config(page, slug)).draft).toBeNull();
  return slug;
}

async function createProfile(page: Page, slug: string, input: TargetProfileInput) {
  const created = await page.request.post(projectApi(slug, '/config/profiles'), { headers: ORIGIN, data: input });
  expect(created.status(), await created.text()).toBe(201);
  return targetProfileViewSchema.parse(await created.json());
}

async function openInstructions(page: Page, slug: string): Promise<void> {
  await page.goto(projectUrl(slug, '/settings/instructions'));
  await expect(page.getByRole('heading', { name: 'Agent instructions', level: 1 })).toBeVisible();
  await expect(page.getByText(/^Version \d+ · published on /)).toBeVisible();
}

async function draftWritten(page: Page, slug: string) {
  await expect.poll(async () => (await config(page, slug)).draft !== null, { timeout: 10_000 }).toBe(true);
}

/** The floating bar of the draft (« {count} unpublished change(s) », « Discard », « Save version {N+1} »). */
const draftBar = (page: Page) => page.getByTestId('instructions-draft-bar');
const publishButton = (page: Page) => draftBar(page).getByRole('button', { name: /^Save version \d+$/ });
const previousVersions = (page: Page) => page.getByRole('main').getByRole('button', { name: /^Previous versions/ });

/** The list of the changes of the draft, in the tooltip of the floating bar. */
async function draftChanges(page: Page): Promise<string> {
  await draftBar(page)
    .getByText(/unpublished changes?$/)
    .hover();
  const tip = page.getByRole('tooltip').filter({ hasText: /^Draft in progress/ });
  await expect(tip).toBeVisible();
  const text = (await tip.textContent()) ?? '';
  await page.mouse.move(0, 0);
  return text;
}
const factDialog = (page: Page) => page.getByRole('dialog', { name: /^(Edit the fact|New fact)$/ });
const profileCard = (page: Page, name: string) => page.getByTestId('profile-card').filter({ hasText: name });
const archivedCard = (page: Page, name: string) => page.getByTestId('archived-profile-card').filter({ hasText: name });

async function memberPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  await asMember(page);
  return page;
}

test.describe('Consignes (fiche 16, v17)', () => {
  test('T16.12 Agent instructions in Settings (/p/:slug/instructions redirects, entry of the settings bar, absent from the main bar): the owner changes the product, an alternative, a fact, adds a multiple choice, reorders values and unticks « ordered »; the floating bar appears at the first change; « Save version N+1 » publishes and the version reads back in « Previous versions »', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const slug = await startFrom(page);
    const before = await publishedVersion(page, slug);
    await page.goto(projectUrl(slug, '/instructions'));
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/instructions$`));
    await expect(page.getByRole('heading', { name: 'Agent instructions', level: 1 })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: /^Agent instructions/ }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(
      page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Agent instructions' }),
    ).toHaveCount(0);
    await expect(page.getByText(/^Version \d+ · published on /)).toBeVisible();
    await expect(draftBar(page)).toHaveCount(0);

    await openSection(page, 'Evaluation agent');
    await page.getByLabel('Describe your product').fill('An emailing platform, self-hosted, for product teams.');
    await expect(draftBar(page)).toContainText('1 unpublished change');
    await openSection(page, 'Research agent');
    const alternativesRegion = page.getByRole('region', { name: 'Alternatives', exact: true });
    await alternativesRegion.getByLabel('New alternative').fill('Mailchimp');
    await alternativesRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Remove Mailchimp' })).toBeVisible();

    await page.getByRole('button', { name: 'Edit Seniority' }).click();
    // Scrolling to the checkbox is reliable once the dialog's opening animation has ended.
    await expect(factDialog(page)).toHaveCSS('transform', 'none');
    await factDialog(page)
      .getByLabel('Prompt of the research agent (crawler)')
      .fill('Level of experience, from the career page.');
    await factDialog(page)
      .getByLabel(/^Ordered values/)
      .uncheck();
    await factDialog(page).getByRole('button', { name: 'Save' }).click();

    await page.getByRole('button', { name: 'Edit Company size' }).click();
    await factDialog(page)
      .getByRole('button', { name: /^Move 1 \(drag/ })
      .press('ArrowDown');
    await expect(factDialog(page).getByLabel('Value', { exact: true }).nth(1)).toHaveValue('1');
    await factDialog(page).getByRole('button', { name: 'Save' }).click();
    await draftWritten(page, slug);

    // Let Target profiles read the current draft before the save that adds Languages reaches the server.
    const languageSave = Promise.withResolvers<void>();
    await page.route(`**${projectApi(slug, '/config/draft')}`, async (route) => {
      if (route.request().method() === 'PUT' && route.request().postData()?.includes('"Languages"')) {
        await languageSave.promise;
      }
      await route.continue();
    });

    await page.getByRole('button', { name: '+ Add a fact' }).click();
    const added = page.getByRole('dialog', { name: 'New fact' });
    await added.getByLabel('Name').fill('Languages');
    await added.getByLabel(/^Multiple choice/).check();
    await added.getByRole('button', { name: '+ Add a value' }).click();
    await added.getByLabel('Value', { exact: true }).nth(0).fill('Go');
    await added.getByRole('button', { name: '+ Add a value' }).click();
    await added.getByLabel('Value', { exact: true }).nth(1).fill('Rust');
    await added.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByTestId('fact-row').filter({ hasText: 'Languages' })).toContainText('not published');

    await expect(draftBar(page)).toContainText(/\d+ unpublished changes/);

    // Target profiles live in their own Settings section (/settings/profiles): an unpublished fact is not offered yet.
    const settingsNav = page.getByRole('navigation', { name: 'Settings sections' });
    const newProfile = page.getByRole('dialog', { name: 'New target profile' });
    try {
      await Promise.all([
        page.waitForResponse(
          (response) => new URL(response.url()).pathname === projectApi(slug, '/config') && response.ok(),
        ),
        settingsNav.getByRole('link', { name: 'Target profiles' }).click(),
      ]);
      await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/profiles$`));
      await expect(settingsNav.getByRole('link', { name: 'Target profiles' })).toHaveAttribute('aria-current', 'page');
      await page.getByRole('button', { name: '+ Add a target profile' }).click();
    } finally {
      languageSave.resolve();
    }
    await expect(newProfile.getByRole('group', { name: 'Languages' })).toHaveCount(0);
    await expect(
      newProfile.getByText('A fact added to the draft is offered only after its publication.'),
    ).toBeVisible();
    await newProfile.getByRole('button', { name: 'Cancel' }).click();

    await settingsNav.getByRole('link', { name: /^Agent instructions/ }).click();
    await expect(draftBar(page)).toContainText(/\d+ unpublished changes/);
    await expect(publishButton(page)).toHaveText(`Save version ${before + 1}`);
    await publishButton(page).click();
    await expect(page.getByText(`Version ${before + 1} published.`)).toBeVisible();
    await expect(draftBar(page)).toHaveCount(0);
    const versionsNow = (await config(page, slug)).versions.length;
    const previousButton = previousVersions(page);
    await expect(previousButton).toHaveAccessibleName(`Previous versions (${versionsNow - 1})`);
    await previousButton.click();
    const drawerBefore = page.getByRole('dialog', { name: 'Previous versions' });
    await expect(drawerBefore.getByRole('button', { name: /^Version \d+/ })).toHaveCount(versionsNow - 1);
    await expect(drawerBefore.getByRole('button', { name: new RegExp(`^Version ${before + 1}\\b`) })).toHaveCount(0);
    await drawerBefore.getByRole('button', { name: 'Close' }).click();
    const published = (await config(page, slug)).published?.config;
    expect(published?.project.summary).toBe('An emailing platform, self-hosted, for product teams.');
    expect(published?.alternatives).toContain('Mailchimp');
    const seniority = published?.facts.find((fact) => fact.key === 'seniority');
    expect(seniority?.description).toBe('Level of experience, from the career page.');
    expect(seniority?.ordered).toBeUndefined();
    expect(published?.facts.find((fact) => fact.key === 'company_size')?.options?.[1]?.key).toBe('1');
    expect(published?.facts.find((fact) => fact.label === 'Languages')?.options?.map((option) => option.label)).toEqual(
      ['Go', 'Rust'],
    );

    await openSection(page, 'Evaluation agent');
    await page
      .getByLabel('Describe your product')
      .fill('An emailing platform, self-hosted, for product and growth teams.');
    await draftWritten(page, slug);
    await publishButton(page).click();
    await expect(page.getByText(`Version ${before + 2} published.`)).toBeVisible();
    await expect(previousButton).toHaveAccessibleName(`Previous versions (${versionsNow})`);
    await previousButton.click();
    const drawer = page.getByRole('dialog', { name: 'Previous versions' });
    await drawer.getByRole('button', { name: new RegExp(`^Version ${before + 1}\\b`) }).click();
    const shown = drawer.getByTestId('version-detail');
    await expect(shown).toContainText(`Version ${before + 1}`);
    await expect(shown).toContainText('An emailing platform, self-hosted, for product teams.');
    await expect(shown).toContainText('Languages');
    await expect(shown).toContainText('Mailchimp');
    await drawer.getByRole('button', { name: 'Close' }).click();
    const read = await page.request.get(projectApi(slug, `/config/versions/${before + 1}`));
    expect(read.status(), await read.text()).toBe(200);
    const detail = configVersionViewSchema.parse(await read.json());
    expect(detail.config.project.summary).toBe('An emailing platform, self-hosted, for product teams.');
    expect(detail.config.alternatives).toContain('Mailchimp');
    expect(detail.config.facts.find((fact) => fact.key === 'seniority')?.description).toBe(
      'Level of experience, from the career page.',
    );
    expect(detail.config.facts.find((fact) => fact.key === 'seniority')?.ordered).toBeUndefined();
    expect(detail.config.facts.find((fact) => fact.key === 'company_size')?.options?.[1]?.key).toBe('1');
    expect(
      detail.config.facts.find((fact) => fact.label === 'Languages')?.options?.map((option) => option.label),
    ).toEqual(['Go', 'Rust']);

    await settingsNav.getByRole('link', { name: 'Target profiles' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/profiles$`));
    await page.getByRole('button', { name: '+ Add a target profile' }).click();
    const profile = page.getByRole('dialog', { name: 'New target profile' });
    await profile.getByLabel('Name').fill('Polyglots');
    await profile.getByRole('group', { name: 'Languages' }).getByRole('checkbox', { name: 'Go' }).check();
    await profile.getByRole('button', { name: 'Add', exact: true }).click();
    const polyglotsCard = await openProfile(profileCard(page, 'Polyglots'));
    await expect(polyglotsCard).toContainText('1 fact');
    await expect(polyglotsCard.getByRole('group', { name: 'Languages' })).toContainText('Go');
    await expect(polyglotsCard.getByRole('group', { name: 'Languages' })).not.toContainText('Rust');
    await polyglotsCard.getByRole('button', { name: 'Remove' }).click();
    const pop = page.getByRole('tooltip').filter({ hasText: 'Remove “Polyglots”?' });
    await expect(pop).toContainText('The scores of this profile will no longer be calculated nor shown.');
    await pop.getByRole('button', { name: 'Remove' }).click();
    await expect(archivedCard(page, 'Polyglots')).toBeVisible();
    await expect(profileCard(page, 'Polyglots')).toHaveCount(0);
    await (await openProfile(archivedCard(page, 'Polyglots'))).getByRole('button', { name: 'Reactivate' }).click();
    await expect(profileCard(page, 'Polyglots')).toBeVisible();
    const polyglots = (await config(page, slug)).profiles.find((item) => item.name === 'Polyglots');
    expect(polyglots?.archivedAt).toBeNull();
  });

  test('T16.12 a member sees Agent instructions read only: neither « Configure with AI » nor floating bar', async ({
    page,
    browser,
  }) => {
    const slug = await startFrom(page);
    const member = await memberPage(browser);
    await openInstructions(member, slug);
    await expect(member.getByText('Your role does not allow this action.')).toBeVisible();
    for (const name of ['Configure with AI', 'Discard']) {
      await expect(member.getByRole('button', { name })).toHaveCount(0);
    }
    await expect(member.getByRole('button', { name: /^Save version/ })).toHaveCount(0);
    await expect(draftBar(member)).toHaveCount(0);

    await expect(member.getByRole('button', { name: '+ Add a fact' })).toHaveCount(0);
    await expect(member.getByRole('button', { name: /^Edit / })).toHaveCount(0);
    await expect(member.getByLabel('New alternative')).toHaveCount(0);

    await openSection(member, 'Evaluation agent');
    await expect(member.getByLabel('Describe your product')).toBeDisabled();
    await expect(member.getByLabel('Instructions of the evaluation agent')).toBeDisabled();

    await openSection(member, 'Models & setup');
    await expect(
      member.getByRole('group', { name: 'Model of the crawl sub-agent' }).getByRole('button', { name: /^Opus/ }),
    ).toBeDisabled();
    await expect(member.getByRole('button', { name: 'Fewer people in parallel' })).toBeDisabled();

    await member.goto(projectUrl(slug, '/settings/profiles'));
    await expect(member.getByText('Your role does not allow this action.')).toBeVisible();
    await expect(member.getByRole('button', { name: '+ Add a target profile' })).toHaveCount(0);
    await member.context().close();
  });

  test('T16.12 (#87) refused additions keep the text in red and open no draft; spaces close the field; the window of a choice blocks « Save » and « Save version N+1 »; a published fact keeps its type', async ({
    page,
  }) => {
    const slug = await startFrom(page);
    const publishes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/config/publish')) publishes.push(request.url());
    });
    await openInstructions(page, slug);

    const alternativesRegion = page.getByRole('region', { name: 'Alternatives', exact: true });
    const altInput = alternativesRegion.getByLabel('New alternative');
    await altInput.fill('Mailchimp');
    await alternativesRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await draftWritten(page, slug);
    const revision = (await config(page, slug)).draftRevision;

    await altInput.fill('mailchimp');
    await alternativesRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(altInput).toHaveValue('mailchimp');
    await expect(altInput).toHaveAttribute('aria-invalid', 'true');

    await altInput.fill('   ');
    await alternativesRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(altInput).toHaveValue('');
    await expect(altInput).not.toHaveAttribute('aria-invalid', 'true');
    await page.getByRole('button', { name: 'Remove Mailchimp' }).click();
    await expect.poll(async () => (await config(page, slug)).draft, { timeout: 10_000 }).toBeNull();
    expect((await config(page, slug)).draftRevision).toBeGreaterThan(revision);

    await page.getByRole('button', { name: 'Edit Employment' }).click();
    await factDialog(page).getByRole('button', { name: '+ Add a value' }).click();
    await factDialog(page).getByLabel('Value', { exact: true }).last().fill('employee');
    await expect(factDialog(page).getByLabel('Value', { exact: true }).last()).toHaveAttribute('aria-invalid', 'true');
    await expect(factDialog(page).getByRole('button', { name: 'Save' })).toBeDisabled();
    await factDialog(page).getByRole('button', { name: 'Cancel' }).click();

    await altInput.fill('Brevo');
    await alternativesRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await draftWritten(page, slug);
    await expect(publishButton(page)).toBeEnabled();
    const publishable = await config(page, slug);

    await page.getByRole('button', { name: 'Edit Employment' }).click();
    const dialog = factDialog(page);
    await expect(dialog.getByRole('radio', { name: /^Multiple choice/ })).toBeDisabled();
    await expect(dialog.getByRole('radio', { name: /^Their company/ })).toBeDisabled();
    await expect(
      dialog.getByText('After the first publication, the type and “about” no longer change; create another fact.'),
    ).toBeVisible();
    while ((await dialog.getByRole('button', { name: /^Remove the value / }).count()) > 0) {
      await dialog
        .getByRole('button', { name: /^Remove the value / })
        .first()
        .click();
    }
    await expect(dialog.getByText('A choice needs at least one value.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await publishButton(page).click({ force: true });
    await expect(dialog).toHaveCount(0);
    await page.waitForTimeout(1_500);
    expect(publishes).toEqual([]);
    expect((await config(page, slug)).draft).toEqual(publishable.draft);
    expect((await config(page, slug)).draftRevision).toBe(publishable.draftRevision);
    expect(await publishedVersion(page, slug)).toBe(publishable.published?.version);

    await page.getByRole('button', { name: 'Edit Employment' }).click();
    await factDialog(page).getByLabel('Name').fill('roles');
    await expect(factDialog(page).getByLabel('Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(factDialog(page).getByRole('button', { name: 'Save' })).toBeDisabled();
    await factDialog(page).getByLabel('Name').fill('Employment');
    await factDialog(page).getByRole('button', { name: 'Save' }).click();
    await expect(factDialog(page)).toHaveCount(0);
    await page.waitForTimeout(1_500);
    expect((await config(page, slug)).draft).toEqual(publishable.draft);
    expect((await config(page, slug)).draftRevision).toBe(publishable.draftRevision);
    expect(await draftChanges(page)).not.toContain('Employment');
    expect(publishes).toEqual([]);
  });

  test('T16.12 removing the last fact of an active profile, then « Save version N+1 »: profile_without_facts shown under the header while the floating bar stays, nothing published', async ({
    page,
  }) => {
    const slug = await startFrom(page);
    await createProfile(page, slug, { name: 'Deciders', description: '', focus: [{ fact_key: 'decision_maker' }] });
    const before = await publishedVersion(page, slug);
    await openInstructions(page, slug);
    await openSection(page, 'Facts the agent notes');
    await page.getByRole('button', { name: 'Edit Decision maker' }).click();
    await factDialog(page).getByRole('button', { name: 'Remove this fact' }).click();
    await expect(factDialog(page).getByText(/The target profiles that cite it \(“Deciders”\)/)).toBeVisible();
    await factDialog(page).getByRole('button', { name: 'Remove', exact: true }).click();
    await draftWritten(page, slug);
    await publishButton(page).click();
    const refusal = page.getByRole('alert').filter({ hasText: 'A target profile would have no fact left.' });
    await expect(refusal).toContainText('“Deciders”');
    await expect(draftBar(page)).toBeVisible();
    await expect(publishButton(page)).toBeVisible();
    expect(await publishedVersion(page, slug)).toBe(before);
    expect((await config(page, slug)).draft).not.toBeNull();
    const base = sampleCustomersConfig();
    await page.getByRole('button', { name: 'Configure with AI' }).click();
    const dialog = page.getByRole('dialog', { name: 'Configure with an AI' });
    await dialog.getByRole('button', { name: 'Import the config' }).click();
    await dialog.getByLabel('JSON produced by your AI').fill(
      JSON.stringify({
        project: { summary: 'After refused publish' },
        alternatives: base.alternatives,
        facts: base.facts,
        profiles: [],
      }),
    );
    await dialog.getByRole('button', { name: 'Check' }).click();
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await openSection(page, 'Describe your product');
    await expect(page.getByLabel('Describe your product')).toHaveValue('After refused publish');
  });

  test('T16.12 the import by « Configure with AI » shows its preview by part, writes the draft with the profiles and compare_repos pending (#146), and keeps published version until « Save version N+1 »', async ({
    page,
  }) => {
    const slug = await startFrom(page);
    const before = await publishedVersion(page, slug);
    const base = sampleCustomersConfig();
    const data = {
      project: { summary: 'Imported product description' },
      alternatives: ['Brevo', 'Listmonk'],
      compare_repos: ['langgenius/dify'],
      facts: [
        ...base.facts.filter((fact) => fact.key !== 'industry'),
        { key: 'newsletter', label: 'Sends newsletters', description: 'A newsletter', type: 'bool', scope: 'company' },
      ],
      profiles: [{ name: 'Senders', description: '', focus: [{ fact_key: 'newsletter' }] }],
    };
    await openInstructions(page, slug);
    await page.getByRole('button', { name: 'Configure with AI' }).click();
    const dialog = page.getByRole('dialog', { name: 'Configure with an AI' });
    await dialog.getByRole('button', { name: 'Import the config' }).click();
    await dialog.getByLabel('JSON produced by your AI').fill(JSON.stringify(data));
    await dialog.getByRole('button', { name: 'Check' }).click();
    await expect(
      dialog.getByText('The draft is written from this JSON; the published version does not change until you publish.'),
    ).toBeVisible();
    await expect(dialog.getByTestId('import-preview-profiles')).toContainText('target profile “Senders” added');
    await expect(dialog.getByTestId('import-preview-compare_repos')).toContainText('langgenius/dify');
    await expect(dialog.getByTestId('import-preview-instructions')).toContainText('not in the file: unchanged');
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText(/^Configuration imported into the draft/)).toBeVisible();
    await openSection(page, 'Evaluation agent');
    await expect(page.getByLabel('Describe your product')).toHaveValue('Imported product description');
    const state = await config(page, slug);
    expect(state.draft?.project.summary).toBe('Imported product description');
    expect(state.published?.version).toBe(before);
    expect(state.profiles.some((profile) => profile.name === 'Senders')).toBe(false);
    expect(state.draft?.pending_profiles?.map((profile) => profile.name)).toEqual(['Senders']);
    await publishButton(page).click();
    await expect(page.getByText(`Version ${before + 1} published.`)).toBeVisible();
    const after = await config(page, slug);
    expect(after.published?.config.facts.some((fact) => fact.key === 'newsletter')).toBe(true);
    expect(after.profiles.filter((profile) => profile.archivedAt === null).map((profile) => profile.name)).toEqual([
      'Senders',
    ]);
    expect(after.compareRepos).toEqual(['langgenius/dify']);
  });

  test('T16.36 « Download the config » gives gitaudience-<slug>.json, to a member too; the same file with a profile description changed: the preview names it, the bar shows 1 change, the profiles are read only; the publication versions the profile without a new version of the configuration; an unchanged file is not imported; a file without an active profile lists it under « Target profiles removed »', async ({
    page,
    browser,
  }) => {
    const slug = await startFrom(page);
    await createProfile(page, slug, {
      name: 'Founders',
      description: 'Founders.',
      focus: [{ fact_key: 'roles', option_key: 'founder' }],
    });
    await createProfile(page, slug, {
      name: 'Agencies',
      description: 'Agencies.',
      focus: [{ fact_key: 'roles', option_key: 'agency' }],
    });
    const version = await publishedVersion(page, slug);
    await openInstructions(page, slug);
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('config-download').click()]);
    expect(download.suggestedFilename()).toBe(`gitaudience-${slug}.json`);
    const text = await readFile(await download.path(), 'utf8');
    const file = configExportSchema.parse(JSON.parse(text));
    expect(file.profiles.map((profile) => profile.name)).toEqual(['Founders', 'Agencies']);
    // « Import a config » opens the import straight on the file, without the prompt step.
    await page.getByTestId('config-import').click();
    const importDialog = page.getByRole('dialog', { name: 'Import a config' });
    await expect(importDialog).toBeVisible();
    await expect(importDialog.getByText('1 · Copy the prompt')).toBeHidden();
    await importDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(importDialog).toBeHidden();

    const memberTab = await memberPage(browser);
    await memberTab.goto(projectUrl(slug, '/settings/instructions'));
    const [memberDownload] = await Promise.all([
      memberTab.waitForEvent('download'),
      memberTab.getByTestId('config-download').click(),
    ]);
    expect(memberDownload.suggestedFilename()).toBe(`gitaudience-${slug}.json`);
    await memberTab.context().close();

    const check = async (json: string) => {
      await page.getByRole('button', { name: 'Configure with AI' }).click();
      const dialog = page.getByRole('dialog', { name: 'Configure with an AI' });
      await dialog.getByRole('button', { name: 'Import the config' }).click();
      await dialog.getByLabel('JSON produced by your AI').fill(json);
      await dialog.getByRole('button', { name: 'Check' }).click();
      return dialog;
    };
    let dialog = await check(text);
    await expect(dialog.getByText('This file changes nothing.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeDisabled();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

    const founders = file.profiles.filter((profile) => profile.name === 'Founders');
    dialog = await check(JSON.stringify({ ...file, profiles: founders }));
    await expect(dialog.getByTestId('import-preview-profiles')).toContainText('Target profiles removed');
    await expect(dialog.getByTestId('import-preview-profiles')).toContainText('Agencies');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

    const changed = file.profiles.map((profile) =>
      profile.name === 'Founders' ? { ...profile, description: 'Changed by the file.' } : profile,
    );
    dialog = await check(JSON.stringify({ ...file, profiles: changed }, null, 2));
    await expect(dialog.getByTestId('import-preview-profiles')).toContainText('target profile “Founders” changed');
    await expect(dialog.getByTestId('import-preview-facts')).toContainText('no change');
    await dialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(draftBar(page).getByText('1 unpublished change')).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Settings sections' })
      .getByRole('link', { name: 'Target profiles' })
      .click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/profiles$`));
    await expect(page.getByTestId('pending-profiles')).toContainText(
      'Imported target profiles: applied when the agent instructions are published.',
    );
    await expect(page.getByTestId('pending-profile-card').filter({ hasText: 'Founders' })).toContainText('changed');
    await expect(page.getByTestId('pending-profiles').getByRole('button', { name: 'Edit' })).toHaveCount(0);
    await page.getByTestId('pending-profiles').getByRole('link', { name: 'agent instructions' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/instructions$`));
    await draftBar(page).getByRole('button', { name: 'Publish the changes' }).click();
    await expect(page.getByText(`Changes published; the configuration stays at version ${version}.`)).toBeVisible();
    const after = await config(page, slug);
    expect(after.published?.version).toBe(version);
    expect(after.draft).toBeNull();
    expect(after.profiles.find((profile) => profile.name === 'Founders')).toMatchObject({
      version: 2,
      description: 'Changed by the file.',
    });
  });

  test('T16.13 the agent files: two links of the published version named <mcp_server_name>-{crawler,decider}.md; a new server name updates filenames and tools without a publication', async ({
    page,
  }) => {
    const slug = await startFrom(page);
    const version = await publishedVersion(page, slug);
    await openInstructions(page, slug);
    await openSection(page, 'Sub-agents');
    const card = page.locator('#subagents');
    await expect(card.getByText(`Published version ${version}`, { exact: true })).toBeVisible();
    const download = async (name: string): Promise<string> => {
      const link = await agentFileLink(page, name, card);
      const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
      expect(file.suggestedFilename()).toBe(name);
      const path = await file.path();
      return readFile(path, 'utf8');
    };
    const crawler = await download('gitaudience-crawler.md');
    expect(crawler).toContain('model: "sonnet"');
    expect(crawler).toContain('WebSearch');
    expect(crawler).toContain('mcp__gitaudience__save_dossier');
    const decider = await download('gitaudience-decider.md');
    expect(decider).toContain('model: "opus"');
    expect(decider).not.toContain('WebSearch');
    expect(decider).toContain('mcp__gitaudience__get_dossier');

    // Model by segments: the changed one is outlined and marked « modified », the draft banner names the next
    // version; the files keep the published version until it is published.
    const decisionModel = card.getByRole('group', { name: 'Model of the decision sub-agent' });
    await decisionModel.getByRole('button', { name: /^Sonnet/ }).click();
    await expect(decisionModel.getByRole('button', { name: /^Sonnet/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(decisionModel).toHaveAttribute('data-modified', 'true');
    const draftBanner = card.getByRole('status').filter({ hasText: 'Draft modified' });
    await expect(draftBanner).toContainText(
      `Draft modified: these settings are not in the files yet. Publish version ${version + 1}, then reinstall the files.`,
    );
    await expect(card.getByText(`Published version ${version} · draft`, { exact: true })).toBeVisible();
    expect(await download('gitaudience-decider.md')).toContain('model: "opus"');
    // « Cancel the changes » puts the published model back; the banner goes.
    await draftBanner.getByRole('button', { name: 'Cancel the changes' }).click();
    await expect(decisionModel.getByRole('button', { name: /^Opus/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(draftBanner).toHaveCount(0);

    // Rename MCP server in « Advanced » of Settings › MCP agent, then back to Agent instructions: filenames and
    // tools follow at once.
    const sections = page.getByRole('navigation', { name: 'Settings sections' });
    await sections.getByRole('link', { name: 'MCP agent' }).click();
    const mcp = page.getByRole('main');
    await expect(mcp.getByRole('heading', { name: 'MCP agent', level: 1 })).toBeVisible();
    await mcp.locator('summary', { hasText: /^Advanced$/ }).click();
    await mcp.getByLabel('MCP server name').fill('ga-prod');
    await mcp.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(
      mcp.getByText(/If you rename it, redo steps 3 and 4: re-download ga-prod-crawler\.md and ga-prod-decider\.md/),
    ).toBeVisible();
    await sections.getByRole('link', { name: /^Agent instructions/ }).click();
    await expect(page.getByRole('heading', { name: 'Agent instructions', level: 1 })).toBeVisible();
    await openSection(page, 'Sub-agents');
    await expectAgentFile(page, 'ga-prod-crawler.md', card);
    const renamedCrawler = await download('ga-prod-crawler.md');
    expect(renamedCrawler).toContain('mcp__ga-prod__save_dossier');
    expect(renamedCrawler).not.toContain('mcp__gitaudience__');
    const renamedDecider = await download('ga-prod-decider.md');
    expect(renamedDecider).toContain('mcp__ga-prod__get_dossier');
    expect(renamedDecider).toContain('model: "opus"');
    expect(projectViewSchema.parse(await (await page.request.get(projectApi(slug, ''))).json()).mcpServerName).toBe(
      'ga-prod',
    );
    expect(await publishedVersion(page, slug)).toBe(version);
  });

  test('a model changed in the draft is published from the sub-agent card; then « The models changed in version N » in Agent instructions and Settings › MCP agent until « Done », kept per version in the browser', async ({
    page,
  }) => {
    const slug = await startFrom(page);
    const version = await publishedVersion(page, slug);
    const current = (await config(page, slug)).published?.config.subagents.crawl.model;
    const target = current === 'opus' ? 'Sonnet' : 'Opus';
    await openInstructions(page, slug);
    await openSection(page, 'Sub-agents');
    const card = page.locator('#subagents');
    await card
      .getByRole('group', { name: 'Model of the crawl sub-agent' })
      .getByRole('button', { name: new RegExp(`^${target}`) })
      .click();
    const draftBanner = card.getByRole('status').filter({ hasText: 'Draft modified' });
    await draftBanner.getByRole('button', { name: `Publish version ${version + 1}` }).click();
    await expect(page.getByText(`Version ${version + 1} published.`)).toBeVisible();
    expect(await publishedVersion(page, slug)).toBe(version + 1);

    const reinstall = (scope: Page | ReturnType<Page['locator']>) =>
      scope.getByRole('alert').filter({ hasText: `The models changed in version ${version + 1}.` });
    await expect(reinstall(card)).toContainText(
      'Your installed sub-agent files still use the old settings: reinstall them, then restart your enrichment session.',
    );
    await expect(reinstall(card).getByRole('button', { name: 'Copy install command' })).toBeVisible();
    await expect(card.getByRole('status').filter({ hasText: 'Draft modified' })).toHaveCount(0);

    await page.goto(projectUrl(slug, '/settings/mcp'));
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: 'MCP agent' })).toBeVisible();
    await expect(reinstall(main)).toBeVisible();
    await reinstall(main).getByRole('button', { name: 'Done' }).click();
    await expect(reinstall(main)).toHaveCount(0);
    await page.reload();
    await expect(main.getByRole('heading', { level: 1, name: 'MCP agent' })).toBeVisible();
    await expect(reinstall(main)).toHaveCount(0);
    await openInstructions(page, slug);
    await openSection(page, 'Sub-agents');
    await expect(
      page.locator('#subagents').getByText(`Published version ${version + 1}`, { exact: true }),
    ).toBeVisible();
    await expect(reinstall(page.locator('#subagents'))).toHaveCount(0);
  });

  test('Sign out waits for the draft typed; « Discard » with an edit the server refuses; a publication refused by draft_outdated locks the form and keeps what is typed', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const slug = await startFrom(page);
    await openInstructions(page, slug);
    await openSection(page, 'Evaluation agent');

    await page.getByLabel('Describe your product').fill('Typed just before signing out.');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await asOwner(page);
    expect((await config(page, slug)).draft?.project.summary).toBe('Typed just before signing out.');

    await openInstructions(page, slug);
    await openSection(page, 'Sub-agents');
    // The server refuses the draft written (a model can no longer be typed wrong: it is chosen by segments).
    await page.route('**/api/projects/*/config/draft', (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ code: 'validation', message: 'validation' }),
          })
        : route.continue(),
    );
    const decisionModel = page.getByRole('group', { name: 'Model of the decision sub-agent' });
    await decisionModel.getByRole('button', { name: /^Sonnet/ }).click();
    await expect(page.getByText('The draft was not saved.')).toBeVisible({ timeout: 10_000 });
    await draftBar(page).getByRole('button', { name: 'Discard' }).click();
    await page.getByRole('tooltip').getByRole('button', { name: 'Discard' }).click();
    await expect(draftBar(page)).toHaveCount(0);
    await page.unroute('**/api/projects/*/config/draft');
    expect((await config(page, slug)).draft).toBeNull();
    await expect(decisionModel.getByRole('button', { name: /^Opus/ })).toHaveAttribute('aria-pressed', 'true');

    await page.route('**/api/projects/*/config/publish', (route) =>
      route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'draft_outdated', message: 'draft_outdated' }),
      }),
    );
    await openSection(page, 'Describe your product');
    await page.getByLabel('Describe your product').fill('Typed before the conflict.');
    await draftWritten(page, slug);
    await publishButton(page).click();
    await expect(
      page
        .getByRole('alert')
        .filter({ hasText: 'The draft was changed elsewhere. Reload the page before publishing.' }),
    ).toBeVisible();
    await expect(page.getByLabel('Describe your product')).toBeDisabled();
    await expect(page.getByLabel('Describe your product')).toHaveValue('Typed before the conflict.');
    await expect(publishButton(page)).toBeDisabled();
    await expect(draftBar(page).getByRole('button', { name: 'Discard' })).toBeDisabled();
    await page.unroute('**/api/projects/*/config/publish');
  });

  test('T16.26 an import whose fact keeps a published key with another type is refused at « Check », without the server; « Import » is not offered; the JSON without it passes', async ({
    page,
  }) => {
    const slug = await startFrom(page);
    const imports: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/config/draft/import')) imports.push(request.url());
    });
    const base = sampleCustomersConfig();
    const changed = {
      project: { summary: '' },
      alternatives: [],
      facts: base.facts.map((fact) =>
        fact.key === 'company_size'
          ? { key: 'company_size', label: fact.label, description: '', type: 'text', scope: 'company' }
          : fact,
      ),
    };
    await openInstructions(page, slug);
    await page.getByRole('button', { name: 'Configure with AI' }).click();
    const dialog = page.getByRole('dialog', { name: 'Configure with an AI' });
    await dialog.getByRole('button', { name: 'Import the config' }).click();
    await dialog.getByLabel('JSON produced by your AI').fill(JSON.stringify(changed));
    await dialog.getByRole('button', { name: 'Check' }).click();
    await expect(dialog.getByText('This JSON cannot be imported (1 error)')).toBeVisible();
    await expect(dialog.getByText('company_size', { exact: true })).toBeVisible();
    await expect(
      dialog.getByText('A fact that was already published keeps its type and what it is about: create another fact.'),
    ).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toHaveCount(0);
    await dialog
      .getByLabel('JSON produced by your AI')
      .fill(JSON.stringify({ ...changed, facts: changed.facts.filter((fact) => fact.key !== 'company_size') }));
    await dialog.getByRole('button', { name: 'Check' }).click();
    await expect(dialog.getByText('What the import changes')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Import', exact: true })).toBeEnabled();
    expect(imports).toEqual([]);
  });

  test('T16.28 an empty product description (« Required to publish. », « Save version N+1 » disabled with its tooltip), facts_reordered in the tooltip of the floating bar, a name taken, five active profiles, a publication that reduces a profile, the popconfirm of « Discard »', async ({
    page,
  }) => {
    const slug = await startFrom(page);
    await createProfile(page, slug, {
      name: 'Founders',
      description: '',
      focus: [{ fact_key: 'roles', option_key: 'founder' }, { fact_key: 'industry' }],
    });
    const archived = await createProfile(page, slug, {
      name: 'Old agencies',
      description: '',
      focus: [{ fact_key: 'roles' }],
    });
    const removed = await page.request.post(projectApi(slug, `/config/profiles/${archived.id}/archive`), {
      headers: ORIGIN,
    });
    expect(removed.status()).toBe(200);
    await openInstructions(page, slug);

    await openSection(page, 'Evaluation agent');
    const summary = page.getByLabel('Describe your product');
    const kept = await summary.inputValue();
    await summary.fill('');
    await expect(page.getByText('Required to publish.')).toBeVisible();
    await expect(publishButton(page)).toBeDisabled();
    await publishButton(page).locator('..').hover();
    await expect(
      page.getByRole('tooltip').filter({ hasText: 'Describe your product: required to publish.' }),
    ).toBeVisible();
    await page.mouse.move(0, 0);
    await summary.fill(kept);

    await openSection(page, 'Research agent');
    await page.getByRole('button', { name: /^Move Roles \(drag/ }).press('ArrowDown');
    await expect(draftBar(page)).toContainText('1 unpublished change');
    expect(await draftChanges(page)).toContain('facts reordered');
    await draftWritten(page, slug);

    const revision = (await config(page, slug)).profilesRevision;
    const settingsNav = page.getByRole('navigation', { name: 'Settings sections' });
    await settingsNav.getByRole('link', { name: 'Target profiles' }).click();
    await expect(page).toHaveURL(new RegExp(`/p/${slug}/settings/profiles$`));
    await page.getByRole('button', { name: '+ Add a target profile' }).click();
    const dialog = page.getByRole('dialog', { name: 'New target profile' });
    await dialog.getByLabel('Name').fill('founders');
    await dialog.getByRole('group', { name: 'Decision maker' }).getByRole('checkbox').check();
    await dialog.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(dialog.getByText('An active target profile already has this name.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect((await config(page, slug)).profilesRevision).toBe(revision);

    for (const name of ['Second', 'Third', 'Fourth', 'Fifth']) {
      await createProfile(page, slug, { name, description: '', focus: [{ fact_key: 'decision_maker' }] });
    }
    await page.reload();
    const card = await openProfile(archivedCard(page, 'Old agencies'));
    await expect(card.getByRole('button', { name: 'Reactivate' })).toBeDisabled();
    await expect(card).toContainText('5 active target profiles at most: remove one before reactivating this one.');

    await settingsNav.getByRole('link', { name: /^Agent instructions/ }).click();
    await expect(draftBar(page)).toContainText('1 unpublished change');
    await draftBar(page).getByRole('button', { name: 'Discard' }).click();
    await expect(page.getByText(/^Discard 1 change\?$/)).toBeVisible();
    await page.getByRole('button', { name: 'Keep the draft' }).click();
    expect(await draftChanges(page)).toContain('facts reordered');
    expect((await config(page, slug)).draft).not.toBeNull();

    await openSection(page, 'Research agent');
    await page.getByRole('button', { name: 'Edit Industry' }).click();
    await factDialog(page).getByRole('button', { name: 'Remove this fact' }).click();
    await factDialog(page).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect.poll(() => draftChanges(page)).toContain('fact “Industry” removed');
    await expect
      .poll(async () => (await config(page, slug)).draft?.facts.some((fact) => fact.key === 'industry'))
      .toBe(false);
    await publishButton(page).click();
    await expect(page.getByText('Target profiles updated: “Founders”.')).toBeVisible();
    await expect(draftBar(page)).toHaveCount(0);

    await settingsNav.getByRole('link', { name: 'Target profiles' }).click();
    const founders = await openProfile(profileCard(page, 'Founders'));
    await expect(founders.getByRole('group', { name: 'Roles' })).toContainText('Founder');
    await expect(founders).toContainText('1 fact');
    await expect(founders).not.toContainText('Industry');

    // « Discard » confirmed: the draft is deleted and the bar disappears.
    await settingsNav.getByRole('link', { name: /^Agent instructions/ }).click();
    await openSection(page, 'Evaluation agent');
    await page.getByLabel('Describe your product').fill(`${kept} Discarded.`);
    await draftWritten(page, slug);
    await draftBar(page).getByRole('button', { name: 'Discard' }).click();
    const confirm = page.getByRole('tooltip').filter({ hasText: /^Discard 1 change\?/ });
    await expect(confirm).toContainText('The draft is deleted; the published version does not change.');
    await confirm.getByRole('button', { name: 'Discard' }).click();
    await expect(draftBar(page)).toHaveCount(0);
    await expect.poll(async () => (await config(page, slug)).draft, { timeout: 10_000 }).toBeNull();
    await expect(page.getByLabel('Describe your product')).toHaveValue(kept);
  });
});
