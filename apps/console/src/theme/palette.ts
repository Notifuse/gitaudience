/**
 * Source unique des couleurs de la console (`docs/identite-graphique.md` §2, §3.2 et §6) :
 * base daisyUI « pastel » (#127) pour les surfaces, états, séries, notes et alertes,
 * violet et contrôles alignés sur la console Notifuse (#132).
 *
 * Les valeurs oklch d'origine du bloc pastel sont converties en hexadécimal sRGB car
 * `@ant-design/fast-color` ne lit pas l'oklch ; leurs teintes dérivées (§2.2) sont
 * précalculées en oklab. Le violet suit l'échelle de Notifuse (pas d'oklch d'origine).
 */
export const palette = {
  // Surfaces et encre de base (§2.1)
  base100: '#FFFFFF', // oklch(100% 0 0)
  base200: '#F9FAFB', // oklch(98.462% 0.001 247.838)
  base300: '#E5E6E7', // oklch(92.462% 0.001 247.838)
  baseContent: '#161616', // oklch(20% 0 0)

  // Violet Notifuse (#132) : fond plein `primary` (500), texte posé dessus blanc.
  primary: '#6A5AF9',
  primaryContent: '#FFFFFF',
  // Encre unique des liens, du texte violet et de l'anneau de focus sur fond clair (Notifuse 600).
  primaryText: '#5B4BEB',
  secondary: '#FECCD2', // oklch(89% 0.058 10.001)
  secondaryContent: '#C50035',
  accent: '#A3F2CE', // oklch(90% 0.093 164.15)
  accentContent: '#007853',
  neutral: '#61738D', // oklch(55% 0.046 257.417)
  // Valeur du bloc d'origine ; le texte sur `neutral` emploie `base100` (#FFFFFF, 4,83 : 1, §2.7).
  neutralContent: '#DFE5ED',
  info: '#51E8FB', // oklch(86% 0.127 207.078)
  infoContent: '#007595',
  success: '#7AF1A7', // oklch(87% 0.15 154.449)
  successContent: '#008033',
  warning: '#FFB667', // oklch(83% 0.128 66.29)
  warningContent: '#C93400',
  error: '#FF9FA0', // oklch(80% 0.114 19.571)
  errorContent: '#BF0004',

  // Échelle unique du violet (Notifuse 50 à 800) : survol 700 et appui 800 pour les fonds pleins comme pour
  // l'encre `primaryText` ; fonds doux 50 et 100 ; paliers 200 et 300 (barres au repos, carte, option survolée).
  primaryHover: '#4B3FD6',
  primaryActive: '#3B33C1',
  primarySoft: '#F5F4FF',
  primaryLight: '#EFEDFF',
  primaryTint200: '#DDD9FF',
  primaryTint300: '#C9C4FF',

  // Contour au repos des cases à cocher, radios (antd et natives) et cases du code de connexion (#132) :
  // 3,31 : 1 sur base-100, 3,16 : 1 sur base-200. Les champs texte et sélecteurs gardent `buttonPalette.line`.
  controlBorder: '#888D9E',

  secondaryHover: '#E7B9BE',
  secondaryActive: '#EEBEC4',
  secondarySoft: '#FFFBFB',
  secondarySoftBorder: '#FFFAFA',
  secondarySoftHover: '#FFF9FA',
  secondaryLight: '#FFF2F4',

  accentHover: '#93DCBB',
  accentActive: '#98E2C0',
  accentSoft: '#F8FEFB',
  accentSoftBorder: '#F6FEFA',
  accentSoftHover: '#F5FEF9',
  accentLight: '#E9FCF3',

  neutralHover: '#57687F',
  neutralActive: '#5A6B83',

  infoHover: '#49D3E4',
  infoActive: '#4BD9EB',
  infoSoft: '#F4FDFF',
  infoSoftBorder: '#F1FDFF',
  infoSoftHover: '#EEFDFF',
  infoLight: '#DCFAFE',

  successHover: '#6FDB98',
  successActive: '#72E19C',
  successSoft: '#F6FEF8',
  successSoftBorder: '#F3FEF6',
  successSoftHover: '#F1FEF5',
  successLight: '#E2FCE9',

  warningHover: '#E8A55D',
  warningActive: '#EFAA60',
  warningSoft: '#FFF9F3',
  warningSoftBorder: '#FFF8F1',
  warningSoftHover: '#FFF7EE',
  warningLight: '#FFEDDB',

  errorHover: '#E79091',
  errorActive: '#EE9595',
  errorSoft: '#FFF7F7',
  errorSoftBorder: '#FFF6F5',
  errorSoftHover: '#FFF4F3',
  errorLight: '#FFE7E7',

  base200Hover: '#E3E3E4',
  base200Active: '#E9EAEA',

  // Survol et appui des encres `*-content` sur fond clair (pour `primaryText` : `primaryHover` et `primaryActive`)
  secondaryContentHover: '#B3002F',
  secondaryContentActive: '#B80030',
  accentContentHover: '#006C4A',
  accentContentActive: '#006F4D',
  infoContentHover: '#006A87',
  infoContentActive: '#006D8B',
  successContentHover: '#00742E',
  successContentActive: '#00772F',
  warningContentHover: '#B62E00',
  warningContentActive: '#BC3000',
  errorContentHover: '#AD0004',
  errorContentActive: '#B20004',

  // Transparences de base-content (§2.3)
  baseContent80: 'rgba(22, 22, 22, 0.8)',
  baseContent70: 'rgba(22, 22, 22, 0.7)',
  baseContent50: 'rgba(22, 22, 22, 0.5)',
  baseContent40: 'rgba(22, 22, 22, 0.4)',
  baseContent20: 'rgba(22, 22, 22, 0.2)',
  baseContent10: 'rgba(22, 22, 22, 0.1)',
  baseContent8: 'rgba(22, 22, 22, 0.08)',
  baseContent5: 'rgba(22, 22, 22, 0.05)',

  // Blocs de commande et de prompt « terminal sombre » (fond `baseContent`) : texte, étiquette de l'en-tête,
  // filet sous l'en-tête et contour du bouton de copie ; le `$` des commandes est en `accent`.
  codeBg: '#2B2840',
  codeInk: '#F4F3FB',
  codeMuted: '#C3BFDB',
  codeRule: '#3B3756',
  codeEdge: '#4A4569',

  // Dégradé jaune → orange du bouton « Configure with AI » (Réglages v2), seul usage
  aiFrom: '#FFD23F',
  aiVia: '#FFA41B',
  aiTo: '#FF6B1A',

  // Ombres et voile des éléments superposés (§2.4, §3.4)
  shadow: '#000',
  mask: 'rgba(0, 0, 0, 0.45)',
} as const;

/**
 * Couleurs Notifuse sans équivalent dans `palette` (#132, `notifuse/console/src/theme/tokens.ts` et `antdTheme.ts`) :
 * couleur unique des bordures `line` (cartes, barre latérale, fenêtres, tiroirs, notes neutres, champs, boutons par
 * défaut), séparateurs internes d'antd `lineSoft`, encres et survol des menus, halo de focus des champs, et rouge des
 * boutons danger (survol et appui assez foncés pour 4,5 : 1 dans les deux sens).
 */
export const buttonPalette = {
  line: '#E1E3EA',
  lineSoft: '#ECEEF3',
  menuInk: '#545A6E',
  menuIcon: '#666C81',
  menuHover: '#F1F2F6',
  focusShadow: 'rgba(106, 90, 249, 0.18)',
  danger: '#DC2626',
  dangerHover: '#B91C1C',
  dangerActive: '#991B1B',
} as const;

/** Échelle typographique et hauteurs de contrôles alignées sur Notifuse (`tokens.ts` + `antdTheme.ts`). */
export const typographyTokens = {
  caption: { size: 12, lineHeight: 1.4 },
  body: { size: 13, lineHeight: 1.45 },
  title: { size: 15, lineHeight: 1.35 },
  page: { size: 18, lineHeight: 1.3 },
  figure: { size: 17, lineHeight: 1.35 },
  controlHeight: 28,
  controlHeightSM: 22,
  controlHeightLG: 34,
} as const;

/**
 * Six fonds sur l'échelle du violet pour la carte géographique en cases et la matrice d'overlap (§2.6).
 */
export const geoBins = {
  zero: { fill: '#F2F2F2', ink: palette.baseContent },
  under10: { fill: palette.primarySoft, ink: palette.baseContent },
  from10: { fill: palette.primaryLight, ink: palette.baseContent },
  from25: { fill: palette.primaryTint200, ink: palette.baseContent },
  from50: { fill: palette.primaryTint300, ink: palette.baseContent },
  from100: { fill: palette.primary, ink: palette.base100 },
} as const;

/**
 * Couleurs de la marque (§6) : dégradé jaune → orange de l'étoile dans la console et le
 * favicon SVG (`apps/console/index.html`, via `starGradientFrom` → `starGradientTo` sur fond
 * transparent) ; icône d'application GitHub inchangée. Les badges README ne se dessinent plus ici :
 * l'aperçu montre les fichiers SVG du site (`assets/badges/`).
 */
export const brandColors = {
  starGradientFrom: '#FFD43B',
  starGradientTo: '#FF7A1A',
  appIcon: {
    background: '#121314',
    star: '#9ED4B2',
  },
} as const;

/** Rayons alignés sur Notifuse (`tokens.ts` : `lg: 8`, `md: 6`, `sm: 4`, `xs: 3`). */
export const radii = {
  box: 8,
  field: 6,
  selector: 4,
  xs: 3,
  checkbox: 4,
} as const;

/**
 * Correspondance exacte avec les jetons `--color-*` du bloc `@theme` de `styles.css`
 * (vérifiée par `test/arch/console-theme-parity.arch.test.ts`, spec §7 point 3).
 */
export const cssColors = {
  'base-100': palette.base100,
  'base-200': palette.base200,
  'base-300': palette.base300,
  'base-content': palette.baseContent,
  'primary-text': palette.primaryText,
  primary: palette.primary,
  'primary-content': palette.primaryContent,
  'primary-hover': palette.primaryHover,
  'primary-active': palette.primaryActive,
  'primary-soft': palette.primarySoft,
  'primary-light': palette.primaryLight,
  secondary: palette.secondary,
  'secondary-content': palette.secondaryContent,
  'secondary-hover': palette.secondaryHover,
  'secondary-soft': palette.secondarySoft,
  'secondary-soft-border': palette.secondarySoftBorder,
  'secondary-light': palette.secondaryLight,
  accent: palette.accent,
  'accent-content': palette.accentContent,
  'accent-hover': palette.accentHover,
  'accent-soft': palette.accentSoft,
  'accent-soft-border': palette.accentSoftBorder,
  'accent-light': palette.accentLight,
  neutral: palette.neutral,
  'neutral-content': palette.neutralContent,
  'neutral-hover': palette.neutralHover,
  info: palette.info,
  'info-content': palette.infoContent,
  'info-hover': palette.infoHover,
  'info-soft': palette.infoSoft,
  'info-soft-border': palette.infoSoftBorder,
  'info-light': palette.infoLight,
  success: palette.success,
  'success-content': palette.successContent,
  'success-hover': palette.successHover,
  'success-soft': palette.successSoft,
  'success-soft-border': palette.successSoftBorder,
  'success-light': palette.successLight,
  warning: palette.warning,
  'warning-content': palette.warningContent,
  'warning-hover': palette.warningHover,
  'warning-soft': palette.warningSoft,
  'warning-soft-border': palette.warningSoftBorder,
  'warning-light': palette.warningLight,
  error: palette.error,
  'error-content': palette.errorContent,
  'error-hover': palette.errorHover,
  'error-soft': palette.errorSoft,
  'error-soft-border': palette.errorSoftBorder,
  'error-light': palette.errorLight,
  'btn-border': buttonPalette.line,
  'control-border': palette.controlBorder,
  'menu-ink': buttonPalette.menuInk,
  'menu-icon': buttonPalette.menuIcon,
  'menu-hover': buttonPalette.menuHover,
  'code-bg': palette.codeBg,
  'code-ink': palette.codeInk,
  'code-muted': palette.codeMuted,
  'code-rule': palette.codeRule,
  'code-edge': palette.codeEdge,
  'ai-from': palette.aiFrom,
  'ai-via': palette.aiVia,
  'ai-to': palette.aiTo,
} as const;
