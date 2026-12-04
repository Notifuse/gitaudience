import { errorCatalog } from '@gitaudience/shared';
import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { latestMessageTo, mailpit } from './mailpit.js';
import {
  agentFileLink,
  appRepo,
  BASE_URL,
  betaRepo,
  configOf,
  continueButton,
  downloadText,
  expectAgentFile,
  expectShown,
  expectStep,
  IMPORT_INVALID,
  IMPORT_VALID,
  kept,
  loadScenario,
  MEMBER_EMAIL,
  ORIGIN,
  openProfile,
  PEOPLE,
  ROOT_EMAIL,
  runFakeAgent,
  secondRepo,
  stepOf,
  writeDraftElsewhere,
} from './onboarding.js';
import { logIn, scalar } from './stack.js';

/**
 * Project creation and 8-step onboarding v17 (fiche 21, #115, #116, #117, #123)
 * on its own Docker stack started from an empty database.
 * Covers T21.5, T21.9, T21.8, T21.13, T21.15, T21.19, T21.10, T21.7, T21.25,
 * T21.21, T21.24, T21.18, T21.22, T21.2, T21.26, and T21.27.
 */

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

const IMPORT_ALT_RELYING = {
  ...IMPORT_VALID,
  facts: [
    ...IMPORT_VALID.facts,
    {
      key: 'expressed_need',
      label: 'Expressed need',
      description: 'Looking for an alternative to listed tools',
      type: 'bool',
      scope: 'person',
    },
    {
      key: 'competitor_tool',
      label: 'Competing tool used',
      description: 'Uses one of the listed alternatives',
      type: 'list',
      scope: 'company',
    },
  ],
};

test.describe('Ajout de projet et onboarding en 8 étapes (fiche 21, v17)', () => {
  test.describe.configure({ mode: 'serial' });
  let agentToken: string | undefined;

  test('T21.5 an invited member never sees project creation or an unfinished project (/projects/new and /p/:slug/onboarding)', async ({
    page,
  }) => {
    expect(scalar('SELECT count(*) FROM projects')).toBe('0');
    scalar(`INSERT INTO members (email, role) VALUES ('${MEMBER_EMAIL}', 'member') ON CONFLICT DO NOTHING`);
    await logIn(page, MEMBER_EMAIL);
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText('No project is ready yet')).toBeVisible();
    await page.goto('/projects/new');
    await expect(page).toHaveURL(/\/$/);
    // No About page any more (#131): without a usable project, /settings/about leads to /settings/github.
    await page.goto('/settings/about');
    await expect(page).toHaveURL(/\/settings\/github$/);
  });

  test('T21.9 first launch: ROOT_EMAIL signs in via Mailpit and lands on /projects/new (step 1) with EN|FR header, initial focus, and only the App creation form', async ({
    page,
  }) => {
    const before = await mailpit.count();
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel('Email address').fill(ROOT_EMAIL);
    await page.getByRole('button', { name: 'Send a code' }).click();
    await expect(page.getByText(`If this address has access, a code has been sent to ${ROOT_EMAIL}.`)).toBeVisible();
    const code = (await latestMessageTo(ROOT_EMAIL, before)).text.match(/\b(\d{6})\b/)?.[1];
    expect(code).toMatch(/^\d{6}$/);
    // Typing the 6th digit auto-submits the login code.
    await page.getByLabel('Digit 1').focus();
    await page.keyboard.type(code ?? '');
    await expectStep(page, 1, 'Choose a public GitHub repository');

    const langSwitch = page.getByTestId('language-switch');
    await expect(langSwitch).toBeVisible();
    await expect(langSwitch).toContainText('EN');
    await expect(page.getByText(`Logged in: ${ROOT_EMAIL}`)).toBeVisible();
    await expect(page.getByLabel('Public repository (owner/name or GitHub URL)')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Create GitHub App on GitHub' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create project and continue' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Previous' })).toHaveCount(0);
  });

  test('T21.13 GitHub installation returns: installed=1/0 without ready App sets no marker and strips installed from URL', async ({
    page,
  }) => {
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 1, 'Choose a public GitHub repository');

    for (const address of ['/projects/new?installed=1', '/projects/new?installed=0']) {
      await page.goto(address);
      await expectStep(page, 1, 'Choose a public GitHub repository');
      await expect(page).toHaveURL(/\/projects\/new$/);
      await expect(page.getByText('Reading your GitHub App installation…')).toHaveCount(0);
      expect(await page.evaluate(() => localStorage.getItem('gitaudience.installPending'))).toBeNull();
    }
  });

  test('T21.26 step 1 input validation: invalid repo names (acme, non-GitHub URL, extra path) show inline error without API request', async ({
    page,
  }) => {
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 1, 'Choose a public GitHub repository');

    const sent: unknown[] = [];
    await page.route('**/api/github/apps/manifest', async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({ status: 500, body: '{}' });
    });
    const field = page.getByLabel('Public repository (owner/name or GitHub URL)');
    const createBtn = page.getByRole('button', { name: 'Create GitHub App on GitHub' });
    for (const bad of ['acme', 'https://gitlab.com/acme/app', 'acme/app/extra']) {
      await field.fill(bad);
      await createBtn.click();
      await expect(page.getByText('Enter owner/name or the GitHub address of the repository.')).toBeVisible();
      await expect(field).toHaveAttribute('aria-invalid', 'true');
    }
    expect(sent).toEqual([]);
    await page.unroute('**/api/github/apps/manifest');
  });

  test('T21.9 while the App of an account is exchanging, « Creating the GitHub App for acme… » replaces the form and the pending install block waits, without top banner; when the App turns failed, the form is back with « GitHub did not create the App. »; ?error=github_app_exchange_in_progress shows no failure banner, another code its message', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const app = { owner: 'acme', owner_id: 900_001, repositories: [appRepo] };
    await loadScenario({ app });
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 1, 'Choose a public GitHub repository');

    // Every conversion of the manifest code fails (3 attempts, 30 s apart): the App stays `exchanging`, then `failed`.
    // The manifest form posted to fake-github answers a redirect carrying the code (redirects are not routed: the
    // form post is, and its 302 is read here before the browser follows it).
    await page.route(/\/settings\/apps\/new/, async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      const code = new URL(response.headers().location ?? 'http://x/').searchParams.get('code') ?? '';
      await loadScenario({
        app,
        rest: [{ method: 'POST', path: `/app-manifests/${code}/conversions`, status: 502, body: { message: 'down' } }],
      });
      await route.fulfill({ response });
    });
    // The click keeps the button loading and disabled until the departure to GitHub.
    let release: () => void = () => undefined;
    const held = new Promise<void>((done) => {
      release = done;
    });
    await page.route('**/api/github/apps/manifest', async (route) => {
      await held;
      await route.continue();
    });
    const field = page.getByLabel('Public repository (owner/name or GitHub URL)');
    const createBtn = page.getByRole('button', { name: 'Create GitHub App on GitHub' });
    await field.fill('acme/app');
    await createBtn.click();
    await expect(createBtn).toBeDisabled();
    release();

    await expect(page.getByText('Creating the GitHub App for acme…')).toBeVisible({ timeout: 30_000 });
    await expect(page).toHaveURL(/\/projects\/new/);
    await expect(field).toHaveCount(0);
    await expect(page.getByRole('heading', { name: /Install the GitHub App for acme/ })).toBeVisible();
    await expect(page.getByText('Available as soon as the GitHub App is created.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Install on GitHub/ })).toBeDisabled();
    await expect(page.getByText('GitHub did not finish connecting the App. Try again below.')).toHaveCount(0);
    await expect(page.getByText('GitHub did not create the App.')).toHaveCount(0);

    // Failed: the pending install block goes away and the form is active again.
    await expect(page.getByText('GitHub did not create the App.')).toBeVisible({ timeout: 120_000 });
    await expect(page.getByText('Available as soon as the GitHub App is created.')).toHaveCount(0);
    await expect(page.getByText('Creating the GitHub App for acme…')).toHaveCount(0);
    await expect(field).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Create GitHub App on GitHub' })).toBeVisible();
    await page.unroute(/\/settings\/apps\/new/);
    await page.unroute('**/api/github/apps/manifest');

    // Returns from GitHub: exchange in progress gives no failure banner, another code its localized message.
    await page.goto('/projects/new?error=github_app_exchange_in_progress');
    await expectStep(page, 1, 'Choose a public GitHub repository');
    await expect(page.getByText('GitHub did not finish connecting the App. Try again below.')).toHaveCount(0);
    await expect(page.getByText(errorCatalog.github_app_exchange_in_progress.message.en)).toHaveCount(0);
    await page.goto('/projects/new?error=github_app_already_connected');
    await expect(page.getByText(errorCatalog.github_app_already_connected.message.en)).toBeVisible();
    await loadScenario({ app });
  });

  test('T21.8 step 1 (/projects/new): owner_type organization vs user sent, installed=1 on ready App shows pending indicator until installation read, All repositories refused keeping localStorage', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await loadScenario({
      app: {
        owner: 'acme',
        owner_id: 900_001,
        repositories: [appRepo],
        installations: [{ id: 9001, account: 'acme', repository_selection: 'all', repositories: ['acme/app'] }],
      },
    });
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 1, 'Choose a public GitHub repository');

    const sent: unknown[] = [];
    await page.route('**/api/github/apps/manifest', async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fulfill({ status: 500, body: '{}' });
    });
    const field = page.getByLabel('Public repository (owner/name or GitHub URL)');
    const createBtn = page.getByRole('button', { name: 'Create GitHub App on GitHub' });

    // owner_type = organization vs user sent to /api/github/apps/manifest.
    await field.fill('acme/other');
    await createBtn.click();
    await page.getByText('Personal GitHub account', { exact: true }).click();
    await createBtn.click();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent.map((body) => (body as { owner_type?: string }).owner_type)).toEqual(['organization', 'user']);
    await page.unroute('**/api/github/apps/manifest');
    await page.getByText('GitHub organization', { exact: true }).click();

    // Create App on acme, test T21.13 `installed=1` while ready without installation, then test "All repositories" refusal.
    await field.fill('acme/app');
    await createBtn.click();
    await expect(page.getByRole('link', { name: 'Install on GitHub' })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Reading your GitHub App installation…')).toHaveCount(0);

    // T21.13: return with installed=1 on ready App without installation shows loader, strips installed, survives reload.
    await page.goto('/projects/new?installed=1');
    await expect(page).toHaveURL(/\/projects\/new$/);
    await expect(page.getByText('Reading your GitHub App installation…')).toBeVisible();
    await page.reload();
    await expect(page.getByText('Reading your GitHub App installation…')).toBeVisible();

    // Install with "All repositories": refused, warning + fix link shown, localStorage kept, loader gone.
    await page.getByRole('link', { name: 'Install on GitHub' }).click();
    await expect(page.getByText('The App for acme is installed on “All repositories”.')).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByRole('link', { name: 'Fix the installation on GitHub' })).toBeVisible();
    await expect(page.getByText('Reading your GitHub App installation…')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('gitaudience.installPending'))).toBeNull();
    expect(await kept(page)).toContain('acme/app');
    expect(scalar('SELECT count(*) FROM projects')).toBe('0');

    // Disconnect via Settings › GitHub Apps, then connect with 10 repos (1 private + 9 public) for T21.15.
    await page.goto('/settings/github');
    const row = page.getByRole('row', { name: /acme/ });
    await row.getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByText('No GitHub App connected yet.')).toBeVisible();
  });

  test('T21.15 step 1 with 10 granted repos (including private and 0-stargazer): filter, scrolling, link under list, disabled repos, manual refresh (0 → 1 star), case-insensitive pre-selection and project creation with immediate sync', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const makeTenRepos = (lib7Stars: number) => [
      appRepo,
      secondRepo,
      { id: 199, full_name: 'acme/secret', private: true, description: 'Private repo', stargazers_count: 5 },
      ...Array.from({ length: 7 }, (_, index) => ({
        id: 101 + index,
        full_name: `acme/lib-${index + 1}`,
        description: `Library ${index + 1}`,
        stargazers_count: index === 6 ? lib7Stars : 1,
      })),
    ];
    await loadScenario({
      app: {
        owner: 'acme',
        owner_id: 900_001,
        repositories: makeTenRepos(0),
      },
    });
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 1, 'Choose a public GitHub repository');

    await page.getByLabel('Public repository (owner/name or GitHub URL)').fill('ACME/App');
    await page.getByRole('button', { name: 'Create GitHub App on GitHub' }).click();
    await expect(page.getByRole('link', { name: 'Install on GitHub' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('link', { name: 'Install on GitHub' }).click();

    const list = page.getByTestId('granted-repos');
    const filter = page.getByLabel('Filter repositories');
    await expect(filter).toBeVisible({ timeout: 30_000 });
    await expect(list.getByRole('radio')).toHaveCount(10);
    await expect(list).toHaveCSS('overflow-y', 'auto');
    await expect(page.getByRole('link', { name: 'Add or remove repos on GitHub' })).toBeVisible();

    // Case-insensitive pre-selection of acme/app at top of list; private and 0-stargazer repos disabled with pills.
    await expect(list.getByRole('radio').first()).toBeChecked();
    await expect(list.getByRole('radio', { name: /acme\/secret/ })).toBeDisabled();
    await expect(list.getByText('Private (not supported)')).toBeVisible();
    await expect(list.getByRole('radio', { name: /acme\/lib-7/ })).toBeDisabled();
    await expect(list.getByText('No stargazers')).toBeVisible();

    // Update fake GitHub so acme/lib-7 now has 1 stargazer, click « Refresh from GitHub » → 202 and live update enables it.
    const updatedRepos = makeTenRepos(1);
    await loadScenario({
      app: {
        owner: 'acme',
        owner_id: 900_001,
        installations: [
          {
            id: 7777,
            account: 'acme',
            account_id: 900_001,
            repository_selection: 'selected',
            repositories: updatedRepos.map((repo) => repo.full_name),
          },
        ],
        repositories: updatedRepos,
      },
    });
    const [refreshResp] = await Promise.all([
      page.waitForResponse(
        (resp) => resp.url().endsWith('/api/github/apps/refresh') && resp.request().method() === 'POST',
      ),
      page.getByRole('button', { name: 'Refresh from GitHub' }).click(),
    ]);
    expect(refreshResp.status()).toBe(202);
    await expect(list.getByRole('radio', { name: /acme\/lib-7/ })).toBeEnabled({ timeout: 20_000 });
    await expect(list.getByText('No stargazers')).toHaveCount(0);

    // Filter with no match, then filter hiding selected repo (Create button remains enabled).
    await filter.fill('zzz');
    await expect(page.getByText('No repository matches this filter.')).toBeVisible();
    await filter.fill('lib');
    await expect(list.getByRole('radio')).toHaveCount(7);
    await expect(page.getByRole('button', { name: 'Create project and continue' })).toBeEnabled();
    await filter.fill('');

    // Create project -> step 2 on /p/app/onboarding, immediate own_repo sync queued.
    await page.getByRole('button', { name: 'Create project and continue' }).click();
    await expectStep(page, 2, 'Configure with your AI', 'app');
    await expect
      .poll(() => scalar(`SELECT count(*) FROM sync_runs WHERE kind = 'own_repo'`), { timeout: 30_000 })
      .not.toBe('0');

    // Member still cannot see the unfinished project (T21.5).
    const browserInstance = page.context().browser();
    if (browserInstance === null) throw new Error('missing browser instance');
    const memberCtx = await browserInstance.newContext({ baseURL: BASE_URL });
    const memberPage = await memberCtx.newPage();
    await logIn(memberPage, MEMBER_EMAIL);
    const res = await memberPage.request.get('/api/projects/app');
    expect(res.status()).toBe(404);
    await memberPage.goto('/p/app/onboarding');
    await expect(memberPage).toHaveURL(/\/$/);
    await memberCtx.close();
  });

  test('T21.19 step 2 mandatory AI config: cumulative goals update prompt with gitaudience-app.txt, file upload (.txt & .json) and paste, path errors, preview with compare_repos, no strategy grid or skip button', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 2, 'Configure with your AI', 'app');

    // No skip button, no strategy cards.
    await expect(page.getByRole('button', { name: /Skip/i })).toHaveCount(0);
    await expect(page.getByText(/Feeling lazy/i)).toHaveCount(0);

    // No goal is checked by default: the prompt, the import section and the Import button stay hidden.
    await expect(page.getByLabel('Find customers')).not.toBeChecked();
    await expect(page.getByRole('button', { name: 'Copy prompt' })).toHaveCount(0);
    await expect(page.getByTestId('ai-import-prompt')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Import and continue' })).toHaveCount(0);

    // Checking 2 goals (customers + community) updates live prompt with both goals + gitaudience-app.txt.
    await page.getByLabel('Find customers').check();
    await page.getByLabel('Build a community').check();
    const prompt = page.getByTestId('ai-import-prompt');
    await expect(prompt).toHaveValue(/acme\/app/);
    await expect(prompt).toHaveValue(/gitaudience-app\.txt/);
    await expect(prompt).toHaveValue(/customers|Find customers/i);
    await expect(prompt).toHaveValue(/community|Build a community/i);

    // Copy prompt.
    await page.getByRole('button', { name: 'Copy prompt' }).click();
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(String(await page.evaluate('navigator.clipboard.readText()'))).toContain('gitaudience-app.txt');

    // Invalid JSON text and schema errors per path.
    const textarea = page.getByLabel('Configuration JSON');
    await textarea.fill('Not valid JSON at all');
    await expect(page.getByText('The JSON has errors:')).toBeVisible();
    await textarea.fill(JSON.stringify(IMPORT_INVALID));
    for (const path of ['facts[0].type', 'facts[1].options', 'profiles[0].focus']) {
      await expect(page.locator('code', { hasText: path })).toBeVisible();
    }
    await expect(page.getByRole('button', { name: 'Import and continue' })).toBeDisabled();

    // Upload a .txt file via hidden input, then a .json file with alternative-relying facts.
    const fileInput = page.locator('input[type="file"]');
    await fileInput.setInputFiles({
      name: 'gitaudience-app.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(JSON.stringify(IMPORT_VALID), 'utf8'),
    });
    await expect(page.getByTestId('ai-import-preview')).toContainText('3 facts');
    await expect(page.getByTestId('ai-import-preview')).toContainText('compared repos');

    await fileInput.setInputFiles({
      name: 'gitaudience-app.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(IMPORT_ALT_RELYING), 'utf8'),
    });
    await expect(page.getByTestId('ai-import-preview')).toContainText('5 facts');
    await expect(page.getByTestId('ai-import-preview')).toContainText('2 target profiles');

    await page.getByRole('button', { name: 'Import and continue' }).click();
    await expectStep(page, 3, 'Compared repos', 'app');
    expect(scalar(`SELECT ai_goals FROM projects WHERE slug = 'app'`)).toBe('{customers,community}');
    expect(scalar('SELECT count(*) FROM config_versions')).toBe('0');
  });

  test('T21.10 & T21.26 step 3 Compared repos: imported compare_repo visible, invalid & own repo refused, remove & re-add by URL, reload stays at step 3', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 3, 'Compared repos', 'app');
    await expect(page.getByText('knadh/listmonk', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(continueButton(page)).toBeVisible();

    const field = page.getByLabel('Repository to compare');
    const add = page.getByRole('button', { name: 'Add', exact: true });
    let posted = 0;
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/compare-repos')) posted += 1;
    });
    for (const bad of ['acme', 'https://gitlab.com/knadh/listmonk']) {
      await field.fill(bad);
      await add.click();
      await expect(page.getByText('Enter owner/name or the GitHub address of the repository.')).toBeVisible();
    }
    expect(posted).toBe(0);

    // Project's own repo -> repo_already_project refusal.
    await field.fill('acme/app');
    await add.click();
    await expect(page.getByRole('alert')).toBeVisible({ timeout: 10_000 });

    // Remove knadh/listmonk -> button becomes "Skip this step".
    await page.getByRole('button', { name: 'Remove knadh/listmonk' }).click();
    await page
      .getByRole('tooltip')
      .filter({ hasText: 'Remove knadh/listmonk?' })
      .getByRole('button', { name: 'Remove' })
      .click();
    await expect(page.getByText('No compared repository added yet (optional).')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Skip this step' })).toBeVisible();

    // Add back by GitHub URL -> button becomes "Continue", survives reload.
    await field.fill('https://github.com/knadh/listmonk');
    await add.click();
    await expect(page.getByText('knadh/listmonk', { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.reload();
    await expectStep(page, 3, 'Compared repos', 'app');

    // Wait for own_repo first pass to settle stargazers before moving on.
    await expect
      .poll(() => Number(scalar('SELECT count(*) FROM people WHERE in_audience')), { timeout: 60_000 })
      .toBe(PEOPLE);

    await continueButton(page).click();
    await expectStep(page, 4, 'Research', 'app');
  });

  test('T21.7 & T21.25 step 4 Research: single alternatives list (#151), alert when alternatives removed, duplicate refused, draft_outdated never overwrites', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 4, 'Research', 'app');

    for (const name of ['Mailchimp', 'Brevo', 'Listmonk']) {
      await page.getByRole('button', { name: `Remove ${name}` }).click();
    }
    await expect(page.getByText(/Facts relying on alternatives/)).toBeVisible();

    const altRegion = page.getByRole('region', { name: 'Alternatives', exact: true });
    await altRegion.getByLabel('New alternative').fill('Listmonk');
    await altRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText(/Facts relying on alternatives/)).toHaveCount(0);
    await expect
      .poll(async () => (await configOf(page, 'app')).draft?.alternatives, { timeout: 10_000 })
      .toEqual(['Listmonk']);

    // Duplicate alternative refused.
    await altRegion.getByLabel('New alternative').fill('listmonk');
    await altRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(altRegion.getByLabel('New alternative')).toHaveAttribute('aria-invalid', 'true');

    // T21.25: draft modified in another tab -> next edit refused with Reload the page, nothing overwritten.
    await writeDraftElsewhere(page, 'app', (draft) => ({
      ...draft,
      alternatives: ['Elsewhere', 'Listmonk'],
    }));
    await altRegion.getByLabel('New alternative').fill('Postmark');
    await altRegion.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('The configuration was changed in another tab. Reload the page.')).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByRole('button', { name: 'Reload the page' })).toBeVisible();
    expect((await configOf(page, 'app')).draft?.alternatives).toEqual(['Elsewhere', 'Listmonk']);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Remove Elsewhere' })).toBeVisible();
    await continueButton(page).click();
    await expectStep(page, 5, 'Evaluation', 'app');
  });

  test('T21.7 & T21.21 & T21.26 step 5 Evaluation: product summary required, profile modal validation (empty, duplicate, whole-fact toggle, max 5), orphan profile blocks Continue, zero-fact card links back to step 4', async ({
    page,
  }) => {
    test.setTimeout(150_000);
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 5, 'Evaluation', 'app');

    // Reload preserves summary, profiles, and instructions (T21.7).
    await page.reload();
    await expectStep(page, 5, 'Evaluation', 'app');
    const summary = page.getByLabel('Describe your product');
    await expect(summary).toHaveValue('Open-source emailing platform');
    await expect(page.getByTestId('profile-card')).toHaveCount(2);

    // Empty summary blocks Continue with message + focus (T21.7).
    await summary.fill('   ');
    await continueButton(page).click();
    await expect(page.getByText('Describe your product to continue.')).toBeVisible();
    await expect(summary).toBeFocused();
    await expect(summary).toHaveAttribute('aria-invalid', 'true');
    expect(stepOf('app')).toBe('5');
    await summary.fill('Open-source emailing platform');

    // Profile modal validation: empty name/focus, duplicate name (T21.26), whole-fact unchecks options, 5 profiles max (T21.21).
    await page.getByRole('button', { name: '+ Add a target profile' }).click();
    const modal = page.getByRole('dialog', { name: 'New target profile' });
    await modal.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(modal.getByText('Give this profile a name.')).toBeVisible();
    await expect(modal.getByText(/Choose at least one fact or value/)).toBeVisible();

    await modal.getByLabel('Name').fill('  AGENCIES  ');
    await expect(modal.getByText('Another target profile already has this name.')).toBeVisible();
    await expect(modal.getByRole('button', { name: 'Add', exact: true })).toBeDisabled();

    await modal.getByLabel('Name').fill('Senior developers');
    const roles = modal.getByRole('group', { name: 'Roles' });
    await roles.getByRole('checkbox', { name: 'Founder' }).check();
    await roles.getByRole('checkbox', { name: 'Agency' }).check();
    await roles.getByRole('checkbox', { name: 'Roles', exact: true }).check();
    await expect(roles.getByRole('checkbox', { name: 'Founder' })).not.toBeChecked();
    await expect(roles.getByRole('checkbox', { name: 'Agency' })).not.toBeChecked();
    await modal.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByTestId('profile-card')).toHaveCount(3);

    for (const name of ['Profile four', 'Profile five']) {
      await page.getByRole('button', { name: '+ Add a target profile' }).click();
      const another = page.getByRole('dialog', { name: 'New target profile' });
      await another.getByLabel('Name').fill(name);
      await another.getByRole('group', { name: 'Decision maker' }).getByRole('checkbox').check();
      await another.getByRole('button', { name: 'Add', exact: true }).click();
    }
    await expect(page.getByTestId('profile-card')).toHaveCount(5);
    await expect(page.getByRole('button', { name: '+ Add a target profile' })).toHaveCount(0);

    for (const name of ['Profile five', 'Profile four', 'Senior developers']) {
      const card = await openProfile(page.getByTestId('profile-card').filter({ hasText: name }));
      await card.getByRole('button', { name: 'Remove' }).click();
      await page
        .getByRole('tooltip')
        .filter({ hasText: `Remove ${name}?` })
        .getByRole('button', { name: 'Remove' })
        .click();
    }
    await expect(page.getByTestId('profile-card')).toHaveCount(2);

    // Removing all facts cited by "Agencies" at step 4 makes it orphan at step 5 and disables Continue.
    await page.getByRole('button', { name: 'Previous' }).click();
    await expectShown(page, 4);
    for (const label of ['Roles', 'Sends newsletters']) {
      await page.getByRole('button', { name: `Edit ${label}` }).click();
      const factModal = page.getByRole('dialog', { name: 'Edit the fact' });
      await factModal.getByRole('button', { name: 'Remove this fact' }).click();
      await factModal.getByRole('button', { name: 'Remove', exact: true }).click();
    }
    await continueButton(page).click();
    await expectShown(page, 5);
    const orphan = await openProfile(page.getByTestId('profile-card').filter({ hasText: 'Agencies' }));
    await expect(orphan).toContainText('0 facts');
    await expect(orphan.getByText('This profile has no fact: choose at least one, or remove it.')).toBeVisible();
    await expect(continueButton(page)).toBeDisabled();

    // Fix orphan profile -> Continue enabled again.
    await orphan.getByRole('button', { name: 'Edit' }).click();
    const edit = page.getByRole('dialog', { name: 'Edit the target profile' });
    await edit.getByRole('group', { name: 'Decision maker' }).getByRole('checkbox').check();
    await edit.getByRole('button', { name: 'Save' }).click();
    await expect(continueButton(page)).toBeEnabled();

    // Zero facts -> "No fact for now" card with "Add a fact" button opening step 4.
    const backup = await configOf(page, 'app');
    await writeDraftElsewhere(page, 'app', (draft) => ({ ...draft, facts: [], draft_profiles: [] }));
    await page.reload();
    await expectStep(page, 5, 'Evaluation', 'app');
    await expect(page.getByText('No fact for now', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '+ Add a target profile' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Add a fact', exact: true }).click();
    await expectShown(page, 4);

    // Restore valid draft and advance to step 6.
    if (backup.draft === null) throw new Error('missing backup draft');
    const restoredDraft = backup.draft;
    await writeDraftElsewhere(page, 'app', () => ({
      ...restoredDraft,
      facts: IMPORT_VALID.facts,
      draft_profiles: IMPORT_VALID.profiles,
    }));
    await page.reload();
    await expectStep(page, 5, 'Evaluation', 'app');
    await continueButton(page).click();
    await expectStep(page, 6, 'Connect your MCP agent', 'app');
  });

  test('T21.24 step 6 publish refusals: empty summary (no API call, Go back to step 5), profile_without_facts, draft_outdated, no_draft; step stays 6', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 6, 'Connect your MCP agent', 'app');

    const publishBtn = page.getByRole('button', { name: 'Publish configuration and start sync' });
    let publishCalls = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/onboarding/publish')) publishCalls += 1;
    });

    // Empty product summary detected locally without API call; "Go back to step 5" opens step 5 with error.
    await page.getByRole('button', { name: 'Previous' }).click();
    await page.getByLabel('Describe your product').fill('');
    await page
      .getByRole('navigation', { name: 'Setup steps' })
      .getByRole('button', { name: /MCP agent/ })
      .click();
    await publishBtn.click();
    await expect(page.getByText('The product description is empty: complete it at step 5.')).toBeVisible();
    expect(publishCalls).toBe(0);
    await page.getByRole('button', { name: 'Go back to step 5' }).click();
    await expectShown(page, 5);
    await expect(page.getByText('Describe your product to continue.')).toBeVisible();
    await page.getByLabel('Describe your product').fill('Open-source emailing platform');
    await continueButton(page).click();
    await expectStep(page, 6, 'Connect your MCP agent', 'app');

    // draft_outdated -> "The configuration was not published." + Reload the page.
    await writeDraftElsewhere(page, 'app', (draft) => draft);
    await publishBtn.click();
    await expect(page.getByText('The configuration was not published.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reload the page' })).toBeVisible();
    expect(stepOf('app')).toBe('6');
    expect(scalar('SELECT count(*) FROM config_versions')).toBe('0');
    await page.getByRole('button', { name: 'Reload the page' }).click();
    await expectStep(page, 6, 'Connect your MCP agent', 'app');

    // no_draft -> "The configuration was not published.", step stays 6; restore draft afterward.
    const saved = await configOf(page, 'app');
    scalar(`UPDATE projects SET config_draft = NULL WHERE slug = 'app'`);
    await publishBtn.click();
    await expect(page.getByText('The configuration was not published.')).toBeVisible();
    expect(stepOf('app')).toBe('6');
    const restored = await page.request.put('/api/projects/app/config/draft', {
      headers: ORIGIN,
      data: { ...saved.draft, draft_revision: (await configOf(page, 'app')).draftRevision },
    });
    expect(restored.status()).toBe(200);
    await page.reload();
    await expectStep(page, 6, 'Connect your MCP agent', 'app');
  });

  test('T21.18 & T21.2 step 6 MCP agent: default gitaudience-app, invalid names (space, __, 57 chars) blocked, rename to ga-prod, token create/regenerate, /mcp marks connected without subagent tools, drawer, Back/reload does not regress, publish -> step 7', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 6, 'Connect your MCP agent', 'app');

    // T21.2: going back to step 3 then reloading returns to step 6; continuing from step 3 does not regress 6.
    await page
      .getByRole('navigation', { name: 'Setup steps' })
      .getByRole('button', { name: /Compared repos/ })
      .click();
    await expectShown(page, 3);
    await continueButton(page).click();
    await expectShown(page, 4);
    expect(stepOf('app')).toBe('6');
    await page.reload();
    await expectStep(page, 6, 'Connect your MCP agent', 'app');

    // No launch prompt at step 6 (it comes at step 7, once the configuration is published).
    await expect(
      page.getByText(
        'Your MCP agent (Claude Code, Codex or Antigravity) connects to this project to enrich stargazers locally. The launch prompt comes at step 7, once the configuration is published.',
      ),
    ).toBeVisible();
    await expect(page.getByTestId('mcp-launch-prompt')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Copy prompt' })).toHaveCount(0);
    await expect(page.getByText('Recommended · isolated')).toHaveCount(0);

    // Before creating an agent token, the connection command block is hidden.
    await expect(page.getByTestId('mcp-command')).toHaveCount(0);

    // MCP server name validation & rename.
    const nameInput = page.locator('#onb-mcp-server-name');
    await expect(nameInput).toHaveValue('gitaudience-app');
    for (const bad of ['ga prod', 'a__b', 'a'.repeat(57)]) {
      await nameInput.fill(bad);
      await expect(nameInput).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByRole('button', { name: 'Copy install command' })).toBeDisabled();
    }
    await nameInput.fill('ga-prod');
    await page.getByRole('button', { name: 'Save name' }).click();
    await expect
      .poll(() => scalar(`SELECT mcp_server_name FROM projects WHERE slug = 'app'`), { timeout: 10_000 })
      .toBe('ga-prod');
    await expectAgentFile(page, 'ga-prod-crawler.md');

    // Token creation reveals the connection command block, copy, regenerate.
    await expect(page.getByTestId('mcp-command')).toHaveCount(0);
    await page.getByRole('button', { name: 'Create an agent token' }).click();
    const command = page.getByTestId('mcp-command');
    await expect(command).toContainText(`claude mcp add -s user --transport http ga-prod ${BASE_URL}/mcp`);
    // An existing entry (rotation, older setup) is removed first, never by a combined command (#139).
    await expect(page.getByTestId('mcp-remove-help')).toContainText('claude mcp remove -s user ga-prod');
    await expect(page.getByTestId('mcp-remove-help')).toContainText('claude mcp remove -s local ga-prod');
    await expect(page.getByText('Waiting for the agent')).toBeVisible();
    await page.getByRole('button', { name: 'Copy command' }).click();
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
    const first = (await command.textContent())?.match(/Bearer (ga_live_[A-Za-z0-9_-]+)/)?.[1];
    expect(first).toBeDefined();

    await page.getByRole('button', { name: 'Regenerate token' }).click();
    await expect(command).not.toContainText(first ?? '');
    const token = (await command.textContent())?.match(/Bearer (ga_live_[A-Za-z0-9_-]+)/)?.[1];
    expect(token).toBeDefined();
    agentToken = token;
    expect(scalar(`SELECT count(*) FROM api_tokens WHERE scope = 'agent' AND revoked_at IS NULL`)).toBe('1');

    // Call /mcp -> marks token used -> "✓ Connected" & "Agent connected" without subagent tool banners.
    const init = await fetch(`${BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } },
      }),
    });
    expect(init.status).toBe(200);
    await expect(page.getByText('✓ Connected')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Agent connected: your agent reached GitAudience.')).toBeVisible();
    await expect(
      page.getByText(/MCP tools verified|Sub-agent tools verified|Your agent is connected in fallback mode\./),
    ).toHaveCount(0);

    // Subagents drawer writes subagents to draft.
    await page.getByRole('button', { name: 'Sub-agent settings' }).click();
    const drawer = page.getByRole('dialog', { name: 'Sub-agent settings' });
    // People in parallel: a counter bounded from 1 to 10.
    const parallel = drawer.getByRole('group', { name: 'People in parallel' });
    const fewer = drawer.getByRole('button', { name: 'Fewer people in parallel' });
    const more = drawer.getByRole('button', { name: 'More people in parallel' });
    while (await fewer.isEnabled()) await fewer.click();
    await expect(parallel.locator('output')).toHaveText('1');
    for (let count = 1; count < 10; count += 1) await more.click();
    await expect(parallel.locator('output')).toHaveText('10');
    await expect(more).toBeDisabled();
    for (let count = 10; count > 3; count -= 1) await fewer.click();
    await expect(parallel.locator('output')).toHaveText('3');
    // Model by segments from the catalog of Claude Code, the recommended one marked.
    const crawlModel = drawer.getByRole('group', { name: 'Model of the crawl sub-agent' });
    const sonnet = crawlModel.getByRole('button', { name: /^Sonnet/ });
    await expect(sonnet).toHaveAttribute('aria-pressed', 'true');
    await expect(sonnet).toHaveAttribute('data-recommended', 'true');
    await expect(drawer.getByText('Recommended: Sonnet · medium')).toBeVisible();
    await crawlModel.getByRole('button', { name: /^Opus/ }).click();
    await drawer.getByRole('button', { name: 'Save' }).click();
    await expect
      .poll(async () => (await configOf(page, 'app')).draft?.subagents, { timeout: 10_000 })
      .toMatchObject({ crawl: { model: 'opus' }, parallel: 3 });

    // Still no launch prompt once connected, before publication.
    await expect(page.getByTestId('mcp-launch-prompt')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Copy prompt' })).toHaveCount(0);

    // Publish config v1 -> step 7.
    await page.getByRole('button', { name: 'Publish configuration and start sync' }).click();
    await expectStep(page, 7, 'Calibration', 'app');
    const state = await configOf(page, 'app');
    expect(state.published?.version).toBe(1);
    expect(state.draft).toBeNull();
    expect(scalar('SELECT count(*) FROM target_profiles')).toBe('2');
  });

  test('T21.22 & T21.2 steps 7 and 8: Calibration (own_repo + live calibration bar, no starred lists bar or limit card, Continue disabled at N = 0 and refused by API, step 6 reopenable via Previous or nav without republishing, enabled after fake agent processes 1st person, nav blocks 1..5), step 8 pre-checked from goals, toggle writes projects.highlighted_reports, Previous to 7 does not regress, Open the dashboard writes 9', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await logIn(page, ROOT_EMAIL);
    await expectStep(page, 7, 'Calibration', 'app');
    const step7Nav = page
      .getByRole('navigation', { name: 'Setup steps' })
      .getByRole('button')
      .filter({ hasNotText: 'Delete this project' });
    await expect(step7Nav).toHaveCount(1);
    await expect(step7Nav.first()).toContainText('MCP agent');

    // Previous on step 7 reopens step 6 (MCP agent) without regressing onboarding_step; step 6 after publish has no Previous and Continue returns to 7 without republishing.
    let latePublishCalls = 0;
    page.on('request', (request) => {
      if (request.url().endsWith('/onboarding/publish')) latePublishCalls += 1;
    });
    await page.getByRole('button', { name: 'Previous', exact: true }).click();
    await expectStep(page, 6, 'Connect your MCP agent', 'app', 7);
    await expect(page.getByRole('button', { name: 'Previous', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Publish configuration and start sync' })).toHaveCount(0);
    await expectAgentFile(page, 'ga-prod-crawler.md');
    // Step 6 reopened after publication: still no launch prompt.
    await expect(page.getByTestId('mcp-launch-prompt')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Copy prompt' })).toHaveCount(0);

    // Switching MCP client after publication warns about draft recalibration, updates generated files, and a round-trip back to Claude drops the draft and restores Claude models without republishing or regressing.
    await page.getByRole('tab', { name: 'Codex' }).click();
    const codexDialog = page.getByRole('dialog');
    await expect(codexDialog).toContainText(
      'resets the crawler and decider models and effort in your configuration draft',
    );
    await codexDialog.getByRole('button', { name: 'Switch to Codex' }).click();
    await expect(codexDialog).toBeHidden();
    const codexCrawlerLink = await agentFileLink(page, 'ga-prod-crawler.toml');
    expect(await downloadText(page, codexCrawlerLink)).toContain('gpt-6.2-sol');
    const afterCodex = await configOf(page, 'app');
    expect(afterCodex.draft?.subagents.crawl.model).toBe('gpt-6.2-sol');
    expect(afterCodex.published?.version).toBe(1);
    expect(stepOf('app')).toBe('7');

    await page.getByRole('tab', { name: /Claude Code/ }).click();
    const claudeDialog = page.getByRole('dialog');
    await expect(claudeDialog).toContainText(
      'resets the crawler and decider models and effort in your configuration draft',
    );
    await claudeDialog.getByRole('button', { name: 'Switch to Claude Code' }).click();
    await expect(claudeDialog).toBeHidden();
    const claudeCrawlerLink = await agentFileLink(page, 'ga-prod-crawler.md');
    const claudeCrawlerContent = await downloadText(page, claudeCrawlerLink);
    expect(claudeCrawlerContent).toContain('model: "sonnet"');
    expect(claudeCrawlerContent).not.toContain('gpt-6.2-sol');
    const afterClaude = await configOf(page, 'app');
    // Published v1 had another crawler model (`opus`), so resetting back to Claude defaults keeps a non-null draft while leaving v1 intact.
    expect(afterClaude.draft?.subagents.crawl.model).toBe('sonnet');
    expect(afterClaude.published?.version).toBe(1);
    expect(afterClaude.published?.config.subagents.crawl.model).toBe('opus');
    expect(stepOf('app')).toBe('7');

    await continueButton(page).click();
    await expectStep(page, 7, 'Calibration', 'app', 7);
    expect(latePublishCalls).toBe(0);
    expect(scalar('SELECT count(*) FROM config_versions')).toBe('1');

    await expect(page.getByRole('progressbar', { name: 'acme/app' })).toBeVisible();
    await expect(page.getByText('Starred lists of your audience')).toHaveCount(0);
    await expect(page.getByText('Enrichment limit')).toHaveCount(0);

    // Before the draw, no launch prompt.
    if (!(await page.getByText(`Calibration ready (${PEOPLE} stargazers drawn).`).isVisible())) {
      await expect(page.getByTestId('mcp-launch-prompt')).toHaveCount(0);
    }

    // Wait for calibration draw: bar at 0 / PEOPLE, Continue disabled with waiting hint, API refuses step 8.
    await expect(page.getByText(`Calibration ready (${PEOPLE} stargazers drawn).`)).toBeVisible({ timeout: 60_000 });
    // The prompt of the chosen client in the prompt block of the console, copied to the clipboard.
    const launchPrompt = page.getByTestId('mcp-launch-prompt');
    await expect(launchPrompt).toBeVisible();
    await expect(page.getByText('Ask Claude Code:')).toBeVisible();
    const promptText = ((await launchPrompt.textContent()) ?? '').trim();
    expect(promptText).toContain('app');
    await page.getByRole('button', { name: 'Copy prompt' }).click();
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(String(await page.evaluate('navigator.clipboard.readText()')).trim()).toBe(promptText);
    await expect(page.getByRole('progressbar', { name: 'Calibration' })).toBeVisible();
    await expect(page.getByRole('progressbar')).toHaveCount(2);
    await expect(page.getByText(`0 / ${PEOPLE} stargazers processed`)).toBeVisible();
    await expect(page.getByText('0 enriched · 0 to review · 0 skipped · 0 in error')).toBeVisible();
    await expect(continueButton(page)).toBeDisabled();
    await expect(
      page.getByText(
        'Launch your agent with the prompt above; you can continue as soon as it has processed a first person.',
      ),
    ).toBeVisible();

    const refusedStep8 = await page.request.put('/api/projects/app/onboarding-step', {
      headers: ORIGIN,
      data: { step: 8 },
    });
    expect(refusedStep8.status()).toBe(400);
    expect(await refusedStep8.json()).toMatchObject({
      code: 'validation',
      details: { check: 'calibration_processed' },
    });

    // Run fake MCP agent on 1 calibration person -> bar updates live to 1 / PEOPLE and unlocks Continue.
    expect(agentToken).toBeDefined();
    const agentRun = runFakeAgent(agentToken ?? '', 1);
    expect(agentRun.refused).toEqual([]);
    expect(agentRun.saved).toHaveLength(1);
    await expect(page.getByText(`1 / ${PEOPLE} stargazers processed`)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(/[01] enriched · [01] to review · 0 skipped · 0 in error/)).toBeVisible();
    await expect(
      page.getByText(
        'Launch your agent with the prompt above; you can continue as soon as it has processed a first person.',
      ),
    ).toHaveCount(0);
    await expect(continueButton(page)).toBeEnabled();

    await continueButton(page).click();
    await expectStep(page, 8, 'Highlighted reports', 'app');
    // Nav permits returning to steps 6 and 7 (never 1..5).
    const navButtons = page
      .getByRole('navigation', { name: 'Setup steps' })
      .getByRole('button')
      .filter({ hasNotText: 'Delete this project' });
    await expect(navButtons).toHaveCount(2);
    await expect(navButtons.nth(0)).toContainText('MCP agent');
    await expect(navButtons.nth(1)).toContainText('Calibration');

    // Highlighted reports pre-checked from customers + community goals (fact:roles, overlap, companies; #128 drops evolution & geo).
    await expect(page.getByRole('checkbox', { name: 'Geography' })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: /Cumulative stars|Star growth/ })).toHaveCount(0);
    await expect(page.getByRole('checkbox', { name: 'Overlap with compared repos' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Top companies' })).toBeChecked();

    // Unchecking all keeps [] without creating a new config version.
    const boxes = page.getByRole('checkbox');
    const count = await boxes.count();
    for (let i = 0; i < count; i += 1) {
      if (await boxes.nth(i).isChecked()) await boxes.nth(i).uncheck();
    }
    await expect
      .poll(() => scalar(`SELECT highlighted_reports FROM projects WHERE slug = 'app'`), { timeout: 10_000 })
      .toBe('[]');
    expect(scalar('SELECT count(*) FROM config_versions')).toBe('1');

    // Previous from step 8 returns to step 7 without regressing onboarding_step = 8; reload returns to step 8.
    await page.getByRole('button', { name: 'Previous', exact: true }).click();
    await expectStep(page, 7, 'Calibration', 'app', 8);
    await page.reload();
    await expectStep(page, 8, 'Highlighted reports', 'app', 8);

    // Open the dashboard writes onboarding_step = 9 and navigates to /p/app/.
    await page.getByRole('button', { name: 'Open the dashboard' }).click();
    await expect(page).toHaveURL(/\/p\/app\/?$/);
    expect(stepOf('app')).toBe('9');
    await page.goto('/p/app/onboarding');
    await expect(page).toHaveURL(/\/p\/app\/?$/);

    // T21.13: after onboarding, /settings/github?installed=1 stays on /settings/github and strips `installed`.
    await page.goto('/settings/github?installed=1');
    await expect(page).toHaveURL(/\/settings\/github$/);
  });

  test('T21.27 adding a 2nd project via +: (a) reusing existing acme App, (b) creating a 2nd App on beta (during its exchange, acme repositories stay usable, « Creating the GitHub App for beta… », its pending install block and « Connect another account » show); 1st project stays usable; abandoning/deleting unfinished 2nd project leaves 1st project and Apps intact', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    // Load two Apps on fake-github: acme (already connected, with acme/app & acme/second) and beta (new account, beta/tool).
    const acme = {
      id: 424242,
      slug: 'gitaudience-acme',
      owner: 'acme',
      owner_id: 900_001,
      repositories: [appRepo, secondRepo],
      installations: [
        {
          id: 9001,
          account: 'acme',
          account_id: 900_001,
          repository_selection: 'selected',
          repositories: ['acme/app', 'acme/second'],
        },
      ],
    };
    const beta = { id: 535353, slug: 'gitaudience-beta', owner: 'beta', owner_id: 900_002, repositories: [betaRepo] };
    await loadScenario({ apps: [acme, beta] });

    await logIn(page, ROOT_EMAIL);
    await expect(page).toHaveURL(/\/p\/app\/?$/);

    // Click `+` tab -> `/projects/new`: acme/app is disabled ("Already a project"), acme/second is selectable via reused acme App!
    await page.getByTestId('add-project-tab').click();
    await expectStep(page, 1, 'Choose a public GitHub repository');
    await expect(page.getByRole('link', { name: 'Cancel and return to app' })).toBeVisible();
    await expect(page.getByRole('radio', { name: /acme\/app/ })).toBeDisabled();
    await expect(page.getByText('Already a project')).toBeVisible();

    // (a) Reuse acme App to create `second` (stops at step 2 -> unfinished).
    await page.getByRole('radio', { name: /acme\/second/ }).check();
    await page.getByRole('button', { name: 'Create project and continue' }).click();
    await expectStep(page, 2, 'Configure with your AI', 'second');

    // Return to 1st project: `app` remains fully usable while `second` is unfinished!
    await page.getByRole('link', { name: 'Cancel and return to app' }).click();
    await expect(page).toHaveURL(/\/p\/app\/?$/);
    await expect(page.getByTestId('project-tab-app')).toBeVisible();
    await expect(page.getByTestId('project-tab-second')).toBeVisible();

    // (b) Click `+` again, connect a 2nd GitHub App on `beta` and create a project for `beta/tool`.
    await page.getByTestId('add-project-tab').click();
    await expectStep(page, 1, 'Choose a public GitHub repository');
    await page.getByRole('button', { name: 'Connect another account' }).click();
    await page.getByLabel('Public repository (owner/name or GitHub URL)').fill('beta/tool');
    // The first conversion of the beta code fails once: the App stays `exchanging` until the retry, 30 s later.
    // The manifest form posted to fake-github answers a redirect carrying the code (redirects are not routed: the
    // form post is, and its 302 is read here before the browser follows it).
    await page.route(/\/settings\/apps\/new/, async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      const code = new URL(response.headers().location ?? 'http://x/').searchParams.get('code') ?? '';
      await loadScenario({
        apps: [acme, { ...beta, manifest_codes: [code] }],
        rest: [
          {
            method: 'POST',
            path: `/app-manifests/${code}/conversions`,
            status: 502,
            body: { message: 'down' },
            times: 1,
          },
        ],
      });
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Create GitHub App on GitHub' }).click();

    // During the exchange: the repositories already granted to acme stay usable, beta's App is being created with
    // its pending install block, and « Connect another account » stays reachable.
    await expect(page.getByText('Creating the GitHub App for beta…')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: /Install the GitHub App for beta/ })).toBeVisible();
    await expect(page.getByText('Available as soon as the GitHub App is created.')).toBeVisible();
    await expect(page.getByRole('radio', { name: /acme\/second/ })).toBeVisible();
    await expect(page.getByRole('radio', { name: /acme\/app/ })).toBeVisible();
    await expect(page.getByRole('button', { name: /^(Connect another account|Hide account form)$/ })).toBeVisible();
    await page.unroute(/\/settings\/apps\/new/);

    await expect(page.getByRole('link', { name: 'Install on GitHub' })).toBeVisible({ timeout: 90_000 });
    await page.getByRole('link', { name: 'Install on GitHub' }).click();
    await expect(page.getByRole('radio', { name: /beta\/tool/ })).toBeChecked({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Create project and continue' }).click();
    await expectStep(page, 2, 'Configure with your AI', 'tool');

    // Abandon/delete the unfinished projects via DELETE /api/projects/:slug (with exact slug confirmation).
    for (const unfinished of ['second', 'tool']) {
      const del = await page.request.delete(`/api/projects/${unfinished}`, {
        headers: ORIGIN,
        data: { confirmation: unfinished },
      });
      expect(del.status()).toBe(200);
    }

    // 1st project (`app`) and both GitHub Apps (`acme` and `beta`) remain intact!
    await page.goto('/p/app/');
    await expect(page).toHaveURL(/\/p\/app\/?$/);
    await expect(page.getByTestId('project-tab-app')).toBeVisible();
    await expect(page.getByTestId('project-tab-second')).toHaveCount(0);
    await expect(page.getByTestId('project-tab-tool')).toHaveCount(0);
    expect(scalar("SELECT count(*) FROM github_apps WHERE status = 'ready'")).toBe('2');
    expect(scalar(`SELECT count(*) FROM people WHERE project_id = (SELECT id FROM projects WHERE slug = 'app')`)).toBe(
      String(PEOPLE),
    );
  });
});
