import { ArrowLeftOutlined, CheckOutlined, PlusCircleOutlined, SearchOutlined } from '@ant-design/icons';
import {
  type ConfigStateView,
  countAlphanumerics,
  type DashboardFilter,
  errorCatalog,
  type FactFilter,
  type ProfileFilter,
  type RepoFilterMode,
  type ReportRepo,
  rangeKeys,
  type StoredFact,
  type TargetProfileView,
  UNKNOWN_VALUE,
  valueNorm,
  withoutFactKey,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Button, Checkbox, Radio, Tooltip } from 'antd';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { LABELS_MAX, labelChipItems, listFilterValue } from '../../people/list.js';
import { useProject } from '../../projects/context.js';
import { configQuery, countriesQuery, factReportQuery, labelsQuery } from '../../projects/queries.js';
import {
  type DashboardChipRef,
  dashboardChipRefs,
  removeFilterChip,
  setFactContains,
  setFactRange,
  setProfileFilter,
  setRecentAlternativeStar,
  setReposFilter,
  shortName,
  toggleCountry,
  toggleFactKnown,
  toggleFactNotSearched,
  toggleFactUnknown,
  toggleFactValue,
  toggleLabel,
  toggleRepo,
} from '../../reports/dashboard.js';
import { EMAIL_REMOVED_MARK } from '../../reports/facts.js';
import { modalBoxShadow } from '../../theme/antd.js';
import { activeProfiles, useOptionLabel, useProfileChip } from '../people/list-filters.js';
import { check, input, muted, separator, small, useShown } from '../people/ui.js';
import { useCountryName } from './ui.js';

export const filterBarShell =
  'sticky top-0 z-20 -mx-8 flex flex-col gap-2 bg-base-200/95 px-8 py-2.5 backdrop-blur-[2px]';
export const filterChip =
  'inline-flex h-7 max-w-full items-center rounded-selector bg-primary text-caption font-medium text-primary-content';
export const filterChipBody =
  'inline-flex h-full max-w-[320px] cursor-pointer items-center truncate rounded-l-selector border-0 bg-transparent pr-1.5 pl-2.5 font-[inherit] text-caption font-medium text-primary-content transition-colors hover:bg-primary-hover';
export const filterChipRemove =
  'inline-flex h-full cursor-pointer items-center rounded-r-selector border-0 bg-transparent px-2 font-[inherit] text-body leading-none text-primary-content transition-colors hover:bg-primary-hover';
export const filterActionLink =
  'cursor-pointer border-0 bg-transparent px-1 py-0.5 font-[inherit] text-caption font-medium text-primary-text hover:underline';
export const filterPopoverClass =
  'absolute top-[calc(100%+6px)] left-0 z-30 box-border flex max-h-[440px] flex-col overflow-hidden rounded-box bg-base-100';
export const filterStepRow =
  'flex w-full cursor-pointer items-center justify-between gap-2 rounded-field border-0 bg-transparent px-2.5 py-1.5 text-left font-[inherit] text-body text-base-content hover:bg-base-content/10 disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:bg-transparent';
export const filterGroupTitle = 'px-2.5 pt-2 pb-1 text-caption font-semibold uppercase tracking-wide text-primary-text';

type DimensionStep =
  | { kind: 'fact'; key: string }
  | { kind: 'countries' }
  | { kind: 'profile'; profileId: number }
  | { kind: 'repos' }
  | { kind: 'labels' }
  | { kind: 'recent_alternative_star' };

export function useFilterPopoverDismiss(
  open: boolean,
  popoverRef: React.RefObject<HTMLDivElement | null>,
  triggerRef: React.RefObject<HTMLButtonElement | null>,
  close: () => void,
) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popoverRef.current?.contains(target) === true) return;
      if (triggerRef.current?.contains(target) === true) return;
      if (target instanceof Element && target.closest('[data-filter-chip-trigger="true"]') !== null) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, popoverRef, triggerRef, close]);
}

export function foldSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

export function summarizeValues(items: readonly string[]): { text: string; tooltip: string | null } {
  if (items.length <= 3) return { text: items.join(', '), tooltip: null };
  return {
    text: `${items[0] ?? ''}, ${items[1] ?? ''} +${items.length - 2}`,
    tooltip: items.join(', '),
  };
}

function chipRefToStep(ref: DashboardChipRef): DimensionStep {
  switch (ref.kind) {
    case 'fact':
      return { kind: 'fact', key: ref.key };
    case 'countries':
      return { kind: 'countries' };
    case 'profile':
      return { kind: 'profile', profileId: Number(ref.profileId) };
    case 'repos':
      return { kind: 'repos' };
    case 'labels':
      return { kind: 'labels' };
    case 'recent_alternative_star':
      return { kind: 'recent_alternative_star' };
  }
}

/**
 * Barre de filtres globaux sticky du tableau de bord (`docs/identite-graphique.md` §4.4, #129) :
 * bouton `+ Add filter` ouvrant le popover structuré (Personne / Entreprise / Audience),
 * pastilles violettes `primary` avec survol `primary-hover`, « Clear all » dès 2 filtres,
 * et aucun lien vers `/stargazers`.
 */
export function DashboardFilterBar({
  filter,
  projectHasEnriched,
  profilesUnlocked,
  compareRepos,
  onChange,
  actions,
  excludeProfileId,
  leading,
  placeholder,
  clearAllFrom = 2,
  barTestId = 'dashboard-filter-bar',
}: {
  filter: DashboardFilter | undefined;
  projectHasEnriched: boolean;
  /** Allows filtering by target profiles even before the first `done` when manual overrides exist. */
  profilesUnlocked?: boolean;
  compareRepos: readonly ReportRepo[];
  onChange: (next: DashboardFilter | undefined) => void;
  /** Page actions shown on the right end of the bar (e.g. `Customize`). */
  actions?: ReactNode;
  /** Current profile ID omitted from the picker on its dedicated profile page (#150). */
  excludeProfileId?: number;
  /** Optional controls rendered before `+ Add filter` inside the sticky bar (e.g. slice selector on ProfilePage). */
  leading?: ReactNode;
  /** Custom hint shown when no chip is active; pass `null` to hide the default dashboard hint. */
  placeholder?: ReactNode | null;
  /** Minimum chip count before showing `Clear all` (default 2 on Dashboard, 1 on ProfilePage). */
  clearAllFrom?: number;
  barTestId?: string;
}) {
  const { slug } = useProject();
  const { t, i18n } = useLingui();
  const shown = useShown();
  const countryName = useCountryName();
  const config = useQuery(configQuery(slug));
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<DimensionStep | null>(null);
  const [search, setSearch] = useState('');

  const popoverRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const hasLabelFilter = (filter?.labels?.length ?? 0) > 0;
  // Chargement paresseux des étiquettes : 0 requête `/people/labels` tant que le popover n'a pas été ouvert (robots.txt démo).
  const labels = useQuery({ ...labelsQuery(slug), enabled: open || hasLabelFilter });

  const applyFilter = useCallback(
    (next: DashboardFilter | undefined) => {
      onChange(next);
    },
    [onChange],
  );

  const close = useCallback(() => {
    setOpen(false);
    setStep(null);
    setSearch('');
  }, []);

  useFilterPopoverDismiss(open, popoverRef, triggerRef, close);

  useEffect(() => {
    if (open && step === null) searchInputRef.current?.focus();
  }, [open, step]);

  const chips = useMemo(() => dashboardChipRefs(filter), [filter]);
  const optionLabel = useOptionLabel(config.data);
  const formatProfileChip = useProfileChip();
  const publishedFacts = config.data?.published?.config.facts ?? [];
  const profiles = useMemo(
    () =>
      activeProfiles(config.data).filter(
        (profile) => excludeProfileId === undefined || profile.id !== excludeProfileId,
      ),
    [config.data, excludeProfileId],
  );
  const canFilterProfiles = profilesUnlocked ?? projectHasEnriched;
  const lower = (text: string) => text.toLocaleLowerCase(i18n.locale);

  const chipDisplay = (ref: DashboardChipRef): { label: string; tooltip: string | null } => {
    switch (ref.kind) {
      case 'fact': {
        const fact = publishedFacts.find((item) => item.key === ref.key);
        const criterion = filter?.facts?.[ref.key];
        const factLabel =
          fact !== undefined
            ? shown(fact.label)
            : shown(config.data?.removedFacts.find((item) => item.key === ref.key)?.label ?? ref.key);
        const parts: string[] = [];
        if (criterion?.range !== undefined) {
          const keys = (fact?.options ?? []).map((option) => option.key);
          const from = optionLabel(fact, ref.key, criterion.range.from ?? keys[0] ?? '');
          const to = optionLabel(fact, ref.key, criterion.range.to ?? keys[keys.length - 1] ?? '');
          parts.push(t`from ${from} to ${to}`);
        }
        if (criterion?.contains !== undefined) {
          const text = criterion.contains;
          parts.push(t`contains “${text}”`);
        }
        if (criterion?.known === true) parts.push(t`known`);
        for (const value of criterion?.values ?? []) {
          const text = optionLabel(fact, ref.key, value);
          parts.push(fact?.type === 'bool' ? lower(text) : text);
        }
        if (criterion?.unknown === true) parts.push(lower(t`Not determined`));
        if (criterion?.not_searched === true) parts.push(lower(t`Not searched`));
        const summary = summarizeValues(parts);
        const formatFactChip = (option: string) => t`${factLabel}: ${option}`;
        return {
          label: formatFactChip(summary.text),
          tooltip: summary.tooltip === null ? null : formatFactChip(summary.tooltip),
        };
      }
      case 'countries': {
        const list = (filter?.countries ?? []).map((code) =>
          code === UNKNOWN_VALUE ? t`Not specified` : countryName(code),
        );
        const summary = summarizeValues(list);
        const formatCountryChip = (names: string) => t`Country: ${names}`;
        return {
          label: formatCountryChip(summary.text),
          tooltip: summary.tooltip === null ? null : formatCountryChip(summary.tooltip),
        };
      }
      case 'profile': {
        const profile = config.data?.profiles.find((item) => String(item.id) === ref.profileId);
        const criterion = filter?.profiles?.[ref.profileId];
        if (profile === undefined || criterion === undefined) return { label: ref.profileId, tooltip: null };
        return { label: formatProfileChip(profile.name, criterion), tooltip: null };
      }
      case 'repos': {
        const mode = filter?.repos?.mode ?? 'any';
        const condition =
          mode === 'any'
            ? lower(t`At least one of`)
            : mode === 'all'
              ? lower(t`All of`)
              : mode === 'none'
                ? lower(t`None of`)
                : lower(t`Exactly`);
        const list = (filter?.repos?.ids ?? []).map((id) => {
          const found = compareRepos.find((repo) => repo.id === id);
          return found === undefined ? `#${id}` : shortName(found.fullName);
        });
        const summary = summarizeValues(list);
        const formatReposChip = (names: string) => t`Compared repos: ${condition} ${names}`;
        return {
          label: formatReposChip(summary.text),
          tooltip: summary.tooltip === null ? null : formatReposChip(summary.tooltip),
        };
      }
      case 'labels': {
        const items = labelChipItems(filter?.labels ?? [], labels.data?.items).map((item) =>
          item.kind === 'label' ? shown(item.label) : item.kind === 'loading' ? '…' : t`unknown label`,
        );
        const summary = summarizeValues(items);
        const formatLabelsChip = (labels: string) => t`Label: ${labels}`;
        return {
          label: formatLabelsChip(summary.text),
          tooltip: summary.tooltip === null ? null : formatLabelsChip(summary.tooltip),
        };
      }
      case 'recent_alternative_star': {
        const factLabel = t`Recent star on a competitor`;
        const option = filter?.recent_alternative_star === true ? lower(t`Yes`) : lower(t`No`);
        return { label: t`${factLabel}: ${option}`, tooltip: null };
      }
    }
  };

  return (
    <div
      data-testid={barTestId}
      className="sticky top-0 z-20 -mx-8 flex flex-col gap-2 border-0 border-b-[0.5px] border-solid border-btn-border bg-base-200/95 px-8 py-2.5 backdrop-blur-[2px]"
    >
      <div className="relative flex flex-wrap items-center gap-2">
        {leading}
        <Button
          ref={triggerRef}
          color="primary"
          variant="text"
          icon={<PlusCircleOutlined aria-hidden="true" />}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => {
            if (open) close();
            else {
              setStep(null);
              setSearch('');
              setOpen(true);
            }
          }}
        >
          <Trans>Add filter</Trans>
        </Button>

        {chips.length === 0 ? (
          placeholder === null ? null : (
            <span className={`${small} ${muted}`}>
              {placeholder ?? <Trans>Click a bar or add a filter to cross-filter the dashboard</Trans>}
            </span>
          )
        ) : (
          <>
            {chips.map((ref) => {
              const { label, tooltip } = chipDisplay(ref);
              const bodyButton = (
                <button
                  type="button"
                  data-filter-chip-trigger="true"
                  onClick={() => {
                    setStep(chipRefToStep(ref));
                    setSearch('');
                    setOpen(true);
                  }}
                  className="inline-flex h-full max-w-[320px] cursor-pointer items-center truncate rounded-l-selector border-0 bg-transparent pr-1.5 pl-2.5 font-[inherit] text-caption font-medium text-primary-content transition-colors hover:bg-primary-hover"
                >
                  <span className="truncate">{label}</span>
                </button>
              );
              return (
                <span key={ref.id} data-testid={`dashboard-chip-${ref.id}`} className={filterChip}>
                  {tooltip === null ? bodyButton : <Tooltip title={tooltip}>{bodyButton}</Tooltip>}
                  <button
                    type="button"
                    aria-label={t`Remove filter ${label}`}
                    onClick={() => {
                      close();
                      applyFilter(removeFilterChip(filter, ref.id));
                    }}
                    className="inline-flex h-full cursor-pointer items-center rounded-r-selector border-0 bg-transparent px-2 font-[inherit] text-body leading-none text-primary-content transition-colors hover:bg-primary-hover"
                  >
                    ×
                  </button>
                </span>
              );
            })}
            {chips.length >= clearAllFrom ? (
              <button
                type="button"
                onClick={() => {
                  close();
                  applyFilter(undefined);
                }}
                className="cursor-pointer border-0 bg-transparent px-1 py-0.5 font-[inherit] text-caption font-medium text-primary-text hover:underline"
              >
                <Trans>Clear all</Trans>
              </button>
            ) : null}
          </>
        )}

        {actions === undefined || actions === null ? null : <span className="ml-auto inline-flex">{actions}</span>}

        {open ? (
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t`Add filter`}
            className="absolute top-[calc(100%+6px)] left-0 z-30 box-border flex max-h-[440px] flex-col overflow-hidden rounded-box bg-base-100"
            style={{ width: step === null ? 320 : 360, boxShadow: modalBoxShadow }}
          >
            {step === null ? (
              <StepOneDimensions
                search={search}
                onSearch={setSearch}
                searchInputRef={searchInputRef}
                facts={publishedFacts}
                profiles={profiles}
                compareRepos={compareRepos}
                labelsCount={labels.data?.items.length ?? 0}
                labelsLoaded={labels.data !== undefined}
                filter={filter}
                projectHasEnriched={projectHasEnriched}
                profilesUnlocked={canFilterProfiles}
                onSelect={setStep}
              />
            ) : (
              <StepTwoEditor
                step={step}
                filter={filter}
                config={config.data}
                compareRepos={compareRepos}
                labels={labels.data?.items ?? []}
                onBack={() => setStep(null)}
                onChange={applyFilter}
              />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function StepOneDimensions({
  search,
  onSearch,
  searchInputRef,
  facts,
  profiles,
  compareRepos,
  labelsCount,
  labelsLoaded,
  filter,
  projectHasEnriched,
  profilesUnlocked,
  onSelect,
}: {
  search: string;
  onSearch: (value: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  facts: readonly StoredFact[];
  profiles: readonly TargetProfileView[];
  compareRepos: readonly ReportRepo[];
  labelsCount: number;
  labelsLoaded: boolean;
  filter: DashboardFilter | undefined;
  projectHasEnriched: boolean;
  profilesUnlocked: boolean;
  onSelect: (step: DimensionStep) => void;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const q = foldSearch(search.trim());
  const matches = (label: string) => q === '' || foldSearch(label).includes(q);

  const profileGroupLabel = t({ message: 'Target profiles', context: 'dashboard filter group' });
  const profileGroupMatched =
    q !== '' && (foldSearch(profileGroupLabel).includes(q) || 'profile'.includes(q) || 'profil'.includes(q));
  const matchingProfiles = profiles.filter((profile) => profileGroupMatched || matches(shown(profile.name)));

  const personFacts = facts.filter((fact) => fact.scope === 'person' && matches(shown(fact.label)));
  const companyFacts = facts.filter((fact) => fact.scope === 'company' && matches(shown(fact.label)));

  const audienceItems: Array<{
    key: string;
    label: string;
    step: DimensionStep;
    active: boolean;
    disabled: boolean;
  }> = [];

  const countryLabel = t`Country`;
  if (matches(countryLabel)) {
    audienceItems.push({
      key: 'countries',
      label: countryLabel,
      step: { kind: 'countries' },
      active: (filter?.countries?.length ?? 0) > 0,
      disabled: false,
    });
  }
  if (compareRepos.length > 0) {
    const reposLabel = t`Compared repos`;
    if (matches(reposLabel)) {
      audienceItems.push({
        key: 'repos',
        label: reposLabel,
        step: { kind: 'repos' },
        active: (filter?.repos?.ids.length ?? 0) > 0,
        disabled: false,
      });
    }
  }
  if ((labelsLoaded && labelsCount > 0) || (filter?.labels?.length ?? 0) > 0) {
    const labelsTitle = t`Labels`;
    if (matches(labelsTitle)) {
      audienceItems.push({
        key: 'labels',
        label: labelsTitle,
        step: { kind: 'labels' },
        active: (filter?.labels?.length ?? 0) > 0,
        disabled: false,
      });
    }
  }
  if (compareRepos.length > 0) {
    const recentLabel = t`Recent star on a competitor`;
    if (matches(recentLabel)) {
      audienceItems.push({
        key: 'recent_alternative_star',
        label: recentLabel,
        step: { kind: 'recent_alternative_star' },
        active: filter?.recent_alternative_star !== undefined,
        disabled: false,
      });
    }
  }

  const rowClass =
    'flex w-full cursor-pointer items-center justify-between gap-2 rounded-field border-0 bg-transparent px-2.5 py-1.5 text-left font-[inherit] text-body text-base-content hover:bg-base-content/10 disabled:cursor-not-allowed disabled:opacity-55 disabled:hover:bg-transparent';
  const groupTitle = 'px-2.5 pt-2 pb-1 text-caption font-semibold uppercase tracking-wide text-primary-text';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="p-2.5 pb-1.5">
        <div className="relative flex items-center">
          <SearchOutlined
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 text-body text-base-content/50"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={search}
            onChange={(event) => onSearch(event.target.value)}
            placeholder={t`Search a filter…`}
            aria-label={t`Search a filter…`}
            className={`${input} w-full pl-8`}
          />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1.5 pb-2.5">
        {matchingProfiles.length > 0 ? (
          <>
            <span className={groupTitle}>{profileGroupLabel}</span>
            {matchingProfiles.map((profile) => {
              const active = filter?.profiles?.[String(profile.id)] !== undefined;
              return (
                <button
                  key={`profile:${profile.id}`}
                  type="button"
                  disabled={!profilesUnlocked}
                  onClick={() => onSelect({ kind: 'profile', profileId: profile.id })}
                  className={rowClass}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{shown(profile.name)}</span>
                    {!profilesUnlocked ? (
                      <span className={`${small} ${muted}`}>
                        <Trans>After the first enrichment</Trans>
                      </span>
                    ) : null}
                  </span>
                  {active ? <CheckOutlined aria-hidden="true" className="shrink-0 text-primary-text" /> : null}
                </button>
              );
            })}
          </>
        ) : null}

        {personFacts.length > 0 ? (
          <>
            <span className={groupTitle}>
              <Trans context="dashboard filter group">Person</Trans>
            </span>
            {personFacts.map((fact) => {
              const active = filter?.facts?.[fact.key] !== undefined;
              return (
                <button
                  key={fact.key}
                  type="button"
                  disabled={!projectHasEnriched}
                  onClick={() => onSelect({ kind: 'fact', key: fact.key })}
                  className={rowClass}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{shown(fact.label)}</span>
                    {!projectHasEnriched ? (
                      <span className={`${small} ${muted}`}>
                        <Trans>After the first enrichment</Trans>
                      </span>
                    ) : null}
                  </span>
                  {active ? <CheckOutlined aria-hidden="true" className="shrink-0 text-primary-text" /> : null}
                </button>
              );
            })}
          </>
        ) : null}

        {companyFacts.length > 0 ? (
          <>
            <span className={groupTitle}>
              <Trans context="dashboard filter group">Company</Trans>
            </span>
            {companyFacts.map((fact) => {
              const active = filter?.facts?.[fact.key] !== undefined;
              return (
                <button
                  key={fact.key}
                  type="button"
                  disabled={!projectHasEnriched}
                  onClick={() => onSelect({ kind: 'fact', key: fact.key })}
                  className={rowClass}
                >
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{shown(fact.label)}</span>
                    {!projectHasEnriched ? (
                      <span className={`${small} ${muted}`}>
                        <Trans>After the first enrichment</Trans>
                      </span>
                    ) : null}
                  </span>
                  {active ? <CheckOutlined aria-hidden="true" className="shrink-0 text-primary-text" /> : null}
                </button>
              );
            })}
          </>
        ) : null}

        {audienceItems.length > 0 ? (
          <>
            <span className={groupTitle}>
              <Trans context="dashboard filter group">Audience</Trans>
            </span>
            {audienceItems.map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={item.disabled}
                onClick={() => onSelect(item.step)}
                className={rowClass}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{item.label}</span>
                  {item.disabled ? (
                    <span className={`${small} ${muted}`}>
                      <Trans>After the first enrichment</Trans>
                    </span>
                  ) : null}
                </span>
                {item.active ? <CheckOutlined aria-hidden="true" className="shrink-0 text-primary-text" /> : null}
              </button>
            ))}
          </>
        ) : null}
      </div>
    </div>
  );
}

function StepTwoEditor({
  step,
  filter,
  config,
  compareRepos,
  labels,
  onBack,
  onChange,
}: {
  step: DimensionStep;
  filter: DashboardFilter | undefined;
  config: ConfigStateView | undefined;
  compareRepos: readonly ReportRepo[];
  labels: ReadonlyArray<{ label: string; value: string }>;
  onBack: () => void;
  onChange: (next: DashboardFilter | undefined) => void;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const publishedFacts = config?.published?.config.facts ?? [];

  if (step.kind === 'fact') {
    const fact = publishedFacts.find((item) => item.key === step.key);
    if (fact === undefined) return null;
    return <FactStepEditor fact={fact} config={config} filter={filter} onBack={onBack} onChange={onChange} />;
  }
  if (step.kind === 'countries') {
    return <CountriesStepEditor filter={filter} onBack={onBack} onChange={onChange} />;
  }
  if (step.kind === 'profile') {
    const profile = config?.profiles.find((item) => item.id === step.profileId);
    if (profile === undefined) return null;
    return <ProfileStepEditor profile={profile} filter={filter} onBack={onBack} onChange={onChange} />;
  }
  if (step.kind === 'repos') {
    return <ReposStepEditor repos={compareRepos} filter={filter} onBack={onBack} onChange={onChange} />;
  }
  if (step.kind === 'labels') {
    return <LabelsStepEditor labels={labels} filter={filter} onBack={onBack} onChange={onChange} />;
  }
  return (
    <StepHeader
      title={shown(t`Recent star on a competitor`)}
      onBack={onBack}
      onClear={
        filter?.recent_alternative_star === undefined
          ? undefined
          : () => onChange(setRecentAlternativeStar(filter, undefined))
      }
    >
      <Radio.Group
        className="flex flex-col gap-1"
        value={filter?.recent_alternative_star}
        // antd types the value of a Radio as any: it is one of the two options below, true or false.
        onChange={(event) => onChange(setRecentAlternativeStar(filter, event.target.value as boolean))}
        options={[
          { value: true, label: t`Yes (last 30 days)` },
          { value: false, label: t`No` },
        ]}
      />
    </StepHeader>
  );
}

export function StepHeader({
  title,
  hint,
  onBack,
  onClear,
  children,
}: {
  title: string;
  hint?: string | null;
  onBack: () => void;
  onClear?: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-base-content/10 px-3 py-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 font-[inherit] text-caption font-medium text-primary-text hover:underline"
        >
          <ArrowLeftOutlined aria-hidden="true" />
          <Trans>Back</Trans>
        </button>
        {onClear === undefined ? null : (
          <button
            type="button"
            onClick={onClear}
            className="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-caption font-medium text-primary-text hover:underline"
          >
            <Trans>Clear</Trans>
          </button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3.5 py-3">
        <span className="flex flex-col gap-0.5">
          <span className="font-medium text-base-content">{title}</span>
          {hint == null || hint === '' ? null : <span className={`${small} ${muted}`}>{hint}</span>}
        </span>
        {children}
      </div>
    </div>
  );
}

export function FactStepEditor({
  fact,
  config,
  filter,
  onBack,
  onChange,
}: {
  fact: StoredFact;
  config: ConfigStateView | undefined;
  filter: DashboardFilter | undefined;
  onBack: () => void;
  onChange: (next: DashboardFilter | undefined) => void;
}) {
  const { slug } = useProject();
  const { t, i18n } = useLingui();
  const shown = useShown();
  const criterion: FactFilter | undefined = filter?.facts?.[fact.key];
  const values = criterion?.values ?? [];
  const [optionSearch, setOptionSearch] = useState('');
  const [freeText, setFreeText] = useState(fact.type === 'text' ? (criterion?.contains ?? '') : '');
  const [listInvalid, setListInvalid] = useState(false);

  useEffect(() => {
    if (fact.type === 'text') setFreeText(criterion?.contains ?? '');
  }, [fact.type, criterion?.contains]);

  const listQuery = useQuery({
    ...factReportQuery(slug, fact.key, { filter: withoutFactKey(filter, fact.key), limit: 30 }),
    enabled: fact.type === 'list',
  });

  const hintParts: string[] = [];
  if (fact.scope === 'company') hintParts.push(t`Applies to the employer`);
  if (fact.type !== 'text') hintParts.push(t`Multiple choices = OR`);
  const hint = hintParts.join(' · ');

  const clearFact = criterion === undefined ? undefined : () => onChange(removeFilterChip(filter, `fact:${fact.key}`));

  if (fact.type === 'text') {
    const trimmed = freeText.trim();
    const tooShort = trimmed !== '' && countAlphanumerics(trimmed) < 3;
    const applyContains = () => {
      if (trimmed === '') {
        if (criterion?.contains !== undefined) onChange(setFactContains(filter, fact.key, undefined));
        return;
      }
      if (countAlphanumerics(trimmed) < 3) return;
      onChange(setFactContains(filter, fact.key, trimmed));
    };
    return (
      <StepHeader title={shown(fact.label)} hint={hint} onBack={onBack} onClear={clearFact}>
        <div className="flex flex-col gap-1.5">
          <div className="flex gap-1.5">
            <input
              type="text"
              maxLength={120}
              value={freeText}
              onChange={(event) => setFreeText(event.target.value)}
              placeholder={t`Contains text…`}
              aria-label={t`Contains text…`}
              aria-invalid={tooShort}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  applyContains();
                }
              }}
              onBlur={applyContains}
              className={`${input} min-w-0 flex-1`}
            />
            <Button size="small" type="primary" disabled={tooShort} onClick={applyContains} className="h-8!">
              <Trans>Apply</Trans>
            </Button>
          </div>
          {tooShort ? (
            <span role="alert" className={`${small} text-error-content`}>
              <Trans>At least 3 letters or digits</Trans>
            </span>
          ) : null}
        </div>
        <div className={separator} />
        <div className="flex flex-col gap-0.5">
          <Checkbox
            className={check}
            checked={criterion?.known === true}
            onChange={() => onChange(toggleFactKnown(filter, fact.key).next)}
          >
            <Trans>Known</Trans>
          </Checkbox>
          <Checkbox
            className={check}
            checked={criterion?.unknown === true}
            onChange={() => onChange(toggleFactUnknown(filter, fact.key).next)}
          >
            <span className={muted}>
              <Trans>Not determined</Trans>
            </span>
          </Checkbox>
          <Checkbox
            className={check}
            checked={criterion?.not_searched === true}
            onChange={() => onChange(toggleFactNotSearched(filter, fact.key).next)}
          >
            <span className={muted}>
              <Trans>Not searched</Trans>
            </span>
          </Checkbox>
        </div>
      </StepHeader>
    );
  }

  if (fact.type === 'list') {
    const suggestions = (listQuery.data?.bars ?? []).filter(
      (bar): bar is Extract<typeof bar, { kind: 'value' }> =>
        bar.kind === 'value' &&
        !bar.key.includes(EMAIL_REMOVED_MARK) &&
        !(bar.label ?? '').includes(EMAIL_REMOVED_MARK),
    );
    const q = foldSearch(freeText.trim());
    const filteredSuggestions = suggestions.filter((bar) => q === '' || foldSearch(bar.label ?? bar.key).includes(q));
    const trimmed = freeText.trim();
    const normTrimmed = valueNorm(trimmed);
    const exactMatchInSuggestions = suggestions.some((bar) => valueNorm(bar.key) === normTrimmed);
    const alreadySelected = values.some((item) => valueNorm(item) === normTrimmed);
    const addCustom = () => {
      const checked = listFilterValue(freeText);
      if (checked === 'invalid') {
        setListInvalid(true);
        return;
      }
      setListInvalid(false);
      if (checked.value !== null && !alreadySelected) {
        onChange(toggleFactValue(filter, fact.key, checked.value, { list: true }).next);
        setFreeText('');
      }
    };
    const extraSelected = values.filter(
      (selected) => !suggestions.some((bar) => valueNorm(bar.key) === valueNorm(selected)),
    );
    return (
      <StepHeader title={shown(fact.label)} hint={hint} onBack={onBack} onClear={clearFact}>
        <input
          type="text"
          value={freeText}
          onChange={(event) => {
            setFreeText(event.target.value);
            setListInvalid(false);
          }}
          placeholder={t`Value`}
          aria-label={t`Value`}
          aria-invalid={listInvalid}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              addCustom();
            }
          }}
          className={`${input} w-full`}
        />
        {listInvalid ? (
          <span role="alert" className={`${small} text-error-content`}>
            {errorCatalog.validation.message[normalizeConsoleLocale(i18n.locale)]}
          </span>
        ) : null}
        {trimmed !== '' && !exactMatchInSuggestions && !alreadySelected ? (
          <button
            type="button"
            onClick={addCustom}
            className="flex w-full cursor-pointer items-center gap-1.5 rounded-field border-0 bg-primary-soft px-2.5 py-1.5 text-left font-[inherit] text-caption font-medium text-primary-text hover:bg-primary-light"
          >
            <PlusCircleOutlined aria-hidden="true" />
            {(() => {
              const value = trimmed;
              return <Trans>Add “{value}”</Trans>;
            })()}
          </button>
        ) : null}
        <div className="flex flex-col gap-0.5">
          {extraSelected.map((selected) => (
            <Checkbox
              key={selected}
              className={check}
              checked
              onChange={() => onChange(toggleFactValue(filter, fact.key, selected, { list: true }).next)}
            >
              {shown(selected)}
            </Checkbox>
          ))}
          {filteredSuggestions.map((bar) => {
            const checked = values.some((item) => valueNorm(item) === valueNorm(bar.key));
            return (
              <Checkbox
                key={bar.key}
                className={check}
                checked={checked}
                onChange={() => onChange(toggleFactValue(filter, fact.key, bar.label ?? bar.key, { list: true }).next)}
              >
                <span className="flex w-full items-center justify-between gap-2">
                  <span>{shown(bar.label ?? bar.key)}</span>
                  <span className={`${small} ${muted} tabular-nums`}>{bar.count.toLocaleString(i18n.locale)}</span>
                </span>
              </Checkbox>
            );
          })}
        </div>
        <div className={separator} />
        <div className="flex flex-col gap-0.5">
          <Checkbox
            className={check}
            checked={criterion?.unknown === true}
            onChange={() => onChange(toggleFactUnknown(filter, fact.key).next)}
          >
            <span className={muted}>
              <Trans>Not determined</Trans>
            </span>
          </Checkbox>
          <Checkbox
            className={check}
            checked={criterion?.not_searched === true}
            onChange={() => onChange(toggleFactNotSearched(filter, fact.key).next)}
          >
            <span className={muted}>
              <Trans>Not searched</Trans>
            </span>
          </Checkbox>
        </div>
      </StepHeader>
    );
  }

  // `bool`, `choice`, `multi`
  const options =
    fact.type === 'bool'
      ? [
          { key: 'true', label: t`Yes` },
          { key: 'false', label: t`No` },
        ]
      : (fact.options ?? []).map((option) => ({ key: option.key, label: shown(option.label) }));
  const removed = (config?.removedOptions ?? []).filter((option) => option.factKey === fact.key);
  const q = foldSearch(optionSearch.trim());
  const visibleOptions = options.filter((option) => q === '' || foldSearch(option.label).includes(q));
  const ordered = fact.type === 'choice' && fact.ordered === true;
  const allKeys = (fact.options ?? []).map((option) => option.key);
  const range = criterion?.range;

  return (
    <StepHeader title={shown(fact.label)} hint={hint} onBack={onBack} onClear={clearFact}>
      {options.length > 8 ? (
        <input
          type="search"
          value={optionSearch}
          onChange={(event) => setOptionSearch(event.target.value)}
          placeholder={t`Search a filter…`}
          aria-label={t`Search a filter…`}
          className={`${input} w-full`}
        />
      ) : null}
      <div className="flex flex-col gap-0.5">
        {visibleOptions.map((option) => (
          <Checkbox
            key={option.key}
            className={check}
            checked={values.includes(option.key)}
            onChange={() => onChange(toggleFactValue(filter, fact.key, option.key).next)}
          >
            {option.label}
          </Checkbox>
        ))}
      </div>
      {ordered && allKeys.length > 0 ? (
        <>
          <div className={separator} />
          <span className="flex flex-wrap items-center gap-1.5">
            <Checkbox
              checked={range !== undefined}
              onChange={(event) =>
                onChange(
                  setFactRange(
                    filter,
                    fact.key,
                    event.target.checked ? { from: allKeys[0], to: allKeys[allKeys.length - 1] } : undefined,
                  ),
                )
              }
            >
              <Trans>From</Trans>
            </Checkbox>
            <select
              className={input}
              aria-label={t`From`}
              value={range?.from ?? allKeys[0]}
              disabled={range === undefined}
              onChange={(event) => {
                const from = event.target.value;
                const to = range?.to ?? allKeys[allKeys.length - 1];
                const fixed = rangeKeys(fact.options ?? [], { from, ...(to === undefined ? {} : { to }) });
                onChange(setFactRange(filter, fact.key, { from, to: fixed.length === 0 ? from : to }));
              }}
            >
              {(fact.options ?? []).map((option) => (
                <option key={option.key} value={option.key}>
                  {shown(option.label)}
                </option>
              ))}
            </select>
            <span>
              <Trans>to</Trans>
            </span>
            <select
              className={input}
              aria-label={t`To`}
              value={range?.to ?? allKeys[allKeys.length - 1]}
              disabled={range === undefined}
              onChange={(event) => {
                const to = event.target.value;
                const from = range?.from ?? allKeys[0];
                const fixed = rangeKeys(fact.options ?? [], { ...(from === undefined ? {} : { from }), to });
                onChange(setFactRange(filter, fact.key, { from: fixed.length === 0 ? to : from, to }));
              }}
            >
              {(fact.options ?? []).map((option) => (
                <option key={option.key} value={option.key}>
                  {shown(option.label)}
                </option>
              ))}
            </select>
          </span>
        </>
      ) : null}
      <div className={separator} />
      <div className="flex flex-col gap-0.5">
        <Checkbox
          className={check}
          checked={criterion?.unknown === true}
          onChange={() => onChange(toggleFactUnknown(filter, fact.key).next)}
        >
          <span className={muted}>
            <Trans>Not determined</Trans>
          </span>
        </Checkbox>
        <Checkbox
          className={check}
          checked={criterion?.not_searched === true}
          onChange={() => onChange(toggleFactNotSearched(filter, fact.key).next)}
        >
          <span className={muted}>
            <Trans>Not searched</Trans>
          </span>
        </Checkbox>
      </div>
      {removed.length > 0 ? (
        <>
          <div className={separator} />
          <div className="flex flex-col gap-0.5">
            {removed.map((option) => (
              <Checkbox
                key={option.key}
                className={check}
                checked={values.includes(option.key)}
                onChange={() => onChange(toggleFactValue(filter, fact.key, option.key).next)}
              >
                <span className={muted}>{t`${shown(option.label)} (removed)`}</span>
              </Checkbox>
            ))}
          </div>
        </>
      ) : null}
    </StepHeader>
  );
}

export function CountriesStepEditor({
  filter,
  onBack,
  onChange,
}: {
  filter: DashboardFilter | undefined;
  onBack: () => void;
  onChange: (next: DashboardFilter | undefined) => void;
}) {
  const { slug } = useProject();
  const { t, i18n } = useLingui();
  const countryName = useCountryName();
  const [search, setSearch] = useState('');
  const geo = useQuery(countriesQuery(slug));
  const selected = filter?.countries ?? [];
  const q = foldSearch(search.trim());
  const available = geo.data?.countries ?? [];
  const knownCodes = new Set(available.map((item) => item.code));
  const extraSelected = selected.filter((code) => code !== UNKNOWN_VALUE && !knownCodes.has(code));
  const rows: Array<{ code: string; label: string; count: number | null }> = [
    ...extraSelected.map((code) => ({ code, label: countryName(code), count: null })),
    ...available.map((item) => ({ code: item.code, label: countryName(item.code), count: item.count })),
  ].filter((row) => q === '' || foldSearch(row.label).includes(q) || foldSearch(row.code).includes(q));

  return (
    <StepHeader
      title={t`Country`}
      hint={t`Multiple choices = OR`}
      onBack={onBack}
      onClear={selected.length === 0 ? undefined : () => onChange(removeFilterChip(filter, 'countries'))}
    >
      <input
        type="search"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={t`Search a filter…`}
        aria-label={t`Search a filter…`}
        className={`${input} w-full`}
      />
      <div className="flex flex-col gap-0.5">
        {rows.map((row) => (
          <Checkbox
            key={row.code}
            className={check}
            checked={selected.includes(row.code)}
            onChange={() => onChange(toggleCountry(filter, row.code).next)}
          >
            <span className="flex w-full items-center justify-between gap-2">
              <span>{row.label}</span>
              {row.count === null ? null : (
                <span className={`${small} ${muted} tabular-nums`}>{row.count.toLocaleString(i18n.locale)}</span>
              )}
            </span>
          </Checkbox>
        ))}
      </div>
      <div className={separator} />
      <Checkbox
        className={check}
        checked={selected.includes(UNKNOWN_VALUE)}
        onChange={() => onChange(toggleCountry(filter, UNKNOWN_VALUE).next)}
      >
        <span className={muted}>
          <Trans>Not specified</Trans>
        </span>
      </Checkbox>
    </StepHeader>
  );
}

type ProfileLevelChoice = 'high' | 'medium_plus' | 'medium_only' | 'low_plus' | 'unknown_only' | 'all_scored';
type ProfileFreshnessChoice = 'any' | 'fresh_only' | 'stale_only';

function profileLevelChoiceOf(criterion: ProfileFilter | undefined): ProfileLevelChoice | undefined {
  if (criterion === undefined) return undefined;
  if (criterion.min === 'high') return 'high';
  if (criterion.min === 'medium') return 'medium_plus';
  if (criterion.min === 'low') return 'low_plus';
  if (criterion.levels !== undefined) {
    if (criterion.levels.length === 1 && criterion.levels[0] === 'medium') return 'medium_only';
    if (criterion.levels.length === 1 && criterion.levels[0] === 'unknown') return 'unknown_only';
    if (criterion.levels.length === 4) return 'all_scored';
  }
  return undefined;
}

function profileFreshnessOf(criterion: ProfileFilter | undefined): ProfileFreshnessChoice {
  if (criterion?.fresh_only === true) return 'fresh_only';
  if (criterion?.stale_only === true) return 'stale_only';
  return 'any';
}

function buildProfileCriterion(
  choice: ProfileLevelChoice | undefined,
  freshness: ProfileFreshnessChoice,
): ProfileFilter | undefined {
  const freshPart =
    freshness === 'fresh_only'
      ? { fresh_only: true as const }
      : freshness === 'stale_only'
        ? { stale_only: true as const }
        : {};
  if (choice === undefined) {
    return freshness === 'stale_only' ? { stale_only: true } : undefined;
  }
  switch (choice) {
    case 'high':
      return { min: 'high', ...freshPart };
    case 'medium_plus':
      return { min: 'medium', ...freshPart };
    case 'medium_only':
      return { levels: ['medium'], ...freshPart };
    case 'low_plus':
      return { min: 'low', ...freshPart };
    case 'unknown_only':
      return { levels: ['unknown'], ...freshPart };
    case 'all_scored':
      return { levels: ['high', 'medium', 'low', 'unknown'], ...freshPart };
  }
}

export function ProfileStepEditor({
  profile,
  filter,
  onBack,
  onChange,
}: {
  profile: TargetProfileView;
  filter: DashboardFilter | undefined;
  onBack: () => void;
  onChange: (next: DashboardFilter | undefined) => void;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const criterion: ProfileFilter | undefined = filter?.profiles?.[String(profile.id)];
  const levelChoice = profileLevelChoiceOf(criterion);
  const freshness = profileFreshnessOf(criterion);
  const apply = (nextChoice: ProfileLevelChoice | undefined, nextFreshness: ProfileFreshnessChoice) => {
    onChange(setProfileFilter(filter, profile.id, buildProfileCriterion(nextChoice, nextFreshness)));
  };
  return (
    <StepHeader
      title={shown(profile.name)}
      onBack={onBack}
      onClear={criterion === undefined ? undefined : () => onChange(setProfileFilter(filter, profile.id, undefined))}
    >
      <Radio.Group
        className="flex flex-col gap-1"
        value={levelChoice}
        onChange={(event) => apply(event.target.value as ProfileLevelChoice, freshness)}
        options={[
          { value: 'high', label: t({ message: 'High', context: 'profile level' }) },
          { value: 'medium_plus', label: t`Medium or better` },
          { value: 'medium_only', label: t({ message: 'Medium only', context: 'profile level' }) },
          { value: 'low_plus', label: t`Low or better` },
          { value: 'unknown_only', label: t({ message: 'Unknown', context: 'profile level' }) },
          { value: 'all_scored', label: t`All scored` },
        ]}
      />
      <div className={separator} />
      <Radio.Group
        className="flex flex-col gap-1"
        value={freshness}
        onChange={(event) => {
          const nextFresh = event.target.value as ProfileFreshnessChoice;
          apply(levelChoice, nextFresh);
        }}
        options={[
          { value: 'any', label: t`All scores (up-to-date and to recompute)`, disabled: levelChoice === undefined },
          { value: 'fresh_only', label: t`Up-to-date scores only`, disabled: levelChoice === undefined },
          { value: 'stale_only', label: t`To recompute only` },
        ]}
      />
    </StepHeader>
  );
}

export function ReposStepEditor({
  repos,
  filter,
  onBack,
  onChange,
}: {
  repos: readonly ReportRepo[];
  filter: DashboardFilter | undefined;
  onBack: () => void;
  onChange: (next: DashboardFilter | undefined) => void;
}) {
  const { t } = useLingui();
  const [selectedMode, setSelectedMode] = useState<RepoFilterMode>(filter?.repos?.mode ?? 'any');
  const mode: RepoFilterMode = filter?.repos?.mode ?? selectedMode;
  const ids = filter?.repos?.ids ?? [];
  return (
    <StepHeader
      title={t`Compared repos`}
      onBack={onBack}
      onClear={ids.length === 0 ? undefined : () => onChange(removeFilterChip(filter, 'repos'))}
    >
      <select
        aria-label={t`Compared repos`}
        value={mode}
        onChange={(event) => {
          // The value of the select is one of its options below, the RepoFilterMode values.
          const nextMode = event.target.value as RepoFilterMode;
          setSelectedMode(nextMode);
          if (ids.length > 0) onChange(setReposFilter(filter, nextMode, ids));
        }}
        className={`${input} w-full`}
      >
        <option value="any">{t`At least one of`}</option>
        <option value="all">{t`All of`}</option>
        <option value="none">{t`None of`}</option>
        <option value="exact">{t`Exactly`}</option>
      </select>
      <div className="flex flex-col gap-0.5">
        {repos.map((repo) => (
          <Checkbox
            key={repo.id}
            className={check}
            checked={ids.includes(repo.id)}
            onChange={() => onChange(toggleRepo(filter, repo.id, mode))}
          >
            {repo.fullName}
          </Checkbox>
        ))}
      </div>
    </StepHeader>
  );
}

export function LabelsStepEditor({
  labels,
  filter,
  onBack,
  onChange,
}: {
  labels: ReadonlyArray<{ label: string; value: string }>;
  filter: DashboardFilter | undefined;
  onBack: () => void;
  onChange: (next: DashboardFilter | undefined) => void;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const [search, setSearch] = useState('');
  const selected = filter?.labels ?? [];
  const q = foldSearch(search.trim());
  const visible = labels.filter((item) => q === '' || foldSearch(shown(item.label)).includes(q));
  return (
    <StepHeader
      title={t`Labels`}
      hint={t`Multiple choices = OR`}
      onBack={onBack}
      onClear={selected.length === 0 ? undefined : () => onChange(removeFilterChip(filter, 'labels'))}
    >
      {labels.length > 8 ? (
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t`Search a filter…`}
          aria-label={t`Search a filter…`}
          className={`${input} w-full`}
        />
      ) : null}
      {labels.length === 0 ? (
        <span className={`${small} ${muted}`}>
          <Trans>No labels yet.</Trans>
        </span>
      ) : (
        <div className="flex flex-col gap-0.5">
          {visible.map((item) => {
            const checked = selected.includes(item.value);
            return (
              <Checkbox
                key={item.value}
                className={check}
                checked={checked}
                disabled={!checked && selected.length >= LABELS_MAX}
                onChange={() => onChange(toggleLabel(filter, item.value))}
              >
                {shown(item.label)}
              </Checkbox>
            );
          })}
        </div>
      )}
    </StepHeader>
  );
}
