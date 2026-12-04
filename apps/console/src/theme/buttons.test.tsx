import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCache, extractStyle, StyleProvider } from '@ant-design/cssinjs';
import { Button, Checkbox, ConfigProvider, Drawer, Input, Modal, Radio, Select, theme } from 'antd';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  type ButtonTone,
  ToneButton,
  type ToneInk,
  toneInk,
  toneSoftActive,
  toneThemeConfig,
} from '../components/ToneButton.js';
import { consoleTheme } from './antd.js';
import { buttonPalette, palette } from './palette.js';

const stylesPath = fileURLToPath(new URL('../styles.css', import.meta.url));

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Rend un élément antd dans le `StyleProvider layer` et le `ConfigProvider` de la console,
 * et renvoie le HTML généré ainsi que le CSS extrait d'antd.
 */
function renderWithAntd(node: ReactElement): { html: string; css: string } {
  const cache = createCache();
  const html = renderToStaticMarkup(
    <StyleProvider layer cache={cache}>
      <ConfigProvider theme={consoleTheme}>{node}</ConfigProvider>
    </StyleProvider>,
  );
  const css = extractStyle(cache, true);
  return { html, css };
}

/**
 * Extrait le bloc de déclarations d'une règle CSS dont le sélecteur correspond au motif.
 */
function findCssRuleBody(css: string, selectorPattern: RegExp): string {
  for (const match of css.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const selector = (match[1] ?? '').trim();
    const body = match[2] ?? '';
    if (selectorPattern.test(selector)) return body;
  }
  throw new Error(`CSS rule matching ${selectorPattern} not found in ${path.basename(stylesPath)}`);
}

/**
 * Valeur effective d'une variable antd pour le bouton n° `index` du HTML : le bloc `.css-var-X.ant-btn`
 * (jetons de composant `Button`) l'emporte sur le bloc `.css-var-X` (jetons globaux du `ConfigProvider`).
 */
function effectiveButtonVar(html: string, css: string, name: string, index = 0): string | undefined {
  const classes = [...html.matchAll(/class="([^"]*\bant-btn\b[^"]*)"/g)].map((match) => match[1] ?? '');
  const cssVar = /\b(css-var-[A-Za-z0-9_]+)\b/.exec(classes[index] ?? '')?.[1];
  if (cssVar === undefined) throw new Error(`No css-var class on button ${index}`);
  const read = (selector: string): string | undefined => {
    const body = new RegExp(`(?:^|\\})${selector.replace(/\./g, '\\.')}\\{([^}]*)\\}`).exec(css)?.[1];
    if (body === undefined) return undefined;
    return new RegExp(`(?:^|;)${name}:([^;]*)`).exec(body)?.[1];
  };
  return read(`.${cssVar}.ant-btn`) ?? read(`.${cssVar}`);
}

describe('antd console Button tokens (spec §4.1, §7, #132)', () => {
  const tokens = theme.getDesignToken(consoleTheme);
  const button = consoleTheme.components?.Button;

  it('sets every Button component token to match the Notifuse antd button theme', () => {
    expect(button).toBeDefined();
    expect(button?.fontWeight).toBe(500);
    expect(button?.defaultShadow).toBe('none');
    expect(button?.primaryShadow).toBe('none');
    expect(button?.dangerShadow).toBe('none');

    // Ligne 1 : par défaut (fond blanc, contour #E1E3EA, encre base-content, survol et appui violets)
    expect(button?.defaultBg).toBe(palette.base100);
    expect(button?.defaultColor).toBe(palette.baseContent);
    expect(button?.defaultBorderColor).toBe(buttonPalette.line);
    expect(button?.defaultHoverBg).toBe(palette.base100);
    expect(button?.defaultHoverColor).toBe(palette.primaryHover);
    expect(button?.defaultHoverBorderColor).toBe(palette.primaryHover);
    expect(button?.defaultActiveBg).toBe(palette.base100);
    expect(button?.defaultActiveColor).toBe(palette.primaryActive);
    expect(button?.defaultActiveBorderColor).toBe(palette.primaryActive);

    // Ligne 2 : type="primary" sur l'échelle unique du violet (#6A5AF9, survol #4B3FD6, appui #3B33C1), texte blanc
    expect(tokens.colorPrimary.toUpperCase()).toBe(palette.primary);
    expect(tokens.colorPrimaryHover).toBe(palette.primaryHover);
    expect(tokens.colorPrimaryActive).toBe(palette.primaryActive);
    expect(button?.primaryColor).toBe(palette.base100);

    // Ligne 4 : type="text" (encre base-content, survol 5 %)
    expect(button?.textTextColor).toBe(palette.baseContent);
    expect(button?.textTextHoverColor).toBe(palette.baseContent);
    expect(button?.textTextActiveColor).toBe(palette.baseContent);
    expect(button?.textHoverBg).toBe(palette.baseContent5);

    // Ligne 5 : type="link" sur l'encre unique des liens (#5B4BEB)
    expect(tokens.colorLink.toUpperCase()).toBe(palette.primaryText);
    expect(tokens.colorLinkHover).toBe(palette.primaryHover);
    expect(tokens.colorLinkActive).toBe(palette.primaryActive);

    // Lignes 6 à 9 : danger #DC2626, survol #B91C1C, appui #991B1B ; fonds doux lisibles à 4,5 : 1
    expect(tokens.colorBgContainer).toBe(palette.base100);
    expect(button?.colorError).toBe(buttonPalette.danger);
    expect(button?.colorErrorHover).toBe(buttonPalette.dangerHover);
    expect(button?.colorErrorActive).toBe(buttonPalette.dangerActive);
    expect(button?.colorErrorBorder).toBe(buttonPalette.danger);
    expect(buttonPalette.dangerHover).toBe('#B91C1C');
    expect(buttonPalette.dangerActive).toBe('#991B1B');
    expect(button?.dangerColor).toBe(palette.base100);
    expect(button?.colorErrorBg).toBe(palette.errorSoft);
    expect(button?.colorErrorBgFilledHover).toBe(palette.errorSoftBorder);
    expect(button?.colorErrorBgActive).toBe(palette.errorSoftBorder);

    // Lignes 10 et 11 : ghost (default et primary) et variant="outlined" color="primary"
    expect(button?.ghostBg).toBe('transparent');
    expect(button?.defaultGhostColor).toBe(palette.baseContent);
    expect(button?.defaultGhostBorderColor).toBe(buttonPalette.line);

    // Lignes 12 et 14 : variant="filled" primary et variant="text" color="primary"
    expect(tokens.colorPrimaryBg).toBe(palette.primarySoft);
    expect(tokens.colorPrimaryBgHover).toBe(palette.primaryLight);

    // Ligne 13 : variant="filled" par défaut
    expect(tokens.colorFillTertiary).toBe(palette.baseContent8);
    expect(tokens.colorFillSecondary).toBe(palette.baseContent10);
    expect(tokens.colorFill).toBe(palette.baseContent20);

    // Ligne 15 : variant="solid" color="default" (neutral / base-100)
    expect(tokens.colorBgSolid).toBe(palette.neutral);
    expect(tokens.colorBgSolidHover).toBe(palette.neutralHover);
    expect(tokens.colorBgSolidActive).toBe(palette.neutralActive);
    expect(button?.solidTextColor).toBe(palette.base100);

    // Ligne 16 : désactivé
    expect(tokens.colorBgContainerDisabled).toBe(palette.baseContent10);
    expect(tokens.colorTextDisabled).toBe(palette.baseContent20);
    expect(button?.borderColorDisabled).toBe(buttonPalette.line);
    expect(button?.defaultBgDisabled).toBe(palette.baseContent5);
    expect(button?.dashedBgDisabled).toBe(palette.baseContent5);

    // Ligne 17 : focus clavier en primary-text, sans jeton de composant qui le remplace
    expect(tokens.colorPrimaryBorder).toBe(palette.primaryText);
    expect(button?.colorPrimaryBorder).toBeUndefined();
    expect(tokens.lineWidthFocus).toBe(2);
  });

  it('draws the antd button focus ring in primary-text (#5B4BEB, >= 3:1 on base-100 and base-200)', () => {
    for (const node of [
      <Button key="d">Focus</Button>,
      <Button key="p" type="primary">
        Focus
      </Button>,
    ]) {
      const { html, css } = renderWithAntd(node);
      expect(effectiveButtonVar(html, css, '--ant-color-primary-border')?.toUpperCase()).toBe(palette.primaryText);
      expect(css).toContain('outline:var(--ant-line-width-focus) solid var(--ant-color-primary-border)');
    }
  });

  it('emits matching antd classes and CSS variables for every row of spec §4.1', () => {
    const cases: ReadonlyArray<{ label: string; node: ReactElement; classes: readonly string[] }> = [
      {
        label: 'default',
        node: <Button>Default</Button>,
        classes: ['ant-btn-color-default', 'ant-btn-variant-outlined'],
      },
      {
        label: 'primary',
        node: <Button type="primary">Primary</Button>,
        classes: ['ant-btn-color-primary', 'ant-btn-variant-solid'],
      },
      {
        label: 'dashed',
        node: <Button type="dashed">Dashed</Button>,
        classes: ['ant-btn-color-default', 'ant-btn-variant-dashed'],
      },
      {
        label: 'text',
        node: <Button type="text">Text</Button>,
        classes: ['ant-btn-color-default', 'ant-btn-variant-text'],
      },
      { label: 'link', node: <Button type="link">Link</Button>, classes: ['ant-btn-variant-link'] },
      {
        label: 'danger',
        node: <Button danger>Danger</Button>,
        classes: ['ant-btn-color-dangerous', 'ant-btn-variant-outlined'],
      },
      {
        label: 'primary danger',
        node: (
          <Button type="primary" danger>
            Delete
          </Button>
        ),
        classes: ['ant-btn-color-dangerous', 'ant-btn-variant-solid'],
      },
      {
        label: 'text danger',
        node: (
          <Button type="text" danger>
            Text danger
          </Button>
        ),
        classes: ['ant-btn-color-dangerous', 'ant-btn-variant-text'],
      },
      {
        label: 'link danger',
        node: (
          <Button type="link" danger>
            Link danger
          </Button>
        ),
        classes: ['ant-btn-color-dangerous', 'ant-btn-variant-link'],
      },
      {
        label: 'dashed danger',
        node: (
          <Button type="dashed" danger>
            Dashed danger
          </Button>
        ),
        classes: ['ant-btn-color-dangerous', 'ant-btn-variant-dashed'],
      },
      {
        label: 'ghost',
        node: <Button ghost>Ghost</Button>,
        classes: ['ant-btn-color-default', 'ant-btn-background-ghost'],
      },
      {
        label: 'primary ghost',
        node: (
          <Button type="primary" ghost>
            Primary ghost
          </Button>
        ),
        classes: ['ant-btn-color-primary', 'ant-btn-variant-outlined', 'ant-btn-background-ghost'],
      },
      {
        label: 'outlined primary',
        node: (
          <Button color="primary" variant="outlined">
            Outlined
          </Button>
        ),
        classes: ['ant-btn-color-primary', 'ant-btn-variant-outlined'],
      },
      {
        label: 'filled primary',
        node: (
          <Button color="primary" variant="filled">
            Soft primary
          </Button>
        ),
        classes: ['ant-btn-color-primary', 'ant-btn-variant-filled'],
      },
      {
        label: 'filled danger',
        node: (
          <Button color="danger" variant="filled">
            Soft danger
          </Button>
        ),
        classes: ['ant-btn-color-dangerous', 'ant-btn-variant-filled'],
      },
      {
        label: 'filled default',
        node: <Button variant="filled">Soft default</Button>,
        classes: ['ant-btn-color-default', 'ant-btn-variant-filled'],
      },
      {
        label: 'text primary',
        node: (
          <Button color="primary" variant="text">
            Text primary
          </Button>
        ),
        classes: ['ant-btn-color-primary', 'ant-btn-variant-text'],
      },
      {
        label: 'solid default',
        node: (
          <Button color="default" variant="solid">
            Solid default
          </Button>
        ),
        classes: ['ant-btn-color-default', 'ant-btn-variant-solid'],
      },
    ];

    for (const item of cases) {
      const { html } = renderWithAntd(item.node);
      for (const cls of item.classes) {
        expect(html, `${item.label} should emit .${cls}`).toContain(cls);
      }
    }

    const { css } = renderWithAntd(<Button type="primary">Probe</Button>);
    const lowerCss = css.toLowerCase();
    expect(lowerCss).toContain('@layer antd');
    expect(lowerCss).toContain(`--ant-button-primary-color:${palette.base100.toLowerCase()}`);
    expect(lowerCss).toContain(`--ant-button-danger-color:${palette.base100.toLowerCase()}`);
    expect(lowerCss).toContain(`--ant-button-default-bg:${palette.base100.toLowerCase()}`);
    expect(lowerCss).toContain(`--ant-button-default-color:${palette.baseContent.toLowerCase()}`);
    expect(lowerCss).toContain(`--ant-button-default-border-color:${buttonPalette.line.toLowerCase()}`);
    expect(lowerCss).toContain(`--ant-button-default-hover-border-color:${palette.primaryHover.toLowerCase()}`);
    expect(lowerCss).toContain(`--ant-button-solid-text-color:${palette.base100.toLowerCase()}`);
    expect(lowerCss).toContain('--ant-button-font-weight:500');
  });
});

describe('six CSS rules supplementing antd tokens (spec §7, point 4)', () => {
  it('1. styles default dashed buttons with transparent bg, btn-border outline and primary hover', async () => {
    const css = stripCssComments(await readFile(stylesPath, 'utf8'));
    const { html } = renderWithAntd(<Button type="dashed">Dashed</Button>);
    expect(html).toContain('ant-btn-color-default');
    expect(html).toContain('ant-btn-variant-dashed');

    const body = findCssRuleBody(css, /^\.ant-btn-color-default\.ant-btn-variant-dashed$/);
    expect(body).toMatch(/--ant-btn-bg-color\s*:\s*transparent\s*;/);
    expect(body).toMatch(/--ant-btn-bg-color-hover\s*:\s*transparent\s*;/);
    expect(body).toMatch(/--ant-btn-bg-color-active\s*:\s*transparent\s*;/);
    expect(body).toMatch(/--ant-btn-text-color\s*:\s*var\(--color-base-content\)\s*;/);
    expect(body).toMatch(/--ant-btn-text-color-hover\s*:\s*var\(--color-primary-hover\)\s*;/);
    expect(body).toMatch(/--ant-btn-text-color-active\s*:\s*var\(--color-primary-active\)\s*;/);
    expect(body).toMatch(/--ant-btn-border-color\s*:\s*var\(--color-btn-border\)\s*;/);
    expect(body).toMatch(/--ant-btn-border-color-hover\s*:\s*var\(--color-primary-hover\)\s*;/);
    expect(body).toMatch(/--ant-btn-border-color-active\s*:\s*var\(--color-primary-active\)\s*;/);
  });

  it('2. pins default filled button text to base-content for AA contrast across states', async () => {
    const css = stripCssComments(await readFile(stylesPath, 'utf8'));
    const { html } = renderWithAntd(<Button variant="filled">Soft</Button>);
    expect(html).toContain('ant-btn-color-default');
    expect(html).toContain('ant-btn-variant-filled');

    const body = findCssRuleBody(css, /^\.ant-btn-color-default\.ant-btn-variant-filled$/);
    expect(body).toMatch(/--ant-btn-text-color\s*:\s*var\(--color-base-content\)\s*;/);
  });

  it('3. keeps btn-border/base-content on default ghost buttons and switches to base-100 (with focus ring) inside .bg-neutral', async () => {
    const css = stripCssComments(await readFile(stylesPath, 'utf8'));
    const { html } = renderWithAntd(<Button ghost>Ghost</Button>);
    expect(html).toContain('ant-btn-color-default');
    expect(html).toContain('ant-btn-background-ghost');

    const body = findCssRuleBody(css, /^\.ant-btn-color-default\.ant-btn-background-ghost$/);
    expect(body).toMatch(/--ant-btn-text-color-hover\s*:\s*var\(--color-primary-hover\)\s*;/);
    expect(body).toMatch(/--ant-btn-text-color-active\s*:\s*var\(--color-primary-active\)\s*;/);
    expect(body).toMatch(/--ant-btn-border-color-hover\s*:\s*var\(--color-primary-hover\)\s*;/);
    expect(body).toMatch(/--ant-btn-border-color-active\s*:\s*var\(--color-primary-active\)\s*;/);

    const neutralBody = findCssRuleBody(css, /^\.bg-neutral \.ant-btn-color-default\.ant-btn-background-ghost$/);
    expect(neutralBody).toMatch(/--ant-btn-text-color\s*:\s*var\(--color-base-100\)\s*;/);
    expect(neutralBody).toMatch(/--ant-btn-text-color-hover\s*:\s*var\(--color-base-100\)\s*;/);
    expect(neutralBody).toMatch(/--ant-btn-text-color-active\s*:\s*var\(--color-base-100\)\s*;/);
    expect(neutralBody).toMatch(/--ant-btn-border-color\s*:\s*var\(--color-base-100\)\s*;/);
    expect(neutralBody).toMatch(/--ant-btn-border-color-hover\s*:\s*var\(--color-base-100\)\s*;/);
    expect(neutralBody).toMatch(/--ant-btn-border-color-active\s*:\s*var\(--color-base-100\)\s*;/);
    expect(neutralBody).toMatch(/--ant-color-primary-border\s*:\s*var\(--color-base-100\)\s*;/);
  });

  it('4. reads non-solid primary and ToneButton ink colors from --ga-btn-ink* defaulting to the link ink primary-text and the primary-hover/active scale', async () => {
    const css = stripCssComments(await readFile(stylesPath, 'utf8'));
    expect(css).toMatch(/:root\s*\{[^}]*--ga-btn-ink\s*:\s*var\(--color-primary-text\)\s*;/);
    expect(css).toMatch(/:root\s*\{[^}]*--ga-btn-ink-hover\s*:\s*var\(--color-primary-hover\)\s*;/);
    expect(css).toMatch(/:root\s*\{[^}]*--ga-btn-ink-active\s*:\s*var\(--color-primary-active\)\s*;/);

    const body = findCssRuleBody(css, /^\.ant-btn-color-primary:not\(\.ant-btn-variant-solid\)$/);
    expect(body).toMatch(/--ant-btn-color-base\s*:\s*var\(--ga-btn-ink\)\s*;/);
    expect(body).toMatch(/--ant-btn-color-hover\s*:\s*var\(--ga-btn-ink-hover\)\s*;/);
    expect(body).toMatch(/--ant-btn-color-active\s*:\s*var\(--ga-btn-ink-active\)\s*;/);
  });

  it('5. reads primary filled and text active backgrounds from --ga-btn-soft-active defaulting to primary-light', async () => {
    const css = stripCssComments(await readFile(stylesPath, 'utf8'));
    const filled = renderWithAntd(
      <Button color="primary" variant="filled">
        Soft
      </Button>,
    );
    const text = renderWithAntd(
      <Button color="primary" variant="text">
        Ghost
      </Button>,
    );
    expect(filled.html).toContain('ant-btn-color-primary');
    expect(filled.html).toContain('ant-btn-variant-filled');
    expect(text.html).toContain('ant-btn-color-primary');
    expect(text.html).toContain('ant-btn-variant-text');

    expect(css).toMatch(/:root\s*\{[^}]*--ga-btn-soft-active\s*:\s*var\(--color-primary-light\)\s*;/);

    const body = findCssRuleBody(
      css,
      /\.ant-btn-color-primary\.ant-btn-variant-filled[\s\S]*\.ant-btn-color-primary\.ant-btn-variant-text/,
    );
    expect(body).toMatch(/--ant-btn-color-light-active\s*:\s*var\(--ga-btn-soft-active\)\s*;/);
  });

  it('focused outlined Select controls take their focus from tokens, without any CSS ring rule (spec §4.7)', async () => {
    const css = stripCssComments(await readFile(stylesPath, 'utf8'));
    const { html } = renderWithAntd(<Select options={[{ value: 'a', label: 'A' }]} />);
    expect(html).toContain('ant-select-outlined');
    expect(css).not.toMatch(/\.ant-select-focused/);
    expect(css).not.toMatch(/0 0 0 4px/);
  });

  it('renders antd checkboxes and radios with control-border (#888D9E) and text fields with btn-border (#132)', () => {
    const { html, css } = renderWithAntd(
      <>
        <Checkbox>Check</Checkbox>
        <Radio>Radio</Radio>
        <Input />
      </>,
    );
    const cssVar = /\b(css-var-[A-Za-z0-9_]+)\b/.exec(html)?.[1];
    expect(cssVar).toBeDefined();
    const varIn = (selector: string): string | undefined => {
      const body = new RegExp(`(?:^|\\})${selector.replace(/\./g, '\\.')}\\{([^}]*)\\}`).exec(css)?.[1];
      return body === undefined ? undefined : /(?:^|;)--ant-color-border:([^;]*)/.exec(body)?.[1];
    };
    expect(varIn(`.${cssVar}.ant-checkbox-css-var`)).toBe('#888D9E');
    expect(varIn(`.${cssVar}.ant-radio-css-var`)).toBe('#888D9E');
    // Champs texte et sélecteurs : couleur globale `btn-border` (exception WCAG bornée à eux).
    expect(varIn(`.${cssVar}`)?.toUpperCase()).toBe(buttonPalette.line);
  });

  it('6. draws the 0.5px btn-border box border on antd 6 Modal containers and Drawer sections', async () => {
    const css = stripCssComments(await readFile(stylesPath, 'utf8'));
    const modal = renderWithAntd(
      <Modal open={false} footer={null}>
        Modal body
      </Modal>,
    );
    const drawer = renderWithAntd(<Drawer open={false}>Drawer body</Drawer>);
    expect(modal.css).toContain('.ant-modal-container');
    expect(drawer.css).toContain('.ant-drawer-section');

    const body = findCssRuleBody(css, /\.ant-modal-container[\s\S]*\.ant-drawer-section/);
    expect(body).toMatch(/border\s*:\s*0\.5px\s+solid\s+var\(--color-btn-border\)\s*;/);
  });
});

describe('ToneButton (spec §2.2, §4.1, §7)', () => {
  const expectedTones: Record<
    ButtonTone,
    {
      colorPrimary: string;
      colorPrimaryHover: string;
      colorPrimaryActive: string;
      colorPrimaryBg: string;
      colorPrimaryBgHover: string;
      colorPrimaryBorder: string;
      primaryColor: string;
      softActive: string;
      ink: ToneInk;
    }
  > = {
    secondary: {
      colorPrimary: palette.secondary,
      colorPrimaryHover: palette.secondaryHover,
      colorPrimaryActive: palette.secondaryActive,
      colorPrimaryBg: palette.secondarySoft,
      colorPrimaryBgHover: palette.secondarySoftHover,
      colorPrimaryBorder: palette.primaryText,
      primaryColor: palette.secondaryContent,
      softActive: palette.secondarySoftBorder,
      ink: {
        base: palette.secondaryContent,
        hover: palette.secondaryContentHover,
        active: palette.secondaryContentActive,
      },
    },
    accent: {
      colorPrimary: palette.accent,
      colorPrimaryHover: palette.accentHover,
      colorPrimaryActive: palette.accentActive,
      colorPrimaryBg: palette.accentSoft,
      colorPrimaryBgHover: palette.accentSoftHover,
      colorPrimaryBorder: palette.primaryText,
      primaryColor: palette.accentContent,
      softActive: palette.accentSoftBorder,
      ink: {
        base: palette.accentContent,
        hover: palette.accentContentHover,
        active: palette.accentContentActive,
      },
    },
    neutral: {
      colorPrimary: palette.neutral,
      colorPrimaryHover: palette.neutralHover,
      colorPrimaryActive: palette.neutralActive,
      colorPrimaryBg: palette.baseContent8,
      colorPrimaryBgHover: palette.baseContent10,
      colorPrimaryBorder: palette.primaryText,
      primaryColor: palette.base100,
      softActive: palette.baseContent20,
      ink: {
        base: palette.neutral,
        hover: palette.neutralHover,
        active: palette.neutralActive,
      },
    },
    info: {
      colorPrimary: palette.info,
      colorPrimaryHover: palette.infoHover,
      colorPrimaryActive: palette.infoActive,
      colorPrimaryBg: palette.infoSoft,
      colorPrimaryBgHover: palette.infoSoftHover,
      colorPrimaryBorder: palette.primaryText,
      primaryColor: palette.infoContent,
      softActive: palette.infoSoftBorder,
      ink: {
        base: palette.infoContent,
        hover: palette.infoContentHover,
        active: palette.infoContentActive,
      },
    },
    success: {
      colorPrimary: palette.success,
      colorPrimaryHover: palette.successHover,
      colorPrimaryActive: palette.successActive,
      colorPrimaryBg: palette.successSoft,
      colorPrimaryBgHover: palette.successSoftHover,
      colorPrimaryBorder: palette.primaryText,
      primaryColor: palette.successContent,
      softActive: palette.successSoftBorder,
      ink: {
        base: palette.successContent,
        hover: palette.successContentHover,
        active: palette.successContentActive,
      },
    },
    warning: {
      colorPrimary: palette.warning,
      colorPrimaryHover: palette.warningHover,
      colorPrimaryActive: palette.warningActive,
      colorPrimaryBg: palette.warningSoft,
      colorPrimaryBgHover: palette.warningSoftHover,
      colorPrimaryBorder: palette.primaryText,
      primaryColor: palette.warningContent,
      softActive: palette.warningSoftBorder,
      ink: {
        base: palette.warningContent,
        hover: palette.warningContentHover,
        active: palette.warningContentActive,
      },
    },
  };

  it('overrides every primary token, --ga-btn-soft-active and --ga-btn-ink* for all 6 daisyUI tones', () => {
    for (const [tone, expected] of Object.entries(expectedTones) as Array<
      [ButtonTone, (typeof expectedTones)[ButtonTone]]
    >) {
      const cfg = toneThemeConfig(tone);
      const resolved = theme.getDesignToken({
        ...consoleTheme,
        ...cfg,
        token: { ...consoleTheme.token, ...cfg.token },
      });

      expect(resolved.colorPrimary.toUpperCase(), `${tone} colorPrimary`).toBe(expected.colorPrimary);
      expect(resolved.colorPrimaryHover, `${tone} colorPrimaryHover`).toBe(expected.colorPrimaryHover);
      expect(resolved.colorPrimaryActive, `${tone} colorPrimaryActive`).toBe(expected.colorPrimaryActive);
      expect(resolved.colorPrimaryBg, `${tone} colorPrimaryBg`).toBe(expected.colorPrimaryBg);
      expect(resolved.colorPrimaryBgHover, `${tone} colorPrimaryBgHover`).toBe(expected.colorPrimaryBgHover);
      expect(resolved.colorPrimaryBorder, `${tone} colorPrimaryBorder`).toBe(expected.colorPrimaryBorder);
      expect(cfg.components?.Button?.primaryColor, `${tone} primaryColor`).toBe(expected.primaryColor);
      expect(toneSoftActive(tone), `${tone} softActive`).toBe(expected.softActive);
      expect(toneInk(tone), `${tone} ink`).toEqual(expected.ink);
    }
  });

  it('does not inherit the console violet Button tokens inside the console theme (every tone keeps its own primary tokens)', () => {
    for (const [tone, expected] of Object.entries(expectedTones) as Array<
      [ButtonTone, (typeof expectedTones)[ButtonTone]]
    >) {
      const { html, css } = renderWithAntd(<ToneButton tone={tone}>Tone</ToneButton>);
      const read = (name: string) => effectiveButtonVar(html, css, name)?.toUpperCase();
      expect(read('--ant-color-primary'), `${tone} colorPrimary`).toBe(expected.colorPrimary);
      expect(read('--ant-color-primary-hover'), `${tone} colorPrimaryHover`).toBe(expected.colorPrimaryHover);
      expect(read('--ant-color-primary-active'), `${tone} colorPrimaryActive`).toBe(expected.colorPrimaryActive);
      expect(read('--ant-color-primary-bg'), `${tone} colorPrimaryBg`).toBe(expected.colorPrimaryBg.toUpperCase());
      expect(read('--ant-color-primary-bg-hover'), `${tone} colorPrimaryBgHover`).toBe(
        expected.colorPrimaryBgHover.toUpperCase(),
      );
      expect(read('--ant-color-primary-border'), `${tone} focus ring`).toBe(palette.primaryText);
      expect(read('--ant-color-link'), `${tone} colorLink`).toBe(expected.ink.base);
    }
  });

  it('renders a primary Button inside a nested ConfigProvider with --ga-btn-soft-active and --ga-btn-ink* set for every variant', () => {
    for (const [tone, expected] of Object.entries(expectedTones) as Array<
      [ButtonTone, (typeof expectedTones)[ButtonTone]]
    >) {
      const solid = renderWithAntd(<ToneButton tone={tone}>Solid</ToneButton>);
      const solidCss = solid.css.toLowerCase();
      expect(solid.html, `${tone} solid`).toContain('ant-btn-color-primary');
      expect(solid.html, `${tone} solid`).toContain('ant-btn-variant-solid');
      expect(solid.html, `${tone} soft active var`).toContain(`--ga-btn-soft-active:${expected.softActive}`);
      expect(solid.html, `${tone} ink var`).toContain(`--ga-btn-ink:${expected.ink.base}`);
      expect(solid.html, `${tone} ink hover var`).toContain(`--ga-btn-ink-hover:${expected.ink.hover}`);
      expect(solid.html, `${tone} ink active var`).toContain(`--ga-btn-ink-active:${expected.ink.active}`);
      expect(solidCss, `${tone} primaryColor css`).toContain(
        `--ant-button-primary-color:${expected.primaryColor.toLowerCase()}`,
      );
      expect(solidCss, `${tone} colorPrimary css`).toContain(
        `--ant-color-primary:${expected.colorPrimary.toLowerCase()}`,
      );
      expect(solidCss, `${tone} colorPrimaryHover css`).toContain(
        `--ant-color-primary-hover:${expected.colorPrimaryHover.toLowerCase()}`,
      );
      expect(solidCss, `${tone} colorPrimaryActive css`).toContain(
        `--ant-color-primary-active:${expected.colorPrimaryActive.toLowerCase()}`,
      );
      expect(solidCss, `${tone} colorPrimaryBg css`).toContain(
        `--ant-color-primary-bg:${expected.colorPrimaryBg.toLowerCase()}`,
      );
      expect(solidCss, `${tone} colorPrimaryBgHover css`).toContain(
        `--ant-color-primary-bg-hover:${expected.colorPrimaryBgHover.toLowerCase()}`,
      );
      expect(solidCss, `${tone} colorPrimaryBorder css`).toContain(
        `--ant-color-primary-border:${expected.colorPrimaryBorder.toLowerCase()}`,
      );

      const filled = renderWithAntd(
        <ToneButton tone={tone} variant="filled">
          Filled
        </ToneButton>,
      );
      expect(filled.html, `${tone} filled`).toContain('ant-btn-color-primary');
      expect(filled.html, `${tone} filled`).toContain('ant-btn-variant-filled');
      expect(filled.html, `${tone} filled soft var`).toContain(`--ga-btn-soft-active:${expected.softActive}`);

      const outlined = renderWithAntd(
        <ToneButton tone={tone} variant="outlined">
          Outlined
        </ToneButton>,
      );
      expect(outlined.html, `${tone} outlined`).toContain('ant-btn-color-primary');
      expect(outlined.html, `${tone} outlined`).toContain('ant-btn-variant-outlined');

      const text = renderWithAntd(
        <ToneButton tone={tone} variant="text">
          Text
        </ToneButton>,
      );
      expect(text.html, `${tone} text`).toContain('ant-btn-color-primary');
      expect(text.html, `${tone} text`).toContain('ant-btn-variant-text');

      const ghost = renderWithAntd(
        <ToneButton tone={tone} ghost>
          Ghost
        </ToneButton>,
      );
      expect(ghost.html, `${tone} ghost`).toContain('ant-btn-color-primary');
      expect(ghost.html, `${tone} ghost`).toContain('ant-btn-variant-outlined');
      expect(ghost.html, `${tone} ghost`).toContain('ant-btn-background-ghost');
    }
  });
});
