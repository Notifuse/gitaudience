import { type DashboardFilter, type GeoView, isEmptyDashboardFilter } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Tooltip } from 'antd';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { activeEntry, h2 } from '../../components/ui.js';
import { useProject } from '../../projects/context.js';
import { geoQuery, invalidateProjectLimit, isProjectLimitError } from '../../projects/queries.js';
import { hasFactCriteria } from '../../reports/dashboard.js';
import { BINS, binOf, geoForm, listedCountries, type RegionKey, regionCounts, TILES } from '../../reports/geo.js';
import { geoBins, palette, radii } from '../../theme/palette.js';
import { useDates } from '../people/ui.js';
import {
  CardLoading,
  card,
  cardTitle,
  InfoTip,
  LoadFailure,
  muted,
  ReportCard,
  small,
  useCountryName,
  useNumbers,
} from './ui.js';

/** Palette des régions : encre `primaryContent` (blanc) sur `primary` (#6A5AF9), `base-content` sur les aplats clairs, `base-100` sur `neutral` (WCAG AA). */
const REGION_COLORS: Record<RegionKey, readonly [string, string]> = {
  europe: [palette.primary, palette.primaryContent],
  north_america: [palette.info, palette.baseContent],
  asia: [palette.accent, palette.baseContent],
  latin_america: [palette.secondary, palette.baseContent],
  africa: [palette.warning, palette.baseContent],
  oceania: [palette.success, palette.baseContent],
  other: [palette.neutral, palette.base100],
};

export type GeoFilterMode = 'none' | 'audience' | 'facts';

function geoFilterModeOf(filter: DashboardFilter | undefined): GeoFilterMode {
  if (filter === undefined || isEmptyDashboardFilter(filter)) return 'none';
  return hasFactCriteria(filter) ? 'facts' : 'audience';
}

/**
 * Section Géographie du tableau de bord (audience du repo du projet uniquement,
 * filtrée par le filtre global `#129`, sans sélecteur local `role`) :
 * répartition par région, carte en cases et liste des pays avec villes au clic
 * + raccourci « Filtrer sur ce pays ».
 */
export function GeoSection({
  filter,
  repoFullName,
  onToggleCountry,
  showRegions = true,
}: {
  filter?: DashboardFilter;
  repoFullName?: string;
  onToggleCountry?: (code: string) => void;
  showRegions?: boolean;
}) {
  const { slug, project } = useProject();
  const queryClient = useQueryClient();
  const { t } = useLingui();
  const { dateTime } = useDates();
  const geo = useQuery(geoQuery(slug, filter));
  const handledLimitErr = useRef<unknown>(null);
  useEffect(() => {
    if (!isProjectLimitError(geo.error) || handledLimitErr.current === geo.error) return;
    handledLimitErr.current = geo.error;
    void invalidateProjectLimit(queryClient, slug);
  }, [geo.error, queryClient, slug]);
  const view = geo.data;
  const computed = view === undefined ? null : dateTime(view.computedAt);
  const filterMode = geoFilterModeOf(filter);
  const repo = repoFullName ?? project.repoFullName;
  const activeCountries = filter?.countries ?? [];
  return (
    <section aria-label={t`Geography`} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className={h2}>
            <Trans>Geography</Trans>
          </h2>
          {view === undefined || computed === null ? null : (
            <InfoTip>
              <span className="flex flex-col gap-1">
                <span>
                  <BaseLine view={view} filterMode={filterMode} repo={repo} />
                </span>
                <span>
                  <Trans>Computed on {computed}</Trans>
                </span>
              </span>
            </InfoTip>
          )}
        </div>
      </div>

      {view === undefined ? (
        geo.isError ? (
          <LoadFailure error={geo.error} onRetry={() => void geo.refetch()} />
        ) : (
          <section className={card}>
            <CardLoading />
          </section>
        )
      ) : (
        <GeoBody
          view={view}
          filterMode={filterMode}
          repo={repo}
          activeCountries={activeCountries}
          onToggleCountry={onToggleCountry}
          showRegions={showRegions}
        />
      )}
    </section>
  );
}

function BaseLine(props: { view: GeoView; filterMode: GeoFilterMode; repo: string }) {
  const { n, pct } = useNumbers();
  const located = n(props.view.located);
  const count = n(props.view.base);
  const base = count;
  const share = pct(props.view.located, props.view.base);
  const repo = props.repo;
  if (props.filterMode === 'none') {
    return (
      <Trans>
        Location declared on GitHub, normalised at the sync (without waiting for the enrichment) · base: {located} of{' '}
        {base} excluding suspects ({share})
      </Trans>
    );
  }
  if (props.filterMode === 'audience') {
    return (
      <>
        <Trans>Location declared on GitHub, normalised at the sync</Trans> ·{' '}
        <Trans>
          base: {located} of {count} filtered stargazers of {repo} excluding suspects
        </Trans>
      </>
    );
  }
  return (
    <>
      <Trans>Location declared on GitHub, normalised at the sync</Trans> ·{' '}
      <Trans>
        base: {located} of {count} filtered enriched people among the stargazers of {repo}
      </Trans>
    </>
  );
}

export function GeoBody({
  view,
  filterMode = 'none',
  repo = '',
  activeCountries = [],
  onToggleCountry,
  showRegions = true,
}: {
  view: GeoView;
  filterMode?: GeoFilterMode;
  repo?: string;
  activeCountries?: readonly string[];
  onToggleCountry?: ((code: string) => void) | undefined;
  showRegions?: boolean;
}) {
  const { dateTime } = useDates();
  const form = geoForm(view);
  const [chosen, setChosen] = useState<string | null>(null);
  const computed = dateTime(view.computedAt);
  const footer = <Trans>Computed on {computed}</Trans>;
  if (form === 'empty') {
    return (
      <section className={`${card} flex flex-col items-start gap-1.5 px-6 py-7`}>
        <span className="font-medium text-base-content">
          <Trans>No located stargazer for this filter.</Trans>
        </span>
        <span className={`${small} ${muted}`}>
          <Trans>
            The location comes from the “Location” field of the GitHub profile; people who did not fill it in are not
            placed on the map.
          </Trans>
        </span>
      </section>
    );
  }
  if (form === 'list') {
    return (
      <div className="flex flex-col gap-6">
        <div
          role="note"
          className="rounded-box border-[0.5px] border-solid border-warning-soft-border bg-warning-soft px-4 py-3 text-base-content"
        >
          <Trans>Fewer than 30 located people: list of countries instead of the map and the regions.</Trans>
        </div>
        <div className="max-w-[520px]">
          <Countries
            view={view}
            filterMode={filterMode}
            repo={repo}
            chosen={null}
            onChoose={null}
            activeCountries={activeCountries}
            onToggleCountry={onToggleCountry}
            footer={footer}
          />
        </div>
      </div>
    );
  }
  const selected = view.countries.find((country) => country.code === chosen) ?? view.countries[0];
  return (
    <div className="flex flex-col gap-6">
      {showRegions ? <Regions view={view} footer={footer} /> : null}
      <div className="flex flex-wrap items-start gap-6">
        <div className="min-w-0 flex-[999_1_620px]">
          <TileMap view={view} selected={selected?.code ?? null} onChoose={setChosen} footer={footer} />
        </div>
        <div className="min-w-0 flex-[1_1_340px]">
          <Countries
            view={view}
            filterMode={filterMode}
            repo={repo}
            chosen={selected?.code ?? null}
            onChoose={setChosen}
            activeCountries={activeCountries}
            onToggleCountry={onToggleCountry}
            footer={footer}
          />
        </div>
      </div>
    </div>
  );
}

function RegionsContent({ view }: { view: GeoView }) {
  const { t } = useLingui();
  const { n, pct } = useNumbers();
  const labels: Record<RegionKey, string> = {
    europe: t({ message: `Europe` }),
    north_america: t({ message: `North America` }),
    asia: t({ message: `Asia` }),
    latin_america: t({ message: `Latin America` }),
    africa: t({ message: `Africa` }),
    oceania: t({ message: `Oceania` }),
    other: t({ message: 'Other', context: 'geo region' }),
  };
  const rows = regionCounts(view.countries);
  const base = rows.reduce((sum, row) => sum + row.count, 0);
  return (
    <>
      <div
        className="flex gap-0.5"
        role="img"
        aria-label={rows.map((row) => `${labels[row.region]} ${pct(row.count, base)}`).join(', ')}
      >
        {rows.map((row) => {
          const [background, ink] = REGION_COLORS[row.region];
          return (
            <Tooltip key={row.region} title={`${labels[row.region]}: ${pct(row.count, base)} (${n(row.count)})`}>
              <div
                className="box-border flex h-7 min-w-0 items-center overflow-hidden rounded-xs px-2 text-caption font-semibold"
                style={{ flex: `${row.count} 1 0`, background, color: ink }}
              >
                {row.count / Math.max(1, base) >= 0.07 ? pct(row.count, base) : ''}
              </div>
            </Tooltip>
          );
        })}
      </div>
      <div className="flex flex-wrap gap-4">
        {rows.map((row) => (
          <span key={row.region} className="inline-flex items-center gap-1.5 text-base-content">
            <span className="h-2.5 w-2.5 rounded-xs" style={{ background: REGION_COLORS[row.region][0] }} />
            {labels[row.region]}
            <span className={`${muted} tabular-nums`}>{pct(row.count, base)}</span>
          </span>
        ))}
      </div>
    </>
  );
}

/** Distribution by region embedded inside the Dashboard Audience card (hidden under 30 located stargazers). */
export function AudienceRegions({ view }: { view: GeoView | undefined }) {
  if (view === undefined || geoForm(view) !== 'full') return null;
  return (
    <div className="flex flex-col gap-3 border-0 border-t border-dashed border-btn-border pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={cardTitle}>
          <Trans>Distribution by region</Trans>
        </h2>
        <span className={`${small} ${muted}`}>
          <Trans>Share of the located stargazers</Trans>
        </span>
      </div>
      <RegionsContent view={view} />
    </div>
  );
}

function Regions({ view, footer }: { view: GeoView; footer: ReactNode }) {
  const { t } = useLingui();
  return (
    <ReportCard
      label={t`Distribution by region`}
      title={<Trans>Distribution by region</Trans>}
      subtitle={<Trans>Share of the located stargazers</Trans>}
      footer={footer}
    >
      <RegionsContent view={view} />
    </ReportCard>
  );
}

function TileMap({
  view,
  selected,
  onChoose,
  footer,
}: {
  view: GeoView;
  selected: string | null;
  onChoose: (code: string) => void;
  footer: ReactNode;
}) {
  const { t } = useLingui();
  const { n } = useNumbers();
  const countryName = useCountryName();
  const counts = new Map(view.countries.map((country) => [country.code, country.count]));
  const legend = ['0', t({ message: `fewer than 10` }), '10–24', '25–49', '50–99', t({ message: `100 and more` })];
  return (
    <ReportCard
      label={t`Map of the stargazers`}
      title={<Trans>Map of the stargazers</Trans>}
      subtitle={<Trans>One tile per country, placed by its geography · hover for the detail</Trans>}
      footer={footer}
    >
      <div className="overflow-x-auto">
        <svg
          viewBox="0 0 900 520"
          className="h-auto w-full min-w-[620px]"
          aria-label={t({ message: `Map in tiles of the stargazers by country` })}
        >
          {Object.entries(TILES).map(([code, [column, row]]) => {
            const count = counts.get(code) ?? 0;
            const clickable = counts.has(code);
            const bin = binOf(count);
            const x = 20 + column * 54;
            const y = 20 + row * 54;
            const on = code === selected;
            // Sur le palier 100+ (#6A5AF9), un liseré intérieur blanc (1,5 px) sépare le remplissage du contour extérieur (#5B4BEB, 2 px).
            const needsInnerRing = on && bin.fill === geoBins.from100.fill;
            const label = `${countryName(code)}: ${n(count)}`;
            const tile = (
              <>
                <title>{label}</title>
                <rect
                  x={on ? x + 1 : x}
                  y={on ? y + 1 : y}
                  width={on ? 50 : 52}
                  height={on ? 50 : 52}
                  rx={radii.selector}
                  fill={bin.fill}
                  stroke={on ? palette.primaryText : palette.base100}
                  strokeWidth={on ? 2 : 0}
                />
                {needsInnerRing ? (
                  <rect
                    x={x + 2.75}
                    y={y + 2.75}
                    width={46.5}
                    height={46.5}
                    rx={Math.max(0, radii.selector - 2)}
                    fill="none"
                    stroke={palette.base100}
                    strokeWidth={1.5}
                  />
                ) : null}
                <text
                  x={x + 26}
                  y={y + 24}
                  textAnchor="middle"
                  className="text-caption"
                  fontWeight="600"
                  fill={bin.ink}
                >
                  {code}
                </text>
                <text x={x + 26} y={y + 40} textAnchor="middle" className="text-caption" fill={bin.ink}>
                  {n(count)}
                </text>
              </>
            );
            if (!clickable) {
              return <g key={code}>{tile}</g>;
            }
            return (
              // biome-ignore lint/a11y/useSemanticElements: les cases de la carte sont des groupes SVG interactifs
              <g
                key={code}
                role="button"
                tabIndex={0}
                aria-pressed={on}
                aria-label={label}
                onClick={() => onChoose(code)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onChoose(code);
                  }
                }}
                className="cursor-pointer transition-opacity hover:opacity-85"
              >
                {tile}
              </g>
            );
          })}
        </svg>
      </div>
      <div className={`flex flex-wrap items-center gap-1 ${small} ${muted}`}>
        <span className="mr-1.5">
          <Trans>Stargazers per country</Trans>
        </span>
        {BINS.map((bin, index) => (
          <span key={bin.fill} className="mr-2.5 inline-flex items-center gap-1">
            <span className="h-3 w-[18px] rounded-xs" style={{ background: bin.fill }} />
            {legend[index]}
          </span>
        ))}
      </div>
    </ReportCard>
  );
}

function Countries(props: {
  view: GeoView;
  filterMode: GeoFilterMode;
  repo: string;
  chosen: string | null;
  onChoose: ((code: string) => void) | null;
  activeCountries: readonly string[];
  onToggleCountry?: ((code: string) => void) | undefined;
  footer: ReactNode;
}) {
  const { t } = useLingui();
  const { n, pct1 } = useNumbers();
  const countryName = useCountryName();
  const { view } = props;
  const listed = listedCountries(view);
  const selected = view.countries.find((country) => country.code === props.chosen);
  const columns = 'grid grid-cols-[24px_minmax(0,1fr)_56px_56px] items-center gap-2.5 px-2.5';
  const selectedName = selected === undefined ? '' : countryName(selected.code);
  const selectedFiltered = selected !== undefined && props.activeCountries.includes(selected.code);
  return (
    <ReportCard
      label={t`Countries`}
      title={<Trans>Countries</Trans>}
      subtitle={<BaseLine view={view} filterMode={props.filterMode} repo={props.repo} />}
      footer={props.footer}
    >
      <div className="flex flex-col">
        <div className={`${columns} ${small} ${muted} mb-1`}>
          <span />
          <span>
            <Trans>Countries</Trans>
          </span>
          <span className="text-right">
            <Trans>People</Trans>
          </span>
          <span className="text-right">
            <Trans>Share</Trans>
          </span>
        </div>
        {listed.map((country, index) => {
          const isSelected = props.onChoose !== null && country.code === props.chosen;
          const content = (
            <>
              <span className={`${small} ${muted} tabular-nums`}>{index + 1}</span>
              <span className="truncate text-left">{countryName(country.code)}</span>
              <span className="text-right tabular-nums">{n(country.count)}</span>
              <span className={`${muted} text-right tabular-nums`}>{pct1(country.count, view.located)}</span>
            </>
          );
          const onChoose = props.onChoose;
          return onChoose === null ? (
            <div
              key={country.code}
              className={`${columns} border-0 border-b border-dotted border-base-content/5 py-2 text-base-content last:border-b-0`}
            >
              {content}
            </div>
          ) : (
            <button
              key={country.code}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onChoose(country.code)}
              className={`${columns} cursor-pointer rounded-field border-0 py-2 font-[inherit] ${isSelected ? `${activeEntry} font-medium` : 'bg-transparent text-base-content hover:bg-base-content/10'}`}
            >
              {content}
            </button>
          );
        })}
      </div>
      {selected === undefined || props.onChoose === null ? null : (
        <div className="flex flex-col gap-2 rounded-box bg-base-200 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-base-content">
              <Trans>Cities · {selectedName}</Trans>
            </span>
            {props.onToggleCountry === undefined ? null : (
              <button
                type="button"
                onClick={() => props.onToggleCountry?.(selected.code)}
                className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-caption font-medium text-primary-text hover:text-primary-hover hover:underline"
              >
                {selectedFiltered ? <Trans>Remove country filter</Trans> : <Trans>Filter on this country</Trans>}
              </button>
            )}
          </div>
          {selected.cities.length === 0 ? (
            <span className={`${small} ${muted}`}>
              <Trans>No city given.</Trans>
            </span>
          ) : (
            selected.cities.map((city) => (
              <div key={city.city} className="flex justify-between text-base-content">
                <span>{city.city}</span>
                <span className={`${muted} tabular-nums`}>{n(city.count)}</span>
              </div>
            ))
          )}
        </div>
      )}
    </ReportCard>
  );
}
