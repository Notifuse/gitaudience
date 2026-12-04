import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import { z } from 'zod';
import { test } from './coverage-fixture.js';
import { agentFileLink } from './onboarding.js';
import { asOwner, BASE_URL, ORIGIN, projectUrl, ROOT_EMAIL, seedWith } from './people.js';
import { logIn } from './stack.js';

/**
 * Core v17 end-to-end journeys on the production image + HTTPS fake-check:
 * - T04.29: Content-Security-Policy & `<meta name="gitaudience-check-origin">`,
 *   zero CSP violations across Dashboard/antd, CSV export (`blob:`), and sub-agent file download (`blob:`).
 * - T04.26 & T26.7–T26.9: Browser Sponsor banner (`<img>` only, `sponsored`, `Become a sponsor`,
 *   0 requests on `/login`, silent Notifuse fallback on 500/invalid JSON, `navigator.language` -> `lang`).
 * - T24.8–T24.10: Multi-project tabs (`orbit` / `beacon`), `+` & `/projects/new` owner vs member,
 *   settings navigation (#131): a tab keeps the settings section, `/settings/members` → `/settings/users`.
 * - T26.12, T25.10, T25.13: Production image rejects forged Ed25519 signature from HTTPS `fake-check`
 *   -> `unknown`; > 500 processed people on `orbit` -> unclosable `unknown` blocking modal (no trim,
 *   API `503`), `beacon` tab still accessible, sidebar `Settings` jumps straight to `/settings/github`, whose
 *   settings bar shows project sections for `beacon` only (#131).
 */

const FAKE_CHECK_URL = process.env.E2E_FAKE_CHECK_URL ?? 'http://127.0.0.1:57320';
const MEMBER_EMAIL = 'v17-member@example.test';
const API_VERSION = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../../apps/api/package.json', import.meta.url), 'utf8'))).version;

async function configureFakeCheck(config: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${FAKE_CHECK_URL}/__fake/config`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(config),
  });
  expect(res.status).toBe(204);
}

async function resetFakeCheck(): Promise<void> {
  const res = await fetch(`${FAKE_CHECK_URL}/__fake/reset`, { method: 'POST' });
  expect(res.status).toBe(204);
}

async function fakeCheckRequests(): Promise<{ method: string; path: string; repo: string | null }[]> {
  const res = await fetch(`${FAKE_CHECK_URL}/__fake/requests`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { requests: { method: string; path: string; repo: string | null }[] };
  return body.requests;
}

/**
 * Forwards browser calls targeting `https://check.gitaudience.com/**` to the
 * local HTTP control listener of `fake-check` (so Chromium trusts the response
 * without needing system CA trust while still exercising the real CSP
 * `connect-src`/`img-src` for `https://check.gitaudience.com`).
 */
async function proxyBrowserCheck(page: import('@playwright/test').Page): Promise<URL[]> {
  const seen: URL[] = [];
  await page.route('https://check.gitaudience.com/**', async (route) => {
    const req = route.request();
    const incoming = new URL(req.url());
    const method = req.method();
    if (method !== 'OPTIONS') seen.push(incoming);
    const target = `${FAKE_CHECK_URL}${incoming.pathname}${incoming.search}`;
    const headers: Record<string, string> = {};
    const ct = req.headers()['content-type'];
    if (ct !== undefined) headers['content-type'] = ct;
    const body = req.postDataBuffer();
    const upstream = await fetch(target, {
      method,
      headers,
      ...(body !== null && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    const resHeaders: Record<string, string> = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': upstream.headers.get('access-control-allow-methods') ?? 'GET, POST, OPTIONS',
      'access-control-allow-headers': upstream.headers.get('access-control-allow-headers') ?? 'Content-Type',
    };
    const contentType = upstream.headers.get('content-type');
    if (contentType !== null) resHeaders['content-type'] = contentType;
    await route.fulfill({
      status: upstream.status,
      headers: resHeaders,
      body: buf,
    });
  });
  return seen;
}

test.describe('v17 projects, CSP, Sponsor banner, and check.gitaudience.com security', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(() => {
    seedWith('seed-kit.ts', z.unknown(), 'projects-two');
    seedWith('seed-kit.ts', z.unknown(), 'member', MEMBER_EMAIL, 'member');
  });

  test('T04.29 CSP header & <meta name="gitaudience-check-origin">: Dashboard/antd, CSV export (blob:) and sub-agent file download (blob:) run with 0 CSP violations', async ({
    page,
  }) => {
    await resetFakeCheck();
    await proxyBrowserCheck(page);
    const violations: string[] = [];
    await page.addInitScript(`
      window.__cspViolations = [];
      window.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations.push(event.violatedDirective + ':' + event.blockedURI);
      });
    `);

    await asOwner(page);
    const htmlRes = await page.goto(projectUrl('orbit', '/'));
    expect(htmlRes?.status()).toBe(200);
    const csp = htmlRes?.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("img-src 'self' data: https://check.gitaudience.com");
    expect(csp).toContain("connect-src 'self' https://check.gitaudience.com");
    expect(csp).toContain("frame-ancestors 'none'");
    await expect(page.locator('meta[name="gitaudience-check-origin"]')).toHaveAttribute(
      'content',
      'https://check.gitaudience.com',
    );

    // Trigger CSV export (blob: download) from Stargazers page.
    await page.goto(projectUrl('orbit', '/stargazers'));
    await page.getByRole('button', { name: 'Export CSV' }).click();
    const csvDownloadPromise = page.waitForEvent('download');
    await page.getByRole('dialog', { name: 'Export CSV' }).getByRole('button', { name: 'Download CSV' }).click();
    const csvDownload = await csvDownloadPromise;
    expect(csvDownload.suggestedFilename()).toMatch(/\.csv$/);

    // Trigger sub-agent file download (blob: link) from Settings › MCP agent (step 4).
    await page.goto(projectUrl('orbit', '/settings/mcp'));
    const agentLink = await agentFileLink(page, /-crawler\.md$/);
    const href = await agentLink.getAttribute('href');
    expect(href).toMatch(/^blob:/);
    const agentDownloadPromise = page.waitForEvent('download');
    await agentLink.click();
    const agentDownload = await agentDownloadPromise;
    expect(agentDownload.suggestedFilename()).toMatch(/-crawler\.md$/);

    const collected = await page.evaluate<string[]>('window.__cspViolations ?? []');
    violations.push(...collected);
    expect(violations).toEqual([]);
  });

  test('T26.7 & T04.26 browser Sponsor banner: 0 calls on /login, <img> 28x28 (no inline SVG), sponsored link and Become a sponsor', async ({
    browser,
  }) => {
    await resetFakeCheck();

    const ctxEn = await browser.newContext({ baseURL: BASE_URL, locale: 'en-US' });
    const pageEn = await ctxEn.newPage();
    const enRequests = await proxyBrowserCheck(pageEn);

    await pageEn.goto('/login');
    await expect(pageEn.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await pageEn.waitForTimeout(300);
    expect(enRequests.filter((u) => u.pathname === '/v1/sponsor')).toHaveLength(0);
    expect(enRequests.filter((u) => u.pathname === '/v1/updates')).toHaveLength(0);

    await asOwner(pageEn);
    await pageEn.goto(projectUrl('orbit', '/'));
    const banner = pageEn.getByTestId('sponsor-banner');
    await expect(banner).toBeVisible();
    await expect(banner.getByText('Sponsor', { exact: true })).toBeVisible();
    const img = banner.locator('img');
    await expect(img).toBeVisible({ timeout: 10_000 });
    await expect(img).toHaveAttribute('width', '28');
    await expect(img).toHaveAttribute('height', '28');
    expect(await banner.locator('svg').count()).toBe(0);
    await expect(banner.locator('a[rel*="sponsored"]')).toHaveAttribute('rel', /noopener noreferrer sponsored/);
    await expect(banner.getByRole('link', { name: /Become a sponsor/ })).toBeVisible();
    const enSponsorCalls = enRequests.filter((u) => u.pathname === '/v1/sponsor');
    expect(enSponsorCalls.length).toBeGreaterThan(0);
    expect(enSponsorCalls[0]?.searchParams.get('lang')).toBe('en');
    expect(enSponsorCalls[0]?.searchParams.get('tz')).toBeTruthy();
    await ctxEn.close();
  });

  test('T26.9 browser navigator.language drives Sponsor lang=fr/en independently of UI locale selector', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    await resetFakeCheck();

    // en-US browser keeps lang=en even after toggling UI locale to FR.
    const ctxEn = await browser.newContext({ baseURL: BASE_URL, locale: 'en-US' });
    const pageEn = await ctxEn.newPage();
    const enRequests = await proxyBrowserCheck(pageEn);
    await asOwner(pageEn);
    await pageEn.goto(projectUrl('orbit', '/'));
    await expect(pageEn.getByTestId('sponsor-banner').locator('img')).toBeVisible({ timeout: 10_000 });
    expect(enRequests.find((u) => u.pathname === '/v1/sponsor')?.searchParams.get('lang')).toBe('en');
    await pageEn.getByTestId('project-tabs').getByTestId('language-switch').click();
    await pageEn.getByRole('menuitem', { name: /Français/ }).click();
    await expect(pageEn.getByRole('link', { name: /Devenir sponsor/ })).toBeVisible();
    await expect(pageEn.locator('html')).toHaveAttribute('lang', 'fr');
    // Switching UI to a new locale (zh-CN) also keeps Sponsor lang=en (driven strictly by navigator.language, T26.9).
    await pageEn.getByTestId('project-tabs').getByTestId('language-switch').click();
    await pageEn.getByRole('menuitem', { name: /简体中文/ }).click();
    await expect(pageEn.locator('html')).toHaveAttribute('lang', 'zh-CN');
    expect(enRequests.every((u) => u.pathname !== '/v1/sponsor' || u.searchParams.get('lang') === 'en')).toBe(true);
    // Restore owner UI locale to EN for subsequent tests (wait for its write before closing the context).
    const enSaved = pageEn.waitForResponse(
      (res) => res.url().endsWith('/api/auth/me/locale') && res.request().method() === 'PUT' && res.status() === 200,
    );
    await pageEn.getByTestId('project-tabs').getByTestId('language-switch').click();
    await pageEn.getByRole('menuitem', { name: /English/ }).click();
    await enSaved;
    await expect(pageEn.getByRole('link', { name: /Become a sponsor/ })).toBeVisible();
    await expect(pageEn.locator('html')).toHaveAttribute('lang', 'en');
    await ctxEn.close();

    // fr-FR browser sends lang=fr.
    const ctxFr = await browser.newContext({ baseURL: BASE_URL, locale: 'fr-FR' });
    const pageFr = await ctxFr.newPage();
    const frRequests = await proxyBrowserCheck(pageFr);
    await asOwner(pageFr);
    await pageFr.goto(projectUrl('orbit', '/'));
    await expect(pageFr.getByTestId('sponsor-banner').locator('img')).toBeVisible({ timeout: 10_000 });
    expect(frRequests.find((u) => u.pathname === '/v1/sponsor')?.searchParams.get('lang')).toBe('fr');
    await ctxFr.close();

    // de-DE browser falls back to lang=en.
    const ctxDe = await browser.newContext({ baseURL: BASE_URL, locale: 'de-DE' });
    const pageDe = await ctxDe.newPage();
    const deRequests = await proxyBrowserCheck(pageDe);
    await asOwner(pageDe);
    await pageDe.goto(projectUrl('orbit', '/'));
    await expect(pageDe.getByTestId('sponsor-banner').locator('img')).toBeVisible({ timeout: 10_000 });
    expect(deRequests.find((u) => u.pathname === '/v1/sponsor')?.searchParams.get('lang')).toBe('en');
    await ctxDe.close();
  });

  test('T26.8 Sponsor banner falls back silently to local Notifuse card on HTTP 500 or malformed JSON', async ({
    browser,
  }) => {
    for (const sponsorFailure of ['http_500', 'malformed_json'] as const) {
      await configureFakeCheck({ sponsorFailure });
      const ctxFail = await browser.newContext({ baseURL: BASE_URL, locale: 'en-US' });
      const pageFail = await ctxFail.newPage();
      await proxyBrowserCheck(pageFail);
      await asOwner(pageFail);
      await pageFail.goto(projectUrl('orbit', '/'));
      const fallback = pageFail.getByTestId('sponsor-fallback');
      await expect(fallback).toBeVisible({ timeout: 10_000 });
      await expect(fallback).toContainText('Notifuse');
      await expect(pageFail.getByTestId('sponsor-banner').getByRole('alert')).toHaveCount(0);
      await ctxFail.close();
    }
    await resetFakeCheck();
  });

  test('T26.17 browser update check: owner sees sidebar widget + Popover + dismissible normal update + non-dismissible security update; member and error stay silent', async ({
    browser,
  }) => {
    test.setTimeout(60_000);
    try {
      await configureFakeCheck({
        updatesCatalog: [
          {
            version: '99.1.0',
            released_at: '2026-12-03',
            security: false,
            security_note: '',
            summary: 'Compact sidebar update widget with Popover.',
            highlights: ['Added browser check-for-updates widget.'],
            before_upgrade: ['Run gitaudience migrate before starting the new image.'],
            changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v99.1.0',
          },
          {
            version: '99.0.0',
            released_at: '2026-11-20',
            security: false,
            security_note: '',
            summary: 'Six console languages.',
            highlights: ['Added 6 console languages.'],
            before_upgrade: [],
            changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v99.0.0',
          },
        ],
      });

      // 1. Owner sees the compact violet widget, opens the Popover, then dismisses v99.1.0.
      const ctxOwner = await browser.newContext({ baseURL: BASE_URL, locale: 'en-US' });
      const pageOwner = await ctxOwner.newPage();
      const ownerRequests = await proxyBrowserCheck(pageOwner);
      const slug = await asOwner(pageOwner);

      const widget = pageOwner.getByTestId('update-widget');
      await expect(widget).toBeVisible({ timeout: 10_000 });
      await expect(widget).toContainText('v99.1.0 available');
      await expect(widget).toContainText('1 note before upgrading');
      expect(ownerRequests.filter((u) => u.pathname === '/v1/updates').length).toBeGreaterThan(0);

      await pageOwner.getByTestId('update-widget-trigger').click();
      const popover = pageOwner.getByTestId('updates-popover');
      await expect(popover).toBeVisible();
      await expect(popover).toContainText('v99.1.0');
      await expect(popover).toContainText('v99.0.0');
      await expect(popover).toContainText('Run gitaudience migrate before starting the new image.');
      await expect(popover.getByRole('link', { name: 'How to upgrade' })).toHaveAttribute('rel', /noopener noreferrer/);
      await popover.getByRole('button', { name: 'Close' }).last().click();
      await expect(popover).toBeHidden();

      // Dismiss via Popconfirm -> collapses to discreet footer link and survives reload.
      await pageOwner.getByTestId('update-widget-dismiss').click();
      await pageOwner.getByRole('button', { name: 'Ignore', exact: true }).click();
      await expect(pageOwner.getByTestId('update-footer-dismissed')).toBeVisible();
      await expect(pageOwner.getByTestId('update-widget')).toHaveCount(0);

      await pageOwner.reload();
      await expect(pageOwner.getByTestId('update-footer-dismissed')).toBeVisible();
      await pageOwner.getByTestId('update-reopen-trigger').click();
      await expect(pageOwner.getByTestId('updates-popover')).toBeVisible();

      // 2. Newer security release overrides ignored state and has no dismiss button.
      await configureFakeCheck({
        updatesCatalog: [
          {
            version: '99.2.0',
            released_at: '2026-12-04',
            security: true,
            security_note: 'Patches session cookie validation.',
            summary: 'Security patch.',
            highlights: ['Hardened session validation.'],
            before_upgrade: [],
            changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v99.2.0',
          },
        ],
      });
      await pageOwner.evaluate(() => localStorage.removeItem('gitaudience.updateCheck'));
      await pageOwner.reload();
      const secWidget = pageOwner.getByTestId('update-widget-security');
      await expect(secWidget).toBeVisible({ timeout: 10_000 });
      await expect(secWidget).toContainText('Security update');
      await expect(secWidget).toContainText('v99.2.0');
      await expect(pageOwner.getByTestId('update-widget-dismiss')).toHaveCount(0);
      await ctxOwner.close();

      // 3. Member sees neither widget nor any POST /v1/updates (even with pre-populated localStorage).
      const ctxMember = await browser.newContext({ baseURL: BASE_URL, locale: 'en-US' });
      const pageMember = await ctxMember.newPage();
      const memberRequests = await proxyBrowserCheck(pageMember);
      await logIn(pageMember, MEMBER_EMAIL);
      await pageMember.evaluate((version) => {
        localStorage.setItem(
          'gitaudience.updateCheck',
          JSON.stringify({
            at: Date.now(),
            version,
            locale: 'en',
            response: {
              current: version,
              latest: '99.2.0',
              update_available: true,
              behind: 1,
              security: true,
              upgrade_url: 'https://github.com/Notifuse/gitaudience#updating',
              releases: [
                {
                  version: '99.2.0',
                  released_at: '2026-12-04',
                  security: true,
                  security_note: 'Patches session cookie validation.',
                  summary: 'Security patch.',
                  highlights: ['Hardened session validation.'],
                  before_upgrade: [],
                  changelog_url: 'https://github.com/Notifuse/gitaudience/releases/tag/v99.2.0',
                },
              ],
            },
          }),
        );
      }, API_VERSION);
      await pageMember.goto(projectUrl(slug));
      await expect(pageMember.getByTestId('sponsor-banner').locator('img')).toBeVisible({ timeout: 10_000 });
      await expect(pageMember.getByTestId('update-widget')).toHaveCount(0);
      await expect(pageMember.getByTestId('update-widget-security')).toHaveCount(0);
      expect(memberRequests.filter((u) => u.pathname === '/v1/updates')).toHaveLength(0);
      await ctxMember.close();

      // 4. Error from /v1/updates stays completely silent.
      await configureFakeCheck({ updatesFailure: 'http_500' });
      const ctxErr = await browser.newContext({ baseURL: BASE_URL, locale: 'en-US' });
      const pageErr = await ctxErr.newPage();
      await proxyBrowserCheck(pageErr);
      const failedUpdate = pageErr.waitForResponse(
        (response) => response.url() === 'https://check.gitaudience.com/v1/updates' && response.status() === 500,
      );
      await logIn(pageErr, ROOT_EMAIL);
      await pageErr.goto(projectUrl(slug));
      await failedUpdate;
      await expect(pageErr.getByTestId('sponsor-banner').locator('img')).toBeVisible({ timeout: 10_000 });
      await expect(pageErr.getByTestId('update-widget')).toHaveCount(0);
      await expect(pageErr.getByTestId('update-widget-security')).toHaveCount(0);
      await ctxErr.close();
    } finally {
      await resetFakeCheck();
    }
  });

  test('T24.8 multi-project tab switching: full owner/repo tabs without initials, /p/orbit/stargazers -> beacon opens /p/beacon/, and EN|FR switcher in tab bar (#127)', async ({
    page,
  }) => {
    await proxyBrowserCheck(page);
    await asOwner(page);
    await page.goto(projectUrl('orbit', '/stargazers'));
    const orbitTab = page.getByTestId('project-tab-orbit');
    const beaconTab = page.getByTestId('project-tab-beacon');
    await expect(orbitTab).toHaveAttribute('aria-current', 'page');
    await expect(orbitTab).toHaveText('neravo/orbit');
    await expect(beaconTab).toHaveText('neravo/beacon');
    await expect(page.getByTestId('add-project-tab')).toBeVisible();
    await beaconTab.click();
    await expect(page).toHaveURL(/\/p\/beacon\/?$/);
    await expect(beaconTab).toHaveAttribute('aria-current', 'page');
    await expect(page.getByText('neravo/beacon').first()).toBeVisible();

    // Sélecteur de langue 6 langues en haut à droite de la barre d'onglets (#152).
    const tabBar = page.getByTestId('project-tabs');
    const frSaved = page.waitForResponse(
      (res) => res.url().endsWith('/api/auth/me/locale') && res.request().method() === 'PUT' && res.status() === 200,
    );
    await tabBar.getByTestId('language-switch').click();
    await page.getByRole('menuitem', { name: /Français/ }).click();
    await frSaved;
    await expect(page.getByRole('heading', { level: 1, name: 'Tableau de bord' })).toBeVisible();
    const deSaved = page.waitForResponse(
      (res) => res.url().endsWith('/api/auth/me/locale') && res.request().method() === 'PUT' && res.status() === 200,
    );
    await tabBar.getByTestId('language-switch').click();
    await page.getByRole('menuitem', { name: /Deutsch/ }).click();
    await deSaved;
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
    const enSaved = page.waitForResponse(
      (res) => res.url().endsWith('/api/auth/me/locale') && res.request().method() === 'PUT' && res.status() === 200,
    );
    await tabBar.getByTestId('language-switch').click();
    await page.getByRole('menuitem', { name: /English/ }).click();
    await enSaved;
    await expect(page.getByRole('heading', { level: 1, name: 'Dashboard' })).toBeVisible();
  });

  test('T24.9 + tab and /projects/new visible for owner, absent and inaccessible for member', async ({ browser }) => {
    const memberCtx = await browser.newContext({ baseURL: BASE_URL, locale: 'en-US' });
    const memberPage = await memberCtx.newPage();
    await proxyBrowserCheck(memberPage);
    await logIn(memberPage, MEMBER_EMAIL);
    await expect(memberPage).toHaveURL(/\/p\/(orbit|beacon)\/?$/);
    await expect(memberPage.getByTestId('project-tab-orbit')).toBeVisible();
    await expect(memberPage.getByTestId('project-tab-beacon')).toBeVisible();
    await expect(memberPage.getByTestId('add-project-tab')).toHaveCount(0);
    await memberPage.goto('/projects/new');
    await expect(memberPage).toHaveURL(/\/p\/(orbit|beacon)\/?$/);
    await memberCtx.close();
  });

  test('T24.10 settings navigation (#131): /settings/github and /settings/users without active project tab; /settings/members leads to /settings/users; a tab keeps the settings section of a finished project; an unfinished project tab opens its setup; outside Settings a tab opens /p/<slug>/; the main navigation has 7 entries without « Agent instructions »', async ({
    page,
  }) => {
    await proxyBrowserCheck(page);
    await asOwner(page);
    // A third project, unfinished (step 3 of its setup).
    const setup = seedWith('settings-seed.ts', z.object({ slug: z.string() }), 'extra-project', 'setup', '3');
    const tabs = page.getByTestId('project-tabs');

    for (const path of ['/settings/github', '/settings/users']) {
      await page.goto(path);
      await expect(page).toHaveURL(new RegExp(`${path.replace(/\//g, '\\/')}$`));
      await expect(page.getByTestId('project-tab-orbit')).toBeVisible();
      await expect(tabs.locator('[aria-current="page"]')).toHaveCount(0);
    }
    await page.goto('/settings/members');
    await expect(page).toHaveURL(/\/settings\/users$/);

    // Depuis une section de projet, l'onglet d'un autre projet achevé ouvre la même section.
    await page.goto(projectUrl('orbit', '/settings/mcp'));
    await expect(page.getByRole('heading', { level: 1, name: 'MCP agent' })).toBeVisible();
    await page.getByTestId('project-tab-beacon').click();
    await expect(page).toHaveURL(/\/p\/beacon\/settings\/mcp$/);
    await page.goto('/settings/users');
    await page.getByTestId('project-tab-beacon').click();
    await expect(page).toHaveURL(/\/p\/beacon\/settings\/users$/);

    // L'onglet d'un projet inachevé ouvre son ajout.
    const listed = (await (await page.request.get('/api/projects')).json()) as {
      projects: { slug: string; onboardingStep: number }[];
    };
    expect(listed.projects.find((project) => project.slug === setup.slug)?.onboardingStep).toBe(3);
    await expect(page.getByTestId(`project-tab-${setup.slug}`)).toHaveAttribute('href', `/p/${setup.slug}/onboarding`);

    // Hors des Réglages, un clic sur un onglet ouvre /p/<slug>/.
    await page.goto(projectUrl('orbit', '/stargazers'));
    await page.getByTestId('project-tab-beacon').click();
    await expect(page).toHaveURL(/\/p\/beacon\/?$/);

    // Barre principale : 7 entrées fixes (sans « Agent instructions ») + les 2 profils visés de beacon sous Tableau de bord (#131, #150).
    const main = page.getByRole('navigation', { name: 'Main navigation' });
    await expect(main.locator(':scope > a')).toHaveCount(7);
    await expect(main.getByRole('link', { name: 'Agent instructions' })).toHaveCount(0);
    await expect(main.getByRole('link')).toHaveText([
      'Dashboard',
      'Founders and CTOs of small companies',
      'Agencies and freelancers',
      'Audience overlap',
      'Stargazers',
      'Companies',
      'Enrichment',
      /^To review/,
      'Settings',
    ]);

    // Le projet inachevé est retiré pour laisser la suite sur deux projets.
    const removed = await page.request.delete(`/api/projects/${setup.slug}`, {
      headers: ORIGIN,
      data: { confirmation: setup.slug },
    });
    expect(removed.status(), await removed.text()).toBe(200);
  });

  test('T26.12 production image rejects forged Ed25519 signature from HTTPS fake-check via alias + NODE_EXTRA_CA_CERTS -> state stays unknown', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await resetFakeCheck();
    await proxyBrowserCheck(page);

    await configureFakeCheck({
      repos: {
        'neravo/orbit': {
          repoId: 3_000_000_000_001,
          ownerId: 4_000_000_000_001,
          stargazerCount: 600,
          status: 'badge',
        },
      },
    });

    await asOwner(page);
    const checkRes = await page.request.post('/api/projects/orbit/entitlement/check', {
      headers: ORIGIN,
      data: { force: true },
    });
    expect(checkRes.status()).toBe(503);
    expect((await checkRes.json()).code).toBe('entitlement_check_unavailable');

    const recorded = await fakeCheckRequests();
    expect(recorded.some((req) => req.path === '/v1/check' && req.repo === 'https://github.com/neravo/orbit')).toBe(
      true,
    );

    const projectBefore = await (await page.request.get('/api/projects/orbit')).json();
    expect(projectBefore.limit.state).toBe('unknown');
  });

  test('T25.13 unknown state with > 500 processed people: unclosable modal displays unavailability message, keeps Check now, hides trim, and API refuses POST /enrichment/trim with 503', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await proxyBrowserCheck(page);
    await asOwner(page);

    // Seed 510 processed people on `orbit` via seed-kit (uses applyPersonEvent, never direct UPDATE).
    seedWith('seed-kit.ts', z.unknown(), 'limit-510', 'orbit');

    const trimRes = await page.request.post('/api/projects/orbit/enrichment/trim', {
      headers: ORIGIN,
      data: { confirmation: 'orbit' },
    });
    expect(trimRes.status()).toBe(503);
    expect((await trimRes.json()).code).toBe('entitlement_check_unavailable');

    await page.goto(projectUrl('orbit', '/'));
    const overlay = page.getByTestId('limit-blocking-overlay');
    await expect(overlay).toBeVisible();
    await expect(overlay.getByTestId('limit-unknown-panel')).toBeVisible();
    await expect(
      overlay.getByRole('heading', { name: 'Verification unavailable right now: the service is not responding' }),
    ).toBeVisible();
    await expect(overlay.getByRole('button', { name: 'Check now' })).toBeVisible();
    await expect(overlay.getByTestId('limit-choice-trim')).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(overlay).toBeVisible();
  });

  test('T25.10 project blocked by > 500 limit: unclosable modal, 2nd project accessible via tab; sidebar Settings opens /settings/github directly, Users opens /settings/users; the settings bar shows project sections only for the 2nd project; its tab from /settings/github opens /p/<slug>/settings/github', async ({
    page,
  }) => {
    await proxyBrowserCheck(page);
    await logIn(page, ROOT_EMAIL);
    await page.goto(projectUrl('orbit', '/'));
    const overlay = page.getByTestId('limit-blocking-overlay');
    await expect(overlay).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(overlay).toBeVisible();

    await page.getByTestId('project-tab-beacon').click();
    await expect(page).toHaveURL(/\/p\/beacon\/?$/);
    await expect(page.getByTestId('limit-blocking-overlay')).toHaveCount(0);

    await page.getByTestId('project-tab-orbit').click();
    await expect(overlay).toBeVisible();
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'Settings', exact: true })
      .click();
    await expect(page).toHaveURL(/\/settings\/github$/);
    await expect(page.getByTestId('limit-blocking-overlay')).toHaveCount(0);

    // Barre des Réglages : sections de projet pour beacon seulement, jamais pour orbit (bloqué).
    const sections = page.getByRole('navigation', { name: 'Settings sections' });
    for (const name of ['General', 'Agent instructions', 'Target profiles', 'Compared repos', 'MCP agent']) {
      await expect(sections.getByRole('link', { name })).toHaveAttribute('href', /^\/p\/beacon\/settings\//);
    }
    await expect(sections.locator('a[href^="/p/orbit"]')).toHaveCount(0);

    await sections.getByRole('link', { name: 'Users' }).click();
    await expect(page).toHaveURL(/\/settings\/users$/);
    await expect(page.getByTestId('limit-blocking-overlay')).toHaveCount(0);
    await expect(sections.locator('a[href^="/p/orbit"]')).toHaveCount(0);

    await page.goto('/settings/github');
    await page.getByTestId('project-tab-beacon').click();
    await expect(page).toHaveURL(/\/p\/beacon\/settings\/github$/);
    await expect(page.getByRole('heading', { level: 1, name: 'GitHub Apps' })).toBeVisible();
  });
});
