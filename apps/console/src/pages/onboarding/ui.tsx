import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { Button } from 'antd';
import type { ReactNode } from 'react';
import loginBg from '../../assets/login-bg.webp';
import { LanguageSwitch } from '../../components/LanguageSwitch.js';
import { Logo } from '../../components/Logo.js';
import { boxBorder } from '../../components/ui.js';
import type { ConsoleLocale } from '../../i18n/locale.js';

/**
 * Briques partagées pour le parcours d'ajout de projet en 8 étapes
 * sous le thème pastel (`docs/identite-graphique.md` §4.5, §4.8).
 */

export {
  chip,
  chipOn,
  errorText,
  h1,
  h2,
  h3,
  linkBtn as link,
  linkMuted,
  muted,
  mutedSoft,
  pillInfo as tagBlue,
  pillNeutral as tag,
  pillOk as tagGreen,
  pillWarn as tagGold,
  small,
} from '../../components/ui.js';
export const box = `flex flex-col gap-2.5 rounded-box ${boxBorder} bg-base-100 px-4 py-3.5`;
export const option = `grid cursor-pointer grid-cols-[20px_minmax(0,1fr)_auto] items-center gap-3 rounded-box ${boxBorder} bg-base-200 px-3.5 py-2.5 hover:bg-base-content/10`;

const banners = {
  warn: 'border-warning-soft-border bg-warning-soft text-base-content',
  ok: 'border-success-soft-border bg-success-soft text-base-content',
  info: 'border-info-soft-border bg-info-soft text-base-content',
} as const;
const marks = { warn: '!', ok: '✓', info: 'i' } as const;
const markTiles = {
  warn: 'bg-warning-light text-warning-content',
  ok: 'bg-success-light text-success-content',
  info: 'bg-info-light text-info-content',
} as const;

export function Banner({
  kind,
  children,
  icon,
}: {
  kind: keyof typeof banners;
  children: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div
      role={kind === 'warn' ? 'alert' : 'status'}
      className={`flex items-start gap-2.5 rounded-box border-[0.5px] border-solid px-3 py-2.5 ${banners[kind]}`}
    >
      {icon ?? (
        <span
          aria-hidden="true"
          className={`mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-selector text-caption font-semibold ${markTiles[kind]}`}
        >
          {marks[kind]}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</span>
    </div>
  );
}

export function ReloadButton() {
  return (
    <Button className="self-start" onClick={() => window.location.reload()}>
      <Trans>Reload the page</Trans>
    </Button>
  );
}

export function OutdatedBanner() {
  return (
    <Banner kind="warn">
      <span>
        <Trans>The configuration was changed in another tab. Reload the page.</Trans>
      </span>
      <ReloadButton />
    </Banner>
  );
}

export { Spinner } from '../../components/Spinner.js';

export function Required() {
  return (
    <span className="text-error-content" aria-hidden="true">
      {' *'}
    </span>
  );
}

export function Counter({ value, limit }: { value: number; limit: number }) {
  const { i18n } = useLingui();
  const count = value.toLocaleString(i18n.locale);
  const max = limit.toLocaleString(i18n.locale);
  return (
    <span className="self-end text-caption text-base-content/70 tabular-nums">
      <Trans>
        {count} / {max}
      </Trans>
    </span>
  );
}

export function quoted(locale: string, name: string): string {
  switch (locale) {
    case 'fr':
      return `« ${name} »`;
    case 'de':
      return `„${name}“`;
    case 'es':
      return `«${name}»`;
    default:
      return `“${name}”`;
  }
}

/**
 * Habillage plein écran du parcours en 8 étapes sur fond photo :
 * colonne des étapes en `base-200`, contenu principal en `base-100`, bordure 0,5 px `btn-border`.
 */
export function WizardChrome({
  activeStep,
  openable,
  onSelectStep,
  projectLabel,
  returnTarget,
  memberEmail,
  onLogout,
  onLocaleChange,
  sidebarFooter,
  children,
}: {
  activeStep: number;
  openable: readonly number[];
  onSelectStep?: (step: number) => void;
  projectLabel?: string;
  returnTarget?: { slug: string; name: string } | null;
  memberEmail?: string;
  onLogout?: () => void;
  onLocaleChange?: (locale: ConsoleLocale) => void;
  /** Rendered at the bottom of the step column (e.g. delete the project). */
  sidebarFooter?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useLingui();
  const steps: ReadonlyArray<{ n: number; title: string }> = [
    { n: 1, title: t`Repository` },
    { n: 2, title: t`Configure with your AI` },
    { n: 3, title: t`Compared repos` },
    { n: 4, title: t`Research` },
    { n: 5, title: t`Evaluation` },
    { n: 6, title: t`MCP agent` },
    { n: 7, title: t`Calibration` },
    { n: 8, title: t`Highlighted reports` },
  ];

  return (
    <div
      className="flex min-h-screen w-full flex-col bg-base-content bg-cover bg-center px-6 py-5"
      style={{
        backgroundImage: `url(${loginBg})`,
      }}
    >
      <header
        data-on-photo=""
        className="mx-auto mb-4 flex w-full max-w-[1120px] flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-center gap-3">
          <Logo size={24} onPhoto />
          {projectLabel === undefined ? null : (
            <span className="border-0 border-l border-solid border-base-100/30 pl-3 text-body font-medium text-base-100">
              {projectLabel}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-body text-base-100">
          {returnTarget !== undefined && returnTarget !== null ? (
            <Link
              to="/p/$slug"
              params={{ slug: returnTarget.slug }}
              className="font-medium text-base-100 underline underline-offset-2 hover:text-base-100"
            >
              <Trans>Cancel and return to {returnTarget.name}</Trans>
            </Link>
          ) : null}
          <LanguageSwitch onPhoto onChange={onLocaleChange} />
          {returnTarget === undefined || returnTarget === null ? (
            memberEmail === undefined ? null : (
              <span className="inline-flex items-center gap-2 text-caption text-base-100/80">
                <span>
                  <Trans>Logged in: {memberEmail}</Trans>
                </span>
                {onLogout === undefined ? null : (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      onClick={onLogout}
                      className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-caption text-base-100 underline hover:text-base-100"
                    >
                      <Trans>Sign out</Trans>
                    </button>
                  </>
                )}
              </span>
            )
          ) : null}
        </div>
      </header>

      <div className={`mx-auto flex w-full max-w-[1120px] flex-1 overflow-hidden rounded-box ${boxBorder} bg-base-100`}>
        <nav
          aria-label={t`Setup steps`}
          className="hidden w-[244px] shrink-0 flex-col gap-1 border-0 border-r border-solid border-base-content/10 bg-base-200 p-4 md:flex"
        >
          <span className="mb-2 px-2 text-caption font-semibold text-base-content/70">
            <Trans>Project setup</Trans>
          </span>
          {steps.map((step) => {
            const current = step.n === activeStep;
            const done = step.n < activeStep;
            const clickable = onSelectStep !== undefined && openable.includes(step.n) && !current;
            const badgeClass = current
              ? 'bg-primary text-primary-content'
              : done
                ? 'bg-success-light text-success-content'
                : 'border border-solid border-base-content/50 bg-transparent text-base-content/70';
            const content = (
              <>
                <span
                  className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-selector text-caption font-semibold ${badgeClass}`}
                >
                  {done ? '✓' : step.n}
                </span>
                <span className="min-w-0 flex-1 truncate text-left">{step.title}</span>
              </>
            );
            if (clickable) {
              return (
                <button
                  key={step.n}
                  type="button"
                  onClick={() => onSelectStep(step.n)}
                  className="flex h-[30px] cursor-pointer items-center gap-2.5 rounded-field border-0 bg-transparent px-2.5 text-body font-medium text-menu-ink hover:bg-menu-hover hover:text-base-content"
                >
                  {content}
                </button>
              );
            }
            return (
              <div
                key={step.n}
                aria-current={current ? 'step' : undefined}
                className={
                  current
                    ? 'flex h-[30px] items-center gap-2.5 rounded-field bg-primary-light px-2.5 text-body font-medium text-primary-hover shadow-[inset_2px_0_0_var(--color-primary)]'
                    : 'flex h-[30px] items-center gap-2.5 rounded-field px-2.5 text-body font-medium text-menu-icon'
                }
              >
                {content}
              </div>
            );
          })}
          {sidebarFooter === undefined ? null : <div className="mt-auto pt-4">{sidebarFooter}</div>}
        </nav>

        <main className="flex min-w-0 flex-1 flex-col gap-5 overflow-y-auto bg-base-100 p-6">{children}</main>
      </div>
    </div>
  );
}
