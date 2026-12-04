/**
 * Compositions utilitaires Tailwind partagées pour la console GitAudience
 * (`docs/identite-graphique.md` §2 à §4, base pastel #127 alignée sur Notifuse #132).
 *
 * Typographie : échelle Notifuse définie dans `src/styles.css`
 * (`text-caption` 12 px · `text-body` 13 px · `text-title` 15 px ·
 * `text-page` 18 px · `text-figure` 17 px).
 *
 * Surfaces (§2.4, §3.5) : fond de page `base-200`, cartes et fenêtres `base-100`
 * avec bordure de 0,5 px `btn-border` (couleur unique des bordures), ombre légère
 * `shadow-card` sur les cartes seulement, blocs imbriqués `base-200` sans bordure,
 * segments sur `primary-light`. Blocs de commande et de prompt : composant `CodeBlock` (« terminal sombre »).
 * Texte discret (§2.3) : `base-content/70` sur `base-*` et fonds doux (≥ 6,05 : 1).
 */

export const pageShell = 'flex min-w-0 flex-col gap-6 px-8 pt-6 pb-10';
export const h1 = 'm-0 text-page font-semibold text-base-content';
export const h2 = 'm-0 text-title font-semibold text-base-content';
export const h3 = 'm-0 text-body font-semibold text-base-content';
export const figure = 'text-figure font-extrabold tabular-nums text-base-content';

/** Texte discret sur base-100, base-200, base-300 et fonds doux 8 % (70 %, ≥ 6,05 : 1, §2.3). */
export const muted = 'text-base-content/70';
/** Texte secondaire sur un fond doux à 8 % (80 %, 9,59 : 1 sur base-100, §2.3). */
export const mutedSoft = 'text-base-content/80';
export const soft = 'text-base-content/70';
export const small = 'text-caption';
export const caption = 'text-caption';
export const mono = 'font-mono';
export const inlineCode =
  'rounded-xs border-[0.5px] border-solid border-btn-border bg-base-100 px-1.5 py-px font-mono text-caption text-base-content';

/** Bordure de 0,5 px des boxes (cartes, chiffres clés, cartes mises en avant, cartes à choix), couleur unique `btn-border`. */
export const boxBorder = 'border-[0.5px] border-solid border-btn-border';

/** Carte standard alignée sur Notifuse : `base-100`, rayon 8 px, marge 14 px, bordure 0,5 px `btn-border`, ombre légère `shadow-card`. */
export const card = `box-border min-w-0 rounded-box ${boxBorder} bg-base-100 p-3.5 shadow-card`;
/** Bloc imbriqué dans une carte ou une fenêtre : `base-200`, rayon 8 px, sans bordure (§3.5, §4.5, §4.10). */
export const nestedBlock = 'box-border min-w-0 rounded-box bg-base-200 p-3';

/** Cartes mises en avant : fond doux + bordure 0,5 px `btn-border`, marge de 16 px (§3.5, §4.5). */
export const cardHighlightInfo = `box-border min-w-0 rounded-box ${boxBorder} bg-info-soft p-4`;
export const cardHighlightPrimary = `box-border min-w-0 rounded-box ${boxBorder} bg-primary-soft p-4`;
/** Carte « Mise en route » du tableau de bord : fond base-100, contour info de 1 px. */
export const cardHighlightInfoBorder = `box-border min-w-0 rounded-box border border-solid border-info bg-base-100 p-4`;
export const cardHighlightWarning = `box-border min-w-0 rounded-box ${boxBorder} bg-warning-soft p-4`;
export const cardHighlightAccent = `box-border min-w-0 rounded-box ${boxBorder} bg-accent-soft p-4`;
export const cardHighlightSecondary = `box-border min-w-0 rounded-box ${boxBorder} bg-secondary-soft p-4`;

/** Cartes à choix (objectifs, outil d'IA, formulaires, §4.5) : base-200 au repos, primary-soft choisie, bordure 0,5 px. */
export const choiceCard = `rounded-box ${boxBorder} bg-base-200 hover:bg-base-content/10`;
export const choiceCardSelected = `rounded-box ${boxBorder} bg-primary-soft`;

/** Notes et bandeaux d'alerte (§3.5, §4.8) : fond doux 8 %, bordure 0,5 px douce 10 %, texte `base-content`. */
const noteBase =
  'flex items-start gap-2.5 rounded-box border-[0.5px] border-solid px-3 py-2.5 text-body text-base-content';
export const noteInfo = `${noteBase} border-info-soft-border bg-info-soft`;
export const noteSuccess = `${noteBase} border-success-soft-border bg-success-soft`;
export const noteWarning = `${noteBase} border-warning-soft-border bg-warning-soft`;
export const noteError = `${noteBase} border-error-soft-border bg-error-soft`;
export const noteNeutral = `${noteBase} border-btn-border bg-base-200`;

/** Segments pour choix exclusifs alignés sur Notifuse : piste `primary-light`, élément actif `base-100`. */
export const segmentGroup = 'inline-flex items-center rounded-field bg-primary-light p-0.5';
export const segmentItem =
  'inline-flex h-6 cursor-pointer items-center justify-center rounded-selector border-0 bg-transparent px-2.5 font-[inherit] text-body font-normal text-menu-ink transition-colors hover:text-base-content';
export const segmentItemActive =
  'inline-flex h-6 cursor-pointer items-center justify-center rounded-selector border-0 bg-base-100 px-2.5 font-[inherit] text-body font-semibold text-base-content';
/** Variante haute (piste 32 px, segments 28 px) : sélecteur du client MCP (étape Agent MCP, Réglages › Agent MCP). */
export const segmentItemLarge =
  'inline-flex h-7 cursor-pointer items-center justify-center rounded-selector border-0 bg-transparent px-3 font-[inherit] text-body font-normal text-menu-ink transition-colors hover:text-base-content';
export const segmentItemLargeActive =
  'inline-flex h-7 cursor-pointer items-center justify-center rounded-selector border-0 bg-base-100 px-3 font-[inherit] text-body font-semibold text-base-content';
/**
 * Variante compacte (hauteur 20 px, texte 12 px) : piste `primary-light` sur surface claire ; sur la photo des parcours,
 * piste `base-100` 10 % floutée (bordure `base-100` 25 % : décor), libellés inactifs `base-100` pleins, actif en
 * pastille `base-100` (`docs/identite-graphique.md` §4.4).
 */
export const segmentGroupSmall = 'inline-flex items-center rounded-sm bg-primary-light p-0.5';
export const segmentGroupSmallOnPhoto =
  'inline-flex items-center rounded-sm border-[0.5px] border-solid border-base-100/25 bg-base-100/10 p-0.5 backdrop-blur-sm';
export const segmentItemSmall =
  'inline-flex h-5 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent px-[7px] py-0 font-[inherit] text-caption leading-none font-normal text-menu-ink transition-colors hover:text-base-content';
export const segmentItemSmallOnPhoto =
  'inline-flex h-5 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent px-[7px] py-0 font-[inherit] text-caption leading-none font-normal text-base-100';
export const segmentItemSmallActive =
  'inline-flex h-5 cursor-pointer items-center justify-center rounded-xs border-0 bg-base-100 px-[7px] py-0 font-[inherit] text-caption leading-none font-semibold text-base-content';

/**
 * Entrée active d'une liste de navigation ou de sélection (barre latérale, Réglages, étapes du parcours,
 * liste des pays, versions, intersections ; #132) : fond `primary-light`, texte `primary-hover` (6,11 : 1),
 * filet de 2 px `primary` à gauche.
 */
export const activeEntry = 'bg-primary-light text-primary-hover shadow-[inset_2px_0_0_var(--color-primary)]';

export const field = 'flex flex-col gap-1';
export const label = 'text-body font-semibold text-base-content';
export const hint = 'text-caption text-base-content/70';
export const errorText = 'text-caption text-error-content';

/** Tableau HTML standard (§4.6). */
export const table = 'w-full border-collapse text-body';

/** Pastilles en aplat (§2.5, §4.3) : hauteur 20 px, padding 0 8 px, texte 12 px, rayon 4 px, fonds `*-light`. */
const pillBase =
  'inline-flex h-5 items-center gap-1.5 whitespace-nowrap rounded-selector px-2 text-caption font-medium';
export const pillNeutral = `${pillBase} bg-menu-hover text-menu-ink`;
export const pillSkipped = `${pillBase} bg-base-200 text-base-content`;
export const pillOk = `${pillBase} bg-success-light text-success-content`;
export const pillInfo = `${pillBase} bg-info-light text-info-content`;
export const pillHi = `${pillBase} bg-primary text-primary-content`;
export const pillMe = `${pillBase} bg-accent-light text-accent-content`;
export const pillSecondary = `${pillBase} bg-secondary-light text-secondary-content`;
export const pillWarn = `${pillBase} bg-warning-light text-warning-content`;
export const pillErr = `${pillBase} bg-error-light text-error-content`;

/** Puces de filtre alignées sur les contrôles 28 px (`h-7`) de Notifuse. */
export const chip =
  'box-border inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-field border border-solid border-btn-border bg-base-100 px-2.5 font-[inherit] text-body font-medium text-base-content hover:border-primary-hover hover:text-primary-hover';
export const chipOn =
  'box-border inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-field border border-solid border-primary bg-primary px-2.5 font-[inherit] text-body font-semibold text-primary-content hover:bg-primary-hover';
export const chipBad =
  'box-border inline-flex h-7 cursor-not-allowed items-center gap-1.5 whitespace-nowrap rounded-field border border-solid border-error-soft-border bg-error-soft px-2.5 font-[inherit] text-body font-medium text-error-content';

/** Liens-boutons (§4.2). */
export const linkBtn =
  'cursor-pointer border-0 bg-transparent p-0 font-[inherit] font-medium text-primary-text hover:text-primary-hover hover:underline';
export const linkMuted =
  'cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-primary-text hover:text-primary-hover hover:underline';
