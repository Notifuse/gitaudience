import { useId } from 'react';
import { brandColors } from '../theme/palette.js';

/**
 * Marque GitAudience dans la console (`docs/identite-graphique.md` §6) :
 * étoile à 5 branches creusées en dégradé linéaire jaune → orange (#FFD43B → #FF7A1A),
 * logotype en `base-content` (graisse 600) ou en blanc `base-100` sur la photo (`onPhoto`).
 */
export function Logo({
  size = 24,
  className = '',
  onPhoto = false,
}: {
  size?: number;
  className?: string;
  onPhoto?: boolean;
}) {
  // Identifiant unique du dégradé : plusieurs logos peuvent coexister sur une page.
  const gradientId = `ga-star-${useId().replace(/:/g, '')}`;
  return (
    <span className={`inline-flex items-center gap-2 ${className}`}>
      <svg viewBox="0 0 48 48" width={size} height={size} aria-hidden="true" className="shrink-0">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor={brandColors.starGradientFrom} />
            <stop offset="100%" stopColor={brandColors.starGradientTo} />
          </linearGradient>
        </defs>
        <path
          d="M24 4 Q27.53 19.15 43.02 17.82 Q29.71 25.85 35.76 40.18 Q24 30 12.24 40.18 Q18.29 25.85 4.98 17.82 Q20.47 19.15 24 4 Z"
          fill={`url(#${gradientId})`}
        />
      </svg>
      <span className={`text-title font-semibold ${onPhoto ? 'text-base-100' : 'text-base-content'}`}>GitAudience</span>
    </span>
  );
}
