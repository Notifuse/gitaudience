import { DeleteOutlined } from '@ant-design/icons';
import { type ConfigStateView, configBounds, type DraftProfile, type TargetProfileView } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Popconfirm } from 'antd';
import { useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { type ProfileFactRef, ProfileList } from '../../components/ProfileList.js';
import { h3 } from '../../components/ui.js';
import {
  type FocusLabel,
  focusLabels,
  missingOf,
  type PendingProfilesView,
  type ProfileRefusal,
  pendingProfilesView,
  profileRefusalOf,
  splitProfiles,
} from '../../config/instructions.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import type { Draft } from '../../onboarding/draft.js';
import { useProject } from '../../projects/context.js';
import { projectQueryKey } from '../../projects/queries.js';
import { ProfileModal } from '../onboarding/ProfileModal.js';
import { Banner, errorText, muted, quoted, ReloadButton, small, tag, tagGreen } from '../onboarding/ui.js';
import { InfoTip } from '../reports/ui.js';
import { section } from './sections.js';

function useRefLabel(): (label: FocusLabel) => string {
  const { t } = useLingui();
  return (label) => {
    const factLabel = label.fact;
    const option = label.option;
    const text = option === null ? factLabel : t({ message: `${factLabel}: ${option}` });
    return label.removed ? t`${String(text)} (removed)` : text;
  };
}

export function ProfilesInfo() {
  return (
    <InfoTip>
      <Trans>
        A target profile is defined by facts noted by the research agent. The agent scores each stargazer for each
        profile: high, medium, low or unknown, with a short reason.
      </Trans>
    </InfoTip>
  );
}

type ModalState = { mode: 'new' } | { mode: 'edit'; profile: TargetProfileView };

export function ProfilesCard({
  state,
  edited,
  canEdit,
  hasUnpublishedFacts,
  bare = false,
}: {
  state: ConfigStateView;
  edited: Draft;
  canEdit: boolean;
  hasUnpublishedFacts: boolean;
  /** Without the card surface nor its title: inside a section of Agent instructions that carries them. */
  bare?: boolean;
}) {
  const { slug } = useProject();
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const queryClient = useQueryClient();
  const refLabel = useRefLabel();
  const { active, archived } = splitProfiles(state.profiles);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [refusal, setRefusal] = useState<ProfileRefusal | null>(null);
  const [reactivateRefused, setReactivateRefused] = useState<{ id: number; error: unknown } | null>(null);
  const count = active.length;
  const full = count >= configBounds.profilesMax;
  const published = state.published?.config.facts ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: [...projectQueryKey(slug)] });

  const save = useMutation({
    mutationFn: ({ target, profile }: { target: ModalState; profile: DraftProfile }) =>
      target.mode === 'new' ? api.createProfile(slug, profile) : api.updateProfile(slug, target.profile.id, profile),
    onMutate: () => setRefusal(null),
    onSuccess: async () => {
      setModal(null);
      await refresh();
    },
    onError: (error) => setRefusal(profileRefusalOf(error)),
  });
  const archive = useMutation({
    mutationFn: (id: number) => api.archiveProfile(slug, id),
    onSettled: refresh,
  });
  const reactivate = useMutation({
    mutationFn: (id: number) => api.reactivateProfile(slug, id),
    onMutate: () => setReactivateRefused(null),
    onSuccess: refresh,
    onError: (error, id) => setReactivateRefused({ id, error }),
  });

  const removedOf = (profile: TargetProfileView) =>
    focusLabels(profile.focus, state)
      .filter((label) => label.removed)
      .map((label) => ({ ref: label.ref, label: refLabel(label) }));

  const refsOf = (profile: TargetProfileView, missing: readonly string[]): ProfileFactRef[] =>
    focusLabels(profile.focus, state).map((label) => {
      const missingRef = missing.includes(`${label.ref.fact_key}:${label.ref.option_key ?? ''}`);
      const removed = (text: string) => (label.removed ? t`${String(text)} (removed)` : text);
      return label.option === null
        ? { factKey: label.ref.fact_key, fact: removed(label.fact), option: null, missing: missingRef }
        : { factKey: label.ref.fact_key, fact: label.fact, option: removed(label.option), missing: missingRef };
    });

  const pending = pendingProfilesView(state);
  if (pending !== null) return <PendingProfilesCard state={state} edited={edited} pending={pending} bare={bare} />;

  const modalProfile = modal?.mode === 'edit' ? modal.profile : null;
  return (
    <section className={`${bare ? '' : section} flex flex-col gap-4`}>
      {bare ? null : (
        <span className="flex items-center gap-1.5">
          <span className={h3}>
            <Trans>Target profiles ({count} / 5)</Trans>
          </span>
          <ProfilesInfo />
        </span>
      )}
      {archive.isError ? (
        <Banner kind="warn">
          <span>{errorMessage(archive.error, locale) ?? t`Something went wrong. Try again.`}</span>
        </Banner>
      ) : null}
      <ProfileList
        testId="profile-card"
        items={active.map((profile) => {
          const name = quoted(i18n.locale, profile.name);
          return {
            key: String(profile.id),
            name: profile.name,
            description: profile.description,
            refs: refsOf(profile, []),
            actions: canEdit ? (
              <>
                <Button onClick={() => setModal({ mode: 'edit', profile })}>
                  <Trans>Edit</Trans>
                </Button>
                <Popconfirm
                  placement="bottomRight"
                  title={t`Remove ${name}?`}
                  description={t({
                    message: 'The scores of this profile will no longer be calculated nor shown.',
                  })}
                  okText={t`Remove`}
                  okButtonProps={{ danger: true }}
                  cancelText={t`Cancel`}
                  onConfirm={() => archive.mutateAsync(profile.id).catch(() => undefined)}
                >
                  <Button
                    type="text"
                    danger
                    icon={<DeleteOutlined aria-hidden="true" />}
                    aria-label={t`Remove`}
                    title={t`Remove`}
                  />
                </Popconfirm>
              </>
            ) : undefined,
          };
        })}
      />
      {canEdit && !full ? (
        <Button type="dashed" block onClick={() => setModal({ mode: 'new' })}>
          <Trans>+ Add a target profile</Trans>
        </Button>
      ) : null}
      {archived.length > 0 ? (
        <>
          <span className="mt-2 font-medium text-base-content">
            <Trans>Archived profiles</Trans>
          </span>
          <ProfileList
            testId="archived-profile-card"
            archived
            items={archived.map((profile) => {
              const refused = reactivateRefused?.id === profile.id ? reactivateRefused.error : null;
              const refusedBy = refused === null ? null : profileRefusalOf(refused);
              const missing = missingOf(refused);
              const missingKeys = missing.map((ref) => `${ref.fact_key}:${ref.option_key ?? ''}`);
              const missingText = focusLabels(missing, state)
                .map((label) => refLabel({ ...label, removed: false }))
                .join(', ');
              return {
                key: String(profile.id),
                name: profile.name,
                description: profile.description,
                refs: refsOf(profile, missingKeys),
                notice: (
                  <>
                    {missing.length > 0 ? (
                      <span className={errorText} role="alert">
                        {errorMessage(refused, locale)} <b>{missingText}</b>
                      </span>
                    ) : refusedBy?.kind === 'name_taken' ? (
                      <span className={errorText} role="alert">
                        <Trans>An active target profile already has this name.</Trans>
                      </span>
                    ) : refused !== null ? (
                      <span className={errorText} role="alert">
                        {errorMessage(refused, locale) ?? t`Something went wrong. Try again.`}
                      </span>
                    ) : null}
                    {canEdit && full ? (
                      <span className={`${small} ${muted}`}>
                        <Trans>5 active target profiles at most: remove one before reactivating this one.</Trans>
                      </span>
                    ) : null}
                  </>
                ),
                actions: canEdit ? (
                  <>
                    <Button onClick={() => setModal({ mode: 'edit', profile })}>
                      <Trans>Edit</Trans>
                    </Button>
                    <Button disabled={full || reactivate.isPending} onClick={() => reactivate.mutate(profile.id)}>
                      <Trans>Reactivate</Trans>
                    </Button>
                  </>
                ) : undefined,
              };
            })}
          />
        </>
      ) : null}
      <ProfileModal
        open={modal !== null}
        draft={edited}
        index={null}
        facts={published}
        initial={
          modalProfile === null
            ? undefined
            : { name: modalProfile.name, description: modalProfile.description, focus: modalProfile.focus }
        }
        duplicateName={() => false}
        onClose={() => {
          setModal(null);
          setRefusal(null);
        }}
        onSave={(profile) => {
          if (modal !== null) save.mutate({ target: modal, profile });
        }}
        extras={{
          removed: modalProfile?.archivedAt === null || modalProfile === null ? [] : removedOf(modalProfile),
          nameTaken: refusal?.kind === 'name_taken',
          saving: save.isPending,
          onEdit: () => setRefusal(null),
          factsNote: hasUnpublishedFacts ? (
            <span className={`${small} ${muted}`}>
              <Trans>A fact added to the draft is offered only after its publication.</Trans>
            </span>
          ) : null,
          note:
            modalProfile !== null && modalProfile.archivedAt === null ? (
              <Banner kind="info">
                <span className={small}>
                  <Trans>
                    Scores already calculated stay shown, marked “to recompute”, until the next enrichment or the
                    requalification of these people.
                  </Trans>
                </span>
              </Banner>
            ) : null,
          refusal:
            refusal?.kind === 'focus' ? (
              <Banner kind="warn">
                <span className={small}>
                  <Trans>The published configuration has changed: reload the page.</Trans>
                </span>
                <ReloadButton />
              </Banner>
            ) : refusal?.kind === 'other' ? (
              <Banner kind="warn">
                <span className={small}>
                  {errorMessage(refusal.error, locale) ?? t`Something went wrong. Try again.`}
                </span>
              </Banner>
            ) : null,
        }}
      />
    </section>
  );
}

/**
 * The target profiles while an import waits for the publication (fiche 16,
 * #146): the profiles of the file, read only, each with what the publication
 * does to it, then the active profiles it removes. Publishing or discarding
 * the draft gives the card back.
 */
function PendingProfilesCard({
  state,
  edited,
  pending,
  bare,
}: {
  state: ConfigStateView;
  edited: Draft;
  pending: PendingProfilesView;
  bare: boolean;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const refLabel = useRefLabel();
  const published = state.published;
  // The references of the file may cite a fact added by the same import: labelled from the draft.
  const labelled =
    published === null
      ? state
      : { ...state, published: { ...published, config: { ...published.config, facts: edited.facts } } };
  const refsOf = (focus: readonly { fact_key: string; option_key?: string | undefined }[]) =>
    focusLabels(focus, labelled).map((label) =>
      label.option === null
        ? { factKey: label.ref.fact_key, fact: label.removed ? refLabel(label) : label.fact, option: null }
        : { factKey: label.ref.fact_key, fact: label.fact, option: label.removed ? refLabel(label) : label.option },
    );
  const status = {
    unchanged: t`unchanged`,
    changed: t`changed`,
    reactivated: t`reactivated`,
    created: t`new`,
  } as const;
  const count = pending.entries.length;
  return (
    <section className={`${bare ? '' : section} flex flex-col gap-4`} data-testid="pending-profiles">
      {bare ? null : (
        <span className={h3}>
          <Trans>Target profiles ({count} / 5)</Trans>
        </span>
      )}
      <Banner kind="info">
        <span className={small}>
          <Trans>
            Imported target profiles: applied when the{' '}
            <Link to="/p/$slug/settings/instructions" params={{ slug }}>
              agent instructions
            </Link>{' '}
            are published. Publish or discard the draft to edit them here.
          </Trans>
        </span>
      </Banner>
      <ProfileList
        testId="pending-profile-card"
        items={pending.entries.map(({ profile, status: what }, index) => ({
          key: `pending-${index}`,
          name: profile.name,
          description: profile.description,
          refs: refsOf(profile.focus),
          badge: <span className={what === 'unchanged' ? tag : tagGreen}>{status[what]}</span>,
        }))}
      />
      {pending.removed.length > 0 ? (
        <>
          <span className="mt-2 font-medium text-base-content">
            <Trans>Removed at the publication</Trans>
          </span>
          <ProfileList
            testId="removed-profile-card"
            archived
            items={pending.removed.map((profile) => ({
              key: String(profile.id),
              name: profile.name,
              description: profile.description,
              refs: refsOf(profile.focus),
              badge: <span className={tag}>{t`will be removed`}</span>,
            }))}
          />
        </>
      ) : null}
    </section>
  );
}
