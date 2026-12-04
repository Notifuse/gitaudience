import { Plural, Trans } from '@lingui/react/macro';
import { type ReactNode, useId, useState } from 'react';
import { boxBorder } from './ui.js';

/** A fact or a value cited by a target profile, with the labels to show. */
export interface ProfileFactRef {
  factKey: string;
  /** Label of the fact. */
  fact: string;
  /** Label of the value, or `null` when the whole fact is cited (any value). */
  option: string | null;
  /** Shown in red (a fact or value missing from the published configuration). */
  missing?: boolean;
}

export interface ProfileListItem {
  key: string;
  name: string;
  /** Shown whole, as written, in the open profile; never split. */
  description: string;
  refs: readonly ProfileFactRef[];
  /** Warnings or errors shown under the facts of the open profile. */
  notice?: ReactNode;
  /** Actions (Edit, Remove, Reactivate) shown under the facts of the open profile. */
  actions?: ReactNode;
  /** A tag beside the name (what the publication of an import does to this profile, #146). */
  badge?: ReactNode;
}

export interface FactGroup {
  factKey: string;
  label: string;
  options: { text: string; missing: boolean }[];
}

/**
 * The facts of a profile grouped by fact, in the order of their first citation; the facts cited
 * without a value are put together apart (« Any value »).
 */
export function groupRefs(refs: readonly ProfileFactRef[]): {
  groups: FactGroup[];
  anyValue: { factKey: string; text: string; missing: boolean }[];
  factCount: number;
} {
  const groups: FactGroup[] = [];
  const anyValue: { factKey: string; text: string; missing: boolean }[] = [];
  for (const ref of refs) {
    if (ref.option === null) {
      anyValue.push({ factKey: ref.factKey, text: ref.fact, missing: ref.missing === true });
      continue;
    }
    let group = groups.find((item) => item.factKey === ref.factKey);
    if (group === undefined) {
      group = { factKey: ref.factKey, label: ref.fact, options: [] };
      groups.push(group);
    }
    group.options.push({ text: ref.option, missing: ref.missing === true });
  }
  const factCount = new Set(refs.map((ref) => ref.factKey)).size;
  return { groups, anyValue, factCount };
}

const chipBase =
  'inline-flex min-h-5 max-w-full items-center rounded-selector px-2 py-0.5 text-caption font-medium leading-snug';
const chipOption = `${chipBase} bg-primary-light text-primary-hover`;
const chipAny = `${chipBase} bg-menu-hover text-menu-ink`;
const chipMissing = `${chipBase} bg-error-light text-error-content`;
const columnTitle = 'text-caption font-semibold text-base-content';
const groupLabel = 'text-caption text-base-content/70';
const factGroup = 'm-0 flex min-w-0 flex-col gap-1 border-0 p-0';

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      className={`flex-none text-base-content/70 transition-transform ${open ? 'rotate-180' : ''}`}
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

function ProfileRow({
  item,
  open,
  first,
  testId,
  archived,
  onToggle,
}: {
  item: ProfileListItem;
  open: boolean;
  first: boolean;
  testId: string;
  archived: boolean;
  onToggle: () => void;
}) {
  const id = useId();
  const { groups, anyValue, factCount } = groupRefs(item.refs);
  const optionChip = archived ? chipAny : chipOption;
  return (
    <div data-testid={testId} className={first ? '' : 'border-0 border-t-[0.5px] border-solid border-btn-border'}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        aria-labelledby={`${id}-name`}
        aria-describedby={`${id}-count`}
        onClick={onToggle}
        className={`flex w-full cursor-pointer items-center gap-4 border-0 px-4 py-3 text-left font-[inherit] ${
          open ? 'bg-base-200' : 'bg-base-100 hover:bg-base-200'
        }`}
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            id={`${id}-name`}
            className={`text-body font-semibold ${archived ? 'text-base-content/70' : 'text-base-content'}`}
          >
            {item.name}
            {item.badge === undefined ? null : <span className="ml-2 align-middle">{item.badge}</span>}
          </span>
          <span className="truncate text-caption text-base-content/70">{item.description || '—'}</span>
        </span>
        <span
          id={`${id}-count`}
          className={`flex-none text-caption ${factCount === 0 ? 'text-warning-content' : 'text-base-content/70'}`}
        >
          <Plural value={factCount} one="# fact" other="# facts" />
        </span>
        <Chevron open={open} />
      </button>
      {open ? (
        <div id={`${id}-panel`} className="grid grid-cols-1 gap-6 bg-base-200 px-4 pt-1 pb-4 sm:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-1">
            <span className={columnTitle}>
              <Trans>Description</Trans>
            </span>
            <p className="m-0 whitespace-pre-wrap break-words text-body leading-relaxed text-base-content/80">
              {item.description || '—'}
            </p>
          </div>
          <div className="flex min-w-0 flex-col gap-2">
            <span className={columnTitle}>
              <Trans>Facts</Trans>
            </span>
            {groups.map((group) => (
              <fieldset key={group.factKey} aria-labelledby={`${id}-${group.factKey}`} className={factGroup}>
                <span id={`${id}-${group.factKey}`} className={groupLabel}>
                  {group.label}
                </span>
                <span className="flex flex-wrap gap-1">
                  {group.options.map((option) => (
                    <span key={option.text} className={option.missing ? chipMissing : optionChip}>
                      {option.text}
                    </span>
                  ))}
                </span>
              </fieldset>
            ))}
            {anyValue.length > 0 ? (
              <fieldset aria-labelledby={`${id}-any`} className={factGroup}>
                <span id={`${id}-any`} className={groupLabel}>
                  <Trans>Any value</Trans>
                </span>
                <span className="flex flex-wrap gap-1">
                  {anyValue.map((fact) => (
                    <span key={fact.factKey} className={fact.missing ? chipMissing : chipAny}>
                      {fact.text}
                    </span>
                  ))}
                </span>
              </fieldset>
            ) : null}
            {item.notice}
            {item.actions === undefined ? null : <span className="flex items-center gap-2 pt-2">{item.actions}</span>}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Target profiles in an expandable list (piste B « Liste » de la maquette des profils visés) :
 * one row per profile (name, description on one line, number of facts), one profile open at a
 * time, the first one by default; the open profile shows its whole description and its facts
 * grouped by fact.
 */
export function ProfileList({
  items,
  testId,
  archived = false,
}: {
  items: readonly ProfileListItem[];
  testId: string;
  archived?: boolean;
}) {
  const [chosen, setChosen] = useState<string | null | undefined>(undefined);
  if (items.length === 0) return null;
  const openKey =
    chosen === undefined || (chosen !== null && !items.some((item) => item.key === chosen))
      ? (items[0]?.key ?? null)
      : chosen;
  return (
    <div className={`flex min-w-0 flex-col overflow-hidden rounded-box ${boxBorder} bg-base-100`}>
      {items.map((item, index) => (
        <ProfileRow
          key={item.key}
          item={item}
          open={item.key === openKey}
          first={index === 0}
          testId={testId}
          archived={archived}
          onToggle={() => setChosen(item.key === openKey ? null : item.key)}
        />
      ))}
    </div>
  );
}
