import { InfoCircleOutlined } from '@ant-design/icons';
import {
  type AlertBannerView,
  type DashboardFilter,
  type FactDistribution,
  isEmptyDashboardFilter,
  type PeopleFilter,
  REPORT_MIN_GROUP,
  type ReportPerson,
  rangeKeys,
  type SettingsAboutView,
  valueNorm,
  withoutFactKey,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Popover, Tooltip } from 'antd';
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { boxBorder, cardHighlightPrimary, figure, h3, mutedSoft } from '../../components/ui.js';
import { useOptionalProject, useProject } from '../../projects/context.js';
import {
  aboutQuery,
  alertsQuery,
  configQuery,
  factReportQuery,
  invalidateProjectLimit,
  isProjectLimitError,
} from '../../projects/queries.js';
import { isDemoMode } from '../../projects/tabs.js';
import {
  barListFilter,
  type FactBarRow,
  type FactLabels,
  factBarRows,
  factCardForm,
  factSubtitle,
  isFactGone,
} from '../../reports/facts.js';
import { factCardIsSettled } from '../../reports/profile-page.js';
import { palette } from '../../theme/palette.js';
import { card, muted, Notice, small, tag, tagGold, tagRed, useDates, useShown } from '../people/ui.js';

/**
 * Shared report cards, bars, alerts and helpers for v17 project-scoped
 * reports under the pastel theme (`docs/identite-graphique.md`).
 */

export { card, muted, mutedSoft, small, tag, tagGold, tagRed };

export const cardTitle = h3;
export const emptyBox = 'flex flex-col items-start gap-2 rounded-box bg-base-200 p-4';
/** Barres de répartition au repos en violet clair ; barre active en `primary`, à 3,48 : 1 des autres (#132). */
export const barColor = palette.primaryTint200;
export const activeBarColor = palette.primary;
export const greyBar = palette.baseContent20;
export const num = 'tabular-nums';

/** Numbers and shares in the language of the interface. */
export function useNumbers() {
  const { locale, number } = useDates();
  const pct = (count: number, base: number) =>
    base === 0 ? '0 %' : `${Math.round((count / base) * 100).toLocaleString(locale)} %`;
  const pct1 = (count: number, base: number) =>
    `${(base === 0 ? 0 : (count / base) * 100).toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`;
  const dec1 = (value: number) => value.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const signedDec1 = (value: number) => {
    const rounded = Math.round(value * 10) / 10;
    const normalized = Object.is(rounded, -0) ? 0 : rounded;
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
      signDisplay: 'always',
    }).format(normalized);
  };
  return { locale, n: number, pct, pct1, dec1, signedDec1 };
}

/** Localized country display name. */
export function useCountryName(): (code: string) => string {
  const { locale } = useDates();
  const names = new Intl.DisplayNames([locale], { type: 'region' });
  return (code) => {
    try {
      return names.of(code) ?? code;
    } catch {
      return code;
    }
  };
}

/**
 * Whether the instance holds fictitious / demo data (`fixture` and `demo`
 * default to true until `/api/settings/about` responds so nothing leaks a
 * GitHub link or avatar early).
 */
export function useDataKind(): { fixture: boolean; demo: boolean; marker: SettingsAboutView['fixture'] } {
  const about = useQuery(aboutQuery);
  const active = useOptionalProject();
  if (about.data === undefined) return { fixture: true, demo: true, marker: null };
  const marker = about.data.fixture;
  return { fixture: marker !== null, demo: isDemoMode(active?.project, about.data), marker };
}

/** Person display label: name or `@login`; in demo mode name only (« No name » fallback). */
export function usePersonLabel(): (person: Pick<ReportPerson, 'name' | 'login'>) => string {
  const { t } = useLingui();
  const shown = useShown();
  const { demo } = useDataKind();
  return (person) => {
    if (demo) return person.name === null ? t`No name` : shown(person.name);
    return person.name === null ? `@${person.login}` : shown(person.name);
  };
}

/** Published facts and option labels of the active project. */
export function useFactConfig() {
  const { slug } = useProject();
  const config = useQuery(configQuery(slug));
  const published = config.data?.published?.config.facts ?? [];
  const removedOptions = config.data?.removedOptions ?? [];
  return {
    loaded: config.data !== undefined,
    facts: published,
    factLabel: (key: string) => published.find((fact) => fact.key === key)?.label ?? key,
    optionLabel: (factKey: string, key: string): string | undefined =>
      published.find((fact) => fact.key === factKey)?.options?.find((option) => option.key === key)?.label ??
      removedOptions.find((option) => option.factKey === factKey && option.key === key)?.label,
  };
}

/** Indicateur de chargement en primary-text (§4.5). */
export function Spin({ size = 14 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block flex-none animate-spin rounded-full border-2 border-solid border-primary border-t-primary-text motion-reduce:animate-none"
      style={{ width: size, height: size }}
    />
  );
}

/** Loading card placeholder. */
export function CardLoading() {
  const { t } = useLingui();
  return (
    <div className="flex flex-col gap-2.5" role="status" aria-label={t({ message: `Loading the card` })}>
      <span className={`${small} ${muted} flex items-center gap-2`}>
        <Spin size={10} />
        <Trans>Loading…</Trans>
      </span>
      {[90, 70, 55, 35].map((width) => (
        <div key={width} className="h-3 rounded-selector bg-base-300" style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}

/** Read failure banner with retry button. */
export function LoadFailure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const { locale } = useDates();
  return (
    <Notice kind="err">
      <span className={small}>
        {errorMessage(error, locale) ?? <Trans>Check your connection, then try again.</Trans>}
      </span>
      <Button className="self-start" onClick={onRetry}>
        <Trans>Try again</Trans>
      </Button>
    </Notice>
  );
}

/** Report card container. */
/**
 * La description et le pied d'une carte passent dans une icône « i » avec
 * infobulle à côté du titre sur tous les écrans de cartes.
 */
export const DescriptionsAsTips = createContext(true);

/** Icône « i » munie d'une infobulle, atteignable au clavier ; le texte reste lu par les lecteurs d'écran. */
export function InfoTip({ children }: { children: ReactNode }) {
  return (
    <Tooltip title={<span className="block max-w-[320px]">{children}</span>}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: déclencheur clavier de l'infobulle */}
      <span tabIndex={0} className="inline-flex cursor-help items-center text-base-content/70">
        <InfoCircleOutlined aria-hidden="true" />
        <span className="sr-only">{children}</span>
      </span>
    </Tooltip>
  );
}

export interface CardHelp {
  /** Business question this card answers. */
  question: ReactNode;
  /** Plain-language explanation of how to read and use it. */
  how: ReactNode;
}

/** Icône « i » ouvrant un Popover structuré (question business + fonctionnement + méthodologie). */
export function InfoPopover({ question, how, details }: { question: ReactNode; how: ReactNode; details?: ReactNode }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onEscape);
    return () => document.removeEventListener('keydown', onEscape);
  }, [open]);
  const content = (
    <div className="flex max-w-[360px] flex-col gap-2.5 text-body">
      <div className="flex flex-col gap-0.5">
        <span className={`${small} font-semibold text-base-content`}>
          <Trans>Business question</Trans>
        </span>
        <span className="text-base-content">{question}</span>
      </div>
      <div className="flex flex-col gap-0.5">
        <span className={`${small} font-semibold text-base-content`}>
          <Trans>How it works</Trans>
        </span>
        <span className={muted}>{how}</span>
      </div>
      {details === undefined ? null : (
        <div
          className={`flex flex-col gap-1 border-0 border-t border-solid border-base-content/5 pt-2 ${small} ${muted}`}
        >
          {details}
        </div>
      )}
    </div>
  );
  return (
    <Popover
      content={content}
      open={open}
      onOpenChange={setOpen}
      trigger={['hover', 'focus']}
      placement="bottomLeft"
      mouseEnterDelay={0.15}
    >
      <button
        type="button"
        aria-label={t`About this section`}
        className="inline-flex cursor-help items-center border-0 bg-transparent p-0 text-base-content/70 transition-colors hover:text-base-content"
      >
        <InfoCircleOutlined aria-hidden="true" />
        <span className="sr-only">
          {question} {how} {details}
        </span>
      </button>
    </Popover>
  );
}

export function ReportCard(props: {
  title: ReactNode;
  aside?: ReactNode;
  subtitle?: ReactNode;
  /** Replaces the default Tooltip with a structured Popover (business question + how it works + details). */
  help?: CardHelp;
  children?: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  highlight?: 'primary';
  label?: string;
  /** Sans surface de carte (fond, bordure, marges) : pour l'imbriquer dans un bloc qui la porte déjà. */
  bare?: boolean;
  /** Indique une transition `keepPreviousData` en cours (pose `aria-busy`). */
  busy?: boolean;
}) {
  const surface = props.bare === true ? 'min-w-0' : props.highlight === 'primary' ? cardHighlightPrimary : card;
  // Le filet de l'en-tête rejoint les bords de la carte : marge de 14 px pour `card`, 16 px pour une carte mise en avant.
  const headerBleed = props.bare === true ? '' : props.highlight === 'primary' ? '-mx-4 px-4' : '-mx-3.5 px-3.5';
  const mutedTone = props.highlight === 'primary' ? mutedSoft : muted;
  const asTips = useContext(DescriptionsAsTips);
  const details =
    props.subtitle !== undefined || props.footer !== undefined ? (
      <>
        {props.subtitle === undefined ? null : <span>{props.subtitle}</span>}
        {props.footer === undefined ? null : <span>{props.footer}</span>}
      </>
    ) : undefined;
  const tip =
    props.help !== undefined ? (
      <InfoPopover question={props.help.question} how={props.help.how} details={asTips ? details : undefined} />
    ) : asTips && details !== undefined ? (
      <InfoTip>
        <span className="flex flex-col gap-1">{details}</span>
      </InfoTip>
    ) : null;
  return (
    <section
      className={`${surface} flex flex-col gap-4 ${props.wide === true ? 'col-span-full' : ''}`}
      aria-label={props.label}
      aria-busy={props.busy === true ? true : undefined}
    >
      <div
        className={`flex flex-wrap items-center justify-between gap-3 border-0 border-b border-dashed border-btn-border pb-4 ${headerBleed}`}
      >
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className={`${cardTitle} flex items-center gap-2`}>
            {props.title}
            {tip}
          </h2>
          {asTips || props.subtitle === undefined ? null : (
            <span className={`${small} ${mutedTone}`}>{props.subtitle}</span>
          )}
        </div>
        {props.aside === undefined ? null : <div className="ml-auto shrink-0">{props.aside}</div>}
      </div>
      {props.children}
      {asTips || props.footer === undefined ? null : <span className={`${small} ${mutedTone}`}>{props.footer}</span>}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className={emptyBox}>{children}</div>;
}

/** Dashboard / repo KPI tile (§3.3 : padding 16px 24px). */
export function Kpi(props: {
  label: string;
  value: string;
  detail: ReactNode;
  link?: ReactNode;
  /** Élément placé dans le coin en haut à droite de la carte (ex. « 12 à revoir »). */
  corner?: ReactNode;
  /** Détail dans un Popover au survol ou au focus de la carte (tableau de bord), au lieu d'une ligne sous le chiffre. */
  detailInPopover?: boolean;
  /** Ligne simple (libellé à gauche, chiffre à droite) au lieu d'une tuile, pour une liste de chiffres clés. */
  row?: boolean;
}) {
  const tile =
    props.row === true ? (
      <fieldset
        aria-label={props.label}
        tabIndex={props.detailInPopover === true ? 0 : undefined}
        className={`m-0 flex min-w-0 items-center justify-between gap-3 border-0 border-b border-dashed border-base-content/10 px-0 py-2.5 last:border-b-0 ${props.detailInPopover === true ? 'cursor-help' : ''}`}
      >
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className={`${small} font-medium ${muted}`}>{props.label}</span>
          {props.corner}
          {props.link}
        </span>
        <span className="text-title font-semibold tabular-nums text-base-content">{props.value}</span>
        {props.detailInPopover === true ? null : <span className={`${small} ${muted}`}>{props.detail}</span>}
      </fieldset>
    ) : (
      <fieldset
        aria-label={props.label}
        tabIndex={props.detailInPopover === true ? 0 : undefined}
        className={`relative box-border m-0 flex min-w-0 flex-col gap-1.5 rounded-box ${boxBorder} bg-base-100 px-6 py-4 ${props.detailInPopover === true ? 'cursor-help' : ''}`}
      >
        {props.corner === undefined ? null : <span className="absolute top-3 right-4">{props.corner}</span>}
        <span className={`${small} font-medium ${muted}`}>{props.label}</span>
        <span className={figure}>{props.value}</span>
        {props.detailInPopover === true ? null : <span className={`${small} ${muted}`}>{props.detail}</span>}
        {props.link}
      </fieldset>
    );
  if (props.detailInPopover !== true) return tile;
  return (
    <Popover
      trigger={['hover', 'focus']}
      placement="bottom"
      content={<div className={`${small} max-w-[320px] text-base-content`}>{props.detail}</div>}
    >
      {tile}
    </Popover>
  );
}

export interface BarRow {
  id: string;
  label: string;
  count: number;
  grey?: boolean;
  width?: number;
  value?: string;
  title?: string;
  active?: boolean;
  onClick?: (() => void) | undefined;
  link?: { filter: PeopleFilter } | { to: 'overlap' } | null;
}

/** Horizontal distribution bars (falls back to plain list under 30 people, T18.3). */
export function Bars(props: {
  rows: BarRow[];
  base: number | null;
  list?: boolean;
  columns?: [number, number];
  /** Opens a preview dialog on stargazers-filtered bars instead of navigating directly. */
  onOpenSlice?: (slice: { label: string; filter: PeopleFilter }) => void;
  /** Disables `onOpenSlice` triggers during `isPlaceholderData` transitions. */
  disabled?: boolean;
}) {
  const { slug } = useProject();
  const { n, pct } = useNumbers();
  const shownValue = (row: BarRow) =>
    row.value ?? (props.base === null ? n(row.count) : `${n(row.count)} · ${pct(row.count, props.base)}`);
  const asList = props.list ?? (props.base !== null && props.base < REPORT_MIN_GROUP);
  const max = Math.max(1, ...props.rows.map((row) => row.count));
  const [labelWidth, valueWidth] = props.columns ?? [170, 104];
  return (
    <div className={asList ? 'flex flex-col' : 'flex flex-col gap-1.5'}>
      {props.rows.map((row) => {
        const value = shownValue(row);
        const active = row.active === true;
        const labelClass = active
          ? 'truncate font-semibold text-primary-text'
          : `truncate ${row.grey === true ? muted : 'text-base-content'}`;
        const fillColor = active ? activeBarColor : row.grey === true ? greyBar : barColor;
        const content = asList ? (
          <>
            <span className={labelClass}>{row.label}</span>
            <span className={`${muted} ${num} text-right`}>{value}</span>
          </>
        ) : (
          <>
            <span className={labelClass}>{row.label}</span>
            <span className="flex">
              <span
                data-bar-fill=""
                className="h-2.5 min-w-[2px] rounded-xs"
                style={{
                  width: `${(row.width ?? (row.count / max) * 100).toFixed(1)}%`,
                  background: fillColor,
                }}
              />
            </span>
            <span className={`${muted} ${num} text-right`}>{value}</span>
          </>
        );
        const style = asList
          ? { gridTemplateColumns: `minmax(0, 1fr) ${valueWidth}px` }
          : { gridTemplateColumns: `${labelWidth}px minmax(0, 1fr) ${valueWidth}px` };
        const baseRowClass = `grid w-full items-center gap-3 text-left font-[inherit] text-body text-base-content no-underline ${
          asList
            ? `border-0 border-b border-dotted border-base-content/5 px-1.5 py-2 last:border-b-0 ${active ? 'rounded-selector bg-primary-light' : ''}`
            : `rounded-selector px-1.5 py-0.5 ${active ? 'bg-primary-light' : ''}`
        }`;
        const title = row.title ?? `${row.label}: ${value}`;
        if (row.onClick !== undefined) {
          return (
            <button
              key={row.id}
              type="button"
              aria-pressed={active}
              onClick={row.onClick}
              className={`${baseRowClass} cursor-pointer border-0 ${active ? 'bg-primary-light' : 'bg-transparent hover:bg-base-content/10'}`}
              style={style}
              title={title}
            >
              {content}
            </button>
          );
        }
        if (row.link === undefined || row.link === null) {
          return (
            <div key={row.id} className={baseRowClass} style={style} title={title}>
              {content}
            </div>
          );
        }
        if ('to' in row.link) {
          return (
            <Link
              key={row.id}
              to="/p/$slug/overlap"
              params={{ slug }}
              className={baseRowClass}
              style={style}
              title={title}
            >
              {content}
            </Link>
          );
        }
        if (props.onOpenSlice !== undefined) {
          const onOpenSlice = props.onOpenSlice;
          const sliceFilter = row.link.filter;
          const disabled = props.disabled === true;
          return (
            <button
              key={row.id}
              type="button"
              aria-haspopup="dialog"
              disabled={disabled}
              onClick={() => {
                if (!disabled) onOpenSlice({ label: row.label, filter: sliceFilter });
              }}
              className={`${baseRowClass} border-0 bg-transparent ${disabled ? 'cursor-wait' : 'cursor-pointer hover:bg-base-content/10'}`}
              style={style}
              title={title}
            >
              {content}
            </button>
          );
        }
        return (
          <Link
            key={row.id}
            to="/p/$slug/stargazers"
            params={{ slug }}
            search={{ filter: row.link.filter }}
            className={baseRowClass}
            style={style}
            title={title}
          >
            {content}
          </Link>
        );
      })}
    </div>
  );
}

/**
 * Fact distribution card (`GET /api/projects/:slug/reports/fact`):
 * `repo` is undefined for the project's own repository (dashboard, cross-faceted
 * by `withoutFactKey(filter, factKey)` with interactive toggle bars), or a
 * `compare_repos.id` for a comparison repository portrait on Overlap.
 */
export function FactCard(props: {
  factKey: string;
  repo?: number;
  filter?: DashboardFilter;
  noneEnriched?: boolean;
  /** True while a parent query is transitioning (`isPlaceholderData`). */
  busy?: boolean;
  /** Optional badge shown in the card header aside (e.g. « Profile focus » on `ProfilePage`). */
  badge?: ReactNode;
  /** Allows staggering Priority-2 report queries (defaults to true). */
  enabled?: boolean;
  /** Fires once the current query has resolved or errored, used by staggered batches. */
  onSettled?: () => void;
  onToggleBar?: (factKey: string, criterion: NonNullable<FactBarRow['filter']>) => void;
  /** Opens a preview dialog on clickable bars instead of navigating directly (Overlap portrait). */
  onOpenSlice?: (slice: { label: string; filter: PeopleFilter }) => void;
  onGone: () => void;
}) {
  const { slug } = useProject();
  const queryClient = useQueryClient();
  const { t } = useLingui();
  const shown = useShown();
  const config = useFactConfig();
  const { dateTime } = useDates();
  const { n } = useNumbers();
  const enabled = props.enabled ?? true;
  const crossFilter = props.repo === undefined ? withoutFactKey(props.filter, props.factKey) : undefined;
  const query = useQuery({
    ...factReportQuery(slug, props.factKey, {
      ...(props.repo === undefined ? {} : { repo: props.repo }),
      ...(crossFilter === undefined ? {} : { filter: crossFilter }),
    }),
    enabled,
    retry: (count, error) => !isFactGone(error) && !isProjectLimitError(error) && count < 2,
  });
  const label = config.factLabel(props.factKey);
  const title = <Trans>Distribution: {label}</Trans>;
  const gone = query.isError && isFactGone(query.error);
  const { onGone, onSettled } = props;
  useEffect(() => {
    if (gone) onGone();
  }, [gone, onGone]);
  const handledLimitErr = useRef<unknown>(null);
  useEffect(() => {
    if (!isProjectLimitError(query.error) || handledLimitErr.current === query.error) return;
    handledLimitErr.current = query.error;
    void invalidateProjectLimit(queryClient, slug);
  }, [query.error, queryClient, slug]);
  const settled = factCardIsSettled({
    enabled,
    isFetching: query.isFetching,
    isPlaceholderData: query.isPlaceholderData,
    isSuccess: query.isSuccess,
    isError: query.isError,
  });
  useEffect(() => {
    if (onSettled !== undefined && settled) {
      onSettled();
    }
  }, [onSettled, settled]);
  if (gone) return null;
  if (query.data === undefined) {
    return (
      <ReportCard title={title} aside={props.badge} label={t`Distribution: ${label}`}>
        {query.isError ? <LoadFailure error={query.error} onRetry={() => void query.refetch()} /> : <CardLoading />}
      </ReportCard>
    );
  }
  const view: FactDistribution = query.data;
  const computed = dateTime(view.computed_at);
  const footer = <Trans>Computed on {computed}</Trans>;
  if (props.noneEnriched === true) {
    const base = n(view.base);
    return (
      <ReportCard
        title={title}
        aside={props.badge}
        label={t`Distribution: ${label}`}
        subtitle={<Trans>Base: enriched people asked for this fact ({base})</Trans>}
        footer={footer}
      >
        <Empty>
          <span>
            <Trans>No one is enriched yet.</Trans>
          </span>
        </Empty>
      </ReportCard>
    );
  }
  const filtered = !isEmptyDashboardFilter(props.filter);
  const form = factCardForm(view, filtered);
  if (form === 'never') {
    const count = n(view.not_searched);
    return (
      <ReportCard title={title} aside={props.badge} label={t`Distribution: ${label}`} footer={footer}>
        <Empty>
          <span>
            <Trans>This fact has not been searched for anyone yet · {count} not searched</Trans>
          </span>
        </Empty>
      </ReportCard>
    );
  }
  if (form === 'empty') {
    return (
      <ReportCard title={title} aside={props.badge} label={t`Distribution: ${label}`} footer={footer}>
        <Empty>
          <span>
            <Trans>No enriched person matches these filters.</Trans>
          </span>
        </Empty>
      </ReportCard>
    );
  }
  const labels: FactLabels = {
    option: (key) => config.optionLabel(props.factKey, key),
    yes: t`Yes`,
    no: t`No`,
    removed: t`Removed`,
    unknown: t`Not determined`,
    shown,
  };
  const rows = factBarRows(view, labels);
  const sub = factSubtitle(view);
  const base = n(view.base);
  const notSearched = sub.notSearched === null ? null : n(sub.notSearched);
  const count = sub.top === null ? null : n(sub.top.count);
  const distinct = sub.top === null ? null : n(sub.top.distinct);
  const subtitle = (
    <>
      {notSearched === null ? (
        <Trans>Base: enriched people asked for this fact ({base})</Trans>
      ) : (
        <Trans>
          Base: enriched people asked for this fact ({base}) · {notSearched} not searched
        </Trans>
      )}
      {sub.several ? (
        <>
          {' · '}
          <Trans>a person can have several values</Trans>
        </>
      ) : null}
      {count === null || distinct === null ? null : (
        <>
          {' · '}
          <Trans>
            the {count} most cited values out of {distinct}
          </Trans>
        </>
      )}
    </>
  );

  const criterion = props.filter?.facts?.[props.factKey];
  const factDef = config.facts.find((item) => item.key === props.factKey);
  const activeRangeKeys =
    criterion?.range !== undefined && factDef?.options !== undefined
      ? new Set(rangeKeys(factDef.options, criterion.range))
      : null;
  const activeValues = criterion?.values ?? [];
  const activeListNorms = view.type === 'list' ? new Set(activeValues.map((item) => valueNorm(item))) : null;

  const isRowActive = (row: FactBarRow): boolean => {
    if (criterion === undefined || row.filter === null) return false;
    if ('unknown' in row.filter) return criterion.unknown === true;
    const key = row.filter.values[0];
    if (activeListNorms !== null) return activeListNorms.has(valueNorm(key));
    return activeValues.includes(key) || (activeRangeKeys?.has(key) ?? false);
  };

  const displayedListNorms =
    view.type === 'list'
      ? new Set(
          rows
            .filter((row) => row.filter !== null && 'values' in row.filter)
            .map((row) => valueNorm(row.filter !== null && 'values' in row.filter ? row.filter.values[0] : '')),
        )
      : null;
  const outsideTop =
    displayedListNorms === null ? 0 : activeValues.filter((value) => !displayedListNorms.has(valueNorm(value))).length;

  const onToggleBar = props.onToggleBar;
  const busy = props.busy === true || query.isPlaceholderData;
  return (
    <ReportCard
      title={title}
      aside={props.badge}
      label={t`Distribution: ${label}`}
      subtitle={subtitle}
      footer={footer}
      busy={busy}
    >
      <Bars
        base={view.base}
        list={form === 'list'}
        onOpenSlice={onToggleBar === undefined ? props.onOpenSlice : undefined}
        disabled={busy}
        rows={rows.map((row: FactBarRow) => ({
          id: row.id,
          label: row.label,
          count: row.count,
          grey: row.grey,
          active: isRowActive(row),
          ...(onToggleBar !== undefined
            ? {
                onClick:
                  row.filter === null
                    ? undefined
                    : () => {
                        if (row.filter !== null) onToggleBar(props.factKey, row.filter);
                      },
                link: null,
              }
            : {
                link: row.filter === null ? null : { filter: barListFilter(props.factKey, row.filter, props.repo) },
              }),
        }))}
      />
      {outsideTop > 0 ? (
        <span className={`${small} font-medium text-primary-text`}>
          <OutsideTopNotice count={outsideTop} />
        </span>
      ) : null}
    </ReportCard>
  );
}

function OutsideTopNotice({ count }: { count: number }) {
  return <Plural value={count} one="+# filtered value outside top 10" other="+# filtered values outside top 10" />;
}

type Alert = AlertBannerView['alerts'][number];

function detailText(alert: Alert, key: string): string {
  const value = alert.detail[key];
  return typeof value === 'string' ? value : alert.key;
}

function detailNumber(alert: Alert, key: string): number {
  const value = alert.detail[key];
  return typeof value === 'number' ? value : 0;
}

export const repoAlertKinds = ['sync_incomplete', 'repo_inaccessible', 'repo_private', 'repo_lookup_failed'] as const;
export type RepoAlertKind = (typeof repoAlertKinds)[number];

export function isRepoAlertKind(kind: string): kind is RepoAlertKind {
  return repoAlertKinds.some((repoKind) => repoKind === kind);
}

function AlertLine({ alert }: { alert: Alert }) {
  const { slug } = useProject();
  const { n } = useNumbers();
  const repo = detailText(alert, 'full_name');
  let title: ReactNode;
  let body: ReactNode;
  let bad = true;
  switch (alert.kind) {
    case 'sync_incomplete': {
      const read = n(detailNumber(alert, 'read'));
      const expected = n(detailNumber(alert, 'expected'));
      bad = false;
      title = <Trans>Incomplete sync</Trans>;
      body = (
        <Trans>
          {repo}: {read} stargazers read out of {expected}. The new ones are added, no removal is applied; new attempt
          at the next sync.
        </Trans>
      );
      break;
    }
    case 'repo_inaccessible':
      title = <Trans>Repository not accessible</Trans>;
      body = (
        <Trans>
          {repo} can no longer be read by the GitHub App (deleted, made private or removed from the installation): its
          stargazers are kept, but no longer updated.
        </Trans>
      );
      break;
    case 'repo_private':
      title = <Trans>Repository is private</Trans>;
      body = (
        <Trans>
          {repo} is now private on GitHub: GitAudience only works on public repositories. Sync and enrichment are paused
          until it is public again.
        </Trans>
      );
      break;
    case 'installation_not_selected':
      title = <Trans>Installation to fix</Trans>;
      body = (
        <Trans>
          The GitHub App is installed on “All repositories”: GitAudience only reads chosen repositories. Switch the
          installation to “Only select repositories” on GitHub.
        </Trans>
      );
      break;
    case 'installation_suspended':
      title = <Trans>Installation suspended</Trans>;
      body = <Trans>The installation of the GitHub App is suspended: no sync until it is reactivated on GitHub.</Trans>;
      break;
    case 'manifest_failed':
      bad = false;
      title = <Trans>App not created</Trans>;
      body = (
        <Trans>
          GitHub did not create the App: you must be an owner of the GitHub organization, or a GitHub App manager. Start
          again from Settings.
        </Trans>
      );
      break;
    case 'repo_lookup_failed':
      bad = false;
      title = <Trans>Repository not found</Trans>;
      body = <Trans>{repo} does not exist on GitHub or is not public: it is not followed.</Trans>;
      break;
  }
  const ofRepo = isRepoAlertKind(alert.kind);
  return (
    <div
      role="status"
      className={`flex flex-wrap items-center gap-2 rounded-box border-[0.5px] border-solid px-3 py-2 ${bad ? 'border-error-soft-border bg-error-soft' : 'border-warning-soft-border bg-warning-soft'}`}
    >
      <span className={bad ? tagRed : tagGold}>{title}</span>
      <span className={`${small} min-w-0 flex-[1_1_480px] text-base-content`}>{body}</span>
      {ofRepo ? (
        alert.kind === 'repo_lookup_failed' ? (
          <Link to="/p/$slug/settings/competitors" params={{ slug }} className={`${small} text-primary-text`}>
            <Trans>See comparison repositories</Trans>
          </Link>
        ) : (
          <Link to="/p/$slug/settings/general" params={{ slug }} className={`${small} text-primary-text`}>
            <Trans>See project settings</Trans>
          </Link>
        )
      ) : (
        <Link to="/settings/github" className={`${small} text-primary-text`}>
          <Trans>See GitHub Apps</Trans>
        </Link>
      )}
    </div>
  );
}

/** Banner of unresolved project alerts. */
export function AlertsBanner({ only }: { only?: (alert: Alert) => boolean }) {
  const { slug } = useProject();
  const alerts = useQuery(alertsQuery(slug));
  const list = (alerts.data?.alerts ?? []).filter((alert) => only === undefined || only(alert));
  if (list.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {list.map((alert) => (
        <AlertLine key={`${alert.kind}:${alert.key}`} alert={alert} />
      ))}
    </div>
  );
}
