import { expect, type Page } from '@playwright/test';
import { test } from './coverage-fixture.js';
import { latestMessageTo, mailpit } from './mailpit.js';
import { logIn } from './stack.js';

/**
 * Login journeys on the Docker stack (fiche 10, fiche 00, v17), with Mailpit
 * as SMTP. Runs on an empty database where ROOT_EMAIL is the sole member.
 */

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

const ROOT_EMAIL = process.env.E2E_ROOT_EMAIL ?? 'owner@example.test';

async function askForCode(page: Page, email: string): Promise<void> {
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', { name: 'Send a code' }).click();
  await expect(page.getByText(`If this address has access, a code has been sent to ${email}.`)).toBeVisible();
}

test.describe('login (fiche 10, v17)', () => {
  test('T00.7 on an empty database, the console leads to the login screen', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByLabel('Email address')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send a code' })).toBeVisible();
    await expect(page.getByText('Self-hosted · Elastic License 2.0')).toHaveCount(0);
  });

  test('T10.1 first login and logout: ROOT_EMAIL receives a code by email, logs in as owner, signs out; another address receives nothing and sees the same message', async ({
    page,
    browser,
  }) => {
    const stranger = `stranger-${Date.now()}@example.test`;
    const strangerPage = await browser.newPage();
    await strangerPage.goto('/login');
    await askForCode(strangerPage, stranger);
    await strangerPage.close();

    const before = await mailpit.count();
    await page.goto('/login');
    await askForCode(page, ROOT_EMAIL);
    const message = await latestMessageTo(ROOT_EMAIL, before);
    const code = message.text.match(/\b(\d{6})\b/)?.[1];
    expect(code).toMatch(/^\d{6}$/);
    expect(await mailpit.addressees()).not.toContain(stranger);

    // First digit box receives focus immediately when the code step opens; typing the 6th digit auto-submits.
    await expect(page.getByLabel('Digit 1')).toBeFocused();
    await page.keyboard.type(code ?? '');
    // On an empty DB with 0 projects, owner lands on /projects/new (v17).
    await expect(page).toHaveURL(/\/(projects\/new|p\/[^/]+)/);
    const me = await page.request.get('/api/auth/me');
    expect(me.status()).toBe(200);
    expect(await me.json()).toMatchObject({ email: ROOT_EMAIL, role: 'owner', isRoot: true });

    await expect(page.getByText(new RegExp(ROOT_EMAIL.replaceAll('.', '\\.')))).toBeVisible();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await page.request.get('/api/auth/me')).status()).toBe(401);
    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
  });

  for (const [locale, heading, photoLabel] of [
    ['en-US', 'Sign in', 'Photo by'],
    ['fr-FR', 'Se connecter', 'Photo par'],
  ] as const) {
    test(`T10.18 the login screen (${locale}): no getting-started block or license footer, single photo credit link, zero Sponsor banner and zero requests to another domain`, async ({
      browser,
      baseURL,
    }) => {
      const context = await browser.newContext({ locale });
      const page = await context.newPage();
      const origins = new Set<string>();
      page.on('request', (request) => {
        origins.add(new URL(request.url()).origin);
      });
      await page.goto('/login?invitation=unknown-token');
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
      await page.waitForLoadState('networkidle');

      await expect(page.getByText(/Getting started|La mise en route/)).toHaveCount(0);
      await expect(page.getByText('Self-hosted · Elastic License 2.0')).toHaveCount(0);
      await expect(page.getByTestId('sponsor-banner')).toHaveCount(0);
      await expect(page.getByText(photoLabel)).toBeVisible();
      const authorLink = page.getByRole('link', { name: 'Tim de Groot', exact: true });
      await expect(authorLink).toHaveAttribute('href', 'https://unsplash.com/@timdegroot');
      await expect(authorLink).toHaveAttribute('target', '_blank');
      await expect(authorLink).toHaveAttribute('rel', 'noopener noreferrer');
      await expect(page.getByRole('link', { name: 'Unsplash', exact: true })).toHaveCount(0);
      const background = await page
        .locator('div.bg-cover')
        .evaluate((node) => node.ownerDocument.defaultView?.getComputedStyle(node).backgroundImage ?? '');
      expect(background).toMatch(/login-bg[^"]*\.webp/);
      expect([...origins]).toEqual([new URL(baseURL ?? '').origin]);
      await context.close();
    });
  }

  test('T10.18 OTP input does not submit when incomplete, auto-submits once on paste, and prevents duplicate verify requests while in-flight', async ({
    page,
  }) => {
    const before = await mailpit.count();
    await page.goto('/login');
    await askForCode(page, ROOT_EMAIL);
    const message = await latestMessageTo(ROOT_EMAIL, before);
    const code = message.text.match(/\b(\d{6})\b/)?.[1];
    expect(code).toMatch(/^\d{6}$/);

    let verifyCount = 0;
    let releaseVerify: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    await page.route('**/api/auth/verify', async (route) => {
      verifyCount += 1;
      await gate;
      await route.continue();
    });

    // 1. Incomplete code (5 digits): no verify request and submit button stays disabled.
    await expect(page.getByLabel('Digit 1')).toBeFocused();
    await page.keyboard.type((code ?? '').slice(0, 5));
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeDisabled();
    expect(verifyCount).toBe(0);

    // 2. Pasting a full 6-digit code auto-submits exactly once, even if Enter is pressed while in-flight.
    await page.getByLabel('Digit 1').focus();
    await page.evaluate(`navigator.clipboard.writeText(${JSON.stringify(code ?? '')})`);
    await page.keyboard.press('ControlOrMeta+V');
    await expect.poll(() => verifyCount).toBe(1);
    await page.keyboard.press('Enter');
    expect(verifyCount).toBe(1);

    releaseVerify();
    await expect(page).toHaveURL(/\/(projects\/new|p\/[^/]+)/);
    expect(verifyCount).toBe(1);
  });

  test('the login screen in French', async ({ browser }) => {
    const context = await browser.newContext({ locale: 'fr-FR' });
    const page = await context.newPage();
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'Se connecter' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Envoyer un code' })).toBeVisible();
    await context.close();
  });

  test('a refused code empties the boxes and shows the catalog error message', async ({ page }) => {
    const stranger = `refused-${Date.now()}@example.test`;
    await page.goto('/login');
    await askForCode(page, stranger);
    // Typing the 6th digit auto-submits the code.
    await page.keyboard.type('123456');
    await expect(page.getByRole('alert').filter({ hasText: 'Invalid or expired code.' })).toBeVisible();
    for (let index = 1; index <= 6; index += 1) {
      await expect(page.getByLabel(`Digit ${index}`)).toHaveValue('');
    }
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeDisabled();
  });

  test('too many requests for an address (rate_limited) shows its message', async ({ page }) => {
    const stranger = `rate-${Date.now()}@example.test`;
    await page.goto('/login');
    for (let index = 0; index < 3; index += 1) {
      await askForCode(page, stranger);
      await page.getByRole('button', { name: 'Change email' }).click();
    }
    await page.getByLabel('Email address').fill(stranger);
    await page.getByRole('button', { name: 'Send a code' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Too many requests. Try again later.' })).toBeVisible();
  });

  test('an invitation fills in the email; invalid invitation and expired login link show their alerts', async ({
    page,
    browser,
  }) => {
    const invited = `invited-${Date.now()}@example.test`;
    await logIn(page, ROOT_EMAIL);
    const before = await mailpit.count();
    const sent = await page.request.post('/api/members/invitations', {
      headers: { Origin: new URL(page.url()).origin },
      data: { email: invited, role: 'member', locale: 'en' },
    });
    expect(sent.status()).toBe(201);
    const message = await latestMessageTo(invited, before);
    const link = message.text.match(/https?:\/\/\S+\/login\?invitation=[A-Za-z0-9_-]+/)?.[0];
    expect(link).toBeDefined();

    const context = await browser.newContext({ locale: 'en-US' });
    const guest = await context.newPage();
    await guest.goto(new URL(link ?? '').pathname + new URL(link ?? '').search);
    await expect(guest.getByLabel('Email address')).toHaveValue(invited);
    await guest.goto('/login?invitation=unknown-token');
    await expect(
      guest.getByRole('alert').filter({ hasText: 'This invitation link is invalid or has expired.' }),
    ).toBeVisible();
    await expect(guest.getByLabel('Email address')).toHaveValue('');
    await guest.goto('/login?error=invalid_code');
    await expect(guest.getByRole('alert').filter({ hasText: 'Invalid or expired code.' })).toBeVisible();
    await expect(guest.getByLabel('Email address')).toHaveValue('');
    await context.close();
  });
});
