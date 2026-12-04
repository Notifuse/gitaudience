import { describe, expect, it } from 'vitest';
import { brandColors, buttonPalette, cssColors, geoBins, palette, radii } from './palette.js';

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseHex(hex: string): Rgb {
  const clean = hex.replace('#', '');
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  };
}

function composite(fg: string, bg: string): Rgb {
  const bgRgb = parseHex(bg);
  const rgba = fg.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/);
  if (rgba === null) return parseHex(fg);
  const r = Number(rgba[1]);
  const g = Number(rgba[2]);
  const b = Number(rgba[3]);
  const a = Number(rgba[4]);
  return {
    r: a * r + (1 - a) * bgRgb.r,
    g: a * g + (1 - a) * bgRgb.g,
    b: a * b + (1 - a) * bgRgb.b,
  };
}

function relativeLuminance(rgb: Rgb): number {
  const linear = [rgb.r, rgb.g, rgb.b].map((channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (linear[0] ?? 0) + 0.7152 * (linear[1] ?? 0) + 0.0722 * (linear[2] ?? 0);
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(composite(fg, bg));
  const l2 = relativeLuminance(parseHex(bg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('console palette (pastel base, Notifuse violet, #132) and WCAG 2.1 AA contrast ratios (spec §2, §3.2, §6)', () => {
  it('ensures >= 4.5:1 for primary text, secondary text, and 70% muted text on every surface', () => {
    for (const surface of [palette.base100, palette.base200, palette.base300]) {
      expect(contrastRatio(palette.baseContent, surface), `base-content on ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.baseContent70, surface), `base-content/70 on ${surface}`).toBeGreaterThanOrEqual(
        4.5,
      );
    }
    expect(contrastRatio(palette.baseContent80, palette.base100)).toBeGreaterThanOrEqual(4.5);

    const softSurfaces = [
      ['primarySoft', palette.primarySoft],
      ['secondarySoft', palette.secondarySoft],
      ['accentSoft', palette.accentSoft],
      ['infoSoft', palette.infoSoft],
      ['successSoft', palette.successSoft],
      ['warningSoft', palette.warningSoft],
      ['errorSoft', palette.errorSoft],
    ] as const;

    for (const [name, surface] of softSurfaces) {
      expect(contrastRatio(palette.baseContent, surface), `base-content on ${name}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.baseContent70, surface), `base-content/70 on ${name}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('ensures >= 3.0:1 for the base-content 50% outlines still in use (upcoming onboarding step, drop zone)', () => {
    expect(contrastRatio(palette.baseContent50, palette.base100)).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(palette.baseContent50, palette.base200)).toBeGreaterThanOrEqual(3.0);
  });

  it('outlines checkboxes, radios and OTP boxes at rest with control-border (#888D9E, >= 3.0:1 on their surfaces, #132)', () => {
    // The outline is the only visible boundary of these controls at rest.
    expect(palette.controlBorder).toBe('#888D9E');
    expect(cssColors['control-border']).toBe(palette.controlBorder);
    // Une case non cochée se pose sur base-100, base-200 ou un fond doux à 8 % (§2.7) : les sept fonds doux.
    const restingSurfaces = [
      ['base-100', palette.base100],
      ['base-200', palette.base200],
      ['primary-soft', palette.primarySoft],
      ['secondary-soft', palette.secondarySoft],
      ['accent-soft', palette.accentSoft],
      ['info-soft', palette.infoSoft],
      ['success-soft', palette.successSoft],
      ['warning-soft', palette.warningSoft],
      ['error-soft', palette.errorSoft],
    ] as const;
    for (const [name, surface] of restingSurfaces) {
      expect(contrastRatio(palette.controlBorder, surface), `control-border on ${name}`).toBeGreaterThanOrEqual(3.0);
    }
    // Sur base-300, la case n'est admise que désactivée (§2.7) : le contour y passe sous 3 : 1.
    expect(contrastRatio(palette.controlBorder, palette.base300)).toBeLessThan(3.0);
    // Survol et focus : le contour passe en violet, encore >= 3 : 1 sur ces surfaces.
    for (const surface of [palette.base100, palette.base200]) {
      expect(
        contrastRatio(palette.primary, surface),
        `checked or focused control on ${surface}`,
      ).toBeGreaterThanOrEqual(3.0);
    }
  });

  it('keeps the text field and select outline at btn-border (bounded WCAG exception, #132) and >= 3.0:1 for hover and focus outlines', () => {
    // Exception assumée et bornée aux champs texte et sélecteurs (#132) : contour au repos sous 3 : 1.
    expect(contrastRatio(buttonPalette.line, palette.base100)).toBeLessThan(3.0);
    expect(palette.controlBorder).not.toBe(buttonPalette.line);
    for (const surface of [palette.base100, palette.base200]) {
      expect(contrastRatio(palette.primary, surface), `focus outline on ${surface}`).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(palette.primaryHover, surface), `hover outline on ${surface}`).toBeGreaterThanOrEqual(3.0);
      expect(contrastRatio(palette.primaryText, surface), `focus ring on ${surface}`).toBeGreaterThanOrEqual(3.0);
    }
  });

  it('ensures >= 4.5:1 for menu ink and menu icon text on their surfaces, and keeps menu-icon off base-300 text (§2.7)', () => {
    // Encre des menus, segments inactifs (piste primary-light ; sur la photo, les inactifs sont en base-100), pastille
    // neutre (menu-hover) ; base-300 reste vérifié bien qu'aucune encre de menu ne s'y pose plus.
    const menuInkSurfaces = [
      ['base-100', palette.base100],
      ['base-200', palette.base200],
      ['base-300', palette.base300],
      ['menu-hover', buttonPalette.menuHover],
      ['primary-light', palette.primaryLight],
    ] as const;
    for (const [name, surface] of menuInkSurfaces) {
      expect(contrastRatio(buttonPalette.menuInk, surface), `menu-ink on ${name}`).toBeGreaterThanOrEqual(4.5);
    }
    // Icônes des menus et texte des étapes à venir ou terminées non cliquables du parcours (base-200).
    const menuIconSurfaces = [
      ['base-100', palette.base100],
      ['base-200', palette.base200],
      ['menu-hover', buttonPalette.menuHover],
    ] as const;
    for (const [name, surface] of menuIconSurfaces) {
      expect(contrastRatio(buttonPalette.menuIcon, surface), `menu-icon on ${name}`).toBeGreaterThanOrEqual(4.5);
    }
    // « menu-icon n'est jamais un texte sur base-300 » : il y passe sous 4,5 : 1.
    expect(contrastRatio(buttonPalette.menuIcon, palette.base300)).toBeLessThan(4.5);
  });

  it('pins the values of the two bounded exceptions to the 3:1 threshold and of the control outline (§2.7, #132)', () => {
    const ratio = (fg: string, bg: string) => Number(contrastRatio(fg, bg).toFixed(2));
    // Exception 1 : contour au repos des champs texte et des sélecteurs.
    expect(ratio(buttonPalette.line, palette.base100)).toBe(1.28);
    expect(ratio(buttonPalette.line, palette.base200)).toBe(1.23);
    // Exception 2 : barres au repos des cartes de répartition, violettes et grises.
    expect(palette.primaryTint200).toBe('#DDD9FF');
    expect(ratio(palette.primaryTint200, palette.base100)).toBe(1.36);
    expect(palette.baseContent20).toBe('rgba(22, 22, 22, 0.2)');
    expect(ratio(palette.baseContent20, palette.base100)).toBe(1.54);
    for (const bar of [palette.primaryTint200, palette.baseContent20]) {
      expect(contrastRatio(bar, palette.base100), `resting bar ${bar}`).toBeLessThan(3.0);
    }
    // La barre active s'en distingue à 3,48 : 1.
    expect(ratio(palette.primary, palette.primaryTint200)).toBe(3.48);
    // Contour des cases à cocher, radios et cases du code.
    expect(ratio(palette.controlBorder, palette.base100)).toBe(3.31);
    expect(ratio(palette.controlBorder, palette.base200)).toBe(3.16);
  });

  it('uses a single violet scale (hover #4B3FD6, active #3B33C1), one link ink and one text ink, without duplicate tokens', () => {
    expect(palette.primary).toBe('#6A5AF9');
    expect(palette.primaryText).toBe('#5B4BEB');
    expect(palette.primaryHover).toBe('#4B3FD6');
    expect(palette.primaryActive).toBe('#3B33C1');
    expect(palette.primarySoft).toBe('#F5F4FF');
    expect(palette.primaryLight).toBe('#EFEDFF');
    expect(palette.baseContent).toBe('#161616');

    const violetFamily = [
      palette.primary,
      palette.primaryText,
      palette.primaryHover,
      palette.primaryActive,
      palette.primarySoft,
      palette.primaryLight,
      palette.primaryTint200,
      palette.primaryTint300,
    ];
    expect(new Set(violetFamily).size).toBe(violetFamily.length);

    // Plus de doublons : ni seconde échelle de boutons, ni seconde encre de texte, ni alias de même valeur.
    for (const removed of [
      'btn-primary',
      'btn-primary-hover',
      'btn-primary-active',
      'btn-primary-soft',
      'btn-ink',
      'primary-text-hover',
      'primary-text-active',
      'primary-soft-border',
    ]) {
      expect(Object.keys(cssColors), removed).not.toContain(removed);
    }
    expect(Object.keys(buttonPalette).sort()).toEqual(
      [
        'danger',
        'dangerActive',
        'dangerHover',
        'focusShadow',
        'line',
        'lineSoft',
        'menuHover',
        'menuIcon',
        'menuInk',
      ].sort(),
    );
    const violetAndInkValues = new Set<string>([...violetFamily, palette.baseContent]);
    for (const [key, value] of Object.entries(buttonPalette)) {
      expect(violetAndInkValues.has(value), `buttonPalette.${key} duplicates a palette value`).toBe(false);
    }
  });

  it('ensures >= 4.5:1 for violet text on light violet backgrounds (filled primary button, selected options, active entries)', () => {
    const pairs = [
      ['filled primary at rest', palette.primaryText, palette.primarySoft],
      ['filled primary hover and active', palette.primaryText, palette.primaryLight],
      ['text primary hover', palette.primaryHover, palette.primarySoft],
      ['text primary active', palette.primaryActive, palette.primaryLight],
      ['active navigation entry', palette.primaryHover, palette.primaryLight],
      ['selected option', palette.primaryActive, palette.primaryLight],
      ['selected option hovered', palette.primaryActive, palette.primaryTint300],
      ['muted text on active entry', palette.baseContent70, palette.primaryLight],
    ] as const;
    for (const [label, fg, bg] of pairs) {
      expect(contrastRatio(fg, bg), `${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('ensures >= 3.0:1 between the active distribution bar and the light violet bars, and for the active entry filet', () => {
    expect(contrastRatio(palette.primary, palette.primaryTint200)).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio(palette.primary, palette.primaryLight)).toBeGreaterThanOrEqual(3.0);
  });

  it('ensures >= 4.5:1 for danger buttons: text on white, white on fill, and text on soft danger backgrounds, at rest, hover and press', () => {
    expect(buttonPalette.danger).toBe('#DC2626');
    for (const ink of [buttonPalette.danger, buttonPalette.dangerHover, buttonPalette.dangerActive]) {
      expect(contrastRatio(ink, palette.base100), `${ink} on base-100`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.base100, ink), `base-100 on ${ink}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(buttonPalette.danger, palette.base200)).toBeGreaterThanOrEqual(4.5);
    // Variante filled : le texte reste `danger` au survol et à l'appui (antd), sur errorSoft puis errorSoftBorder.
    expect(contrastRatio(buttonPalette.danger, palette.errorSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(buttonPalette.danger, palette.errorSoftBorder)).toBeGreaterThanOrEqual(4.5);
    // Variante text : survol en dangerHover sur errorSoft, appui en dangerActive sur errorSoftBorder.
    expect(contrastRatio(buttonPalette.dangerHover, palette.errorSoft)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(buttonPalette.dangerActive, palette.errorSoftBorder)).toBeGreaterThanOrEqual(4.5);
  });

  it('ensures >= 4.5:1 on pills (*-light), neutral surfaces, primary buttons, and solid danger buttons', () => {
    // Pastilles d'état sur leurs fonds clairs 25 % (*-light, §2.5, §2.7).
    const pillPairs = [
      ['primary', palette.primaryContent, palette.primary],
      ['primary hover', palette.primaryContent, palette.primaryHover],
      ['primary active', palette.primaryContent, palette.primaryActive],
      ['secondary-light', palette.secondaryContent, palette.secondaryLight],
      ['accent-light', palette.accentContent, palette.accentLight],
      ['info-light', palette.infoContent, palette.infoLight],
      ['success-light', palette.successContent, palette.successLight],
      ['warning-light', palette.warningContent, palette.warningLight],
      ['error-light', palette.errorContent, palette.errorLight],
      ['neutral', palette.base100, palette.neutral],
      ['neutral hover', palette.base100, palette.neutralHover],
      ['solid danger', palette.base100, palette.errorContent],
      ['solid danger hover', palette.base100, palette.errorContentHover],
    ] as const;

    for (const [label, fg, bg] of pillPairs) {
      expect(contrastRatio(fg, bg), `${label} (${fg} on ${bg})`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('ensures >= 4.5:1 for primary-text links, focus, and semantic *-content inks on light surfaces', () => {
    for (const surface of [palette.base100, palette.base200, palette.base300]) {
      expect(contrastRatio(palette.primaryText, surface), `primary-text on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const surface of [palette.base100, palette.base200]) {
      expect(contrastRatio(palette.primaryHover, surface), `primary-hover on ${surface}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(palette.primaryActive, surface), `primary-active on ${surface}`).toBeGreaterThanOrEqual(4.5);
    }

    const inksOnWhite = [
      palette.secondaryContent,
      palette.secondaryContentHover,
      palette.secondaryContentActive,
      palette.accentContent,
      palette.accentContentHover,
      palette.accentContentActive,
      palette.infoContent,
      palette.infoContentHover,
      palette.infoContentActive,
      palette.successContent,
      palette.successContentHover,
      palette.successContentActive,
      palette.warningContent,
      palette.warningContentHover,
      palette.warningContentActive,
      palette.errorContent,
      palette.errorContentHover,
      palette.errorContentActive,
    ];
    for (const ink of inksOnWhite) {
      expect(contrastRatio(ink, palette.base100), `${ink} on base-100`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('ensures >= 4.5:1 for the text, header label and `$` of the code blocks on code-bg, with their tokens pinned', () => {
    // Blocs de commande et de prompt « ardoise violette » : fond `code-bg`, sans bordure.
    expect(palette.codeBg).toBe('#2B2840');
    expect(palette.codeInk).toBe('#F4F3FB');
    expect(palette.codeMuted).toBe('#C3BFDB');
    expect(palette.codeRule).toBe('#3B3756');
    expect(palette.codeEdge).toBe('#4A4569');
    for (const key of ['code-bg', 'code-ink', 'code-muted', 'code-rule', 'code-edge'] as const) {
      expect(cssColors[key], key).toBeDefined();
    }
    const inks = [
      ['code text and copy button label', palette.codeInk],
      ['header label', palette.codeMuted],
      ['$ before a command', palette.accent],
      ['focus ring', palette.accent],
    ] as const;
    for (const [label, ink] of inks) {
      expect(contrastRatio(ink, palette.codeBg), `${label} on code-bg`).toBeGreaterThanOrEqual(4.5);
    }
    // Filet de l'en-tête et contour du bouton : décor (le bouton se reconnaît à son texte), plus clairs que le fond.
    for (const line of [palette.codeRule, palette.codeEdge]) {
      expect(contrastRatio(line, palette.codeBg), `${line} on code-bg`).toBeGreaterThan(1);
      expect(contrastRatio(line, palette.codeBg), `${line} on code-bg`).toBeLessThan(3.0);
    }
  });

  it('ensures >= 4.5:1 for every geo map bin and pins exact radii and brand colors', () => {
    for (const [key, bin] of Object.entries(geoBins)) {
      expect(contrastRatio(bin.ink, bin.fill), `geoBins.${key}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(geoBins.under10.fill).toBe(palette.primarySoft);
    expect(geoBins.from10.fill).toBe(palette.primaryLight);
    expect(geoBins.from25.fill).toBe(palette.primaryTint200);
    expect(geoBins.from50.fill).toBe(palette.primaryTint300);
    expect(geoBins.from100.fill).toBe(palette.primary);

    expect(radii).toEqual({
      box: 8,
      field: 6,
      selector: 4,
      checkbox: 4,
      xs: 3,
    });

    expect(brandColors.starGradientFrom).toBe('#FFD43B');
    expect(brandColors.starGradientTo).toBe('#FF7A1A');
  });
});
