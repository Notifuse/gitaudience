import {
  type ConfigStateView,
  canonicalProfileFilter,
  errorCatalog,
  type PeopleFilter,
  type ProfileFilter,
  type ProfileLevel,
  rangeKeys,
  type StoredFact,
  type TargetProfileView,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Checkbox } from 'antd';
import { useEffect, useState } from 'react';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import {
  factCriteriaCount,
  listFilterValue,
  setFactRange,
  setFactText,
  toggleFactFlag,
  toggleFactValue,
} from '../../people/list.js';
import { button, buttonOn, check, counter, input, muted, Popover, separator, small, useShown } from './ui.js';

export type Config = ConfigStateView;

export function filterableFacts(config: Config | undefined): StoredFact[] {
  return (config?.published?.config.facts ?? []).filter((fact) => fact.type !== 'text');
}

export function activeProfiles(config: Config | undefined): TargetProfileView[] {
  return (config?.profiles ?? [])
    .filter((profile) => profile.archivedAt === null)
    .sort((a, b) => a.displayOrder - b.displayOrder);
}

export function useOptionLabel(config: Config | undefined) {
  const { t } = useLingui();
  const shown = useShown();
  return (fact: StoredFact | undefined, factKey: string, key: string): string => {
    if (fact?.type === 'bool') return key === 'true' ? t`Yes` : key === 'false' ? t`No` : key;
    const published = fact?.options?.find((option) => option.key === key);
    if (published !== undefined) return shown(published.label);
    const removed = config?.removedOptions.find((option) => option.factKey === factKey && option.key === key);
    if (removed === undefined) return key;
    return t`${shown(removed.label)} (removed)`;
  };
}

function FilterButton({
  label,
  count,
  open,
  disabled,
  title,
  onToggle,
  children,
}: {
  label: string;
  count: number;
  open: boolean;
  disabled?: boolean;
  title?: string;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <>
      <button
        type="button"
        className={count > 0 ? buttonOn : button}
        aria-expanded={open}
        disabled={disabled}
        title={title}
        onClick={onToggle}
      >
        {label}
        {count > 0 ? <span className={counter}>{count}</span> : null} ▾
      </button>
      {children}
    </>
  );
}

function useFactHint(): (fact: StoredFact) => string | null {
  const { t } = useLingui();
  return (fact) => {
    const parts: string[] = [];
    if (fact.scope === 'company') parts.push(t`Applies to the employer`);
    if (fact.type === 'multi') parts.push(t`At least one of the ticked values`);
    if (fact.type === 'list') parts.push(t`one of the values equals the value entered (case and spaces ignored)`);
    return parts.length === 0 ? null : parts.join(' · ');
  };
}

export function FactFilter({
  fact,
  config,
  filter,
  open,
  disabled,
  align,
  onToggle,
  onClose,
  onChange,
}: {
  fact: StoredFact;
  config: Config | undefined;
  filter: PeopleFilter;
  open: boolean;
  disabled: boolean;
  align: 'left' | 'right';
  onToggle: () => void;
  onClose: () => void;
  onChange: (filter: PeopleFilter) => void;
}) {
  const { t, i18n } = useLingui();
  const shown = useShown();
  const hint = useFactHint()(fact);
  const criterion = filter.facts?.[fact.key];
  const values = criterion?.values ?? [];
  const [text, setText] = useState(fact.type === 'list' ? (values[0] ?? '') : '');
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    if (fact.type === 'list') setText(criterion?.values?.[0] ?? '');
  }, [fact.type, criterion?.values]);
  const applyText = () => {
    const checked = listFilterValue(text);
    if (checked === 'invalid') {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if ((values[0] ?? null) !== checked.value) onChange(setFactText(filter, fact.key, checked.value ?? ''));
  };
  const options =
    fact.type === 'bool'
      ? [
          { key: 'true', label: t`Yes` },
          { key: 'false', label: t`No` },
        ]
      : (fact.options ?? []).map((option) => ({ key: option.key, label: shown(option.label) }));
  const removed = (config?.removedOptions ?? []).filter((option) => option.factKey === fact.key);
  const label = shown(fact.label);
  const many = options.length > 6;
  const ordered = fact.type === 'choice' && fact.ordered === true;
  const allKeys = (fact.options ?? []).map((option) => option.key);
  const range = criterion?.range;
  const valueBox = (key: string, valueLabelText: string, mutedText = false) => (
    <Checkbox
      key={key}
      className={check}
      checked={values.includes(key)}
      onChange={() => onChange(toggleFactValue(filter, fact.key, key))}
    >
      <span className={mutedText ? muted : undefined}>{valueLabelText}</span>
    </Checkbox>
  );
  return (
    <span className="relative inline-flex">
      <FilterButton
        label={label}
        count={factCriteriaCount(criterion)}
        open={open}
        disabled={disabled}
        {...(disabled ? { title: t`After the enrichment` } : {})}
        onToggle={onToggle}
      >
        <Popover label={label} open={open} onClose={onClose} align={align} width={many ? 420 : ordered ? 360 : 300}>
          <span className="flex flex-col gap-0.5">
            <span className="font-medium text-base-content">{label}</span>
            {hint === null ? null : <span className={`${small} ${muted}`}>{hint}</span>}
          </span>
          {fact.type === 'list' ? (
            <>
              <input
                className={input}
                value={text}
                placeholder={t`Value`}
                aria-label={t`Value`}
                aria-invalid={invalid}
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') applyText();
                }}
                onBlur={applyText}
              />
              {invalid ? (
                <span role="alert" className={`${small} text-error-content`}>
                  {errorCatalog.validation.message[normalizeConsoleLocale(i18n.locale)]}
                </span>
              ) : null}
            </>
          ) : (
            <div className={`grid gap-x-3 ${many ? 'grid-cols-2' : 'grid-cols-1'}`}>
              {options.map((option) => valueBox(option.key, option.label))}
            </div>
          )}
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
          <div className="grid grid-cols-2 gap-x-3">
            <Checkbox
              className={check}
              checked={criterion?.unknown === true}
              onChange={() => onChange(toggleFactFlag(filter, fact.key, 'unknown'))}
            >
              <span className={muted}>
                <Trans>Unknown</Trans>
              </span>
            </Checkbox>
            <Checkbox
              className={check}
              checked={criterion?.not_searched === true}
              onChange={() => onChange(toggleFactFlag(filter, fact.key, 'not_searched'))}
            >
              <span className={muted}>
                <Trans>Not searched</Trans>
              </span>
            </Checkbox>
          </div>
          {removed.length === 0 ? null : (
            <>
              <div className={separator} />
              {removed.map((option) => valueBox(option.key, t`${shown(option.label)} (removed)`, true))}
            </>
          )}
        </Popover>
      </FilterButton>
    </span>
  );
}

export function useProfileChip(): (profile: string, criterion: ProfileFilter) => string {
  const { t, i18n } = useLingui();
  const levelName = (level: ProfileLevel): string => {
    switch (level) {
      case 'high':
        return t({ message: 'High', context: 'profile level' }).toLocaleLowerCase(i18n.locale);
      case 'medium':
        return t({ message: 'Medium', context: 'profile level' }).toLocaleLowerCase(i18n.locale);
      case 'low':
        return t({ message: 'Low', context: 'profile level' }).toLocaleLowerCase(i18n.locale);
      case 'unknown':
        return t({ message: 'Unknown', context: 'profile level' }).toLocaleLowerCase(i18n.locale);
    }
  };
  return (profile: string, rawCriterion: ProfileFilter): string => {
    const criterion = canonicalProfileFilter(rawCriterion);
    if (criterion.stale_only === true && criterion.min === undefined && criterion.levels === undefined) {
      return t`${profile}: to recompute`;
    }
    let base: string;
    if (criterion.min !== undefined) {
      base =
        criterion.min === 'high'
          ? t`${profile}: high`
          : criterion.min === 'medium'
            ? t`${profile}: medium or better`
            : t`${profile}: low or better`;
    } else if (criterion.levels !== undefined) {
      if (criterion.levels.length === 4) {
        base = t`${profile}: all scored`;
      } else {
        const joined = criterion.levels.map(levelName).join(', ');
        base = t`${profile}: ${joined}`;
      }
    } else {
      base = profile;
    }
    if (criterion.fresh_only === true) {
      return `${base} · ${t`Up-to-date scores only`.toLocaleLowerCase(i18n.locale)}`;
    }
    if (criterion.stale_only === true) {
      return `${base} · ${t`To recompute`.toLocaleLowerCase(i18n.locale)}`;
    }
    return base;
  };
}
