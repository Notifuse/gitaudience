import type { EnrichState, ProfileLevel } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Select } from 'antd';
import { type ReactNode, useEffect, useRef } from 'react';
import {
  card,
  chip,
  chipBad,
  chipOn,
  h1,
  h2,
  h3,
  linkMuted as link,
  muted,
  mutedSoft,
  pillHi,
  pillMe,
  pillSkipped,
  small,
  table,
  pillNeutral as tag,
  pillInfo as tagBlue,
  pillWarn as tagGold,
  pillOk as tagGreen,
  pillErr as tagRed,
} from '../../components/ui.js';
import { type ConsoleLocale, normalizeConsoleLocale } from '../../i18n/locale.js';
import { pageNumbers, pageRange } from '../../people/list.js';
import { shownText } from '../../people/person.js';
import { modalBoxShadow } from '../../theme/antd.js';

/**
 * Briques partagées pour les rapports, entreprises, stargazers, fiches
 * personne et revue sous le thème pastel (`docs/identite-graphique.md`).
 */

export {
  card,
  chip,
  chipBad,
  chipOn,
  h1,
  h2,
  h3,
  link,
  muted,
  mutedSoft,
  small,
  table,
  tag,
  tagBlue,
  tagGold,
  tagGreen,
  tagRed,
};
/** `.box` (a dossier block; nested block without border, §4.5). */
export const box = 'flex flex-col gap-2.5 rounded-box bg-base-200 px-3.5 py-3';
/** `.src`: source identifier pill (`s1`, `s2`, ...). */
export const src =
  'inline-flex h-5 items-center gap-1 whitespace-nowrap rounded-selector bg-primary-soft px-1.5 text-caption font-medium text-primary-text no-underline';
export const mono = 'font-mono font-medium';
export const th =
  'whitespace-nowrap border-0 border-b border-solid border-base-content/5 bg-base-100 px-3 py-2 text-left text-body font-semibold text-base-content/70';
export const td = 'border-0 border-b border-solid border-base-content/5 px-3 py-2 align-middle text-base-content';
/** Compact `small` table classes (Stargazers table & Facts table). */
export const tableSmall = 'w-full border-collapse text-caption';
export const thSmall =
  'whitespace-nowrap border-0 border-b border-solid border-base-content/5 bg-base-100 px-2 py-1.5 text-left text-caption font-semibold text-base-content/70';
export const tdSmall =
  'border-0 border-b border-solid border-base-content/5 px-2 py-1.5 align-middle text-caption text-base-content';
export const groupRowSmall = 'bg-base-200 py-1.5 pr-2 pl-4 text-caption font-semibold text-base-content';
/** `.dot` */
export const dot = 'inline-block h-2 w-2 rounded-full';
/** `.badge` (« Invalid »). */
export const badge =
  'inline-flex h-5 items-center rounded-selector bg-warning-light px-2 text-caption font-medium text-warning-content';
/** `.ft`: an active filter pill with its dismiss button. */
export const filterTag =
  'inline-flex h-6 items-center gap-1.5 rounded-selector bg-menu-hover pr-1 pl-2 text-caption font-medium text-menu-ink [&_button]:inline-flex [&_button]:h-4 [&_button]:w-4 [&_button]:cursor-pointer [&_button]:items-center [&_button]:justify-center [&_button]:rounded-selector [&_button]:border-0 [&_button]:bg-transparent [&_button]:p-0 [&_button]:text-menu-ink [&_button:hover]:bg-base-content/10';
/** `.cnt`: filter counter badge. */
export const counter =
  'box-border inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-selector bg-primary px-[5px] text-caption font-semibold text-primary-content';
/** `.ck`: checkbox row inside a popover. */
export const check = 'flex min-w-0 cursor-pointer items-center gap-2 px-0.5 py-[3px] [&>span]:[overflow-wrap:anywhere]';
/** `.sep` */
export const separator = 'my-0.5 h-px bg-base-content/10';
/** Compact filter button (hauteur 28 px alignée sur les contrôles Notifuse). */
export const button =
  'box-border inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-field border border-solid border-btn-border bg-base-100 px-2.5 font-[inherit] text-body font-medium text-base-content hover:border-primary-hover hover:text-primary-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-btn-border disabled:hover:text-base-content';
export const buttonOn =
  'box-border inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-field border border-solid border-primary bg-primary-soft px-2.5 font-[inherit] text-body font-medium text-primary-text';
/** Compact text input / native select (hauteur 28 px alignée sur Notifuse). */
export const input =
  'box-border h-7 rounded-field border border-solid border-btn-border bg-base-100 px-2.5 font-[inherit] text-body text-base-content placeholder:text-base-content/70 hover:border-primary-hover focus:border-primary focus:ring-2 focus:ring-primary/18 focus:outline-none';
/** Croix de suppression dans une pastille d'étiquette en aplat. */
export const cross =
  'ml-0.5 cursor-pointer border-0 bg-transparent px-0.5 py-0 font-[inherit] text-body leading-none text-current opacity-80 hover:opacity-100';

const notices = {
  ok: ['border-success-soft-border bg-success-soft text-base-content', '✓', 'bg-success-light text-success-content'],
  warn: ['border-warning-soft-border bg-warning-soft text-base-content', '!', 'bg-warning-light text-warning-content'],
  err: ['border-error-soft-border bg-error-soft text-base-content', '!', 'bg-error-light text-error-content'],
  info: ['border-info-soft-border bg-info-soft text-base-content', 'i', 'bg-info-light text-info-content'],
} as const;

/** Status/alert banner with optional dismiss button (spec §3.5, §4.8). */
export function Notice({
  kind,
  children,
  onClose,
  role,
}: {
  kind: keyof typeof notices;
  children: ReactNode;
  onClose?: () => void;
  role?: 'alert' | 'status';
}) {
  const { t } = useLingui();
  const [colors, mark, markColor] = notices[kind];
  return (
    <div
      role={role ?? (kind === 'err' ? 'alert' : 'status')}
      className={`flex items-start gap-2.5 rounded-box border-[0.5px] border-solid px-3 py-2.5 ${colors}`}
    >
      <span
        aria-hidden="true"
        className={`mt-px inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-selector text-caption font-semibold ${markColor}`}
      >
        {mark}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5">{children}</span>
      {onClose === undefined ? null : (
        <button
          type="button"
          aria-label={t`Close`}
          onClick={onClose}
          className="cursor-pointer border-0 bg-transparent p-0 text-base-content/80 hover:text-base-content"
        >
          ×
        </button>
      )}
    </div>
  );
}

const FOCUSABLE =
  'input:not([disabled]), select:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/** Floating panel anchored below its trigger button; closes on outside click or Escape. */
export function Popover({
  label,
  open,
  onClose,
  children,
  align = 'left',
  width = 300,
  role = 'dialog',
}: {
  label?: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  align?: 'left' | 'right';
  width?: number;
  role?: 'dialog' | 'menu';
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = panel.current;
    node?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => {
      const active = document.activeElement;
      if (active === null || active === document.body || node?.contains(active) === true) opener?.focus();
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: MouseEvent) => {
      const node = panel.current;
      const owner = node?.parentElement;
      if (node !== null && owner !== null && owner !== undefined && !owner.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);
  if (!open) return null;
  const className = `absolute top-[calc(100%+6px)] z-30 box-border flex flex-col gap-2.5 rounded-box bg-base-100 px-3.5 py-3 ${align === 'left' ? 'left-0' : 'right-0'}`;
  const style = { width, boxShadow: modalBoxShadow };
  return role === 'menu' ? (
    <div ref={panel} role="menu" aria-label={label} className={className} style={style}>
      {children}
    </div>
  ) : (
    <div ref={panel} role="dialog" aria-label={label} className={className} style={style}>
      {children}
    </div>
  );
}

/** Localises API redaction markers (« [email removed] », « [image hidden] »). */
export function useShown(): (text: string) => string {
  const { t } = useLingui();
  const marks = { email: t`[email removed]`, image: t`[image hidden]` };
  return (text) => shownText(text, marks);
}

/** Locale-aware date and number formatters. */
export function useDates() {
  const { i18n } = useLingui();
  const locale: ConsoleLocale = normalizeConsoleLocale(i18n.locale);
  const thisYear = new Date().getFullYear();
  return {
    locale,
    day: (iso: string) => {
      const date = new Date(iso);
      return new Intl.DateTimeFormat(locale, {
        day: 'numeric',
        month: 'short',
        ...(date.getFullYear() === thisYear ? {} : { year: 'numeric' }),
      }).format(date);
    },
    fullDay: (iso: string) =>
      new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso)),
    dateTime: (iso: string) =>
      new Intl.DateTimeFormat(locale, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(iso)),
    month: (iso: string) => new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(new Date(iso)),
    number: (value: number) => value.toLocaleString(locale),
  };
}

/**
 * Pastille de niveau d'un profil visé (§2.5, §4.3) :
 * - Forte : primary (`pillHi`)
 * - Moyenne : accent (`pillMe`)
 * - Faible / Inconnu : neutral (`tag`)
 */
export function LevelTag({ level }: { level: ProfileLevel }) {
  switch (level) {
    case 'high':
      return (
        <span className={pillHi}>
          <Trans context="profile level">High</Trans>
        </span>
      );
    case 'medium':
      return (
        <span className={pillMe}>
          <Trans context="profile level">Medium</Trans>
        </span>
      );
    case 'low':
      return (
        <span className={tag}>
          <Trans context="profile level">Low</Trans>
        </span>
      );
    case 'unknown':
      return (
        <span className={tag}>
          <Trans context="profile level">Unknown</Trans>
        </span>
      );
  }
}

/** Enrichment state badge. */
export function StateTag({ state }: { state: EnrichState }) {
  switch (state) {
    case 'done':
      return (
        <span className={tagGreen}>
          <Trans context="person state">Enriched</Trans>
        </span>
      );
    case 'pending':
      return (
        <span className={tag}>
          <Trans>Pending</Trans>
        </span>
      );
    case 'to_review':
      return (
        <span className={tagGold}>
          <Trans>To review</Trans>
        </span>
      );
    case 'skipped':
      return (
        <span className={pillSkipped}>
          <Trans>Skipped</Trans>
        </span>
      );
    case 'error':
      return (
        <span className={tagRed}>
          <Trans>Error</Trans>
        </span>
      );
  }
}

/** List pagination bar. */
export function Pager({
  page,
  pageSize,
  total,
  onPage,
  pageSizeOptions,
  onPageSizeChange,
  line,
  children,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
  pageSizeOptions?: readonly number[];
  onPageSizeChange?: (pageSize: number) => void;
  line: (range: { from: string; to: string; total: string }) => ReactNode;
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const { number } = useDates();
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const range = pageRange(page, pageSize, total);
  const pg = 'min-w-7 px-1.5';
  const summary = line({ from: number(range.from), to: number(range.to), total: number(total) });
  const showSizeChanger =
    pageSizeOptions !== undefined &&
    pageSizeOptions.length > 1 &&
    onPageSizeChange !== undefined &&
    total > (pageSizeOptions[0] ?? 0);
  if (pages <= 1 && !showSizeChanger && summary === null && children === undefined) {
    return null;
  }
  return (
    <div className={`flex flex-wrap items-center justify-between gap-2 ${small}`}>
      <span className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5">
        <span className={muted}>{summary}</span>
        {children}
      </span>
      {pages > 1 || showSizeChanger ? (
        <div className="flex flex-wrap items-center gap-2">
          {showSizeChanger ? (
            <Select
              size="small"
              aria-label={t`Rows per page`}
              value={pageSize}
              onChange={(next) => onPageSizeChange(next)}
              options={pageSizeOptions.map((size) => {
                const count = number(size);
                return { value: size, label: t`${count} / page` };
              })}
            />
          ) : null}
          {pages > 1 ? (
            <nav aria-label={t`Pages`} className="flex gap-1.5">
              <Button
                className={pg}
                aria-label={t`Previous page`}
                disabled={page <= 1}
                onClick={() => onPage(page - 1)}
              >
                ‹
              </Button>
              {pageNumbers(page, pages).map((item, index) =>
                item === '…' ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the ellipses have no identity of their own
                  <span key={`gap-${index}`} className="self-center px-1">
                    …
                  </span>
                ) : (
                  <Button
                    key={item}
                    className={pg}
                    type={item === page ? 'primary' : 'default'}
                    aria-current={item === page ? 'page' : undefined}
                    onClick={() => onPage(item)}
                  >
                    {number(item)}
                  </Button>
                ),
              )}
              <Button
                className={pg}
                aria-label={t`Next page`}
                disabled={page >= pages}
                onClick={() => onPage(page + 1)}
              >
                ›
              </Button>
            </nav>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
