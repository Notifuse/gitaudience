import { configBounds, type DraftProfile, type Fact, type FocusRef, hasOptions } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, ConfigProvider, Drawer, Input } from 'antd';
import type { ReactNode } from 'react';
import { useStateWhileOpen } from '../../components/drawer-state.js';
import { type Draft, duplicateProfileName, toggleFocus } from '../../onboarding/draft.js';
import { Counter, chip, chipOn, errorText, h2, muted, Required, small } from './ui.js';

const chipRemoved =
  'box-border inline-flex h-[30px] items-center gap-1.5 rounded-field border-[0.5px] border-solid border-error-soft-border bg-error-soft px-3 font-[inherit] text-body font-medium text-error-content';

const sameRef = (a: FocusRef, b: FocusRef) => a.fact_key === b.fact_key && a.option_key === b.option_key;

export interface RemovedRef {
  ref: FocusRef;
  label: string;
}

export interface ProfileModalExtras {
  removed?: readonly RemovedRef[];
  nameTaken?: boolean;
  refusal?: ReactNode;
  factsNote?: ReactNode;
  note?: ReactNode;
  saving?: boolean;
  onEdit?: () => void;
}

interface ProfileForm {
  name: string;
  description: string;
  focus: FocusRef[];
  nameMissing: boolean;
  focusMissing: boolean;
}

/**
 * The shell stays mounted (`open` + `destroyOnHidden`) so antd gives the keyboard focus back to the button that opened
 * it (identite-graphique §4.10, #132); the form is filled from the profile chosen at each opening.
 */
export function ProfileModal({
  open,
  draft,
  index,
  onClose,
  onSave,
  facts: offered,
  initial,
  duplicateName,
  extras = {},
}: {
  open: boolean;
  draft: Draft;
  index: number | null;
  onClose: () => void;
  onSave: (profile: DraftProfile) => void;
  facts?: readonly Fact[];
  initial?: DraftProfile;
  duplicateName?: (name: string) => boolean;
  extras?: ProfileModalExtras;
}) {
  const { t } = useLingui();
  const profile = initial ?? (index === null ? undefined : draft.draft_profiles[index]);
  const factList = offered ?? draft.facts;
  const [form, setForm] = useStateWhileOpen<ProfileForm>(open, () => ({
    name: profile?.name ?? '',
    description: profile?.description ?? '',
    focus: profile?.focus ?? [],
    nameMissing: false,
    focusMissing: false,
  }));
  const update = (change: Partial<ProfileForm>) => setForm((current) => ({ ...current, ...change }));
  const name = form?.name ?? '';
  const description = form?.description ?? '';
  const focus = form?.focus ?? [];
  const nameMissing = form?.nameMissing ?? false;
  const focusMissing = form?.focusMissing ?? false;
  const duplicate = duplicateName?.(name) ?? duplicateProfileName(draft.draft_profiles, name, index);
  const removed = (extras.removed ?? []).filter((item) => focus.some((ref) => sameRef(ref, item.ref)));
  const full = focus.length >= configBounds.focusMax;
  const box_ = (ref: FocusRef, labelText: string, strong: boolean, gone = false) => {
    const on = focus.some((item) => sameRef(item, ref));
    const disabled = full && !on;
    return (
      <label
        key={`${ref.fact_key}:${ref.option_key ?? ''}`}
        className={`${on ? (gone ? chipRemoved : chipOn) : chip} !h-auto min-h-[30px] cursor-pointer !whitespace-normal py-1 text-left ${strong ? 'font-medium' : ''} ${disabled ? 'opacity-45' : ''}`}
      >
        <input
          type="checkbox"
          className="m-0"
          checked={on}
          disabled={disabled}
          onChange={() => {
            update({ focus: toggleFocus(focus, ref), focusMissing: false });
            extras.onEdit?.();
          }}
        />
        {labelText}
      </label>
    );
  };
  const save = () => {
    const noName = name.trim() === '';
    const noFocus = focus.length === 0;
    if (noName || noFocus) {
      update({ nameMissing: noName, focusMissing: noFocus });
      return;
    }
    if (duplicate || removed.length > 0) return;
    onSave({ name: name.trim(), description, focus });
  };
  const title =
    profile === undefined ? t({ message: 'New target profile' }) : t({ message: 'Edit the target profile' });
  return (
    // Drawer without open/close animation (motion off for this subtree only).
    <ConfigProvider theme={{ token: { motion: false } }}>
      <Drawer
        open={open}
        destroyOnHidden
        size={960}
        title={<h2 className={h2}>{title}</h2>}
        onClose={onClose}
        footer={
          form === null ? null : (
            <span className="flex justify-end gap-2">
              <Button onClick={onClose}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="primary" disabled={duplicate} loading={extras.saving === true} onClick={save}>
                {profile === undefined ? <Trans>Add</Trans> : <Trans>Save</Trans>}
              </Button>
            </span>
          )
        }
      >
        {form === null ? null : (
          <div className="flex flex-col gap-3.5">
            <div className="flex flex-col gap-1">
              <label htmlFor="profile-name" className="font-medium">
                <Trans>Name</Trans>
                <Required />
              </label>
              <Input
                id="profile-name"
                required
                aria-required="true"
                aria-invalid={nameMissing || duplicate || extras.nameTaken === true}
                status={nameMissing || duplicate || extras.nameTaken === true ? 'error' : undefined}
                maxLength={configBounds.profileNameMax}
                placeholder={t({ message: 'E.g.: Founders of small companies' })}
                value={name}
                onChange={(event) => {
                  update({ name: event.target.value, nameMissing: false });
                  extras.onEdit?.();
                }}
              />
              {nameMissing ? (
                <span className={errorText} role="alert">
                  <Trans>Give this profile a name.</Trans>
                </span>
              ) : null}
              {duplicate ? (
                <span className={errorText} role="alert">
                  <Trans>Another target profile already has this name.</Trans>
                </span>
              ) : null}
              {extras.nameTaken === true ? (
                <span className={errorText} role="alert">
                  <Trans>An active target profile already has this name.</Trans>
                </span>
              ) : null}
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="profile-description" className="font-medium">
                <Trans>Prompt of the evaluation agent (decider) for this profile</Trans>
              </label>
              <span className={`${small} ${muted}`}>
                <Trans>
                  Passed as it is to the decider: who these people are, what makes a high, medium or low score, and why
                  they matter to you.
                </Trans>
              </span>
              <Input.TextArea
                id="profile-description"
                rows={3}
                maxLength={configBounds.profileDescriptionMax}
                placeholder={t({ message: 'Who these people are, and why they matter to you' })}
                value={description}
                onChange={(event) => {
                  update({ description: event.target.value });
                  extras.onEdit?.();
                }}
              />
              <Counter value={description.length} limit={configBounds.profileDescriptionMax} />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="font-medium">
                <Trans>Facts that define this profile</Trans>
                <Required />{' '}
                <span className={`${small} ${muted} font-normal`}>
                  <Trans>· at least one; the agent judges the profile from these facts</Trans>
                </span>
              </span>
              <span className={`${small} ${muted}`}>
                <Trans>Check a whole fact, or only some of its values.</Trans>
              </span>
              <div className="box-border min-w-0 gap-x-5 rounded-box bg-base-200 px-3 py-2.5 md:columns-2">
                {factList.map((fact) => {
                  const options = hasOptions(fact.type) ? (fact.options ?? []) : [];
                  const gone = (extras.removed ?? []).filter(
                    (item) => item.ref.fact_key === fact.key && item.ref.option_key !== undefined,
                  );
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: grouped checkboxes per fact
                    <div
                      key={fact.key}
                      role="group"
                      aria-label={fact.label}
                      className="mb-3 flex break-inside-avoid flex-col gap-1.5"
                    >
                      <span className="flex flex-wrap items-center gap-2">
                        {box_({ fact_key: fact.key }, fact.label, true)}
                      </span>
                      {options.length > 0 || gone.length > 0 ? (
                        // Tree line: the values hang from their fact.
                        <span className="ml-3.5 flex flex-wrap gap-1.5 border-0 border-l-2 border-solid border-base-content/10 py-0.5 pl-3">
                          {options.map((item) => box_({ fact_key: fact.key, option_key: item.key }, item.label, false))}
                          {gone.map((item) => box_(item.ref, item.label, false, true))}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
                {(extras.removed ?? [])
                  .filter((item) => !factList.some((fact) => fact.key === item.ref.fact_key))
                  .map((item) => (
                    <span
                      key={`${item.ref.fact_key}:${item.ref.option_key ?? ''}`}
                      className="mb-3 flex break-inside-avoid flex-wrap gap-1.5"
                    >
                      {box_(item.ref, item.label, item.ref.option_key === undefined, true)}
                    </span>
                  ))}
              </div>
              {full ? (
                <span className={`${small} ${muted}`}>
                  <Trans>20 facts or values at most.</Trans>
                </span>
              ) : null}
              {removed.map((item) => {
                const landmark = item.label;
                return (
                  <span key={`${item.ref.fact_key}:${item.ref.option_key ?? ''}`} className={errorText} role="alert">
                    <Trans>
                      “{landmark}” no longer exists in the published version: uncheck it to reactivate this profile.
                    </Trans>
                  </span>
                );
              })}
              {focusMissing ? (
                <span className={errorText} role="alert">
                  <Trans>
                    Choose at least one fact or value. The agent uses your selection to score stargazers against this
                    profile.
                  </Trans>
                </span>
              ) : null}
              {extras.factsNote}
            </div>
            {extras.note}
            {extras.refusal}
          </div>
        )}
      </Drawer>
    </ConfigProvider>
  );
}
