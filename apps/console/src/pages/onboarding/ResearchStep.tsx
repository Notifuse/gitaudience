import { configBounds, type FactScope, type FactType } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button } from 'antd';
import { useState } from 'react';
import { AlternativesField } from '../../components/AlternativesField.js';
import { alternativeFacts, applyFactEdit, type Draft, removeFact } from '../../onboarding/draft.js';
import { FactModal } from './FactModal.js';
import { Banner, box, h1, h2, link, muted, OutdatedBanner, small, tag } from './ui.js';

export function useFactTypeLabel(): (type: FactType) => string {
  const { t } = useLingui();
  return (type) => {
    switch (type) {
      case 'bool':
        return t`Yes / no`;
      case 'text':
        return t`Short text`;
      case 'choice':
        return t`Choice from a list`;
      case 'multi':
        return t`Multiple choice`;
      case 'list':
        return t`List of values`;
    }
  };
}

export function useScopeLabel(): (scope: FactScope) => string {
  const { t } = useLingui();
  return (scope) => (scope === 'company' ? t`Company` : t`Person`);
}

/**
 * Step 4 of project onboarding (fiche 21): review and refine the product
 * description, alternatives, and facts imported in step 2 (no strategy grid,
 * no config templates).
 */
export function ResearchStep({
  draft,
  outdated,
  onChange,
  onPrevious,
  onContinue,
  advancing,
}: {
  draft: Draft;
  outdated: boolean;
  onChange: (next: Draft) => void;
  onPrevious?: () => void;
  onContinue: () => void;
  advancing: boolean;
}) {
  const { t } = useLingui();
  const typeLabel = useFactTypeLabel();
  const scopeLabel = useScopeLabel();
  const [factModalKey, setFactModalKey] = useState<string | null | undefined>(undefined);

  const relying = alternativeFacts(draft);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Research</Trans>
        </h1>
        <span className={muted}>
          <Trans>Review your alternatives and the facts the research agent will collect for each stargazer.</Trans>
        </span>
      </div>

      {outdated ? <OutdatedBanner /> : null}

      <section className={`${box} gap-4`}>
        <div className="flex flex-col gap-2">
          <h2 className={h2}>
            <Trans>Alternatives</Trans>
          </h2>
          <span className={`${small} ${muted}`}>
            <Trans>Direct competitors your stargazers might use instead (SaaS products or open-source tools).</Trans>
          </span>
          {relying.length > 0 ? (
            <Banner kind="warn">
              <span className={small}>
                <Trans>
                  Facts relying on alternatives ({relying.join(', ')}) work better once at least one alternative is
                  listed.
                </Trans>
              </span>
            </Banner>
          ) : null}
          <AlternativesField
            alternatives={draft.alternatives}
            canEdit
            disabled={outdated}
            onChange={(alternatives) => onChange({ ...draft, alternatives })}
          />
        </div>
      </section>

      <section className={`${box} gap-4`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className={h2}>
            <Trans>Facts the agent notes ({draft.facts.length} / 30)</Trans>
          </h2>
          <Button
            size="small"
            disabled={outdated || draft.facts.length >= configBounds.factsMax}
            onClick={() => setFactModalKey(null)}
          >
            + <Trans>Add a fact</Trans>
          </Button>
        </div>

        {draft.facts.length > configBounds.factsAlert ? (
          <Banner kind="warn">
            <span className={small}>
              <Trans>
                {draft.facts.length} facts: beyond 15, the research agent spends more time and tokens per stargazer.
              </Trans>
            </span>
          </Banner>
        ) : null}

        <div className="flex flex-col divide-y divide-dotted divide-base-content/5 rounded-box bg-base-200">
          {draft.facts.map((fact) => (
            <div
              key={fact.key}
              className="grid grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-3 px-3.5 py-2.5"
            >
              <span className="flex min-w-0 flex-col">
                <span className="font-medium text-base-content">{fact.label}</span>
                <span className={`${small} ${muted} truncate`}>{fact.description}</span>
              </span>
              <span className={tag}>{typeLabel(fact.type)}</span>
              <span className={tag}>{scopeLabel(fact.scope)}</span>
              <button
                type="button"
                aria-label={t`Edit ${fact.label}`}
                disabled={outdated}
                className={link}
                onClick={() => setFactModalKey(fact.key)}
              >
                <Trans>Edit</Trans>
              </button>
            </div>
          ))}
          {draft.facts.length === 0 ? (
            <span className={`${small} ${muted} px-3.5 py-3`}>
              <Trans>No facts configured yet.</Trans>
            </span>
          ) : null}
        </div>
      </section>

      <div className="flex items-center justify-between gap-2 pt-1">
        {onPrevious === undefined ? (
          <span />
        ) : (
          <Button onClick={onPrevious}>
            <Trans>Previous</Trans>
          </Button>
        )}
        <Button type="primary" disabled={outdated} loading={advancing} onClick={onContinue}>
          <Trans>Continue</Trans>
        </Button>
      </div>

      {factModalKey === undefined ? null : (
        <FactModal
          draft={draft}
          factKey={factModalKey}
          onClose={() => setFactModalKey(undefined)}
          onSave={(edit) => {
            onChange(applyFactEdit(draft, factModalKey, edit, []));
            setFactModalKey(undefined);
          }}
          onRemove={() => {
            if (factModalKey !== null) onChange(removeFact(draft, factModalKey));
            setFactModalKey(undefined);
          }}
        />
      )}
    </div>
  );
}
