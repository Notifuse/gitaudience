import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { demoRobotsTxt, isAllowedByRobotsTxt } from '@gitaudience/shared';
import { expect, test } from '@playwright/test';
import { z } from 'zod';

/**
 * Online demo mode e2e suite (fiche 23, v17: T23.15 & T23.22), running against
 * `test/e2e/compose.demo-e2e.yaml` (production image with `DEMO_MODE=true`
 * + HTTPS `fake-check`). No authentication, read-only, single project `/p/n8n`.
 */

const DEMO_BASE_URL = process.env.E2E_DEMO_BASE_URL ?? 'http://localhost:57305';
const DEMO_FAKE_CHECK_URL = process.env.E2E_DEMO_FAKE_CHECK_URL ?? 'http://127.0.0.1:57325';
const DEMO_COMPOSE_PROJECT = process.env.E2E_DEMO_COMPOSE_PROJECT ?? 'gitaudience_e2e_v17_demo';

function demoSql(sql: string): string {
  return execFileSync(
    'docker',
    [
      'compose',
      '-p',
      DEMO_COMPOSE_PROJECT,
      'exec',
      '-T',
      '-u',
      'postgres',
      'postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'gitaudience',
      '-At',
      '-c',
      sql,
    ],
    { encoding: 'utf8' },
  ).trim();
}

async function proxyDemoSponsor(page: import('@playwright/test').Page): Promise<URL[]> {
  const seen: URL[] = [];
  await page.route('https://check.gitaudience.com/**', async (route) => {
    const incoming = new URL(route.request().url());
    seen.push(incoming);
    const upstream = await fetch(`${DEMO_FAKE_CHECK_URL}${incoming.pathname}${incoming.search}`);
    const body = Buffer.from(await upstream.arrayBuffer());
    await route.fulfill({
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'access-control-allow-origin': '*',
      },
      body,
    });
  });
  return seen;
}

async function resetDemoCheck(): Promise<void> {
  const res = await fetch(`${DEMO_FAKE_CHECK_URL}/__fake/reset`, { method: 'POST' });
  expect(res.status).toBe(204);
}

async function demoCheckRequests(): Promise<{ path: string }[]> {
  const res = await fetch(`${DEMO_FAKE_CHECK_URL}/__fake/requests`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { requests: { path: string }[] };
  return body.requests;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function assertNoDemoLoginsVisible(
  page: import('@playwright/test').Page,
  logins: readonly string[],
  contextLabel: string,
): Promise<void> {
  const snapshot = await page.evaluate<{ text: string; attrText: string }>(`(() => {
    const text = document.body.textContent ?? '';
    const attrs = [];
    for (const el of document.querySelectorAll('*')) {
      for (const attr of ['href', 'title', 'aria-label', 'alt']) {
        const val = el.getAttribute(attr);
        if (val !== null && val !== '') attrs.push(val);
      }
    }
    return { text, attrText: attrs.join('\\n') };
  })()`);
  for (const login of logins) {
    expect(snapshot.text, `${contextLabel}: found @${login} in visible text`).not.toContain(`@${login}`);
    const wholeWord = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(login)}(?![A-Za-z0-9_-])`, 'i');
    expect(snapshot.attrText, `${contextLabel}: found login ${login} in element attribute`).not.toMatch(wholeWord);
  }
}

test.describe('Mode démo en ligne (fiche 23, v17)', () => {
  test('a first mobile demo visit uses the browser language and keeps the desktop notice through routing', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      baseURL: DEMO_BASE_URL,
      locale: 'fr-FR',
      viewport: { width: 390, height: 844 },
    });
    try {
      const page = await context.newPage();
      await proxyDemoSponsor(page);
      await page.goto('/');
      await expect(page).toHaveURL(/\/p\/n8n\/?$/);
      const notice = page.getByRole('dialog', { name: 'Conçue pour un ordinateur' });
      await expect(notice).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
      await notice.getByRole('button', { name: 'Continuer sur cet écran' }).click();
      await expect(notice).toBeHidden();
      await expect(page.getByTestId('demo-banner')).toBeVisible();
      await page.goto('/p/n8n/stargazers');
      await expect(notice).toBeHidden();
      await expect(page.locator('html')).toHaveAttribute('lang', 'fr');
    } finally {
      await context.close();
    }
  });

  test('T23.15 demo without login (EN then FR): banner on every reachable screen, no github.com/<login> or avatars, full unlimited CSV export with 0 check calls, Sponsor banner + fallback, demo_read_only action message, Settings texts (GitHub Apps, MCP agent, no About page), meta robots noindex toggle; T22.18 General in demo mode', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    await resetDemoCheck();

    const context = await browser.newContext({ baseURL: DEMO_BASE_URL, locale: 'en-US' });
    const page = await context.newPage();
    await proxyDemoSponsor(page);

    const entitlementCalls: string[] = [];
    // No avatar of a person in demo mode (#140): no request at all to Gravatar or to GitHub avatars.
    const avatarCalls: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/entitlement/check')) entitlementCalls.push(req.url());
      const host = new URL(req.url()).hostname;
      if (host === 'gravatar.com' || host.endsWith('.gravatar.com') || host === 'avatars.githubusercontent.com') {
        avatarCalls.push(req.url());
      }
    });

    // No login: `/` redirects straight to `/p/n8n/`.
    await page.goto('/');
    await expect(page).toHaveURL(/\/p\/n8n\/?$/);

    // Verify demo banner text in EN (repo, sample size & total) and disabled update check (#153).
    const about = await (await page.request.get(`${DEMO_BASE_URL}/api/settings/about`)).json();
    expect(about.checkForUpdates).toBe(false);
    expect(about.fixture?.scenario).toBe('demo');
    const sampleSize = about.fixture?.sample?.size as number;
    const sampleTotal = about.fixture?.sample?.total as number;
    expect(sampleSize).toBeGreaterThan(500);
    expect(sampleTotal).toBeGreaterThan(sampleSize);

    const banner = page.getByTestId('demo-banner');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('n8n-io/n8n');
    await expect(banner).toContainText(sampleSize.toLocaleString('en'));
    await expect(banner).toContainText(sampleTotal.toLocaleString('en'));

    // Sponsor banner loads via browser from `<check>/v1/sponsor`.
    await expect(page.getByTestId('sponsor-banner').locator('img')).toBeVisible({ timeout: 10_000 });

    // Pick a real demo person ID and first active profile ID.
    const samplePersonId = Number(demoSql(`SELECT id FROM people WHERE in_audience = true ORDER BY id LIMIT 1`));
    expect(samplePersonId).toBeGreaterThan(0);
    const sampleProfileId = Number(
      demoSql(`SELECT id FROM target_profiles WHERE archived_at IS NULL ORDER BY display_order ASC, id ASC LIMIT 1`),
    );
    expect(sampleProfileId).toBeGreaterThan(0);

    // HEAD on demo profile routes carries X-Robots-Tag: noindex (#150, T23.21).
    for (const headPath of ['/p/n8n/profiles', `/p/n8n/profiles/${sampleProfileId}`]) {
      const headRes = await page.request.head(`${DEMO_BASE_URL}${headPath}`);
      expect(headRes.status()).toBe(200);
      expect(headRes.headers()['x-robots-tag']).toContain('noindex');
    }

    // Visit every reachable screen in EN: banner present, no github.com/<login> links or avatars, meta robots verified.
    const indexableScreens = ['/p/n8n/', '/p/n8n/overlap', '/p/n8n/companies'];
    const noindexScreens = [
      '/p/n8n/profiles',
      `/p/n8n/profiles/${sampleProfileId}`,
      '/p/n8n/stargazers',
      `/p/n8n/people/${samplePersonId}`,
      '/p/n8n/enrichment',
      '/p/n8n/review',
      '/p/n8n/settings/general',
      '/p/n8n/settings/users',
      '/p/n8n/settings/instructions',
      '/p/n8n/settings/profiles',
      '/p/n8n/settings/competitors',
      '/p/n8n/settings/mcp',
      '/p/n8n/settings/github',
      '/settings/users',
      '/settings/github',
      // Addresses the console redirects (Réglages v2, #131).
      '/p/n8n/instructions',
      '/p/n8n/settings',
      '/settings/members',
      '/settings/about',
    ];

    for (const screen of indexableScreens) {
      await page.goto(screen);
      await expect(page.getByTestId('demo-banner')).toBeVisible();
      await expect(page.locator('meta[name="robots"][content="noindex"]')).toHaveCount(0);
      await expect(page.locator('img[src*="avatars.githubusercontent.com"]')).toHaveCount(0);
      await expect(page.locator('img[src*="gravatar.com"]')).toHaveCount(0);
    }
    for (const screen of noindexScreens) {
      await page.goto(screen);
      await expect(page.getByTestId('demo-banner')).toBeVisible();
      await expect(page.locator('meta[name="robots"][content="noindex"]')).toHaveCount(1);
      await expect(page.locator('img[src*="avatars.githubusercontent.com"]')).toHaveCount(0);
      await expect(page.locator('img[src*="gravatar.com"]')).toHaveCount(0);
    }

    expect(avatarCalls).toEqual([]);

    // Navigating client-side from `/p/n8n/stargazers` back to `/p/n8n/` removes `meta[name="robots"]`.
    await page.goto('/p/n8n/stargazers');
    await expect(page.locator('meta[name="robots"][content="noindex"]')).toHaveCount(1);
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Dashboard', exact: true })
      .click();
    await expect(page).toHaveURL(/\/p\/n8n\/?$/);
    await expect(page.locator('meta[name="robots"][content="noindex"]')).toHaveCount(0);

    // Settings › General (T22.18): « Demo regenerated nightly » on the line of the repository only, its name stays a
    // link to GitHub, neither « Check now », « Check the badge » nor « Sync now »; unlimited (demo).
    await page.goto('/p/n8n/settings');
    await expect(page).toHaveURL(/\/p\/n8n\/settings\/general$/);
    const general = page.getByRole('main');
    await expect(general.getByRole('heading', { level: 1, name: 'General' })).toBeVisible();
    await expect(general.getByText(/Demo regenerated nightly/)).toHaveCount(1);
    await expect(general.getByText(/Demo regenerated nightly/)).toBeVisible();
    await expect(general.getByText(/^(Synced |Not synced yet|Sync running|Failed \(|Incomplete \()/)).toHaveCount(0);
    await expect(general.getByRole('link', { name: /^n8n-io\/n8n/ })).toHaveAttribute(
      'href',
      'https://github.com/n8n-io/n8n',
    );
    await expect(page.getByRole('button', { name: 'Check now' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Check the badge' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sync now' })).toHaveCount(0);
    await expect(page.getByText('Unlimited (demo)')).toBeVisible();

    // Settings › GitHub Apps: exact demo text.
    await page.goto('/settings/github');
    await expect(page.getByText('Demo: no GitHub App is installed.')).toBeVisible();

    // Settings › MCP agent: only « MCP is disabled on this demonstration instance. », without tokens.
    await page.goto('/p/n8n/settings/mcp');
    const mcp = page.getByRole('main');
    await expect(mcp.getByText('MCP is disabled on this demonstration instance.')).toBeVisible();
    await expect(mcp.getByText('Tokens', { exact: true })).toHaveCount(0);
    await expect(mcp.getByRole('table')).toHaveCount(0);
    await expect(mcp.locator('li[data-step-status]')).toHaveCount(0);

    // No About page: `/settings/about` leads to Settings › General of n8n.
    await page.goto('/settings/about');
    await expect(page).toHaveURL(/\/p\/n8n\/settings\/general$/);
    await expect(page.getByRole('heading', { name: 'Version and license' })).toHaveCount(0);

    // Stargazers: clicking Save segment shows demo_read_only message; CSV export is complete (> 500 lines) with no GitHub person URLs.
    await page.goto('/p/n8n/stargazers');
    // « Save segment » shows once a filter is active (filter bar of Stargazers).
    const filterBar = page.getByTestId('stargazers-filter-bar');
    await filterBar.getByRole('button', { name: 'Add filter' }).click();
    const addFilter = page.getByRole('dialog', { name: 'Add filter' });
    await addFilter.getByRole('button', { name: /^Suspects/ }).click();
    await addFilter.getByText('Suspects only', { exact: true }).click();
    await page.keyboard.press('Escape');
    await filterBar.getByRole('button', { name: 'Save segment' }).click();
    await expect(page.getByText('This is a read-only demo: actions are disabled.')).toBeVisible();
    // The export reads the whole list: the filter is cleared first.
    await filterBar.getByRole('button', { name: 'Clear all' }).click();
    await expect(filterBar.getByRole('button', { name: 'Save segment' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Export CSV' }).click();
    const dlPromise = page.waitForEvent('download');
    await page.getByRole('dialog', { name: 'Export CSV' }).getByRole('button', { name: 'Download CSV' }).click();
    const download = await dlPromise;
    const csvPath = await download.path();
    expect(csvPath).toBeTruthy();
    if (csvPath === null) throw new Error('missing downloaded CSV path');
    const csvText = readFileSync(csvPath, 'utf8');
    const csvLines = csvText.trim().split('\n');
    expect(csvLines.length).toBeGreaterThan(501);
    expect(csvText).not.toMatch(/https?:\/\/github\.com\/[a-z0-9_-]+(?=[,\r\n"])/i);

    // Zero POST .../entitlement/check from console AND zero `/v1/check` or `/v1/updates` calls on fake-check!
    expect(entitlementCalls).toEqual([]);
    const demoRequests = await demoCheckRequests();
    expect(demoRequests.filter((req) => req.path === '/v1/check')).toHaveLength(0);
    expect(demoRequests.filter((req) => req.path === '/v1/updates')).toHaveLength(0);

    // Switch to French via the tab-bar language switcher (the demo banner no longer repeats it, #127, #152).
    await expect(page.getByTestId('demo-banner').getByTestId('language-switch')).toHaveCount(0);
    await page.getByTestId('project-tabs').getByTestId('language-switch').click();
    await page.getByRole('menuitem', { name: /Français/ }).click();
    await expect(page.getByTestId('demo-banner')).toContainText('Données fictives');
    await expect(page.getByTestId('demo-banner')).toContainText('n8n-io/n8n');
    await page.goto('/settings/github');
    await expect(page.getByText("Démo : aucune App GitHub n'est installée.")).toBeVisible();

    // Sponsor fallback in demo when fake-check returns 500.
    const failCfg = await fetch(`${DEMO_FAKE_CHECK_URL}/__fake/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sponsorFailure: 'http_500' }),
    });
    expect(failCfg.status).toBe(204);
    const ctxFail = await browser.newContext({ baseURL: DEMO_BASE_URL, locale: 'en-US' });
    const pageFail = await ctxFail.newPage();
    await proxyDemoSponsor(pageFail);
    await pageFail.goto('/p/n8n/');
    await expect(pageFail.getByTestId('sponsor-fallback')).toBeVisible({ timeout: 10_000 });
    await ctxFail.close();
    await context.close();
  });

  test('T23.22 demo hides all @logins across Dashboard, Reports, Companies, Stargazers and Person page, renders nameless person as "No name", hides company/country in Latest stargazers, and rejects dashboard card customization with demo_read_only', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const context = await browser.newContext({ baseURL: DEMO_BASE_URL, locale: 'en-US' });
    const page = await context.newPage();
    await proxyDemoSponsor(page);

    const peopleCallsOnIndexable: string[] = [];
    const avatarCalls: string[] = [];
    let trackingIndexable = true;
    page.on('request', (req) => {
      const url = req.url();
      if (trackingIndexable && url.includes('/api/projects/n8n/people')) peopleCallsOnIndexable.push(url);
      const host = new URL(url).hostname;
      if (host === 'gravatar.com' || host.endsWith('.gravatar.com') || host === 'avatars.githubusercontent.com') {
        avatarCalls.push(url);
      }
    });

    const sampleProfileId = Number(
      demoSql(`SELECT id FROM target_profiles WHERE archived_at IS NULL ORDER BY display_order ASC, id ASC LIMIT 1`),
    );
    expect(sampleProfileId).toBeGreaterThan(0);

    // Read a representative set of demo logins (including newest stargazers, enriched people, and the nameless person).
    const loginsRaw = demoSql(
      `SELECT login FROM people WHERE in_audience = true ORDER BY first_starred_at DESC NULLS LAST, id DESC LIMIT 120`,
    );
    const sampleLogins = loginsRaw.split('\n').filter((line) => line.length >= 4);
    expect(sampleLogins.length).toBeGreaterThan(20);

    const namelessRow = demoSql(
      `SELECT id || '|' || login FROM people WHERE in_audience = true AND (name IS NULL OR btrim(name) = '') ORDER BY id LIMIT 1`,
    );
    expect(namelessRow).toContain('|');
    const [namelessIdStr, namelessLogin] = namelessRow.split('|');
    if (namelessLogin === undefined) throw new Error('missing nameless login');
    const namelessId = Number(namelessIdStr);
    const checkedLogins = [...new Set([...sampleLogins, namelessLogin])];

    // 1. Dashboard (/p/n8n/): Geography section present, no logins; Latest stargazers hides Company & Country; Customize cards -> Save -> demo_read_only.
    await page.goto('/p/n8n/');
    await expect(page.getByText('Latest stargazers')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('region', { name: 'Geography', exact: true })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(nav.getByTestId('nav-profiles-section')).toBeVisible();
    await expect(nav.getByTestId(`nav-profile-${sampleProfileId}`)).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Audience overlap', exact: true })).toBeVisible();
    // Agent instructions moved into the settings (#131): no entry in the main navigation.
    await expect(nav.getByRole('link', { name: 'Agent instructions', exact: true })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'Geography', exact: true })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'Audience by repo', exact: true })).toHaveCount(0);
    await assertNoDemoLoginsVisible(page, checkedLogins, 'Dashboard');
    const latestSection = page.locator('section', { hasText: 'Latest stargazers' });
    await expect(latestSection.getByRole('columnheader', { name: 'Company' })).toHaveCount(0);
    await expect(latestSection.getByRole('columnheader', { name: 'Country' })).toHaveCount(0);

    const readCards = () =>
      page.locator('main section[aria-label]').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
    const cardsBefore = await readCards();
    await page.getByRole('button', { name: 'Customize', exact: true }).click();
    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();
    await drawer.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('This is a read-only demo: actions are disabled.')).toBeVisible();
    await drawer.getByRole('button', { name: 'Cancel' }).click();
    const cardsAfter = await readCards();
    expect(cardsAfter).toEqual(cardsBefore);

    // 2. Audience overlap (simplified #149) + Companies (indexable -> zero `/people` calls before leaving indexable pages).
    for (const [label, path] of [
      ['Audience overlap', '/p/n8n/overlap'],
      ['Companies', '/p/n8n/companies'],
    ] as const) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      await assertNoDemoLoginsVisible(page, checkedLogins, label);
    }
    expect(peopleCallsOnIndexable).toEqual([]);
    trackingIndexable = false;

    // 2b. Dedicated target profile page (`/p/n8n/profiles/:id`, #150): noindex, no logins/avatars/GitHub links,
    // no Audience curve card, PersonDrawerHost & CompanyDrawer clean, and Edit -> Save shows demo_read_only.
    await page.goto(`/p/n8n/profiles/${sampleProfileId}`);
    await expect(page.getByTestId('profile-page')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('meta[name="robots"][content="noindex"]')).toHaveCount(1);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('region', { name: 'Audience', exact: true })).toHaveCount(0);
    await expect(page.getByText('extrapolated from a fictitious sample')).toHaveCount(0);
    await assertNoDemoLoginsVisible(page, checkedLogins, 'Demo target profile page');

    const profilePeopleSection = page.getByRole('region', { name: 'People', exact: true });
    const profilePersonLink = profilePeopleSection.locator('tbody tr a').first();
    if ((await profilePersonLink.count()) > 0) {
      await profilePersonLink.click();
      const personDialog = page.getByRole('dialog');
      await expect(personDialog).toBeVisible();
      await assertNoDemoLoginsVisible(page, checkedLogins, 'Demo ProfilePage PersonDrawer');
      await expect(personDialog.locator('a[href*="github.com"]')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(personDialog).toBeHidden();
    }

    const profileCompaniesSection = page.getByRole('region', { name: 'Companies', exact: true });
    const profileCompanyBtn = profileCompaniesSection.locator('tbody tr button[aria-haspopup="dialog"]').first();
    if ((await profileCompanyBtn.count()) > 0) {
      await profileCompanyBtn.click();
      const cmpDialog = page.getByRole('dialog', { name: 'Company details' });
      await expect(cmpDialog).toBeVisible();
      await assertNoDemoLoginsVisible(page, checkedLogins, 'Demo ProfilePage CompanyDrawer');
      await expect(cmpDialog.locator('a[href*="github.com"]')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(cmpDialog).toBeHidden();
    }

    const profileTitleBefore = (await page.getByRole('heading', { level: 1 }).textContent()) ?? '';
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    const editProfileDialog = page.getByRole('dialog');
    await expect(editProfileDialog).toBeVisible();
    await editProfileDialog.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(editProfileDialog.getByText('This is a read-only demo: actions are disabled.')).toBeVisible();
    await editProfileDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(editProfileDialog).toBeHidden();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(profileTitleBefore);

    // 2c. Stargazers.
    await page.goto('/p/n8n/stargazers');
    await page.waitForLoadState('networkidle');
    await assertNoDemoLoginsVisible(page, checkedLogins, 'Stargazers');

    // Open first company on Companies page and re-verify zero logins.
    await page.goto('/p/n8n/companies');
    const firstCompanyRow = page.locator('tbody tr').first();
    await expect(firstCompanyRow).toBeVisible({ timeout: 15_000 });
    await firstCompanyRow.click();
    await page.waitForTimeout(500);
    await assertNoDemoLoginsVisible(page, checkedLogins, 'Company detail');

    // 3. Nameless person page -> displays "No name" and never leaks their login.
    await page.goto(`/p/n8n/people/${namelessId}`);
    await expect(page.getByRole('heading', { level: 1, name: 'No name' })).toBeVisible({ timeout: 15_000 });
    await assertNoDemoLoginsVisible(page, checkedLogins, 'Nameless person page');
    expect(avatarCalls).toEqual([]);

    await context.close();
  });

  test('T18.27 / T23.22 demo Overlap lazy-loads Stargazers drawer without @logins, avatars or GitHub links and keeps robots.txt unchanged', async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ baseURL: DEMO_BASE_URL, locale: 'en-US' });
    const page = await context.newPage();
    await proxyDemoSponsor(page);

    const robots = await page.request.get(`${DEMO_BASE_URL}/robots.txt`);
    expect(robots.status()).toBe(200);
    const robotsText = await robots.text();
    expect(robotsText).toBe(demoRobotsTxt('n8n'));
    expect(isAllowedByRobotsTxt(robotsText, '/p/n8n/stargazers')).toBe(false);
    expect(isAllowedByRobotsTxt(robotsText, '/p/n8n/profiles')).toBe(false);
    expect(isAllowedByRobotsTxt(robotsText, '/p/n8n/profiles/1')).toBe(false);
    expect(isAllowedByRobotsTxt(robotsText, '/api/projects/n8n/people')).toBe(false);
    expect(isAllowedByRobotsTxt(robotsText, '/api/projects/n8n/enrichment')).toBe(false);

    const loginsRaw = demoSql(
      `SELECT login FROM people WHERE in_audience = true ORDER BY first_starred_at DESC NULLS LAST, id DESC LIMIT 120`,
    );
    const sampleLogins = loginsRaw.split('\n').filter((line) => line.length >= 4);
    expect(sampleLogins.length).toBeGreaterThan(20);

    const peopleCalls: string[] = [];
    const enrichmentCalls: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (url.includes('/api/projects/n8n/people')) peopleCalls.push(url);
      if (url.includes('/api/projects/n8n/enrichment')) enrichmentCalls.push(url);
    });

    await page.goto('/p/n8n/overlap');
    const rolesHeading = page.getByRole('heading', { name: /^Distribution: Roles,/ });
    await expect(rolesHeading).toBeVisible({ timeout: 15_000 });
    await page.waitForLoadState('networkidle');

    // Zero /people and zero /enrichment requests before opening the drawer.
    expect(peopleCalls).toEqual([]);
    expect(enrichmentCalls).toEqual([]);

    const rolesSection = page.locator('section').filter({ has: rolesHeading });
    const firstRoleBar = rolesSection.locator('button[aria-haspopup="dialog"]').first();
    await expect(firstRoleBar).toBeVisible();
    await firstRoleBar.click();

    const drawer = page.getByRole('dialog');
    await expect(drawer).toBeVisible();
    await expect(drawer.locator('tbody tr').first()).toBeVisible({ timeout: 15_000 });
    expect(peopleCalls.length).toBeGreaterThan(0);
    expect(enrichmentCalls).toEqual([]);

    await assertNoDemoLoginsVisible(page, sampleLogins, 'Demo Overlap StargazersDrawer');
    await expect(drawer.locator('img[src*="avatars.githubusercontent.com"]')).toHaveCount(0);
    await expect(drawer.locator('a[href*="github.com"]')).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    // Filter dashboard link on Overlap opens the read-only filtered dashboard with exact repos filter (#149).
    await expect(page.getByText('extrapolated from a fictitious sample').first()).toBeVisible();
    const compareReposRes = await page.request.get('/api/projects/n8n/compare-repos');
    expect(compareReposRes.status()).toBe(200);
    const compareItems = z
      .object({ items: z.array(z.object({ id: z.number() })).min(1) })
      .parse(await compareReposRes.json()).items;
    const firstCompareId = compareItems[0]?.id ?? 0;
    expect(firstCompareId).toBeGreaterThan(0);
    const demoFilterLink = page.getByRole('link', { name: 'Filter dashboard', exact: true });
    const demoHref = await demoFilterLink.getAttribute('href');
    const demoTargetUrl = new URL(demoHref ?? '', DEMO_BASE_URL);
    expect(JSON.parse(demoTargetUrl.searchParams.get('filter') ?? '{}')).toEqual({
      repos: { mode: 'all', ids: [firstCompareId] },
    });
    // `$`-anchored Allow rules on `/p/n8n$` and `/p/n8n/$` keep any `?filter=...` query URL disallowed in robots.txt.
    expect(isAllowedByRobotsTxt(robotsText, `${demoTargetUrl.pathname}${demoTargetUrl.search}`)).toBe(false);
    await demoFilterLink.click();
    await expect(page).toHaveURL(/\/p\/n8n\/?\?filter=/);
    expect(JSON.parse(new URL(page.url()).searchParams.get('filter') ?? '{}')).toEqual({
      repos: { mode: 'all', ids: [firstCompareId] },
    });
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
    await expect(page.getByTestId('dashboard-chip-repos')).toContainText('Compared repos: all of');
    await assertNoDemoLoginsVisible(page, sampleLogins, 'Demo filtered Dashboard from Overlap');

    await context.close();
  });
});
