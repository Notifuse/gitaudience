import { Button, type ButtonProps, ConfigProvider, type ThemeConfig, theme } from 'antd';
import { type CSSProperties, forwardRef } from 'react';
import { palette } from '../theme/palette.js';

export type ButtonTone = 'secondary' | 'accent' | 'neutral' | 'info' | 'success' | 'warning';

export interface ToneInk {
  readonly base: string;
  readonly hover: string;
  readonly active: string;
}

interface ToneSpec {
  readonly colorPrimary: string;
  readonly colorPrimaryHover: string;
  readonly colorPrimaryActive: string;
  readonly colorPrimaryBg: string;
  readonly colorPrimaryBgHover: string;
  readonly colorPrimaryBorder: string;
  readonly primaryColor: string;
  readonly softActive: string;
  readonly ink: ToneInk;
}

/**
 * Jetons primaires complets pour chaque ton daisyUI absent d'antd (`docs/identite-graphique.md` §2.2, §4.1, §7).
 * Chaque entrée remplace les jetons primaires, `--ga-btn-soft-active` et les encres non pleines
 * `--ga-btn-ink*`, tout en gardant `colorPrimaryBorder` sur `primary-text` (#5B4BEB) pour l'anneau de focus.
 */
const toneSpecs: Record<ButtonTone, ToneSpec> = {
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

/**
 * Thème imbriqué d'un ton. antd fusionne les jetons de composant `Button` du thème parent dans ce
 * `ConfigProvider` et ils l'emportent sur les jetons globaux : le ton pose donc aussi ses jetons
 * primaires au niveau du composant, pour qu'aucun réglage violet de la console ne s'y glisse.
 */
function buildToneTheme(spec: ToneSpec): ThemeConfig {
  const primaryTokens = {
    colorPrimary: spec.colorPrimary,
    colorPrimaryHover: spec.colorPrimaryHover,
    colorPrimaryActive: spec.colorPrimaryActive,
    colorPrimaryBg: spec.colorPrimaryBg,
    colorPrimaryBgHover: spec.colorPrimaryBgHover,
    colorPrimaryBorder: spec.colorPrimaryBorder,
    colorLink: spec.ink.base,
    colorLinkHover: spec.ink.hover,
    colorLinkActive: spec.ink.active,
  };
  return {
    algorithm: theme.defaultAlgorithm,
    token: {
      ...primaryTokens,
      colorPrimaryText: spec.ink.base,
      colorPrimaryTextHover: spec.ink.hover,
      colorPrimaryTextActive: spec.ink.active,
    },
    components: {
      Button: {
        ...primaryTokens,
        primaryColor: spec.primaryColor,
      },
    },
  };
}

const toneThemes: Record<ButtonTone, ThemeConfig> = {
  secondary: buildToneTheme(toneSpecs.secondary),
  accent: buildToneTheme(toneSpecs.accent),
  neutral: buildToneTheme(toneSpecs.neutral),
  info: buildToneTheme(toneSpecs.info),
  success: buildToneTheme(toneSpecs.success),
  warning: buildToneTheme(toneSpecs.warning),
};

export function toneThemeConfig(tone: ButtonTone): ThemeConfig {
  return toneThemes[tone];
}

export function toneSoftActive(tone: ButtonTone): string {
  return toneSpecs[tone].softActive;
}

export function toneInk(tone: ButtonTone): ToneInk {
  return toneSpecs[tone].ink;
}

type ToneButtonStyle = CSSProperties & {
  '--ga-btn-soft-active'?: string;
  '--ga-btn-ink'?: string;
  '--ga-btn-ink-hover'?: string;
  '--ga-btn-ink-active'?: string;
};

export type ToneButtonProps = Omit<ButtonProps, 'color' | 'danger'> & {
  tone: ButtonTone;
};

/**
 * Bouton antd dans un ton daisyUI absent de la palette native d'antd
 * (`secondary`, `accent`, `neutral`, `info`, `success`, `warning` ; spec §4.1).
 */
export const ToneButton = forwardRef<HTMLButtonElement | HTMLAnchorElement, ToneButtonProps>(
  ({ tone, type, variant, style, ...rest }, ref) => {
    const resolvedVariant: NonNullable<ButtonProps['variant']> =
      variant ??
      (type === 'dashed'
        ? 'dashed'
        : type === 'text'
          ? 'text'
          : type === 'link'
            ? 'link'
            : type === 'default'
              ? 'outlined'
              : 'solid');

    const spec = toneSpecs[tone];
    const mergedStyle: ToneButtonStyle = {
      '--ga-btn-soft-active': spec.softActive,
      '--ga-btn-ink': spec.ink.base,
      '--ga-btn-ink-hover': spec.ink.hover,
      '--ga-btn-ink-active': spec.ink.active,
      ...style,
    };

    return (
      <ConfigProvider theme={toneThemes[tone]}>
        <Button ref={ref} {...rest} color="primary" variant={resolvedVariant} style={mergedStyle} />
      </ConfigProvider>
    );
  },
);
ToneButton.displayName = 'ToneButton';
