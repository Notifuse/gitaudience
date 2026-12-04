import { expect } from '@playwright/test';
import { buttonPalette, palette, radii } from '../../apps/console/src/theme/palette.js';
import { test } from './coverage-fixture.js';
import { asOwner, projectUrl } from './people.js';

/**
 * Contrôle bout en bout du thème aligné sur la console Notifuse (#132, `docs/identite-graphique.md` §2, §3.5,
 * §4.1, §4.7), les valeurs faisant foi dans `apps/console/src/theme/palette.ts` et `antd.ts` : lit les couleurs
 * calculées par Chromium sur de vrais écrans de la console (aucune page de démonstration) :
 * - bouton principal et champ au focus sur `/login` ;
 * - bouton danger (contour et plein), bouton par défaut (« Cancel » d'une fenêtre) et champ au focus
 *   sur `/p/:slug/settings/general` (suppression d'un projet, refermée par « Cancel » sans rien supprimer).
 */

function hexToRgb(hex: string): string {
  const clean = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Expected 6-digit hex color, got: ${hex}`);
  }
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  return `rgb(${r}, ${g}, ${b})`;
}

// Focus d'un champ : contour `primary` et halo doux de 2 px (`focusShadow`), comme Notifuse (#132, antd.ts `Input`).
const EXPECTED_FIELD_FOCUS_SHADOW = `${buttonPalette.focusShadow} 0px 0px 0px 2px`;

test.describe('console theme aligned on Notifuse, computed colors (décision #132)', () => {
  test('login screen: primary button and focused input expose the Notifuse computed colors', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
    await expect(page.locator('body')).toHaveCSS('background-color', hexToRgb(palette.base200));
    await expect(page.locator('body')).toHaveCSS('color', hexToRgb(palette.baseContent));

    // Champ au focus : fond base-100, contour primary et halo doux de 2 px (#132).
    const emailInput = page.getByLabel('Email address');
    await emailInput.focus();
    await expect(emailInput).toBeFocused();
    await page.mouse.move(0, 0);
    await expect(emailInput).toHaveCSS('background-color', hexToRgb(palette.base100));
    await expect(emailInput).toHaveCSS('color', hexToRgb(palette.baseContent));
    await expect(emailInput).toHaveCSS('border-top-color', hexToRgb(palette.primary));
    await expect(emailInput).toHaveCSS('box-shadow', EXPECTED_FIELD_FOCUS_SHADOW);
    await expect(emailInput).toHaveCSS('border-radius', `${radii.field}px`);

    // Bouton principal activé après saisie d'une adresse (sans soumettre le formulaire).
    await emailInput.fill('theme-check@example.test');
    const sendButton = page.getByRole('button', { name: 'Send a code' });
    await expect(sendButton).toBeEnabled();
    await page.mouse.move(0, 0);
    await expect(sendButton).toHaveCSS('background-color', hexToRgb(palette.primary));
    await expect(sendButton).toHaveCSS('color', hexToRgb(palette.primaryContent));
    await expect(sendButton).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await expect(sendButton).toHaveCSS('border-radius', `${radii.field}px`);
    await expect(sendButton).toHaveCSS('font-weight', '500');
  });

  test('project deletion modal: danger buttons, default Cancel button, and focused confirmation field expose the Notifuse computed colors', async ({
    page,
  }) => {
    const slug = await asOwner(page);
    await page.goto(projectUrl(slug, '/settings/general'));

    // Bouton danger à contour (« Delete project… » : encre `danger` sur base-100, contour `danger`, §4.1, #132).
    const deleteTrigger = page.getByRole('button', { name: 'Delete project…' });
    await expect(deleteTrigger).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(deleteTrigger).toHaveCSS('background-color', hexToRgb(palette.base100));
    await expect(deleteTrigger).toHaveCSS('color', hexToRgb(buttonPalette.danger));
    await expect(deleteTrigger).toHaveCSS('border-top-color', hexToRgb(buttonPalette.danger));
    await expect(deleteTrigger).toHaveCSS('border-radius', `${radii.field}px`);
    await expect(deleteTrigger).toHaveCSS('font-weight', '500');

    // Ouverture de la fenêtre de suppression d'un projet (sans jamais confirmer).
    await deleteTrigger.click();
    const dialog = page.getByRole('dialog', { name: /Delete project / });
    await expect(dialog).toBeVisible();
    await page.mouse.move(0, 0);

    const modalContainer = dialog.locator('.ant-modal-container');
    // Fenêtre : base-100, bordure de 0,5 px `btn-border` (§3.5), rayon `box`.
    await expect(modalContainer).toHaveCSS('background-color', hexToRgb(palette.base100));
    await expect(modalContainer).toHaveCSS('border-top-color', hexToRgb(buttonPalette.line));
    await expect(modalContainer).toHaveCSS('border-radius', `${radii.box}px`);

    // Bouton par défaut (« Cancel » : base-100, encre base-content, contour `btn-border`, §4.1).
    const cancelButton = dialog.getByRole('button', { name: 'Cancel' });
    await expect(cancelButton).toBeVisible();
    await expect(cancelButton).toHaveCSS('background-color', hexToRgb(palette.base100));
    await expect(cancelButton).toHaveCSS('color', hexToRgb(palette.baseContent));
    await expect(cancelButton).toHaveCSS('border-top-color', hexToRgb(buttonPalette.line));
    await expect(cancelButton).toHaveCSS('border-radius', `${radii.field}px`);
    await expect(cancelButton).toHaveCSS('font-weight', '500');

    // Champ de confirmation au focus + bouton danger principal activé (« Delete permanently » : `danger` / base-100).
    const slugInput = dialog.getByLabel('Project slug confirmation');
    await slugInput.fill(slug);
    await slugInput.focus();
    await expect(slugInput).toBeFocused();
    await page.mouse.move(0, 0);
    await expect(slugInput).toHaveCSS('background-color', hexToRgb(palette.base100));
    await expect(slugInput).toHaveCSS('border-top-color', hexToRgb(palette.primary));
    await expect(slugInput).toHaveCSS('box-shadow', EXPECTED_FIELD_FOCUS_SHADOW);

    const confirmDeleteButton = dialog.getByRole('button', { name: 'Delete permanently' });
    await expect(confirmDeleteButton).toBeEnabled();
    await expect(confirmDeleteButton).toHaveCSS('background-color', hexToRgb(buttonPalette.danger));
    await expect(confirmDeleteButton).toHaveCSS('color', hexToRgb(palette.base100));
    await expect(confirmDeleteButton).toHaveCSS('border-top-color', 'rgba(0, 0, 0, 0)');
    await expect(confirmDeleteButton).toHaveCSS('border-radius', `${radii.field}px`);

    // Fermeture sans supprimer le projet afin de laisser la base propre pour le reste de la suite.
    await cancelButton.click();
    await expect(dialog).toBeHidden();
  });
});
