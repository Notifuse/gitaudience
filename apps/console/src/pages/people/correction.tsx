import type { PersonFact, PersonProfile, PersonView, ProfileLevel, StoredFact } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Checkbox, Input, Modal, Radio } from 'antd';
import { useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { type CorrectionBody, correctionRefusal, initialCorrection, UNKNOWN } from '../../people/correction.js';
import { muted, Notice, small, useShown } from './ui.js';

export type CorrectionTarget =
  | { kind: 'fact'; fact: StoredFact; current: PersonFact }
  | { kind: 'employer'; current: PersonView['employer'] }
  | { kind: 'profile'; profile: PersonProfile };

export function correctionField(target: CorrectionTarget): string {
  switch (target.kind) {
    case 'fact':
      return `facts.${target.fact.key}`;
    case 'employer':
      return 'employer';
    case 'profile':
      return `profiles.${target.profile.profileId}`;
  }
}

export function CorrectionModal({
  target,
  employerName,
  saving,
  error,
  onCancel,
  onApply,
}: {
  target: CorrectionTarget;
  employerName: string | null;
  saving: boolean;
  error: unknown;
  onCancel: () => void;
  onApply: (body: CorrectionBody) => void;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const shown = useShown();
  const fact = target.kind === 'fact' ? target.fact : null;
  const [value, setValue] = useState<string | boolean | string[]>(() =>
    target.kind === 'fact' ? initialCorrection(target.fact, target.current) : UNKNOWN,
  );
  const [listText, setListText] = useState(() =>
    Array.isArray(value) ? value.join('\n') : value === UNKNOWN || typeof value !== 'string' ? '' : value,
  );
  const [name, setName] = useState(
    target.kind === 'employer' && target.current !== 'unknown' ? target.current.name : '',
  );
  const [domain, setDomain] = useState(
    target.kind === 'employer' && target.current !== 'unknown' ? (target.current.domain ?? '') : '',
  );
  const [level, setLevel] = useState<ProfileLevel>(
    target.kind === 'profile' ? (target.profile.level ?? 'high') : 'high',
  );
  const [reason, setReason] = useState(target.kind === 'profile' ? (target.profile.reason ?? '') : '');

  const title = target.kind === 'fact' ? target.fact.label : t`Employer`;
  const heading =
    target.kind === 'profile' ? t`Correct the note for ${String(target.profile.name)}` : t`Correct ${title}`;
  const onEmployer =
    fact?.scope === 'company'
      ? ` · ${employerName === null ? t`applies to the employer` : t`applies to the employer (${employerName})`}`
      : '';
  const hint =
    target.kind === 'employer'
      ? t`Name and domain of the current employer`
      : target.kind === 'profile'
        ? t`Target profile · the corrected score replaces the one of the agent`
        : fact?.type === 'bool'
          ? `${t`Yes or no`}${onEmployer}`
          : fact?.type === 'choice'
            ? `${t`Single choice`}${onEmployer}`
            : fact?.type === 'multi'
              ? `${t`Multiple choice`} · ${t`the agent keeps one or more of them`}${onEmployer}`
              : fact?.type === 'list'
                ? `${t`List`}${onEmployer}`
                : `${t`Text`}${onEmployer}`;

  const body = (): CorrectionBody => {
    if (target.kind === 'employer') {
      const host = domain.trim();
      return { value: { name: name.trim(), domain: host === '' ? null : host } };
    }
    if (target.kind === 'profile') {
      const text = reason.trim();
      return { level, reason: text === '' ? null : text };
    }
    if (fact?.type === 'list') {
      if (value === UNKNOWN) return { value: UNKNOWN };
      const lines = listText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      return { value: lines.length === 0 ? UNKNOWN : lines };
    }
    if (fact?.type === 'text') {
      if (value === UNKNOWN) return { value: UNKNOWN };
      const text = listText.trim();
      return { value: text === '' ? UNKNOWN : text };
    }
    if (fact?.type === 'multi') return { value: Array.isArray(value) && value.length > 0 ? value : UNKNOWN };
    return { value };
  };
  const ready =
    target.kind === 'employer'
      ? name.trim() !== ''
      : target.kind === 'profile'
        ? true
        : fact?.type === 'multi'
          ? value === UNKNOWN || (Array.isArray(value) && value.length > 0)
          : true;

  const factGone = target.kind === 'fact' && correctionRefusal(error) === 'field';
  const options = fact?.options ?? [];
  const unknownBox = (clears: 'values' | 'value', empty: string | string[]) => (
    <>
      <span className={`mt-1.5 flex items-center gap-2 ${small} ${muted}`}>
        <span className="h-px flex-1 bg-base-content/10" />
        <Trans>or</Trans>
        <span className="h-px flex-1 bg-base-content/10" />
      </span>
      <Checkbox checked={value === UNKNOWN} onChange={(event) => setValue(event.target.checked ? UNKNOWN : empty)}>
        <Trans>Unknown</Trans>{' '}
        <span className={`${small} ${muted}`}>
          {clears === 'values' ? <Trans>(clears the values)</Trans> : <Trans>(clears the value)</Trans>}
        </span>
      </Checkbox>
    </>
  );

  return (
    <Modal
      open
      title={heading}
      width={560}
      onCancel={onCancel}
      onOk={() => onApply(body())}
      okText={t`Apply`}
      cancelText={t`Cancel`}
      okButtonProps={{ disabled: !ready, loading: saving }}
    >
      <div className="flex flex-col gap-3.5">
        <span className={`${small} ${muted}`}>{hint}</span>

        {fact?.type === 'bool' || fact?.type === 'choice' ? (
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className={`mb-1.5 p-0 ${small} ${muted}`}>
              <Trans>Value</Trans>
            </legend>
            <Radio.Group
              className="flex flex-col gap-1.5"
              value={typeof value === 'boolean' ? String(value) : value}
              onChange={(event) =>
                setValue(
                  fact.type === 'bool' && event.target.value !== UNKNOWN
                    ? event.target.value === 'true'
                    : String(event.target.value),
                )
              }
              options={[
                ...(fact.type === 'bool'
                  ? [
                      { value: 'true', label: t`Yes` },
                      { value: 'false', label: t`No` },
                    ]
                  : options.map((option) => ({ value: option.key, label: shown(option.label) }))),
                { value: UNKNOWN, label: t`Unknown` },
              ]}
            />
          </fieldset>
        ) : null}

        {fact?.type === 'multi' ? (
          <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
            <legend className={`mb-1.5 p-0 ${small} ${muted}`}>
              <Trans>One or more values (10 at most)</Trans>
            </legend>
            <div className="grid grid-cols-2 gap-1.5">
              {options.map((option) => {
                const ticked = Array.isArray(value) && value.includes(option.key);
                return (
                  <Checkbox
                    key={option.key}
                    checked={ticked}
                    disabled={!ticked && Array.isArray(value) && value.length >= 10}
                    onChange={(event) => {
                      const list = Array.isArray(value) ? value : [];
                      setValue(event.target.checked ? [...list, option.key] : list.filter((key) => key !== option.key));
                    }}
                  >
                    {shown(option.label)}
                  </Checkbox>
                );
              })}
            </div>
            {unknownBox('values', [])}
          </fieldset>
        ) : null}

        {fact?.type === 'list' ? (
          <>
            <div className="flex flex-col gap-1">
              <label htmlFor="correction-values" className="font-medium">
                <Trans>Values (one per line, 5 at most)</Trans>
              </label>
              <Input.TextArea
                id="correction-values"
                rows={5}
                value={listText}
                disabled={value === UNKNOWN}
                onChange={(event) => setListText(event.target.value)}
              />
              <span className={`${small} ${muted}`}>
                <Trans>Distinct values, 80 characters at most each.</Trans>
              </span>
            </div>
            {unknownBox('values', [])}
          </>
        ) : null}

        {fact?.type === 'text' ? (
          <>
            <div className="flex flex-col gap-1">
              <label htmlFor="correction-text" className="font-medium">
                <Trans>Value</Trans>
              </label>
              <Input
                id="correction-text"
                maxLength={120}
                value={listText}
                disabled={value === UNKNOWN}
                placeholder={t`One line, 120 characters at most`}
                onChange={(event) => setListText(event.target.value)}
              />
            </div>
            {unknownBox('value', '')}
          </>
        ) : null}

        {target.kind === 'employer' ? (
          <>
            <div className="flex flex-col gap-1">
              <label htmlFor="correction-employer" className="font-medium">
                <Trans>Employer name</Trans>
                <span className="text-error-content" aria-hidden="true">
                  {' *'}
                </span>
              </label>
              <Input
                id="correction-employer"
                maxLength={120}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="correction-domain" className="font-medium">
                <Trans>Domain</Trans>{' '}
                <span className={`${small} ${muted} font-normal`}>
                  <Trans>· optional</Trans>
                </span>
              </label>
              <Input
                id="correction-domain"
                maxLength={253}
                value={domain}
                placeholder={t`example.com`}
                onChange={(event) => setDomain(event.target.value)}
              />
            </div>
          </>
        ) : null}

        {target.kind === 'profile' ? (
          <>
            <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
              <legend className={`mb-1.5 p-0 ${small} ${muted}`}>
                <Trans>Level</Trans>
              </legend>
              <Radio.Group
                className="grid grid-cols-4 gap-1.5"
                value={level}
                onChange={(event) => setLevel(event.target.value)}
                options={[
                  { value: 'high', label: t({ message: 'High', context: 'profile level' }) },
                  { value: 'medium', label: t({ message: 'Medium', context: 'profile level' }) },
                  { value: 'low', label: t({ message: 'Low', context: 'profile level' }) },
                  { value: 'unknown', label: t({ message: 'Unknown', context: 'profile level' }) },
                ]}
              />
            </fieldset>
            <div className="flex flex-col gap-1">
              <label htmlFor="correction-reason" className="font-medium">
                <Trans context="profile note">Reason</Trans>{' '}
                <span className={`${small} ${muted} font-normal`}>
                  <Trans>· optional, 200 characters at most</Trans>
                </span>
              </label>
              <Input.TextArea
                id="correction-reason"
                rows={3}
                maxLength={200}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
          </>
        ) : null}

        <Notice kind="info">
          <span className={small}>
            <Trans>
              The correction overrides every present and future enrichment until it is removed. It changes neither the
              enrichment nor the state of the person.
            </Trans>
          </span>
        </Notice>
        {error === null || error === undefined ? null : factGone ? (
          <Notice kind="err">
            <span className={`${small} font-medium`}>
              <Trans>This fact is no longer in the published configuration: the correction was not saved.</Trans>
            </span>
            <span className={small}>
              <Trans>Reload the profile to see the published facts.</Trans>
            </span>
          </Notice>
        ) : (
          <Notice kind="err">
            <span className={small}>{errorMessage(error, locale) ?? t`The action failed.`}</span>
          </Notice>
        )}
      </div>
    </Modal>
  );
}
