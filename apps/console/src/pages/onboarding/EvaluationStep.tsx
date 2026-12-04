import { configBounds } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Input, Popconfirm } from 'antd';
import type { TextAreaRef } from 'antd/es/input/TextArea.js';
import { useEffect, useRef, useState } from 'react';
import { type ProfileFactRef, ProfileList } from '../../components/ProfileList.js';
import { type Draft, orphanProfiles } from '../../onboarding/draft.js';
import { ProfileModal } from './ProfileModal.js';
import {
  Banner,
  box,
  Counter,
  errorText,
  h1,
  h2,
  link,
  linkMuted,
  muted,
  OutdatedBanner,
  Required,
  small,
} from './ui.js';

/**
 * Étape 5 du parcours d'ajout de projet (fiche 21, spec §4.5) : description produit,
 * profils visés en liste dépliable et consignes d'évaluation communes.
 */
export function EvaluationStep({
  draft,
  outdated,
  focusSummary = false,
  onChange,
  onPrevious,
  onOpenFacts,
  onContinue,
  advancing,
}: {
  draft: Draft;
  outdated: boolean;
  focusSummary?: boolean;
  onChange: (next: Draft) => void;
  onPrevious?: () => void;
  onOpenFacts: () => void;
  onContinue: () => void;
  advancing: boolean;
}) {
  const { t } = useLingui();
  const [modalIndex, setModalIndex] = useState<number | null | undefined>(undefined);
  const [summaryMissing, setSummaryMissing] = useState(focusSummary);
  const summaryRef = useRef<TextAreaRef>(null);
  const orphans = new Set(orphanProfiles(draft));
  const hasOrphans = orphans.size > 0;
  const full = draft.draft_profiles.length >= configBounds.profilesMax;

  useEffect(() => {
    if (focusSummary) {
      setSummaryMissing(draft.project.summary.trim() === '');
      summaryRef.current?.focus();
    }
  }, [focusSummary, draft.project.summary]);

  const refOf = (factKey: string, optionKey?: string): ProfileFactRef => {
    const fact = draft.facts.find((item) => item.key === factKey);
    const label = fact?.label ?? factKey;
    if (optionKey === undefined) return { factKey, fact: label, option: null };
    const optionLabel = fact?.options?.find((opt) => opt.key === optionKey)?.label ?? optionKey;
    return { factKey, fact: label, option: optionLabel };
  };

  const handleContinue = () => {
    if (draft.project.summary.trim() === '') {
      setSummaryMissing(true);
      summaryRef.current?.focus();
      return;
    }
    if (hasOrphans) return;
    onContinue();
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Evaluation</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            Review your product summary, target profiles and the common evaluation scale. The evaluation agent uses them
            to score each stargazer as high, medium, low, or unknown.
          </Trans>
        </span>
      </div>

      {outdated ? <OutdatedBanner /> : null}

      <section className={`${box} gap-4`}>
        <div className="flex flex-col gap-1">
          <label htmlFor="onb-summary" className={h2}>
            <Trans>Describe your product</Trans>
            <Required />
          </label>
          <span className={`${small} ${muted}`}>
            <Trans>Used by the evaluation agent to score each stargazer. The research agent does not receive it.</Trans>
          </span>
          <Input.TextArea
            ref={summaryRef}
            id="onb-summary"
            rows={8}
            disabled={outdated}
            aria-invalid={summaryMissing}
            status={summaryMissing ? 'error' : undefined}
            maxLength={configBounds.summaryMax}
            value={draft.project.summary}
            onChange={(event) => {
              onChange({ ...draft, project: { summary: event.target.value } });
              if (event.target.value.trim() !== '') setSummaryMissing(false);
            }}
          />
          {summaryMissing ? (
            <span role="alert" className={errorText}>
              <Trans>Describe your product to continue.</Trans>
            </span>
          ) : null}
          <Counter value={draft.project.summary.length} limit={configBounds.summaryMax} />
        </div>
      </section>

      {hasOrphans ? (
        <Banner kind="warn">
          <span className={small}>
            <Trans>
              Every target profile must cite at least one fact (
              {draft.draft_profiles
                .filter((_, idx) => orphans.has(idx))
                .map((p) => p.name)
                .join(', ')}
              ).
            </Trans>
          </span>
        </Banner>
      ) : null}

      <section className={`${box} gap-4`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className={h2}>
            <Trans>Target profiles ({draft.draft_profiles.length} / 5)</Trans>
          </h2>
          {draft.facts.length === 0 || full ? null : (
            <Button size="small" disabled={outdated} onClick={() => setModalIndex(null)}>
              + <Trans>Add a target profile</Trans>
            </Button>
          )}
        </div>

        {draft.facts.length === 0 ? (
          <div className="flex flex-col items-start gap-2 rounded-box bg-base-200 p-4">
            <span className="font-medium text-base-content">
              <Trans>No fact for now</Trans>
            </span>
            <span className={`${small} ${muted}`}>
              <Trans>Add at least one fact in the previous step before defining target profiles.</Trans>
            </span>
            <Button size="small" onClick={onOpenFacts}>
              <Trans>Add a fact</Trans>
            </Button>
          </div>
        ) : (
          <>
            <ProfileList
              testId="profile-card"
              items={draft.draft_profiles.map((profile, index) => ({
                key: profile.name,
                name: profile.name,
                description: profile.description,
                refs: profile.focus.map((ref) => refOf(ref.fact_key, ref.option_key)),
                notice: orphans.has(index) ? (
                  <span className="rounded-selector bg-warning-light px-2 py-1 text-caption font-medium text-warning-content">
                    <Trans>This profile has no fact: choose at least one, or remove it.</Trans>
                  </span>
                ) : undefined,
                actions: (
                  <>
                    <button type="button" disabled={outdated} className={link} onClick={() => setModalIndex(index)}>
                      <Trans>Edit</Trans>
                    </button>
                    <Popconfirm
                      placement="bottomRight"
                      title={t`Remove ${profile.name}?`}
                      okText={t`Remove`}
                      okButtonProps={{ danger: true }}
                      cancelText={t`Cancel`}
                      disabled={outdated}
                      onConfirm={() =>
                        onChange({
                          ...draft,
                          draft_profiles: draft.draft_profiles.filter((_, idx) => idx !== index),
                        })
                      }
                    >
                      <button type="button" disabled={outdated} className={linkMuted}>
                        <Trans>Remove</Trans>
                      </button>
                    </Popconfirm>
                  </>
                ),
              }))}
            />
            {draft.draft_profiles.length === 0 ? (
              <span className={`${small} ${muted}`}>
                <Trans>No target profile yet (optional).</Trans>
              </span>
            ) : null}
          </>
        )}
      </section>

      <section className={`${box} gap-4`}>
        <label htmlFor="onb-instructions" className={h2}>
          <Trans>Instructions of the evaluation agent</Trans>
        </label>
        <span className={`${small} ${muted}`}>
          <Trans>
            Pre-filled from your selected goals. You can adjust this evaluation scale now or later in Agent
            instructions.
          </Trans>
        </span>
        <Input.TextArea
          id="onb-instructions"
          rows={10}
          disabled={outdated}
          maxLength={configBounds.instructionsMax}
          className="!font-mono !text-caption"
          value={draft.instructions}
          onChange={(event) => onChange({ ...draft, instructions: event.target.value })}
        />
        <Counter value={draft.instructions.length} limit={configBounds.instructionsMax} />
      </section>

      <div className="flex items-center justify-between gap-2 pt-1">
        {onPrevious === undefined ? (
          <span />
        ) : (
          <Button onClick={onPrevious}>
            <Trans>Previous</Trans>
          </Button>
        )}
        <Button
          type="primary"
          disabled={outdated || hasOrphans}
          loading={advancing}
          onClick={handleContinue}
          title={hasOrphans ? t`Resolve the warning above before continuing` : undefined}
        >
          <Trans>Continue</Trans>
        </Button>
      </div>

      <ProfileModal
        open={modalIndex !== undefined}
        draft={draft}
        index={modalIndex ?? null}
        onClose={() => setModalIndex(undefined)}
        onSave={(profile) => {
          const next =
            modalIndex === null || modalIndex === undefined
              ? [...draft.draft_profiles, profile]
              : draft.draft_profiles.map((item, idx) => (idx === modalIndex ? profile : item));
          onChange({ ...draft, draft_profiles: next });
          setModalIndex(undefined);
        }}
      />
    </div>
  );
}
