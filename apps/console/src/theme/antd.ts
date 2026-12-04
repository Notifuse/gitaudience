import { type ThemeConfig, theme } from 'antd';
import { buttonPalette, palette, radii, typographyTokens } from './palette.js';

// Ombre de popup Notifuse (`tokens.ts` : `shadows.popup`).
export const modalBoxShadow = '0 8px 24px -6px rgb(17 19 30 / .18), 0 0 0 1px rgb(17 19 30 / .06)';

/**
 * Thème antd 6 clair construit depuis `palette.ts` avec typographie, hauteurs de contrôles,
 * rayons, bordures et couleurs de boutons alignés sur Notifuse (`antdTheme.ts` + `tokens.ts`, #132).
 * Le violet n'a qu'une échelle, posée sur les jetons globaux : aucun composant ne la redéfinit.
 */
export const consoleTheme: ThemeConfig = {
  algorithm: theme.defaultAlgorithm,
  token: {
    // Bases pour defaultAlgorithm (§7 point 2)
    colorBgBase: palette.base100,
    colorTextBase: palette.baseContent,

    // Action principale, liens et anneau de focus (§2.1, §2.2, §4.1, §4.2, §7) : une seule échelle de survol
    colorPrimary: palette.primary,
    colorPrimaryHover: palette.primaryHover,
    colorPrimaryActive: palette.primaryActive,
    colorPrimaryBg: palette.primarySoft,
    colorPrimaryBgHover: palette.primaryLight,
    colorPrimaryBorder: palette.primaryText,
    colorPrimaryBorderHover: palette.primaryHover,
    colorPrimaryText: palette.primaryText,
    colorPrimaryTextHover: palette.primaryHover,
    colorPrimaryTextActive: palette.primaryActive,
    colorLink: palette.primaryText,
    colorLinkHover: palette.primaryHover,
    colorLinkActive: palette.primaryActive,
    linkHoverDecoration: 'underline',

    // États sémantiques sur leurs encres `*-content` pour WCAG AA sur fond clair (§2.2, §7)
    colorError: palette.errorContent,
    colorErrorHover: palette.errorContentHover,
    colorErrorActive: palette.errorContentActive,
    colorErrorBg: palette.errorSoft,
    colorErrorBgHover: palette.errorSoftBorder,
    colorErrorBgFilledHover: palette.errorSoftHover,
    colorErrorBgActive: palette.errorSoftBorder,
    colorErrorBorder: palette.errorContent,
    colorErrorBorderHover: palette.errorContentHover,
    colorErrorText: palette.errorContent,
    colorErrorTextHover: palette.errorContentHover,
    colorErrorTextActive: palette.errorContentActive,

    colorSuccess: palette.successContent,
    colorSuccessHover: palette.successContentHover,
    colorSuccessActive: palette.successContentActive,
    colorSuccessBg: palette.successSoft,
    colorSuccessBgHover: palette.successSoftHover,
    colorSuccessBorder: palette.successContent,
    colorSuccessBorderHover: palette.successContentHover,
    colorSuccessText: palette.successContent,
    colorSuccessTextHover: palette.successContentHover,
    colorSuccessTextActive: palette.successContentActive,

    colorWarning: palette.warningContent,
    colorWarningHover: palette.warningContentHover,
    colorWarningActive: palette.warningContentActive,
    colorWarningBg: palette.warningSoft,
    colorWarningBgHover: palette.warningSoftHover,
    colorWarningBorder: palette.warningContent,
    colorWarningBorderHover: palette.warningContentHover,
    colorWarningText: palette.warningContent,
    colorWarningTextHover: palette.warningContentHover,
    colorWarningTextActive: palette.warningContentActive,

    colorInfo: palette.infoContent,
    colorInfoHover: palette.infoContentHover,
    colorInfoActive: palette.infoContentActive,
    colorInfoBg: palette.infoSoft,
    colorInfoBgHover: palette.infoSoftHover,
    colorInfoBorder: palette.infoContent,
    colorInfoBorderHover: palette.infoContentHover,
    colorInfoText: palette.infoContent,
    colorInfoTextHover: palette.infoContentHover,
    colorInfoTextActive: palette.infoContentActive,

    // Textes (§2.3, §2.7 : texte indicatif à 70 % pour WCAG AA)
    colorText: palette.baseContent,
    colorTextHeading: palette.baseContent,
    colorTextSecondary: palette.baseContent80,
    colorTextTertiary: palette.baseContent70,
    colorTextQuaternary: palette.baseContent50,
    colorTextPlaceholder: palette.baseContent70,
    colorTextDisabled: palette.baseContent20,

    // Surfaces (§2.4)
    colorBgLayout: palette.base200,
    colorBgContainer: palette.base100,
    colorBgElevated: palette.base100,
    colorBgSpotlight: palette.neutral,
    colorBgSolid: palette.neutral,
    colorBgSolidHover: palette.neutralHover,
    colorBgSolidActive: palette.neutralActive,
    colorBgContainerDisabled: palette.baseContent10,
    colorBgMask: palette.mask,

    // Filets, contours et remplissages alignés sur Notifuse (`line`, `lineSoft`, `fillTertiary`)
    colorBorder: buttonPalette.line,
    colorBorderSecondary: buttonPalette.lineSoft,
    colorSplit: buttonPalette.lineSoft,
    colorFill: palette.baseContent20,
    colorFillSecondary: palette.baseContent10,
    colorFillTertiary: palette.baseContent8,
    colorFillQuaternary: palette.baseContent5,
    controlItemBgHover: palette.baseContent10,
    controlItemBgActive: palette.primaryLight,
    controlItemBgActiveHover: palette.primaryTint300,

    // Typographie et hauteurs de contrôles alignées sur Notifuse (`tokens.ts` + `antdTheme.ts`)
    fontSize: typographyTokens.body.size,
    fontSizeSM: typographyTokens.caption.size,
    fontSizeLG: 14,
    fontSizeHeading2: typographyTokens.figure.size,
    fontSizeHeading3: typographyTokens.page.size,
    fontSizeHeading4: typographyTokens.page.size,
    fontSizeHeading5: typographyTokens.title.size,
    lineHeight: typographyTokens.body.lineHeight,
    lineHeightSM: 20 / typographyTokens.caption.size,
    lineHeightHeading2: typographyTokens.figure.lineHeight,
    lineHeightHeading3: typographyTokens.page.lineHeight,
    lineHeightHeading4: typographyTokens.page.lineHeight,
    lineHeightHeading5: typographyTokens.title.lineHeight,
    controlHeight: typographyTokens.controlHeight,
    controlHeightSM: typographyTokens.controlHeightSM,
    controlHeightLG: typographyTokens.controlHeightLG,

    // Rayons alignés sur Notifuse (`lg: 8`, `md: 6`, `sm: 4`, `xs: 3`)
    borderRadius: radii.field,
    borderRadiusLG: radii.box,
    borderRadiusSM: radii.selector,
    borderRadiusXS: radii.xs,

    // Focus et ombres alignés sur Notifuse
    controlOutline: buttonPalette.focusShadow,
    controlOutlineWidth: 2,
    lineWidthFocus: 2,
    boxShadow: modalBoxShadow,
    boxShadowSecondary: modalBoxShadow,
    boxShadowTertiary: 'none',
  },
  components: {
    Button: {
      // Boutons alignés sur le thème antd de Notifuse ; le violet vient des jetons globaux (échelle unique).
      primaryColor: palette.base100,
      colorError: buttonPalette.danger,
      colorErrorHover: buttonPalette.dangerHover,
      colorErrorActive: buttonPalette.dangerActive,
      colorErrorBorder: buttonPalette.danger,
      // Fonds doux sur lesquels le texte `danger` reste à 4,5 : 1 (antd garde `colorError` au survol d'un `filled`).
      colorErrorBg: palette.errorSoft,
      colorErrorBgFilledHover: palette.errorSoftBorder,
      colorErrorBgActive: palette.errorSoftBorder,
      dangerColor: palette.base100,
      solidTextColor: palette.base100,
      defaultBg: palette.base100,
      defaultColor: palette.baseContent,
      defaultBorderColor: buttonPalette.line,
      defaultHoverBg: palette.base100,
      defaultHoverColor: palette.primaryHover,
      defaultHoverBorderColor: palette.primaryHover,
      defaultActiveBg: palette.base100,
      defaultActiveColor: palette.primaryActive,
      defaultActiveBorderColor: palette.primaryActive,
      defaultGhostColor: palette.baseContent,
      defaultGhostBorderColor: buttonPalette.line,
      ghostBg: 'transparent',
      textTextColor: palette.baseContent,
      textTextHoverColor: palette.baseContent,
      textTextActiveColor: palette.baseContent,
      textHoverBg: palette.baseContent5,
      borderColorDisabled: buttonPalette.line,
      defaultBgDisabled: palette.baseContent5,
      dashedBgDisabled: palette.baseContent5,
      defaultShadow: 'none',
      primaryShadow: 'none',
      dangerShadow: 'none',
      paddingInline: 12,
      paddingInlineSM: 8,
      fontWeight: 500,
    },
    Modal: {
      boxShadow: modalBoxShadow,
    },
    // Titres des tiroirs à 15 px (`title`), comme ceux des fenêtres (`fontSizeHeading5`).
    Drawer: {
      fontSizeLG: typographyTokens.title.size,
      lineHeightLG: typographyTokens.title.lineHeight,
    },
    // Focus d'un champ : contour primaire + halo doux 2 px ; en erreur et en alerte, halo `error-light` / `warning-light`.
    // Le contour au repos reste `colorBorder` (`btn-border`) : exception WCAG bornée aux champs texte et sélecteurs (#132).
    Input: {
      hoverBorderColor: palette.primaryHover,
      activeBorderColor: palette.primary,
      activeShadow: `0 0 0 2px ${buttonPalette.focusShadow}`,
      errorActiveShadow: `0 0 0 2px ${palette.errorLight}`,
      warningActiveShadow: `0 0 0 2px ${palette.warningLight}`,
    },
    InputNumber: {
      hoverBorderColor: palette.primaryHover,
      activeBorderColor: palette.primary,
      activeShadow: `0 0 0 2px ${buttonPalette.focusShadow}`,
      errorActiveShadow: `0 0 0 2px ${palette.errorLight}`,
      warningActiveShadow: `0 0 0 2px ${palette.warningLight}`,
    },
    Select: {
      hoverBorderColor: palette.primaryHover,
      activeBorderColor: palette.primary,
      activeOutlineColor: buttonPalette.focusShadow,
      colorErrorOutline: palette.errorLight,
      colorWarningOutline: palette.warningLight,
      controlOutlineWidth: 2,
      // Option choisie en `primaryActive` : 7,50 : 1 sur `primaryLight`, 5,28 : 1 survolée sur `primaryTint300`.
      optionSelectedColor: palette.primaryActive,
    },
    // Cases à cocher et radios : contour au repos `controlBorder` (3,31 : 1), seul repère du contrôle (#132).
    Checkbox: {
      colorBorder: palette.controlBorder,
      colorWhite: palette.base100,
      borderRadiusSM: radii.checkbox,
    },
    Radio: {
      colorBorder: palette.controlBorder,
      colorWhite: palette.base100,
    },
    Tooltip: {
      colorTextLightSolid: palette.base100,
    },
    Tabs: {
      titleFontSize: typographyTokens.body.size,
      itemColor: palette.baseContent70,
      itemSelectedColor: palette.baseContent,
      itemHoverColor: palette.baseContent,
      itemActiveColor: palette.baseContent,
      inkBarColor: palette.primary,
    },
    Table: {
      headerBg: palette.base200,
      headerColor: palette.baseContent70,
      headerSplitColor: 'transparent',
      borderColor: buttonPalette.lineSoft,
      rowHoverBg: palette.primarySoft,
      rowExpandedBg: palette.base200,
      cellFontSize: typographyTokens.body.size,
      cellFontSizeMD: typographyTokens.body.size,
      cellFontSizeSM: typographyTokens.caption.size,
      cellPaddingInline: 8,
      cellPaddingInlineSM: 8,
      cellPaddingBlock: 12,
      cellPaddingBlockMD: 7,
      cellPaddingBlockSM: 6,
      headerSortActiveBg: palette.base200,
      headerSortHoverBg: palette.base200,
      bodySortBg: 'transparent',
    },
    Skeleton: {
      gradientFromColor: palette.base300,
      gradientToColor: palette.base200,
    },
  },
};
