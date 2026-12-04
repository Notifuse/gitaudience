# Crédits des ressources de la console

## `login-bg.webp` (fond de l'écran de connexion et de l'assistant)

- Photo : « Dunes de sable sous un ciel étoilé »
- Auteur : Tim de Groot (https://unsplash.com/@timdegroot)
- Source : https://unsplash.com/fr/photos/dunes-de-sable-sous-un-ciel-etoile-yNGQ830uFB4
- Licence : licence Unsplash (https://unsplash.com/license), usage libre ; le
  crédit affiché en bas à gauche de l'écran de connexion est une courtoisie.
- Fichier : réduit à 2400 × 1594 px, WebP. Servi par la console elle-même
  (importé par Vite) : la console ne charge rien d'un autre domaine (#83).

## Logo Notifuse

- `notifuse-square-color.svg` : logo officiel de Notifuse (icône carrée en couleur),
  repris du dossier `brand/` du dépôt public https://github.com/Notifuse/notifuse.
  Notifuse est l'outil d'emailing du créateur de GitAudience ; le logo sert au
  repli local de la bannière Sponsor.

## Badges README (`badges/light.svg`, `badges/dark.svg`, `badges/compact.svg`)

- Fichiers du site GitAudience (`gitaudience-website/public/badges/`), copiés tels
  quels : hauteur 20 px, texte en tracés, `<title>` et `aria-label`
  « Audience insights by GitAudience », sans script ni ressource distante.
- Servent à l'aperçu du choix de badge (limite de 500) ; importés par Vite et
  servis par la console elle-même (`img-src 'self'`).
