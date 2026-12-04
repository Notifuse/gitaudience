import {
  configBounds,
  type FactOption,
  type FactScope,
  type FactType,
  factTypes,
  hasOptions,
  newValueKey,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Input, Modal } from 'antd';
import { type DragEvent, useState } from 'react';
import type { Draft, FactEdit } from '../../onboarding/draft.js';
import { factFormState } from '../../onboarding/factForm.js';
import { Banner, Counter, errorText, h2, linkMuted, muted, mutedSoft, option, quoted, Required, small } from './ui.js';

interface ValueRow {
  key: string;
  label: string;
  id: number;
}

let nextId = 1;

const lockedOption = '!cursor-not-allowed !bg-base-300 opacity-60';

export function FactModal({
  draft,
  factKey,
  onClose,
  onSave,
  onRemove,
  typeLocked = false,
  citedBy,
}: {
  draft: Draft;
  factKey: string | null;
  onClose: () => void;
  onSave: (edit: FactEdit) => void;
  onRemove: () => void;
  typeLocked?: boolean;
  citedBy?: readonly string[];
}) {
  const { t, i18n } = useLingui();
  const fact = factKey === null ? undefined : draft.facts.find((item) => item.key === factKey);
  const [label, setLabel] = useState(fact?.label ?? '');
  const [description, setDescription] = useState(fact?.description ?? '');
  const [type, setType] = useState<FactType>(fact?.type ?? 'bool');
  const [scope, setScope] = useState<FactScope>(fact?.scope ?? 'person');
  const [values, setValues] = useState<ValueRow[]>(() =>
    (fact?.options ?? []).map((item) => ({ key: item.key, label: item.label, id: nextId++ })),
  );
  const [ordered, setOrdered] = useState(fact?.ordered === true);
  const [nameTouched, setNameTouched] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [dragged, setDragged] = useState<number | null>(null);

  const choice = hasOptions(type);
  const form = factFormState({ label, nameTouched, factKey, facts: draft.facts, type, values });
  const { nameMissing, noValue } = form;
  const invalid = form.saveDisabled;
  const usedBy = (
    citedBy ??
    draft.draft_profiles
      .filter((profile) => profile.focus.some((ref) => ref.fact_key === factKey))
      .map((profile) => profile.name)
  )
    .map((profileName) => quoted(i18n.locale, profileName))
    .join(', ');

  const name = quoted(i18n.locale, label.trim());
  const save = () => {
    if (form.nameEmpty) {
      setNameTouched(true);
      return;
    }
    if (invalid) return;
    const used: string[] = [];
    const options: FactOption[] = values.map((value) => {
      const key = value.key !== '' ? value.key : newValueKey(value.label, [...used, ...values.map((v) => v.key)]);
      used.push(key);
      return { key, label: value.label.trim() };
    });
    onSave({
      label,
      description,
      type,
      scope,
      ...(choice ? { options } : {}),
      ...(type === 'choice' && ordered ? { ordered: true } : {}),
    });
  };

  const move = (from: number, to: number) => {
    if (to < 0 || to >= values.length || from === to) return;
    const next = [...values];
    const [item] = next.splice(from, 1);
    if (item !== undefined) next.splice(to, 0, item);
    setValues(next);
  };

  const types: [FactType, string, string][] = [
    ['bool', t`Yes / no`, t({ message: 'E.g.: decision maker, hiring now' })],
    ['text', t`Short text`, t({ message: 'E.g.: main product of the company' })],
    ['choice', t`Choice from a list`, t({ message: 'E.g.: size, seniority; a single value' })],
    ['multi', t({ message: 'Multiple choice' }), t({ message: 'E.g.: roles, languages; one or more values' })],
    ['list', t`List of values`, t({ message: 'E.g.: tools used, up to 5' })],
  ];
  const scopes: [FactScope, string, string][] = [
    ['person', t({ message: 'The person' }), t({ message: 'noted for each stargazer' })],
    ['company', t({ message: 'Their company' }), t({ message: 'noted for their employer, aggregated by company' })],
  ];
  const title = factKey === null ? t({ message: 'New fact' }) : t({ message: 'Edit the fact' });

  return (
    <Modal open width={640} title={<h2 className={h2}>{title}</h2>} onCancel={onClose} footer={null} destroyOnHidden>
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-col gap-1">
          <label htmlFor="fact-name" className="font-medium">
            <Trans>Name</Trans>
            <Required />
          </label>
          <Input
            id="fact-name"
            required
            aria-required="true"
            aria-invalid={form.nameInvalid}
            status={form.nameInvalid ? 'error' : undefined}
            maxLength={configBounds.labelMax}
            placeholder={t({ message: 'E.g.: Hiring now' })}
            value={label}
            onChange={(event) => {
              setLabel(event.target.value);
              setNameTouched(true);
            }}
          />
          {nameMissing ? (
            <span className={errorText} role="alert">
              <Trans>Give this fact a name.</Trans>
            </span>
          ) : null}
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="fact-description" className="font-medium">
            <Trans>Prompt of the research agent (crawler)</Trans>
          </label>
          <span className={`${small} ${muted}`}>
            <Trans>
              Passed as it is to the crawler for this fact: what to look for, where (bio, website, company page…) and
              how to recognise it. It does not know your product: be explicit.
            </Trans>
          </span>
          <Input.TextArea
            id="fact-description"
            rows={2}
            maxLength={configBounds.descriptionMax}
            placeholder={t({
              message:
                'E.g.: Look on the website of the company for a job offer published less than 3 months ago (careers, jobs, hiring page).',
            })}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          <Counter value={description.length} limit={configBounds.descriptionMax} />
        </div>
        <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0" disabled={typeLocked}>
          <legend className="mb-1.5 p-0 font-medium">
            <Trans>About</Trans>
          </legend>
          <span className="flex gap-2">
            {scopes.map(([value, nameText, help]) => {
              const selected = scope === value;
              return (
                <label
                  key={value}
                  className={`${option} flex-1 !grid-cols-[20px_minmax(0,1fr)] !px-3 !py-2 ${selected ? '!bg-primary-soft' : ''} ${typeLocked ? lockedOption : ''}`}
                >
                  <input
                    type="radio"
                    name="fact-about"
                    checked={selected}
                    onChange={() => setScope(value)}
                    className="m-0"
                  />
                  <span className="flex flex-col">
                    <span className={selected ? 'font-semibold text-primary-text' : 'font-medium text-base-content'}>
                      {nameText}
                    </span>
                    <span className={`${small} ${selected ? mutedSoft : muted}`}>{help}</span>
                  </span>
                </label>
              );
            })}
          </span>
          {typeLocked ? (
            <span className={`${small} ${muted}`}>
              <Trans>After the first publication, the type and “about” no longer change; create another fact.</Trans>
            </span>
          ) : null}
        </fieldset>
        <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0" disabled={typeLocked}>
          <legend className="mb-1.5 p-0 font-medium">
            <Trans>Type of answer</Trans>
          </legend>
          <div className="grid grid-cols-2 gap-2">
            {types
              .filter(([value]) => factTypes.includes(value))
              .map(([value, nameText, help]) => {
                const selected = type === value;
                return (
                  <label
                    key={value}
                    className={`${option} !grid-cols-[20px_minmax(0,1fr)] !items-start !px-3 !py-2 ${selected ? '!bg-primary-soft' : ''} ${typeLocked ? lockedOption : ''}`}
                  >
                    <input
                      type="radio"
                      name="fact-type"
                      checked={selected}
                      onChange={() => setType(value)}
                      className="m-0"
                    />
                    <span className="flex flex-col">
                      <span className={selected ? 'font-semibold text-primary-text' : 'font-medium text-base-content'}>
                        {nameText}
                      </span>
                      <span className={`${small} ${selected ? mutedSoft : muted}`}>{help}</span>
                    </span>
                  </label>
                );
              })}
          </div>
        </fieldset>
        {choice ? (
          <div className="flex flex-col gap-1.5">
            <span className="font-medium">
              <Trans>Possible values</Trans>{' '}
              <span className={`${small} ${muted} font-normal`}>
                {'· '}
                {type === 'multi' ? (
                  <Trans>the agent keeps one or more of them</Trans>
                ) : (
                  <Trans>the agent chooses one</Trans>
                )}
              </span>
            </span>
            {noValue ? (
              <span className={errorText} role="alert">
                <Trans>A choice needs at least one value.</Trans>
              </span>
            ) : null}
            <div className="flex max-h-[220px] flex-col gap-1.5 overflow-y-auto">
              {values.map((value, index) => {
                const valueLabel = value.label;
                return (
                  // biome-ignore lint/a11y/noStaticElementInteractions: drop target for reordering values
                  <span
                    key={value.id}
                    className="grid grid-cols-[20px_minmax(0,1fr)_28px] items-center gap-1.5"
                    onDragOver={(event: DragEvent) => event.preventDefault()}
                    onDrop={() => {
                      if (dragged !== null) move(dragged, index);
                      setDragged(null);
                    }}
                  >
                    <button
                      type="button"
                      draggable
                      onDragStart={() => setDragged(index)}
                      onKeyDown={(event) => {
                        if (event.key === 'ArrowUp') {
                          event.preventDefault();
                          move(index, index - 1);
                        } else if (event.key === 'ArrowDown') {
                          event.preventDefault();
                          move(index, index + 1);
                        }
                      }}
                      aria-label={t({ message: `Move ${valueLabel} (drag, or up and down arrows)` })}
                      title={t({ message: 'Drag to reorder' })}
                      className="flex cursor-grab justify-center border-0 bg-transparent p-0 text-body leading-none tracking-[-2px] text-base-content/70"
                    >
                      ⋮⋮
                    </button>
                    <Input
                      aria-label={t`Value`}
                      aria-invalid={form.valueInvalid[index] === true}
                      status={form.valueInvalid[index] === true ? 'error' : undefined}
                      maxLength={configBounds.labelMax}
                      value={value.label}
                      onChange={(event) =>
                        setValues(
                          values.map((item) => (item.id === value.id ? { ...item, label: event.target.value } : item)),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="cursor-pointer border-0 bg-transparent p-0 text-center text-page leading-none text-base-content/70"
                      aria-label={t({ message: `Remove the value ${valueLabel}` })}
                      onClick={() => setValues(values.filter((item) => item.id !== value.id))}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
            <Button
              variant="dashed"
              block
              disabled={values.length >= configBounds.optionsMax}
              onClick={() => setValues([...values, { key: '', label: '', id: nextId++ }])}
            >
              <Trans>+ Add a value</Trans>
            </Button>
            {values.length >= configBounds.optionsMax ? (
              <span className={`${small} ${muted}`}>
                <Trans>50 values at most.</Trans>
              </span>
            ) : null}
            {type === 'choice' ? (
              <label className={`${small} flex items-center gap-1.5`}>
                <input
                  type="checkbox"
                  className="m-0"
                  checked={ordered}
                  onChange={(event) => setOrdered(event.target.checked)}
                />
                <Trans>Ordered values, from the smallest to the largest (to sort and filter by range)</Trans>
              </label>
            ) : null}
          </div>
        ) : null}
        {confirming ? (
          <Banner kind="warn">
            <span className="font-medium">
              <Trans>Remove {name}?</Trans>
            </span>
            <span className={small}>
              <Trans>The agent will no longer note it.</Trans>
              {usedBy === '' ? null : (
                <>
                  {' '}
                  <Trans>The target profiles that cite it ({usedBy}) will no longer use it.</Trans>
                </>
              )}
            </span>
            <span className="flex gap-2">
              <Button onClick={() => setConfirming(false)}>
                <Trans>Keep this fact</Trans>
              </Button>
              <Button danger onClick={onRemove}>
                <Trans>Remove</Trans>
              </Button>
            </span>
          </Banner>
        ) : (
          <span className="flex justify-between gap-2 pt-1">
            {factKey !== null ? (
              <button type="button" className={linkMuted} onClick={() => setConfirming(true)}>
                <Trans>Remove this fact</Trans>
              </button>
            ) : (
              <span />
            )}
            <span className="flex gap-2">
              <Button onClick={onClose}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="primary" disabled={invalid} onClick={save}>
                {factKey === null ? <Trans>Add</Trans> : <Trans>Save</Trans>}
              </Button>
            </span>
          </span>
        )}
      </div>
    </Modal>
  );
}
