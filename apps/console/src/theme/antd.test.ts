import { theme } from 'antd';
import { describe, expect, it } from 'vitest';
import { consoleTheme, modalBoxShadow } from './antd.js';
import { buttonPalette, palette, radii, typographyTokens } from './palette.js';

/**
 * Lit un jeton calculé au runtime par antd mais absent de l'interface publique `AliasToken`
 * (`colorShadow`, `dropShadowPopover`, `boxShadowDrawer*`).
 */
function readRuntimeToken(record: object, key: string): string {
  const value: unknown = Reflect.get(record, key);
  if (typeof value !== 'string') {
    throw new Error(`Expected string design token "${key}", got ${typeof value}`);
  }
  return value;
}

describe('antd console theme (theme.getDesignToken, spec §3.2, §3.4, §4.7, §7, #132)', () => {
  const tokens = theme.getDesignToken(consoleTheme);

  it('uses defaultAlgorithm directly and preserves the exact six semantic colors', () => {
    expect(consoleTheme.algorithm).toBe(theme.defaultAlgorithm);
    // `defaultAlgorithm` normalise les 6 couleurs de base en minuscules via `@ant-design/fast-color`.
    expect(tokens.colorPrimary.toUpperCase()).toBe(palette.primary);
    expect(tokens.colorLink.toUpperCase()).toBe(palette.primaryText);
    expect(tokens.colorError.toUpperCase()).toBe(palette.errorContent);
    expect(tokens.colorSuccess.toUpperCase()).toBe(palette.successContent);
    expect(tokens.colorWarning.toUpperCase()).toBe(palette.warningContent);
    expect(tokens.colorInfo.toUpperCase()).toBe(palette.infoContent);
  });

  it('sets Notifuse radii (8/6/4/3) and pins Checkbox.borderRadiusSM to 4', () => {
    expect(tokens.borderRadius).toBe(radii.field);
    expect(tokens.borderRadiusLG).toBe(radii.box);
    expect(tokens.borderRadiusSM).toBe(radii.selector);
    expect(tokens.borderRadiusXS).toBe(radii.xs);
    expect(consoleTheme.components?.Checkbox?.borderRadiusSM).toBe(radii.checkbox);
  });

  it('uses Notifuse popup shadows on overlays and disables tertiary shadows', () => {
    expect(readRuntimeToken(tokens, 'colorShadow')).toBe('#000');
    expect(tokens.boxShadow).toBe(modalBoxShadow);
    expect(tokens.boxShadowSecondary).toBe(modalBoxShadow);
    expect(tokens.boxShadowTertiary).toBe('none');
    expect(consoleTheme.components?.Modal?.boxShadow).toBe(modalBoxShadow);
  });

  it('pins all semantic soft backgrounds and configures surface, text, border, and Notifuse component tokens from palette.ts', () => {
    expect(tokens.colorBgBase).toBe(palette.base100);
    expect(tokens.colorTextBase).toBe(palette.baseContent);
    expect(tokens.colorBgLayout).toBe(palette.base200);
    expect(tokens.colorBgContainer).toBe(palette.base100);
    expect(tokens.colorBgElevated).toBe(palette.base100);
    expect(tokens.colorBgSpotlight).toBe(palette.neutral);
    expect(tokens.colorText).toBe(palette.baseContent);
    expect(tokens.colorTextSecondary).toBe(palette.baseContent80);
    expect(tokens.colorTextTertiary).toBe(palette.baseContent70);
    expect(tokens.colorTextPlaceholder).toBe(palette.baseContent70);
    expect(tokens.colorTextQuaternary).toBe(palette.baseContent50);
    expect(tokens.colorTextDisabled).toBe(palette.baseContent20);
    expect(tokens.colorBorder).toBe(buttonPalette.line);
    expect(tokens.colorBorderSecondary).toBe(buttonPalette.lineSoft);
    expect(tokens.colorSplit).toBe(buttonPalette.lineSoft);
    expect(tokens.controlItemBgActive).toBe(palette.primaryLight);
    expect(tokens.controlItemBgActiveHover).toBe(palette.primaryTint300);
    expect(tokens.lineWidthFocus).toBe(2);

    // Fonds doux explicitement fixés sur §2.2 pour éviter les dérives auto-calculées par defaultAlgorithm.
    expect(tokens.colorPrimaryBg).toBe(palette.primarySoft);
    expect(tokens.colorPrimaryBgHover).toBe(palette.primaryLight);
    expect(tokens.colorErrorBg).toBe(palette.errorSoft);
    expect(tokens.colorErrorBgHover).toBe(palette.errorSoftBorder);
    expect(tokens.colorErrorBgFilledHover).toBe(palette.errorSoftHover);
    expect(tokens.colorErrorBgActive).toBe(palette.errorSoftBorder);
    expect(tokens.colorSuccessBg).toBe(palette.successSoft);
    expect(tokens.colorSuccessBgHover).toBe(palette.successSoftHover);
    expect(tokens.colorWarningBg).toBe(palette.warningSoft);
    expect(tokens.colorWarningBgHover).toBe(palette.warningSoftHover);
    expect(tokens.colorInfoBg).toBe(palette.infoSoft);
    expect(tokens.colorInfoBgHover).toBe(palette.infoSoftHover);

    for (const field of [consoleTheme.components?.Input, consoleTheme.components?.InputNumber]) {
      expect(field?.hoverBorderColor).toBe(palette.primaryHover);
      expect(field?.activeBorderColor).toBe(palette.primary);
      expect(field?.activeShadow).toBe(`0 0 0 2px ${buttonPalette.focusShadow}`);
      expect(field?.errorActiveShadow).toBe(`0 0 0 2px ${palette.errorLight}`);
    }
    expect(consoleTheme.components?.Select).toMatchObject({
      hoverBorderColor: palette.primaryHover,
      activeBorderColor: palette.primary,
      activeOutlineColor: buttonPalette.focusShadow,
      colorErrorOutline: palette.errorLight,
      controlOutlineWidth: 2,
      // Option choisie : encre foncée #3B33C1, lisible sur #EFEDFF et, survolée, sur #C9C4FF (#132, décision 12).
      optionSelectedColor: palette.primaryActive,
    });
    expect(consoleTheme.components?.Checkbox).toMatchObject({
      colorWhite: palette.base100,
      borderRadiusSM: radii.checkbox,
    });
    expect(consoleTheme.components?.Radio).toMatchObject({
      colorWhite: palette.base100,
    });
    expect(consoleTheme.components?.Tooltip?.colorTextLightSolid).toBe(palette.base100);
    expect(consoleTheme.components?.Tabs).toMatchObject({
      itemSelectedColor: palette.baseContent,
      itemHoverColor: palette.baseContent,
      itemActiveColor: palette.baseContent,
      inkBarColor: palette.primary,
    });
  });

  it('aligns the warning focus on the error focus: 2 px halo in warning-light, never a solid 1 px outline (#132)', () => {
    for (const field of [consoleTheme.components?.Input, consoleTheme.components?.InputNumber]) {
      expect(field?.warningActiveShadow).toBe(`0 0 0 2px ${palette.warningLight}`);
      expect(field?.errorActiveShadow).toBe(`0 0 0 2px ${palette.errorLight}`);
    }
    expect(consoleTheme.components?.Select?.colorWarningOutline).toBe(palette.warningLight);
    expect(consoleTheme.components?.Select?.colorErrorOutline).toBe(palette.errorLight);
  });

  it('outlines checkboxes and radios with control-border while text fields and selects keep btn-border (#132)', () => {
    expect(palette.controlBorder).toBe('#888D9E');
    expect(consoleTheme.components?.Checkbox?.colorBorder).toBe(palette.controlBorder);
    expect(consoleTheme.components?.Radio?.colorBorder).toBe(palette.controlBorder);
    expect(tokens.colorBorder).toBe(buttonPalette.line);
    for (const name of ['Input', 'InputNumber', 'Select', 'Button'] as const) {
      expect(Reflect.has(consoleTheme.components?.[name] ?? {}, 'colorBorder'), `components.${name}.colorBorder`).toBe(
        false,
      );
    }
  });

  it('uses one violet hover scale and one link ink for every antd component (no component-level primary overrides)', () => {
    expect(tokens.colorPrimaryHover).toBe(palette.primaryHover);
    expect(tokens.colorPrimaryActive).toBe(palette.primaryActive);
    expect(tokens.colorPrimaryBorder).toBe(palette.primaryText);
    expect(tokens.colorPrimaryBorderHover).toBe(palette.primaryHover);
    expect(tokens.colorPrimaryText).toBe(palette.primaryText);
    expect(tokens.colorPrimaryTextHover).toBe(palette.primaryHover);
    expect(tokens.colorPrimaryTextActive).toBe(palette.primaryActive);
    expect(tokens.colorLinkHover).toBe(palette.primaryHover);
    expect(tokens.colorLinkActive).toBe(palette.primaryActive);

    const primaryKeys = [
      'colorPrimary',
      'colorPrimaryHover',
      'colorPrimaryActive',
      'colorPrimaryBorder',
      'colorPrimaryBg',
      'colorPrimaryBgHover',
      'colorLink',
      'colorLinkHover',
      'colorLinkActive',
    ];
    for (const [name, config] of Object.entries(consoleTheme.components ?? {})) {
      for (const key of primaryKeys) {
        expect(Reflect.has(config, key), `components.${name}.${key}`).toBe(false);
      }
    }
  });

  it('configures only antd components that the console imports (no Menu, Card, Segmented or Tag)', () => {
    expect(Object.keys(consoleTheme.components ?? {}).sort()).toEqual(
      [
        'Button',
        'Checkbox',
        'Drawer',
        'Input',
        'InputNumber',
        'Modal',
        'Radio',
        'Select',
        'Skeleton',
        'Table',
        'Tabs',
        'Tooltip',
      ].sort(),
    );
  });

  it('sets drawer titles on the title step (15 px), like modal titles', () => {
    expect(consoleTheme.components?.Drawer).toMatchObject({
      fontSizeLG: typographyTokens.title.size,
      lineHeightLG: typographyTokens.title.lineHeight,
    });
    expect(tokens.fontSizeHeading5).toBe(typographyTokens.title.size);
  });

  it('aligns antd typography and control heights on Notifuse typographyTokens', () => {
    expect(tokens.fontSize).toBe(typographyTokens.body.size);
    expect(tokens.fontSizeSM).toBe(typographyTokens.caption.size);
    expect(tokens.fontSizeLG).toBe(14);
    expect(tokens.fontSizeHeading2).toBe(typographyTokens.figure.size);
    expect(tokens.fontSizeHeading3).toBe(typographyTokens.page.size);
    expect(tokens.fontSizeHeading4).toBe(typographyTokens.page.size);
    expect(tokens.fontSizeHeading5).toBe(typographyTokens.title.size);
    expect(tokens.lineHeight).toBe(typographyTokens.body.lineHeight);
    expect(tokens.controlHeight).toBe(typographyTokens.controlHeight);
    expect(tokens.controlHeightSM).toBe(typographyTokens.controlHeightSM);
    expect(tokens.controlHeightLG).toBe(typographyTokens.controlHeightLG);
  });
});
