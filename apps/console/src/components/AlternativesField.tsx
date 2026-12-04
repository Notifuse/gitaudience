import { CloseOutlined } from '@ant-design/icons';
import { type Alternatives, configBounds } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Input } from 'antd';
import { useState } from 'react';
import { type AlternativeRefusalReason, addAlternative } from '../onboarding/draft.js';
import { boxBorder, errorText, muted, pillNeutral, pillWarn, small } from './ui.js';

export interface AlternativesFieldProps {
  alternatives: Alternatives;
  canEdit: boolean;
  disabled?: boolean;
  onChange: (next: Alternatives) => void;
}

const tagClass =
  'inline-flex h-6 items-center gap-1 rounded-selector bg-base-200 pr-1 pl-2 text-caption font-medium text-base-content transition-colors hover:bg-base-300';
const removeBtnClass =
  'inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-caption text-base-content/70 transition-colors hover:bg-error-light hover:text-error-content disabled:cursor-not-allowed disabled:opacity-50';

function useRefusalMessage(): (reason: AlternativeRefusalReason) => string {
  const { t } = useLingui();
  const maxItems = configBounds.alternativesMax;
  const maxLength = configBounds.alternativeMax;
  return (reason) => {
    switch (reason) {
      case 'duplicate':
        return t`Already listed.`;
      case 'limit':
        return t`Limit of ${String(maxItems)} alternatives reached. Remove one first.`;
      case 'invalid':
        return t`One line, ${String(maxLength)} characters at most.`;
    }
  };
}

/**
 * Single-list Notifuse-style panel for configuring direct competitors (#151):
 * explicit 0..40 counter pill, borderless soft-fill removable tags, single input
 * with inline validation messages.
 */
export function AlternativesField({ alternatives, canEdit, disabled = false, onChange }: AlternativesFieldProps) {
  const { t } = useLingui();
  const refusalMessage = useRefusalMessage();
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<AlternativeRefusalReason | null>(null);

  const maxItems = configBounds.alternativesMax;
  const count = alternatives.length;
  const full = count >= maxItems;
  const locked = disabled || !canEdit;

  const submit = (value: string) => {
    const result = addAlternative(alternatives, value);
    if (result.kind === 'refused') {
      setError(result.reason);
      return;
    }
    setError(null);
    setTyped('');
    if (result.kind === 'added') onChange(result.alternatives);
  };

  const removeItem = (item: string) => {
    setError(null);
    onChange(alternatives.filter((value) => value !== item));
  };

  return (
    <section aria-label={t`Alternatives`} className={`w-full overflow-hidden rounded-box ${boxBorder} bg-base-100`}>
      <div className="flex items-center justify-between gap-2 border-0 border-b border-solid border-base-content/5 bg-base-200 px-3.5 py-2">
        <span className={`${small} font-semibold ${muted}`}>
          <Trans>Direct competitors</Trans>
        </span>
        <span className={`tabular-nums ${full ? pillWarn : pillNeutral}`} data-testid="alternatives-count">
          {full ? (
            <Trans>
              {count} / {maxItems} · Full
            </Trans>
          ) : (
            <Trans>
              {count} / {maxItems}
            </Trans>
          )}
        </span>
      </div>

      <div className="flex flex-col gap-2.5 p-3.5">
        {alternatives.length === 0 ? (
          <span className={`${small} ${muted}`}>
            <Trans>No alternatives yet.</Trans>
          </span>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {alternatives.map((item) => {
              const name = item;
              return (
                <span key={item} className={tagClass}>
                  <span>{item}</span>
                  {canEdit ? (
                    <button
                      type="button"
                      disabled={disabled}
                      className={removeBtnClass}
                      aria-label={t({ message: `Remove ${name}` })}
                      onClick={() => removeItem(item)}
                    >
                      <CloseOutlined aria-hidden="true" />
                    </button>
                  ) : null}
                </span>
              );
            })}
          </div>
        )}
      </div>

      {canEdit ? (
        <div className="flex flex-col gap-1.5 border-0 border-t border-solid border-base-content/5 bg-base-200 px-3.5 py-2.5">
          <form
            className="flex gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              submit(typed);
            }}
          >
            <Input
              aria-label={t`New alternative`}
              aria-invalid={error !== null}
              status={error !== null ? 'error' : undefined}
              disabled={locked || full}
              maxLength={configBounds.alternativeMax}
              placeholder={
                full
                  ? t`Limit reached (${String(maxItems)}/${String(maxItems)}) — remove one to add`
                  : t`Add an alternative (e.g. Postmark, Listmonk)`
              }
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                setError(null);
              }}
              className="min-w-0 flex-1"
            />
            <Button htmlType="submit" color="primary" variant="outlined" disabled={locked || full}>
              <Trans>Add</Trans>
            </Button>
          </form>
          {error === null ? null : (
            <span className={errorText} role="alert">
              {refusalMessage(error)}
            </span>
          )}
        </div>
      ) : null}
    </section>
  );
}
