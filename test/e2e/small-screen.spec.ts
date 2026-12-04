import { expect } from '@playwright/test';
import { test } from './coverage-fixture.js';

const languages = [
  ['en-US', 'en', 'Designed for a desktop'],
  ['fr-FR', 'fr', 'Conçue pour un ordinateur'],
  ['de-DE', 'de', 'Für den Computer entwickelt'],
  ['es-ES', 'es', 'Diseñada para un ordenador'],
  ['pt-PT', 'pt-BR', 'Feita para usar no computador'],
  ['zh-TW', 'zh-CN', '专为电脑设计'],
] as const;

test.describe('desktop console notice and first-visit browser language', () => {
  for (const [browserLocale, locale, heading] of languages) {
    test(`a first mobile visit detects ${browserLocale} and explains the desktop layout`, async ({ browser }) => {
      const context = await browser.newContext({ locale: browserLocale, viewport: { width: 390, height: 844 } });
      try {
        const page = await context.newPage();
        await page.goto('/login');
        const dialog = page.getByRole('dialog', { name: heading });
        await expect(dialog).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(await dialog.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
        await expect(dialog.getByRole('link')).toHaveAttribute('href', 'https://www.gitaudience.com');
        const continueButton = dialog.getByRole('button', { name: /./ }).last();
        expect((await continueButton.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        expect((await dialog.getByTestId('language-switch').boundingBox())?.height).toBeGreaterThanOrEqual(44);
        expect(await dialog.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
      } finally {
        await context.close();
      }
    });
  }

  test('resize opens the notice, the language menu works inside it, and dismissal survives navigation and reload', async ({
    browser,
  }) => {
    const context = await browser.newContext({ locale: 'fr-FR', viewport: { width: 1024, height: 768 } });
    try {
      const page = await context.newPage();
      await page.goto('/login');
      const notice = page.getByTestId('desktop-screen-notice');
      await expect(page.getByRole('heading', { name: 'Se connecter' })).toBeVisible();
      await expect(notice).toBeHidden();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(notice).toBeVisible();
      await page.setViewportSize({ width: 1024, height: 768 });
      await expect(notice).toBeHidden();
      await page.setViewportSize({ width: 320, height: 568 });
      await expect(notice).toBeVisible();
      await notice.getByTestId('language-switch').click();
      await notice.getByRole('menuitem').filter({ hasText: 'Deutsch' }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'de');
      await expect(notice.getByRole('heading')).toHaveText('Für den Computer entwickelt');
      expect(await notice.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(false);
      // The native modal makes the login form inert, including programmatic focus.
      await notice.getByTestId('language-switch').focus();
      await page.getByLabel('E-Mail-Adresse').focus();
      await expect(notice.getByTestId('language-switch')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(notice.getByRole('button', { name: 'Auf diesem Bildschirm fortfahren' })).toBeFocused();
      await notice.getByRole('button', { name: 'Auf diesem Bildschirm fortfahren' }).click();
      await expect(notice).toBeHidden();
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', 'de');
      await expect(notice).toBeHidden();
      await expect(page.getByLabel('E-Mail-Adresse')).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('unsupported browser language falls back to English, Escape dismisses, and unavailable storage is tolerated', async ({
    browser,
  }) => {
    const context = await browser.newContext({ locale: 'ja-JP', viewport: { width: 844, height: 390 } });
    try {
      await context.addInitScript(`Object.defineProperty(window, 'sessionStorage', {
        get() { throw new DOMException('Storage is unavailable', 'SecurityError'); }
      });`);
      const page = await context.newPage();
      await page.goto('/login');
      const notice = page.getByRole('dialog', { name: 'Designed for a desktop' });
      await expect(notice).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await notice.getByRole('button', { name: 'Continue on this screen' }).scrollIntoViewIfNeeded();
      await expect(notice.getByRole('button', { name: 'Continue on this screen' })).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(notice).toBeHidden();
      await expect(page.getByLabel('Email address')).toBeVisible();
    } finally {
      await context.close();
    }
  });

  test('a previously chosen language takes precedence over the browser on a fresh visit', async ({ browser }) => {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 390, height: 844 } });
    try {
      await context.addInitScript("window.localStorage.setItem('gitaudience:locale', 'es')");
      const page = await context.newPage();
      await page.goto('/login');
      await expect(page.getByRole('dialog', { name: 'Diseñada para un ordenador' })).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    } finally {
      await context.close();
    }
  });

  test('an explicit language choice on desktop login is remembered on the next visit', async ({ browser }) => {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
    try {
      const page = await context.newPage();
      await page.goto('/login');
      await page.getByTestId('language-switch').click();
      await page.getByRole('menuitem').filter({ hasText: 'Español' }).click();
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    } finally {
      await context.close();
    }
  });
});
