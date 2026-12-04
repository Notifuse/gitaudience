import { REAL_GITHUB_ID_LIMIT } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button, Input, Modal } from 'antd';
import { useEffect, useState } from 'react';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { errorText, h2, muted, small } from '../../components/ui.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { LimitGaugeCard } from '../../limit/LimitGaugeCard.js';
import { useProject } from '../../projects/context.js';
import { projectsQuery, refreshProject, SETTINGS_POLL_MS } from '../../projects/queries.js';
import { type SyncRequest, syncRequestPending } from '../../settings/requests.js';
import { projectLastSync, syncDate } from '../../settings/settings.js';
import { Banner } from '../onboarding/ui.js';
import { SettingsBoxTitle, SettingsLayout, SettingsPageHeader, settingsCard, settingsShell, useRefusal } from './ui.js';

/**
 * Settings › General (`/p/:slug/settings/general`, Réglages v2, fiches 22 & 25): the repository in one line
 * (link, stars, last sync, Sync now), the enrichment limit, and the deletion of the project in a danger zone.
 */
export function SettingsGeneralPage() {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const refusal = useRefusal();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { slug, project, isDemo } = useProject();
  const me = useQuery(meQuery);
  const isOwner = me.data?.role === 'owner';

  const [syncReq, setSyncReq] = useState<SyncRequest | null>(null);
  const syncNow = useMutation({
    mutationFn: () => api.syncProject(slug),
    onSuccess: () => {
      setSyncReq({ before: project.lastRun?.startedAt ?? null, at: Date.now() });
      void refreshProject(queryClient, slug);
    },
  });
  const syncWaiting = syncReq !== null && syncRequestPending(syncReq, project, Date.now());
  const syncRunning = project.lastRun?.status === 'running' || syncWaiting;

  useEffect(() => {
    if (!syncRunning) return;
    const timer = setInterval(() => void refreshProject(queryClient, slug), SETTINGS_POLL_MS);
    return () => clearInterval(timer);
  }, [syncRunning, queryClient, slug]);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteSlug, setDeleteSlug] = useState('');
  const deleteProject = useMutation({
    mutationFn: () => api.deleteProject(slug, deleteSlug.trim()),
    onSuccess: async () => {
      setDeleteOpen(false);
      await queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      await navigate({ to: '/' });
    },
  });

  const last = projectLastSync(project.lastRun);
  const lastSyncLabel = () => {
    if (isDemo) return t`Demo regenerated nightly`;
    switch (last.kind) {
      case 'not_yet':
        return t`Not synced yet`;
      case 'running':
        return t`Sync running (${last.read.toLocaleString(locale)} read)…`;
      case 'failed':
        return t`Failed (${syncDate(last.at, locale, Date.now())})`;
      case 'incomplete':
        return t`Incomplete (${syncDate(last.at, locale, Date.now())}, ${last.read.toLocaleString(locale)} read)`;
      case 'complete': {
        const when = syncDate(last.at, locale, Date.now());
        return t`Synced ${when}`;
      }
    }
  };
  const stars = project.stargazerCountApi === null ? null : project.stargazerCountApi.toLocaleString(locale);
  const syncText = lastSyncLabel();

  return (
    <SettingsLayout active="general">
      <main className={settingsShell}>
        <SettingsPageHeader title={<Trans context="settings">General</Trans>} />

        <section className={`${settingsCard} flex flex-col gap-3`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span
                aria-hidden="true"
                className="inline-flex h-9 w-9 flex-none items-center justify-center rounded-field bg-menu-hover"
              >
                <IconGithub />
              </span>
              <div className="flex min-w-0 flex-col gap-0.5">
                {project.repoGithubId >= REAL_GITHUB_ID_LIMIT ? (
                  <span className="text-title font-semibold text-base-content [overflow-wrap:anywhere]">
                    {project.repoFullName}
                  </span>
                ) : (
                  <a
                    href={`https://github.com/${project.repoFullName}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-title font-semibold text-base-content no-underline [overflow-wrap:anywhere] hover:text-primary-text hover:underline"
                  >
                    {project.repoFullName} ↗
                  </a>
                )}
                <span className={`${small} ${muted}`}>
                  {stars === null ? (
                    syncText
                  ) : (
                    <Trans>
                      {stars} stars on GitHub · {syncText}
                    </Trans>
                  )}
                </span>
              </div>
            </div>
            {isOwner && !isDemo ? (
              <Button
                disabled={syncRunning || !project.githubAppConnected || syncNow.isPending}
                loading={syncNow.isPending}
                onClick={() => syncNow.mutate()}
              >
                {syncRunning ? <Trans>Syncing…</Trans> : <Trans>Sync now</Trans>}
              </Button>
            ) : null}
          </div>

          {!project.githubAppConnected && !isDemo ? (
            <Banner kind="warn">
              <span className={small}>
                <Trans>
                  The GitHub App for {project.repoOwnerLogin} is disconnected. Automatic sync is paused until you
                  reconnect it in{' '}
                  <Link to="/p/$slug/settings/github" params={{ slug }} className="font-medium underline">
                    Settings › GitHub Apps
                  </Link>
                  .
                </Trans>
              </span>
            </Banner>
          ) : null}

          {syncNow.isError ? (
            <span role="alert" className={errorText}>
              {refusal(syncNow.error)}
            </span>
          ) : null}
        </section>

        <LimitGaugeCard slug={slug} limit={project.limit} isDemo={isDemo} />

        {isOwner && !isDemo ? (
          <section className="box-border flex flex-wrap items-center justify-between gap-3 rounded-box border border-solid border-error bg-base-100 px-4 py-3.5">
            <SettingsBoxTitle
              title={
                <span className="text-error-content">
                  <Trans>Delete this project</Trans>
                </span>
              }
              description={
                <Trans>
                  Permanently deletes all stargazers, enrichments, reports, instructions and tokens of{' '}
                  {project.repoFullName}.
                </Trans>
              }
            />
            <Button
              danger
              onClick={() => {
                setDeleteSlug('');
                deleteProject.reset();
                setDeleteOpen(true);
              }}
            >
              <Trans>Delete project…</Trans>
            </Button>
          </section>
        ) : null}

        <Modal
          open={deleteOpen}
          width={480}
          title={
            <h2 className={h2}>
              <Trans>Delete project {project.repoFullName}</Trans>
            </h2>
          }
          onCancel={() => setDeleteOpen(false)}
          footer={null}
          destroyOnHidden
        >
          <div className="flex flex-col gap-3.5">
            <span className={muted}>
              <Trans>This action is irreversible. Type the project slug “{slug}” to confirm deletion.</Trans>
            </span>
            <Input
              placeholder={slug}
              aria-label={t`Project slug confirmation`}
              value={deleteSlug}
              onChange={(event) => {
                setDeleteSlug(event.target.value);
                deleteProject.reset();
              }}
            />
            {deleteProject.isError ? (
              <span role="alert" className={errorText}>
                {refusal(deleteProject.error)}
              </span>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button onClick={() => setDeleteOpen(false)}>
                <Trans>Cancel</Trans>
              </Button>
              <Button
                type="primary"
                danger
                disabled={deleteSlug.trim() !== slug || deleteProject.isPending}
                loading={deleteProject.isPending}
                onClick={() => deleteProject.mutate()}
              >
                <Trans>Delete permanently</Trans>
              </Button>
            </div>
          </div>
        </Modal>
      </main>
    </SettingsLayout>
  );
}

function IconGithub() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="text-base-content">
      <path
        fill="currentColor"
        d="M12 2a10 10 0 0 0-3.2 19.5c.5.1.7-.2.7-.5v-1.7c-2.8.6-3.4-1.3-3.4-1.3-.4-1.2-1.1-1.5-1.1-1.5-.9-.6.1-.6.1-.6 1 .1 1.5 1 1.5 1 .9 1.6 2.4 1.1 3 .9.1-.7.4-1.1.6-1.4-2.2-.3-4.6-1.1-4.6-5 0-1.1.4-2 1-2.7-.1-.3-.4-1.3.1-2.7 0 0 .8-.3 2.8 1a9.5 9.5 0 0 1 5 0c1.9-1.3 2.8-1 2.8-1 .5 1.4.2 2.4.1 2.7.6.7 1 1.6 1 2.7 0 3.9-2.4 4.7-4.6 5 .4.3.7.9.7 1.9V21c0 .3.2.6.7.5A10 10 0 0 0 12 2z"
      />
    </svg>
  );
}
