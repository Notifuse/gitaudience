import { CheckOutlined, PlusCircleOutlined, SearchOutlined } from '@ant-design/icons';
import type {
  CompareRepoView,
  ConfigStateView,
  DashboardFilter,
  EnrichState,
  PeopleFilter,
  ReportRepo,
  StoredFact,
  TargetProfileView,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Checkbox, Input, Radio, Select, type SelectProps, Tooltip } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { labelChipItems, setSuspects } from '../../people/list.js';
import {
  type DashboardChipRef,
  dashboardChipRefs,
  removeFilterChip,
  setRecentAlternativeStar,
  shortName,
} from '../../reports/dashboard.js';
import { modalBoxShadow } from '../../theme/antd.js';
import {
  CountriesStepEditor,
  FactStepEditor,
  filterActionLink,
  filterBarShell,
  filterChip,
  filterChipBody,
  filterChipRemove,
  filterGroupTitle,
  filterPopoverClass,
  filterStepRow,
  foldSearch,
  LabelsStepEditor,
  ProfileStepEditor,
  ReposStepEditor,
  StepHeader,
  summarizeValues,
  useFilterPopoverDismiss,
} from '../reports/DashboardFilterBar.js';
import { useCountryName } from '../reports/ui.js';
import { activeProfiles, useOptionLabel, useProfileChip } from './list-filters.js';
import { check, input, muted, small, useShown } from './ui.js';

const ENRICH_STATES: readonly EnrichState[] = ['done', 'pending', 'to_review', 'skipped', 'error'];

type StargazerStep =
  | { kind: 'fact'; key: string }
  | { kind: 'countries' }
  | { kind: 'profile'; profileId: number }
  | { kind: 'repos' }
  | { kind: 'labels' }
  | { kind: 'recent_alternative_star' }
  | { kind: 'states' }
  | { kind: 'suspects' };

type StargazerChipRef = DashboardChipRef | { kind: 'states'; id: 'states' } | { kind: 'suspects'; id: 'suspects' };

function splitDashboardPart(filter: PeopleFilter): DashboardFilter | undefined {
  const { states: _states, suspects: _suspects, ...rest } = filter;
  return Object.keys(rest).length === 0 ? undefined : rest;
}

function mergeDashboardPart(current: PeopleFilter, next: DashboardFilter | undefined): PeopleFilter {
  return {
    ...(next ?? {}),
    ...(current.states !== undefined && current.states.length > 0 ? { states: current.states } : {}),
    ...(current.suspects !== undefined ? { suspects: current.suspects } : {}),
  };
}

function chipRefToStep(ref: StargazerChipRef): StargazerStep {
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
    case 'states':
      return { kind: 'states' };
    case 'suspects':
      return { kind: 'suspects' };
  }
}

function toReportRepos(repos: readonly CompareRepoView[]): ReportRepo[] {
  return repos.map((repo) => ({
    id: repo.id,
    fullName: repo.fullName,
    mode: 'compare',
    githubId: repo.githubId,
  }));
}

/**
 * Sticky Dashboard-style filter bar for the Stargazers list:
 * inline search, `+ Add filter` 2-step popover, pastel violet chips, `Clear all`,
 * conditional `Save segment` link next to `Clear all`, and Sort dropdown on the right.
 */
export function StargazersFilterBar({
  q,
  onQChange,
  filter,
  onFilterChange,
  onClearAll,
  canSaveSegment,
  onSaveSegment,
  config,
  compareRepos,
  labels,
  projectHasEnriched,
  profilesUnlocked,
  sortOptions,
  sortSelectedKey,
  onSortSelect,
}: {
  q: string;
  onQChange: (next: string) => void;
  filter: PeopleFilter;
  onFilterChange: (next: PeopleFilter) => void;
  onClearAll: () => void;
  canSaveSegment: boolean;
  onSaveSegment: (chipLabels: readonly string[]) => void;
  config: ConfigStateView | undefined;
  compareRepos: readonly CompareRepoView[];
  labels: ReadonlyArray<{ label: string; value: string }>;
  projectHasEnriched: boolean;
  profilesUnlocked?: boolean;
  sortOptions: SelectProps['options'];
  sortSelectedKey: string;
  onSortSelect: (key: string) => void;
}) {
  const { t, i18n } = useLingui();
  const shown = useShown();
  const countryName = useCountryName();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<StargazerStep | null>(null);
  const [search, setSearch] = useState('');

  const popoverRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    setStep(null);
    setSearch('');
  }, []);

  useFilterPopoverDismiss(open, popoverRef, triggerRef, close);

  useEffect(() => {
    if (open && step === null) searchInputRef.current?.focus();
  }, [open, step]);

  const dashboardPart = useMemo(() => splitDashboardPart(filter), [filter]);
  const reportRepos = useMemo(() => toReportRepos(compareRepos), [compareRepos]);
  const publishedFacts = config?.published?.config.facts ?? [];
  const profiles = useMemo(() => activeProfiles(config), [config]);
  const optionLabel = useOptionLabel(config);
  const formatProfileChip = useProfileChip();
  const lower = (text: string) => text.toLocaleLowerCase(i18n.locale);

  const stateName = (state: EnrichState) =>
    state === 'done'
      ? t({ message: 'Enriched', context: 'person state' })
      : state === 'pending'
        ? t`Pending`
        : state === 'to_review'
          ? t`To review`
          : state === 'skipped'
            ? t`Skipped`
            : t`Error`;

  const chips = useMemo<StargazerChipRef[]>(() => {
    const base: StargazerChipRef[] = [...dashboardChipRefs(dashboardPart)];
    if ((filter.states?.length ?? 0) > 0) base.push({ kind: 'states', id: 'states' });
    if (filter.suspects === 'only') base.push({ kind: 'suspects', id: 'suspects' });
    return base;
  }, [dashboardPart, filter.states, filter.suspects]);

  const chipDisplay = (ref: StargazerChipRef): { label: string; tooltip: string | null } => {
    switch (ref.kind) {
      case 'fact': {
        const fact = publishedFacts.find((item) => item.key === ref.key);
        const criterion = filter.facts?.[ref.key];
        const factLabel =
          fact !== undefined
            ? shown(fact.label)
            : t`${shown(config?.removedFacts.find((item) => item.key === ref.key)?.label ?? ref.key)} (removed)`;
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
        const list = (filter.countries ?? []).map((code) =>
          code === 'unknown' ? t`Not specified` : countryName(code),
        );
        const summary = summarizeValues(list);
        const formatCountryChip = (names: string) => t`Country: ${names}`;
        return {
          label: formatCountryChip(summary.text),
          tooltip: summary.tooltip === null ? null : formatCountryChip(summary.tooltip),
        };
      }
      case 'profile': {
        const profile = config?.profiles.find((item) => String(item.id) === ref.profileId);
        const criterion = filter.profiles?.[ref.profileId];
        if (profile === undefined || criterion === undefined) return { label: ref.profileId, tooltip: null };
        return { label: formatProfileChip(profile.name, criterion), tooltip: null };
      }
      case 'repos': {
        const mode = filter.repos?.mode ?? 'any';
        const condition =
          mode === 'any'
            ? lower(t`At least one of`)
            : mode === 'all'
              ? lower(t`All of`)
              : mode === 'none'
                ? lower(t`None of`)
                : lower(t`Exactly`);
        const list = (filter.repos?.ids ?? []).map((id) => {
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
        const items = labelChipItems(filter.labels ?? [], labels).map((item) =>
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
        const option = filter.recent_alternative_star === true ? lower(t`Yes`) : lower(t`No`);
        return { label: t`${factLabel}: ${option}`, tooltip: null };
      }
      case 'states': {
        const names = (filter.states ?? []).map(stateName);
        const summary = summarizeValues(names);
        return {
          label: t`Enrichment: ${summary.text}`,
          tooltip: summary.tooltip === null ? null : t`Enrichment: ${summary.tooltip}`,
        };
      }
      case 'suspects':
        return { label: t`Suspects only`, tooltip: null };
    }
  };

  const removeStargazerChip = (ref: StargazerChipRef) => {
    if (ref.kind === 'states') {
      const { states: _states, ...rest } = filter;
      onFilterChange(rest);
      return;
    }
    if (ref.kind === 'suspects') {
      onFilterChange(setSuspects(filter, false));
      return;
    }
    onFilterChange(mergeDashboardPart(filter, removeFilterChip(dashboardPart, ref.id)));
  };

  const updateDashboardPart = (next: DashboardFilter | undefined) => {
    onFilterChange(mergeDashboardPart(filter, next));
  };

  const hasAnyActive = chips.length > 0 || q.trim() !== '';

  return (
    <div data-testid="stargazers-filter-bar" className={filterBarShell}>
      <div className="relative flex flex-wrap items-center gap-2">
        <Input
          type="search"
          allowClear
          value={q}
          placeholder={t`Login, name, bio, company or full email…`}
          aria-label={t`Search`}
          title={t`An email is searched by the full address (upper and lower case alike)`}
          onChange={(event) => onQChange(event.target.value)}
          className="!w-[280px]"
        />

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

        {chips.map((ref) => {
          const { label, tooltip } = chipDisplay(ref);
          const uneditable =
            (ref.kind === 'fact' && !publishedFacts.some((item) => item.key === ref.key)) ||
            (ref.kind === 'profile' && !profiles.some((item) => String(item.id) === ref.profileId));
          if (uneditable) {
            return (
              <span
                key={ref.id}
                aria-invalid={true}
                className="box-border inline-flex h-7 max-w-full items-center gap-1.5 rounded-selector border border-solid border-error-content bg-error-soft pr-1 pl-2.5 text-caption font-medium text-error-content"
              >
                <span className="truncate">{label}</span>
                <button
                  type="button"
                  aria-label={t`Remove filter ${label}`}
                  onClick={() => {
                    close();
                    removeStargazerChip(ref);
                  }}
                  className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-selector border-0 bg-transparent p-0 text-base-content/80 hover:bg-base-content/10"
                >
                  ×
                </button>
              </span>
            );
          }
          const bodyButton = (
            <button
              type="button"
              data-filter-chip-trigger="true"
              onClick={() => {
                setStep(chipRefToStep(ref));
                setSearch('');
                setOpen(true);
              }}
              className={filterChipBody}
            >
              <span className="truncate">{label}</span>
            </button>
          );
          return (
            <span key={ref.id} className={filterChip}>
              {tooltip === null ? bodyButton : <Tooltip title={tooltip}>{bodyButton}</Tooltip>}
              <button
                type="button"
                aria-label={t`Remove filter ${label}`}
                onClick={() => {
                  close();
                  removeStargazerChip(ref);
                }}
                className={filterChipRemove}
              >
                ×
              </button>
            </span>
          );
        })}

        {hasAnyActive ? (
          <button
            type="button"
            onClick={() => {
              close();
              onClearAll();
            }}
            className={filterActionLink}
          >
            <Trans>Clear all</Trans>
          </button>
        ) : null}

        {canSaveSegment ? (
          <button
            type="button"
            onClick={() => {
              close();
              onSaveSegment(chips.map((ref) => chipDisplay(ref).label));
            }}
            className={filterActionLink}
          >
            <Trans>Save segment</Trans>
          </button>
        ) : null}

        <span className="ml-auto inline-flex">
          <Select
            variant="borderless"
            size="middle"
            value={sortSelectedKey}
            options={sortOptions}
            onChange={(next) => {
              if (typeof next === 'string') onSortSelect(next);
            }}
            aria-label={t`Sort`}
            popupMatchSelectWidth={false}
          />
        </span>

        {open ? (
          <div
            ref={popoverRef}
            role="dialog"
            aria-label={t`Add filter`}
            className={filterPopoverClass}
            style={{ width: step === null ? 320 : 360, boxShadow: modalBoxShadow }}
          >
            {step === null ? (
              <StargazersStepOne
                search={search}
                onSearch={setSearch}
                searchInputRef={searchInputRef}
                facts={publishedFacts}
                profiles={profiles}
                compareRepos={reportRepos}
                filter={filter}
                projectHasEnriched={projectHasEnriched}
                profilesUnlocked={profilesUnlocked ?? projectHasEnriched}
                onSelect={setStep}
              />
            ) : (
              <StargazersStepTwo
                step={step}
                filter={filter}
                dashboardPart={dashboardPart}
                config={config}
                compareRepos={reportRepos}
                labels={labels}
                stateName={stateName}
                onBack={() => setStep(null)}
                onDashboardChange={updateDashboardPart}
                onFilterChange={onFilterChange}
              />
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function StargazersStepOne({
  search,
  onSearch,
  searchInputRef,
  facts,
  profiles,
  compareRepos,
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
  filter: PeopleFilter;
  projectHasEnriched: boolean;
  profilesUnlocked: boolean;
  onSelect: (step: StargazerStep) => void;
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
    step: StargazerStep;
    active: boolean;
    disabled: boolean;
  }> = [];

  const countryLabel = t`Country`;
  if (matches(countryLabel)) {
    audienceItems.push({
      key: 'countries',
      label: countryLabel,
      step: { kind: 'countries' },
      active: (filter.countries?.length ?? 0) > 0,
      disabled: false,
    });
  }
  if (compareRepos.length > 0 || filter.repos !== undefined) {
    const reposLabel = t`Compared repos`;
    if (matches(reposLabel)) {
      audienceItems.push({
        key: 'repos',
        label: reposLabel,
        step: { kind: 'repos' },
        active: (filter.repos?.ids.length ?? 0) > 0,
        disabled: false,
      });
    }
  }
  const labelsTitle = t`Labels`;
  if (matches(labelsTitle)) {
    audienceItems.push({
      key: 'labels',
      label: labelsTitle,
      step: { kind: 'labels' },
      active: (filter.labels?.length ?? 0) > 0,
      disabled: false,
    });
  }
  if (compareRepos.length > 0 || filter.recent_alternative_star !== undefined) {
    const recentLabel = t`Recent star on a competitor`;
    if (matches(recentLabel)) {
      audienceItems.push({
        key: 'recent_alternative_star',
        label: recentLabel,
        step: { kind: 'recent_alternative_star' },
        active: filter.recent_alternative_star !== undefined,
        disabled: false,
      });
    }
  }
  const enrichmentLabel = t`Enrichment`;
  if (matches(enrichmentLabel)) {
    audienceItems.push({
      key: 'states',
      label: enrichmentLabel,
      step: { kind: 'states' },
      active: (filter.states?.length ?? 0) > 0,
      disabled: false,
    });
  }
  const suspectsLabel = t`Suspects`;
  if (matches(suspectsLabel)) {
    audienceItems.push({
      key: 'suspects',
      label: suspectsLabel,
      step: { kind: 'suspects' },
      active: filter.suspects === 'only',
      disabled: false,
    });
  }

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
            <span className={filterGroupTitle}>{profileGroupLabel}</span>
            {matchingProfiles.map((profile) => {
              const active = filter.profiles?.[String(profile.id)] !== undefined;
              return (
                <button
                  key={`profile:${profile.id}`}
                  type="button"
                  disabled={!profilesUnlocked}
                  onClick={() => onSelect({ kind: 'profile', profileId: profile.id })}
                  className={filterStepRow}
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
            <span className={filterGroupTitle}>
              <Trans context="dashboard filter group">Person</Trans>
            </span>
            {personFacts.map((fact) => {
              const active = filter.facts?.[fact.key] !== undefined;
              return (
                <button
                  key={fact.key}
                  type="button"
                  disabled={!projectHasEnriched}
                  onClick={() => onSelect({ kind: 'fact', key: fact.key })}
                  className={filterStepRow}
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
            <span className={filterGroupTitle}>
              <Trans context="dashboard filter group">Company</Trans>
            </span>
            {companyFacts.map((fact) => {
              const active = filter.facts?.[fact.key] !== undefined;
              return (
                <button
                  key={fact.key}
                  type="button"
                  disabled={!projectHasEnriched}
                  onClick={() => onSelect({ kind: 'fact', key: fact.key })}
                  className={filterStepRow}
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
            <span className={filterGroupTitle}>
              <Trans context="dashboard filter group">Audience</Trans>
            </span>
            {audienceItems.map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={item.disabled}
                onClick={() => onSelect(item.step)}
                className={filterStepRow}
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

function StargazersStepTwo({
  step,
  filter,
  dashboardPart,
  config,
  compareRepos,
  labels,
  stateName,
  onBack,
  onDashboardChange,
  onFilterChange,
}: {
  step: StargazerStep;
  filter: PeopleFilter;
  dashboardPart: DashboardFilter | undefined;
  config: ConfigStateView | undefined;
  compareRepos: readonly ReportRepo[];
  labels: ReadonlyArray<{ label: string; value: string }>;
  stateName: (state: EnrichState) => string;
  onBack: () => void;
  onDashboardChange: (next: DashboardFilter | undefined) => void;
  onFilterChange: (next: PeopleFilter) => void;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const publishedFacts = config?.published?.config.facts ?? [];

  if (step.kind === 'fact') {
    const fact = publishedFacts.find((item) => item.key === step.key);
    if (fact === undefined) return null;
    return (
      <FactStepEditor fact={fact} config={config} filter={dashboardPart} onBack={onBack} onChange={onDashboardChange} />
    );
  }
  if (step.kind === 'countries') {
    return <CountriesStepEditor filter={dashboardPart} onBack={onBack} onChange={onDashboardChange} />;
  }
  if (step.kind === 'profile') {
    const profile = config?.profiles.find((item) => item.id === step.profileId);
    if (profile === undefined) return null;
    return <ProfileStepEditor profile={profile} filter={dashboardPart} onBack={onBack} onChange={onDashboardChange} />;
  }
  if (step.kind === 'repos') {
    return <ReposStepEditor repos={compareRepos} filter={dashboardPart} onBack={onBack} onChange={onDashboardChange} />;
  }
  if (step.kind === 'labels') {
    return <LabelsStepEditor labels={labels} filter={dashboardPart} onBack={onBack} onChange={onDashboardChange} />;
  }
  if (step.kind === 'recent_alternative_star') {
    return (
      <StepHeader
        title={shown(t`Recent star on a competitor`)}
        onBack={onBack}
        onClear={
          dashboardPart?.recent_alternative_star === undefined
            ? undefined
            : () => onDashboardChange(setRecentAlternativeStar(dashboardPart, undefined))
        }
      >
        <Radio.Group
          className="flex flex-col gap-1"
          value={dashboardPart?.recent_alternative_star}
          // antd types the value of a Radio as any: it is one of the two options below, true or false.
          onChange={(event) =>
            onDashboardChange(setRecentAlternativeStar(dashboardPart, event.target.value as boolean))
          }
          options={[
            { value: true, label: t`Yes (last 30 days)` },
            { value: false, label: t`No` },
          ]}
        />
      </StepHeader>
    );
  }
  if (step.kind === 'states') {
    const selected = filter.states ?? [];
    const toggleState = (state: EnrichState) => {
      const next = selected.includes(state) ? selected.filter((item) => item !== state) : [...selected, state];
      if (next.length === 0) {
        const { states: _states, ...rest } = filter;
        onFilterChange(rest);
      } else {
        onFilterChange({ ...filter, states: next });
      }
    };
    return (
      <StepHeader
        title={t`Enrichment`}
        hint={t`Multiple choices = OR`}
        onBack={onBack}
        onClear={
          selected.length === 0
            ? undefined
            : () => {
                const { states: _states, ...rest } = filter;
                onFilterChange(rest);
              }
        }
      >
        <div className="flex flex-col gap-0.5">
          {ENRICH_STATES.map((state) => (
            <Checkbox
              key={state}
              className={check}
              checked={selected.includes(state)}
              onChange={() => toggleState(state)}
            >
              {stateName(state)}
            </Checkbox>
          ))}
        </div>
      </StepHeader>
    );
  }
  return (
    <StepHeader
      title={t`Suspects`}
      onBack={onBack}
      onClear={filter.suspects === 'only' ? () => onFilterChange(setSuspects(filter, false)) : undefined}
    >
      <Radio.Group
        className="flex flex-col gap-1"
        value={filter.suspects === 'only' ? 'only' : 'exclude'}
        onChange={(event) => onFilterChange(setSuspects(filter, event.target.value === 'only'))}
        options={[
          { value: 'exclude', label: t`Suspects excluded` },
          { value: 'only', label: t`Suspects only` },
        ]}
      />
    </StepHeader>
  );
}
