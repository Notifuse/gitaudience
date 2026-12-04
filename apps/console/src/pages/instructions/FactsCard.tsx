import { type ConfigStateView, configBounds } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button } from 'antd';
import { type DragEvent, useState } from 'react';
import { citingProfiles, moveFact, typeLocked, unpublishedKeys, usedKeys } from '../../config/instructions.js';
import { applyFactEdit, type Draft, removeFact } from '../../onboarding/draft.js';
import { FactModal } from '../onboarding/FactModal.js';
import { useFactTypeLabel, useScopeLabel } from '../onboarding/ResearchStep.js';
import { Banner, h3, link, muted, small, tag, tagGold } from '../onboarding/ui.js';
import { InfoTip } from '../reports/ui.js';
import { section } from './sections.js';

export function FactsInfo() {
  return (
    <InfoTip>
      <Trans>Each value found comes with its evidence: the address of the page.</Trans>
    </InfoTip>
  );
}

export function FactsCard({
  edited,
  state,
  canEdit,
  onChange,
  bare = false,
}: {
  edited: Draft;
  state: ConfigStateView;
  canEdit: boolean;
  onChange: (next: Draft) => void;
  /** Without the card surface nor its title: inside a section of Agent instructions that carries them. */
  bare?: boolean;
}) {
  const { t } = useLingui();
  const typeLabel = useFactTypeLabel();
  const scopeLabel = useScopeLabel();
  const [modal, setModal] = useState<{ key: string | null } | null>(null);
  const [dragged, setDragged] = useState<number | null>(null);
  const count = edited.facts.length;
  const unpublished = new Set(state.published === null ? [] : unpublishedKeys(state.published.config, edited));
  const move = (from: number, to: number) => onChange(moveFact(edited, from, to));
  return (
    <section className={`${bare ? '' : section} flex flex-col gap-4`}>
      {bare ? null : (
        <span className="flex items-center gap-1.5">
          <span className={h3}>
            <Trans>Facts the agent notes ({count} / 30)</Trans>
          </span>
          <FactsInfo />
        </span>
      )}
      {count > configBounds.factsAlert ? (
        <Banner kind="warn">
          <span className={small}>
            <Trans>{count} facts: beyond 15, the research agent spends more time and tokens on each stargazer.</Trans>
          </span>
        </Banner>
      ) : null}
      <div className="flex flex-col rounded-box bg-base-200">
        {edited.facts.map((fact, index) => {
          const factLabel = fact.label;
          const valueLabel = fact.label;
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: the row is the drop target of the drag handle; the arrows of the handle reorder from the keyboard.
            <div
              key={fact.key}
              data-testid="fact-row"
              className="grid grid-cols-[20px_minmax(0,1fr)_auto_auto_auto_auto] items-center gap-3 border-0 border-b border-dotted border-base-content/5 px-3.5 py-2 last:border-b-0"
              onDragOver={(event: DragEvent) => event.preventDefault()}
              onDrop={() => {
                if (dragged !== null) move(dragged, index);
                setDragged(null);
              }}
            >
              {canEdit ? (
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
              ) : (
                <span />
              )}
              <span className="flex min-w-0 flex-col">
                <span className="font-medium text-base-content">{fact.label}</span>
                <span className={`${small} ${muted} truncate`}>{fact.description}</span>
                {fact.options !== undefined && fact.options.length > 0 ? (
                  <ul aria-label={fact.label} className="m-0 mt-1.5 flex list-none flex-wrap gap-1 p-0">
                    {fact.options.map((item) => (
                      <li key={item.key} className={tag}>
                        {item.label}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </span>
              {unpublished.has(fact.key) ? (
                <span className={tagGold}>
                  <Trans>not published</Trans>
                </span>
              ) : (
                <span />
              )}
              <span className={tag}>{typeLabel(fact.type)}</span>
              <span className={tag}>{scopeLabel(fact.scope)}</span>
              {canEdit ? (
                <button
                  type="button"
                  className={link}
                  aria-label={t({ message: `Edit ${factLabel}` })}
                  onClick={() => setModal({ key: fact.key })}
                >
                  <Trans>Edit</Trans>
                </button>
              ) : (
                <span />
              )}
            </div>
          );
        })}
        {count === 0 ? (
          <span className={`${small} ${muted} px-3.5 py-3`}>
            <Trans>No fact for now: add what the agent must note on each stargazer.</Trans>
          </span>
        ) : null}
      </div>
      {canEdit ? (
        <span className="flex items-center gap-2.5">
          <Button
            color="primary"
            variant="outlined"
            disabled={count >= configBounds.factsMax}
            onClick={() => setModal({ key: null })}
          >
            {'+ '}
            <Trans>Add a fact</Trans>
          </Button>
          {count >= configBounds.factsMax ? (
            <span className={`${small} ${muted}`}>
              <Trans>30 facts at most.</Trans>
            </span>
          ) : null}
        </span>
      ) : null}
      <span className={`${small} ${muted}`}>
        <Trans>
          Always noted: the employer, which groups the stargazers by company. Computed by GitAudience, without the
          agent: the country and the recent stars on your compared repos.
        </Trans>
      </span>
      {modal === null ? null : (
        <FactModal
          draft={edited}
          factKey={modal.key}
          typeLocked={typeLocked(state, modal.key)}
          citedBy={modal.key === null ? [] : citingProfiles(state.profiles, modal.key, state.draft?.pending_profiles)}
          onClose={() => setModal(null)}
          onSave={(edit) => {
            onChange(applyFactEdit(edited, modal.key, edit, usedKeys(state)));
            setModal(null);
          }}
          onRemove={() => {
            if (modal.key !== null) onChange(removeFact(edited, modal.key));
            setModal(null);
          }}
        />
      )}
    </section>
  );
}
