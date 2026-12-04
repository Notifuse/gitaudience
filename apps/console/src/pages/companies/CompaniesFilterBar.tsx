import { CheckOutlined, PlusCircleOutlined, SearchOutlined } from '@ant-design/icons';
import {
  type CompaniesSummaryView,
  type CompanyFactFilterView,
  isEmptyDashboardFilter,
  type ProfileSlice,
  type TargetProfileView,
  UNKNOWN_VALUE,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Button, Checkbox, Input, Radio } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type CompaniesSearch,
  isAtLeastTwo,
  shortRepo,
  strayFilters,
  withFact,
  withMinimum,
  withProfile,
  withProfileSlice,
  withRepo,
} from '../../companies/search.js';
import { useProject } from '../../projects/context.js';
import { configQuery } from '../../projects/queries.js';
import { modalBoxShadow } from '../../theme/antd.js';
import { activeProfiles } from '../people/list-filters.js';
import { input, muted, separator, small } from '../people/ui.js';
import {
  filterActionLink,
  filterBarShell,
  filterChip,
  filterChipBody,
  filterChipRemove,
  filterGroupTitle,
  filterPopoverClass,
  filterStepRow,
  foldSearch,
  StepHeader,
  useFilterPopoverDismiss,
} from '../reports/DashboardFilterBar.js';
import { useFactConfig } from '../reports/ui.js';
import { useCompanyTexts, useCompareRepos } from './texts.js';

type CompanyStep = { kind: 'profile'; profileId: number } | { kind: 'repo' } | { kind: 'fact'; key: string };

/**
 * Sticky Dashboard-style filter bar for the Companies list:
 * inline search, `+ Add filter` 2-step popover (Repository + company facts),
 * pastel violet active filter chips (plus invalid/stray error chips), `Clear all`,
 * and « At least 2 stargazers » checkbox on the right.
 */
export function CompaniesFilterBar({
  typed,
  onTypedChange,
  search,
  summary,
  refused,
  onSearchChange,
  onClearAll,
}: {
  typed: string;
  onTypedChange: (next: string) => void;
  search: CompaniesSearch;
  summary: CompaniesSummaryView | undefined;
  refused: string | null;
  onSearchChange: (next: CompaniesSearch) => void;
  onClearAll: () => void;
}) {
  const { slug, project } = useProject();
  const { t } = useLingui();
  const texts = useCompanyTexts();
  const repos = useCompareRepos();
  const factConfig = useFactConfig();
  const config = useQuery(configQuery(slug));

  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<CompanyStep | null>(null);
  const [filterSearch, setFilterSearch] = useState('');

  const popoverRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    setStep(null);
    setFilterSearch('');
  }, []);

  useFilterPopoverDismiss(open, popoverRef, triggerRef, close);

  useEffect(() => {
    if (open && step === null) searchInputRef.current?.focus();
  }, [open, step]);

  const filters = summary?.filters ?? [];
  const profiles = useMemo(() => activeProfiles(config.data), [config.data]);
  const strays = summary === undefined ? [] : strayFilters(search, summary.filters);
  const activeFacts = filters.flatMap((filter) => {
    const value = search.facts?.[filter.key];
    return value === undefined ? [] : [{ filter, value }];
  });

  const sliceLabel = (slice: ProfileSlice): string => {
    switch (slice) {
      case 'high_medium':
        return t`High + Medium`;
      case 'high':
        return t({ message: 'High', context: 'profile level' });
      case 'medium':
        return t({ message: 'Medium', context: 'profile level' });
      case 'stale':
        return t`To recompute`;
      case 'all':
        return t`All scored`;
    }
  };

  const valueLabel = (filter: CompanyFactFilterView, value: string): string => {
    if (value === UNKNOWN_VALUE) return t`Unknown`;
    if (filter.type === 'bool') return value === 'true' ? t`Yes` : t`No`;
    const known = filter.values.find((entry) => entry.value === value);
    if (known !== undefined) return texts.shown(known.label);
    const free = filter.type === 'text' || filter.type === 'list';
    const removed = free ? undefined : factConfig.optionLabel(filter.key, value);
    return removed === undefined ? texts.shown(value) : t`${texts.shown(removed)} (removed)`;
  };

  const hasAnyActive =
    search.repo !== undefined ||
    search.profile !== undefined ||
    (search.people_filter !== undefined && !isEmptyDashboardFilter(search.people_filter)) ||
    activeFacts.length > 0 ||
    strays.length > 0 ||
    typed.trim() !== '' ||
    !isAtLeastTwo(search);

  const ownRepoLabel = shortRepo(project.repoFullName);

  return (
    <div data-testid="companies-filter-bar" className={filterBarShell}>
      <div className="relative flex flex-wrap items-center gap-2">
        <Input
          type="search"
          allowClear
          placeholder={t({ message: 'Name or domain' })}
          aria-label={t({ message: 'Search for a company' })}
          value={typed}
          onChange={(event) => onTypedChange(event.target.value)}
          className="!w-[220px]"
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
              setFilterSearch('');
              setOpen(true);
            }
          }}
        >
          <Trans>Add filter</Trans>
        </Button>

        {search.profile === undefined
          ? null
          : (() => {
              const activeProfile = profiles.find((item) => item.id === search.profile);
              const anyProfile = config.data?.profiles.find((item) => item.id === search.profile);
              const isRefused = refused === 'profile' || (config.data !== undefined && activeProfile === undefined);
              const name = anyProfile !== undefined ? texts.shown(anyProfile.name) : `#${search.profile}`;
              const sliceText = sliceLabel(search.profile_slice ?? 'high_medium');
              const label = `${name}: ${sliceText}`;
              return (
                <span
                  aria-invalid={isRefused ? true : undefined}
                  className={
                    isRefused
                      ? 'inline-flex h-7 max-w-full items-center rounded-selector border border-solid border-error-content bg-error-soft text-caption font-medium text-error-content'
                      : filterChip
                  }
                >
                  {isRefused ? (
                    <span className="inline-flex h-full max-w-[320px] items-center truncate pr-1.5 pl-2.5 text-caption font-medium text-error-content">
                      {label}
                    </span>
                  ) : (
                    <button
                      type="button"
                      data-filter-chip-trigger="true"
                      onClick={() => {
                        setStep({ kind: 'profile', profileId: search.profile ?? 0 });
                        setFilterSearch('');
                        setOpen(true);
                      }}
                      className={filterChipBody}
                    >
                      <span className="truncate">{label}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={t`Remove filter ${label}`}
                    onClick={() => {
                      close();
                      onSearchChange(withProfile(search, null));
                    }}
                    className={
                      isRefused
                        ? 'inline-flex h-full cursor-pointer items-center rounded-r-selector border-0 bg-transparent px-2 font-[inherit] text-body leading-none text-error-content'
                        : filterChipRemove
                    }
                  >
                    ×
                  </button>
                </span>
              );
            })()}

        {search.people_filter === undefined || isEmptyDashboardFilter(search.people_filter) ? null : (
          <span className={filterChip}>
            <span className="inline-flex h-full items-center pr-1.5 pl-2.5 text-caption font-medium text-primary-content">
              <Trans>Additional profile filters</Trans>
            </span>
            <button
              type="button"
              aria-label={t`Remove additional profile filters`}
              onClick={() => {
                close();
                const { people_filter: _pf, page: _page, ...rest } = search;
                onSearchChange(rest);
              }}
              className={filterChipRemove}
            >
              ×
            </button>
          </span>
        )}

        {search.repo === undefined
          ? null
          : (() => {
              const label = `${t`Repository`}: ${repos.name(search.repo) || `#${search.repo}`}`;
              return (
                <span className={filterChip}>
                  <button
                    type="button"
                    data-filter-chip-trigger="true"
                    onClick={() => {
                      setStep({ kind: 'repo' });
                      setFilterSearch('');
                      setOpen(true);
                    }}
                    className={filterChipBody}
                  >
                    <span className="truncate">{label}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t`Remove filter ${label}`}
                    onClick={() => {
                      close();
                      onSearchChange(withRepo(search, null));
                    }}
                    className={filterChipRemove}
                  >
                    ×
                  </button>
                </span>
              );
            })()}

        {activeFacts.map(({ filter, value }) => {
          const fieldLabel = texts.shown(filter.label);
          const shownValue = valueLabel(filter, value);
          const label = `${fieldLabel}: ${shownValue}`;
          const isRefused = refused === filter.key;
          return (
            <span
              key={filter.key}
              aria-invalid={isRefused ? true : undefined}
              className={
                isRefused
                  ? 'inline-flex h-7 max-w-full items-center rounded-selector border border-solid border-error-content bg-error-soft text-caption font-medium text-error-content'
                  : filterChip
              }
            >
              <button
                type="button"
                data-filter-chip-trigger="true"
                onClick={() => {
                  setStep({ kind: 'fact', key: filter.key });
                  setFilterSearch('');
                  setOpen(true);
                }}
                className={
                  isRefused
                    ? 'inline-flex h-full max-w-[320px] cursor-pointer items-center truncate rounded-l-selector border-0 bg-transparent pr-1.5 pl-2.5 font-[inherit] text-caption font-medium text-error-content'
                    : filterChipBody
                }
              >
                <span className="truncate">{label}</span>
              </button>
              <button
                type="button"
                aria-label={t`Remove filter ${label}`}
                onClick={() => {
                  close();
                  onSearchChange(withFact(search, filter.key, null));
                }}
                className={
                  isRefused
                    ? 'inline-flex h-full cursor-pointer items-center rounded-r-selector border-0 bg-transparent px-2 font-[inherit] text-body leading-none text-error-content'
                    : filterChipRemove
                }
              >
                ×
              </button>
            </span>
          );
        })}

        {strays.map((stray) => {
          const rawLabel =
            config.data?.removedFacts.find((fact) => fact.key === stray.key)?.label ?? factConfig.factLabel(stray.key);
          const fieldLabel = texts.shown(rawLabel);
          const option = stray.value === UNKNOWN_VALUE ? t`Unknown` : factConfig.optionLabel(stray.key, stray.value);
          const shownValue = option === undefined ? texts.shown(stray.value) : texts.shown(option);
          const label = `${fieldLabel}: ${shownValue}`;
          return (
            <span
              key={stray.key}
              aria-invalid={true}
              className="box-border inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-selector border border-solid border-error-content bg-error-soft pr-1 pl-2.5 text-caption font-medium text-error-content"
            >
              {label}
              <button
                type="button"
                aria-label={t`Remove filter ${label}`}
                onClick={() => {
                  close();
                  onSearchChange(withFact(search, stray.key, null));
                }}
                className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-selector border-0 bg-transparent p-0 text-base-content/80 hover:bg-base-content/10"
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

        <span className="ml-auto inline-flex items-center">
          <Checkbox
            checked={isAtLeastTwo(search)}
            onChange={(event) => onSearchChange(withMinimum(search, event.target.checked))}
          >
            <Trans>At least 2 stargazers</Trans>
          </Checkbox>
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
              <CompaniesStepOne
                search={filterSearch}
                onSearch={setFilterSearch}
                searchInputRef={searchInputRef}
                profiles={profiles}
                activeProfileId={search.profile}
                hasCompareRepos={repos.list.length > 0 || search.repo !== undefined}
                repoActive={search.repo !== undefined}
                filters={filters}
                activeFacts={search.facts ?? {}}
                onSelect={setStep}
              />
            ) : step.kind === 'profile' ? (
              (() => {
                const chosen = profiles.find((item) => item.id === step.profileId);
                if (chosen === undefined) return null;
                const currentSlice: ProfileSlice =
                  search.profile === chosen.id ? (search.profile_slice ?? 'high_medium') : 'high_medium';
                const selected = search.profile === chosen.id;
                return (
                  <StepHeader
                    title={texts.shown(chosen.name)}
                    onBack={() => setStep(null)}
                    onClear={selected ? () => onSearchChange(withProfile(search, null)) : undefined}
                  >
                    <Radio.Group
                      className="flex flex-col gap-1"
                      value={selected ? currentSlice : undefined}
                      onChange={(event) => {
                        const nextSlice = event.target.value as ProfileSlice;
                        onSearchChange(
                          selected ? withProfileSlice(search, nextSlice) : withProfile(search, chosen.id, nextSlice),
                        );
                      }}
                      options={[
                        { value: 'high_medium', label: t`High + Medium (up-to-date)` },
                        { value: 'high', label: t`High (up-to-date)` },
                        { value: 'medium', label: t`Medium (up-to-date)` },
                        { value: 'stale', label: t`To recompute` },
                        { value: 'all', label: t`All scored` },
                      ]}
                    />
                    <div className={separator} />
                    <span className={`${small} ${muted}`}>
                      <Trans>Sorts companies by High, then Medium, then matching stargazers.</Trans>
                    </span>
                  </StepHeader>
                );
              })()
            ) : step.kind === 'repo' ? (
              <StepHeader
                title={t`Repository`}
                onBack={() => setStep(null)}
                onClear={search.repo === undefined ? undefined : () => onSearchChange(withRepo(search, null))}
              >
                <Radio.Group
                  className="flex flex-col gap-1"
                  value={search.repo ?? null}
                  onChange={(event) => {
                    const value = event.target.value as number | null;
                    onSearchChange(withRepo(search, value));
                  }}
                  options={[
                    { value: null, label: ownRepoLabel },
                    ...repos.list.map((item) => ({ value: item.id, label: shortRepo(item.fullName) })),
                  ]}
                />
              </StepHeader>
            ) : (
              <CompanyFactStep
                filter={filters.find((item) => item.key === step.key)}
                value={search.facts?.[step.key] ?? null}
                onBack={() => setStep(null)}
                onChange={(value) => onSearchChange(withFact(search, step.key, value))}
              />
            )}
          </div>
        ) : null}
      </div>
      {refused !== null ? (
        <span role="alert" className={`${small} text-error-content`}>
          <Trans>This filter no longer matches the published configuration.</Trans>
        </span>
      ) : null}
    </div>
  );
}

function CompaniesStepOne({
  search,
  onSearch,
  searchInputRef,
  profiles,
  activeProfileId,
  hasCompareRepos,
  repoActive,
  filters,
  activeFacts,
  onSelect,
}: {
  search: string;
  onSearch: (value: string) => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  profiles: readonly TargetProfileView[];
  activeProfileId: number | undefined;
  hasCompareRepos: boolean;
  repoActive: boolean;
  filters: readonly CompanyFactFilterView[];
  activeFacts: Readonly<Record<string, string>>;
  onSelect: (step: CompanyStep) => void;
}) {
  const { t } = useLingui();
  const texts = useCompanyTexts();
  const q = foldSearch(search.trim());
  const matches = (label: string) => q === '' || foldSearch(label).includes(q);
  const profileGroupLabel = t({ message: 'Target profiles', context: 'dashboard filter group' });
  const profileGroupMatched =
    q !== '' && (foldSearch(profileGroupLabel).includes(q) || 'profile'.includes(q) || 'profil'.includes(q));
  const matchingProfiles = profiles.filter((profile) => profileGroupMatched || matches(texts.shown(profile.name)));
  const matchingFacts = filters.filter((filter) => matches(texts.shown(filter.label)));
  const repoLabel = t`Repository`;
  const showRepo = hasCompareRepos && matches(repoLabel);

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
            {matchingProfiles.map((profile) => (
              <button
                key={`profile:${profile.id}`}
                type="button"
                onClick={() => onSelect({ kind: 'profile', profileId: profile.id })}
                className={filterStepRow}
              >
                <span className="truncate">{texts.shown(profile.name)}</span>
                {activeProfileId === profile.id ? (
                  <CheckOutlined aria-hidden="true" className="shrink-0 text-primary-text" />
                ) : null}
              </button>
            ))}
          </>
        ) : null}

        {matchingFacts.length > 0 ? (
          <>
            <span className={filterGroupTitle}>
              <Trans context="dashboard filter group">Company</Trans>
            </span>
            {matchingFacts.map((filter) => (
              <button
                key={filter.key}
                type="button"
                onClick={() => onSelect({ kind: 'fact', key: filter.key })}
                className={filterStepRow}
              >
                <span className="truncate">{texts.shown(filter.label)}</span>
                {activeFacts[filter.key] !== undefined ? (
                  <CheckOutlined aria-hidden="true" className="shrink-0 text-primary-text" />
                ) : null}
              </button>
            ))}
          </>
        ) : null}

        {showRepo ? (
          <>
            <span className={filterGroupTitle}>
              <Trans context="dashboard filter group">Audience</Trans>
            </span>
            <button type="button" onClick={() => onSelect({ kind: 'repo' })} className={filterStepRow}>
              <span className="truncate">{repoLabel}</span>
              {repoActive ? <CheckOutlined aria-hidden="true" className="shrink-0 text-primary-text" /> : null}
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}

function CompanyFactStep({
  filter,
  value,
  onBack,
  onChange,
}: {
  filter: CompanyFactFilterView | undefined;
  value: string | null;
  onBack: () => void;
  onChange: (next: string | null) => void;
}) {
  const { t } = useLingui();
  const texts = useCompanyTexts();
  const [search, setSearch] = useState('');
  if (filter === undefined) return null;

  const free = filter.type === 'text' || filter.type === 'list';
  const values =
    filter.type === 'bool'
      ? [
          { value: 'true', label: t`Yes` },
          { value: 'false', label: t`No` },
        ]
      : filter.values.map((entry) => ({ value: entry.value, label: texts.shown(entry.label) }));
  const q = foldSearch(search.trim());
  const visible = values.filter((entry) => q === '' || foldSearch(entry.label).includes(q));

  return (
    <StepHeader
      title={texts.shown(filter.label)}
      hint={free && values.length > 0 ? t`The 20 most frequent values` : undefined}
      onBack={onBack}
      onClear={value === null ? undefined : () => onChange(null)}
    >
      {values.length > 8 ? (
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t`Search a filter…`}
          aria-label={t`Search a filter…`}
          className={`${input} w-full`}
        />
      ) : null}
      {free && values.length === 0 ? (
        <span className={`${small} ${muted}`}>
          <Trans>No company has a value for this fact yet.</Trans>
        </span>
      ) : (
        <Radio.Group
          className="flex flex-col gap-1"
          value={value}
          onChange={(event) => onChange(event.target.value as string)}
          options={[
            ...visible.map((entry) => ({ value: entry.value, label: entry.label })),
            { value: UNKNOWN_VALUE, label: t`Unknown` },
          ]}
        />
      )}
    </StepHeader>
  );
}
