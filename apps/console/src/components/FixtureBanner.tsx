import type { FixtureMarker } from '@gitaudience/shared';
import { Trans } from '@lingui/react/macro';
import type { ConsoleLocale } from '../i18n/locale.js';
import { pillInfo } from './ui.js';

const bannerBox =
  'mx-8 mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-box border-[0.5px] border-solid border-info-soft-border bg-info-soft px-3.5 py-2.5 text-body text-base-content';

/**
 * Permanent banner of the authenticated shell (fiche 23 « Console », #131): on every page as soon as
 * `instance_settings.fixture` is set (`GET /api/settings/about`, field `fixture`). Demo mode shows the demo
 * text built from the repository, the sample and the date of the public figures; the scenarios `dev` and
 * `perf` show « Generated fictitious data (scenario <name>, seed <n>) » (the former About line, #131).
 */
export function ShellBanner({
  fixture,
  demo,
  repo,
  locale,
}: {
  fixture: FixtureMarker | null | undefined;
  demo: boolean;
  repo: string;
  locale: ConsoleLocale;
}) {
  if (demo) return <DemoBanner repo={repo} sample={fixture?.sample} now={fixture?.now} locale={locale} />;
  if (fixture === null || fixture === undefined) return null;
  const scenario = fixture.scenario;
  const seed = fixture.seed;
  return (
    <div role="note" data-testid="fixture-banner" className={bannerBox}>
      <span className={pillInfo}>
        <Trans>Fictitious data</Trans>
      </span>
      <span className="min-w-0 flex-[1_1_420px]">
        <Trans>
          Generated fictitious data (scenario {scenario}, seed {seed})
        </Trans>
      </span>
    </div>
  );
}

function DemoBanner({
  repo,
  sample,
  now,
  locale,
}: {
  repo: string;
  sample?: { size: number; total: number } | undefined;
  now?: string | undefined;
  locale: ConsoleLocale;
}) {
  const size = sample === undefined ? null : sample.size.toLocaleString(locale);
  const total = sample === undefined ? null : sample.total.toLocaleString(locale);
  const date =
    now === undefined
      ? null
      : new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(now));
  return (
    <div role="note" data-testid="demo-banner" className={bannerBox}>
      <span className={pillInfo}>
        <Trans>Demo</Trans>
      </span>
      <span className="min-w-0 flex-[1_1_420px]">
        {size !== null && total !== null ? (
          <Trans>
            Fictitious data: none of these profiles exist, no affiliation with {repo} or its authors; only the
            repositories named and their public figures are real. Fictitious sample of {size} stargazers out of {total}.
          </Trans>
        ) : (
          <Trans>
            Fictitious data: none of these profiles exist, no affiliation with {repo} or its authors; only the
            repositories named and their public figures are real.
          </Trans>
        )}
        {date === null ? null : (
          <span className="text-base-content/80">
            {' '}
            · <Trans>Public figures recorded on {date}</Trans>
          </span>
        )}
      </span>
    </div>
  );
}
