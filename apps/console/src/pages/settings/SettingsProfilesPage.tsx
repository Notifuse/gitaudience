import { errorCatalog } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { meQuery } from '../../auth/session.js';
import { editableConfig, pendingProfilesView, splitProfiles, unpublishedKeys } from '../../config/instructions.js';
import { useProject } from '../../projects/context.js';
import { configQuery } from '../../projects/queries.js';
import { ProfilesCard, ProfilesInfo } from '../instructions/ProfilesCard.js';
import { Banner } from '../onboarding/ui.js';
import { CardLoading, LoadFailure } from '../reports/ui.js';
import { consoleLocale, SettingsLayout, SettingsPageHeader, settingsCard, settingsShell } from './ui.js';

/**
 * Settings › Target profiles (`/p/:slug/settings/profiles`, #151): manage the
 * project's active and archived target profiles (up to 5 active), separate from
 * the versioned Agent instructions draft.
 */
export function SettingsProfilesPage() {
  const { i18n } = useLingui();
  const locale = consoleLocale(i18n.locale);
  const { slug, isDemo } = useProject();
  const config = useQuery({ ...configQuery(slug), refetchOnMount: 'always' });
  const me = useQuery(meQuery);
  const failure = config.error ?? me.error;
  const retry = () => {
    void config.refetch();
    void me.refetch();
  };

  const state = config.data;
  const published = state?.published ?? null;
  const canEdit = me.data?.role === 'owner' && !isDemo;
  const isMemberReadOnly = me.data !== undefined && me.data !== null && me.data.role !== 'owner';
  const count =
    state === undefined
      ? null
      : (pendingProfilesView(state)?.entries.length ?? splitProfiles(state.profiles).active.length);

  return (
    <SettingsLayout active="profiles">
      <main className={settingsShell}>
        <SettingsPageHeader
          title={
            <span className="inline-flex items-center gap-1.5">
              <Trans>Target profiles</Trans>
              <ProfilesInfo />
            </span>
          }
          subtitle={
            count === null ? (
              <Trans>Groups of stargazers the evaluation agent scores from the published facts.</Trans>
            ) : (
              <Trans>
                Groups of stargazers the evaluation agent scores from the published facts ({count} / 5 active).
              </Trans>
            )
          }
        />

        {isMemberReadOnly ? (
          <Banner kind="info">
            <span>{errorCatalog.forbidden_role.message[locale]}</span>
          </Banner>
        ) : null}

        {failure !== null && state === undefined ? (
          <LoadFailure error={failure} onRetry={retry} />
        ) : state === undefined || me.data === undefined ? (
          <div className={settingsCard}>
            <CardLoading />
          </div>
        ) : published === null ? null : (
          (() => {
            const edited = editableConfig(state.draft ?? published.config);
            return (
              <ProfilesCard
                state={state}
                edited={edited}
                canEdit={canEdit}
                hasUnpublishedFacts={unpublishedKeys(published.config, edited).length > 0}
              />
            );
          })()
        )}
      </main>
    </SettingsLayout>
  );
}
