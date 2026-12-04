import { SPONSOR_CONTACT_URL, type SponsorBanner } from '@gitaudience/shared';
import { Trans } from '@lingui/react/macro';
import { useEffect, useState } from 'react';
import notifuseLogo from '../assets/notifuse-square-color.svg';
import { fetchSponsorBanner, NOTIFUSE_FALLBACK_URL } from './sponsor.js';

/**
 * Sidebar Sponsor banner (fiche 26, maquette `E-Sidebar`, T26.7–T26.9, T04.26):
 * - Fetches directly from `<check-origin>/v1/sponsor` with `credentials: 'omit'`
 *   and `lang` derived from `navigator.language` (independent of console UI language).
 * - Renders remote sponsor logo strictly as `<img>` (never inline SVG).
 * - Falls back silently to the local Notifuse card on failure, timeout or invalid payload.
 * - Never mounted on `/login`.
 */
export function SponsorBannerCard({ initialBanner }: { initialBanner?: SponsorBanner | null }) {
  const [banner, setBanner] = useState<SponsorBanner | null>(initialBanner ?? null);
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    if (initialBanner !== undefined) return;
    let active = true;
    void fetchSponsorBanner().then((result) => {
      if (active) {
        setImgFailed(false);
        setBanner(result);
      }
    });
    return () => {
      active = false;
    };
  }, [initialBanner]);

  const showRemote = banner !== null && !imgFailed;

  return (
    <aside
      aria-label="Sponsor"
      data-testid="sponsor-banner"
      className="flex flex-col gap-2 rounded-box border-[0.5px] border-solid border-btn-border bg-base-200 p-3"
    >
      <span className="text-caption font-medium text-base-content/70">
        <Trans>Sponsor</Trans>
      </span>
      {showRemote ? (
        <a
          href={banner.url}
          target="_blank"
          rel="noopener noreferrer sponsored"
          className="flex items-start gap-2 text-base-content no-underline hover:no-underline"
        >
          <img
            src={banner.logo_url}
            alt={banner.name}
            width={28}
            height={28}
            onError={() => setImgFailed(true)}
            className="h-7 w-7 shrink-0 rounded-selector object-contain"
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-title font-semibold text-base-content">{banner.name}</span>
            <span className="text-caption text-base-content/70">{banner.tagline}</span>
          </span>
        </a>
      ) : (
        <a
          href={NOTIFUSE_FALLBACK_URL}
          target="_blank"
          rel="noopener noreferrer sponsored"
          data-testid="sponsor-fallback"
          className="flex items-start gap-2 text-base-content no-underline hover:no-underline"
        >
          {/* Logo officiel de Notifuse (dépôt Notifuse/notifuse, dossier brand), servi par la console. */}
          <img src={notifuseLogo} alt="" width={28} height={28} className="h-7 w-7 shrink-0" />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-title font-semibold text-base-content">Notifuse</span>
            <span className="text-caption text-base-content/70">
              <Trans>Open-source emailing tool by the creator of GitAudience</Trans>
            </span>
          </span>
        </a>
      )}
      <a
        href={SPONSOR_CONTACT_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="text-caption font-medium text-primary-text hover:underline"
      >
        <Trans>Become a sponsor</Trans> →
      </a>
    </aside>
  );
}
