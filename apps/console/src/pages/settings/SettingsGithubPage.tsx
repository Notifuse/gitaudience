import type { GithubAppItemView, GithubOwnerType, MemberRole } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button, Input, Radio, Skeleton } from 'antd';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { errorText, muted, pillErr, pillInfo, pillNeutral, pillOk, pillWarn, small } from '../../components/ui.js';
import { appAccountOf, forgetIntendedRepo, rememberIntendedRepo } from '../../github/appAccount.js';
import { forgetInstallPending, installedReturn, rememberInstallPending } from '../../github/installPending.js';
import { goToGithubInstall } from '../../github/installReturn.js';
import { aboutQuery, githubAppsQuery, projectsQuery } from '../../projects/queries.js';
import { isDemoMode } from '../../projects/tabs.js';
import { Banner, Spinner } from '../onboarding/ui.js';
import {
  ConfirmDialog,
  SettingsBoxTitle,
  SettingsLayout,
  SettingsPageHeader,
  settingsCard,
  settingsShell,
  table,
  td,
  th,
  useRefusal,
} from './ui.js';

/**
 * No App yet (fiche 22, T22.18): an owner can connect one with the form below;
 * a member cannot, and reads that an owner must create it.
 */
export function GithubAppsEmpty({ memberRole }: { memberRole: MemberRole }) {
  return (
    <span className={`${small} ${muted}`}>
      {memberRole === 'owner' ? (
        <Trans>No GitHub App connected yet.</Trans>
      ) : (
        <Trans>No GitHub App yet: an owner must create it.</Trans>
      )}
    </span>
  );
}

/**
 * Instance Settings › GitHub Apps (`/settings/github`, fiche 11 & 22):
 * Lists all connected private GitHub Apps (one per organization or personal
 * account), their installations and attached projects, lets owners connect
 * another account (`return_to: '/settings/github'`) or disconnect an App.
 */
export function SettingsGithubPage({ installed, error }: { installed?: unknown; error?: string }) {
  const { t } = useLingui();
  const refusal = useRefusal();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const me = useQuery(meQuery);
  const about = useQuery(aboutQuery);
  const appsRead = useQuery(githubAppsQuery);
  const isOwner = me.data?.role === 'owner';
  const isDemo = isDemoMode(null, about.data);

  const [repoInput, setRepoInput] = useState('');
  const [ownerType, setOwnerType] = useState<GithubOwnerType>('organization');
  const [disconnectTarget, setDisconnectTarget] = useState<GithubAppItemView | null>(null);
  const [manifestPayload, setManifestPayload] = useState<{ action: string; manifest: string } | null>(null);
  const manifestFormRef = useRef<HTMLFormElement>(null);

  const isInstalled = installedReturn(installed);
  useEffect(() => {
    if (appsRead.data === undefined) return;
    const readyWithoutInstall = appsRead.data.apps.some(
      (app) => app.status === 'ready' && app.installations.length === 0,
    );
    if (isInstalled && readyWithoutInstall) rememberInstallPending(new Date());
    else if (!readyWithoutInstall) forgetInstallPending();
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('installed')) {
      void navigate({
        to: '/settings/github',
        search: error !== undefined && error !== '' ? { error } : {},
        replace: true,
      });
    }
  }, [appsRead.data, isInstalled, error, navigate]);

  useEffect(() => {
    if (manifestPayload !== null) manifestFormRef.current?.submit();
  }, [manifestPayload]);

  const createManifest = useMutation({
    mutationFn: (input: { owner_login: string; owner_type: GithubOwnerType }) =>
      api.manifestForm({ ...input, return_to: '/settings/github' }),
    onSuccess: (form) => setManifestPayload(form),
  });

  const disconnect = useMutation({
    mutationFn: (id: number) => api.disconnectGithubApp(id),
    onSuccess: async () => {
      forgetIntendedRepo();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: githubAppsQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey }),
        queryClient.invalidateQueries({ queryKey: ['v17', 'project'] }),
      ]);
    },
  });

  const parsedAccount = appAccountOf(repoInput);
  const submitConnect = (event: FormEvent) => {
    event.preventDefault();
    if (parsedAccount === null || createManifest.isPending) return;
    rememberIntendedRepo({ repo: parsedAccount.repo, personal: ownerType === 'user' });
    createManifest.mutate({ owner_login: parsedAccount.owner, owner_type: ownerType });
  };

  const apps = appsRead.data?.apps ?? [];

  return (
    <SettingsLayout active="github">
      <main className={settingsShell}>
        <SettingsPageHeader
          title={<Trans>GitHub Apps</Trans>}
          subtitle={
            <Trans>
              One private GitHub App per organization or personal GitHub account. Multiple projects on the same account
              share the same App and API rate-limit budget.
            </Trans>
          }
        />

        {isDemo ? (
          <Banner kind="info">
            <span className={small}>
              <Trans>Demo: no GitHub App is installed.</Trans>
            </span>
          </Banner>
        ) : null}

        {error !== undefined && error !== '' ? (
          <Banner kind="warn">
            <span className={small}>
              <Trans>GitHub returned an error while connecting the App ({error}).</Trans>
            </span>
          </Banner>
        ) : null}

        <section className={`${settingsCard} flex flex-col gap-3.5`}>
          {appsRead.isPending ? (
            <Skeleton active />
          ) : apps.length === 0 ? (
            <GithubAppsEmpty memberRole={me.data?.role ?? 'owner'} />
          ) : (
            <div className="overflow-x-auto rounded-box bg-base-200">
              <table className={table}>
                <thead>
                  <tr>
                    <th className={th}>
                      <Trans>GitHub account</Trans>
                    </th>
                    <th className={th}>
                      <Trans>Status</Trans>
                    </th>
                    <th className={th}>
                      <Trans>Attached projects</Trans>
                    </th>
                    <th className={th} />
                  </tr>
                </thead>
                <tbody>
                  {apps.map((app) => (
                    <tr key={app.id}>
                      <td className={td}>
                        <span className="flex flex-col gap-0.5">
                          <span className="font-medium text-base-content">{app.ownerLogin}</span>
                          <span className={`${small} ${muted}`}>
                            {app.ownerType === 'organization' ? (
                              <Trans>Organization</Trans>
                            ) : (
                              <Trans>Personal account</Trans>
                            )}
                          </span>
                        </span>
                      </td>
                      <td className={td}>
                        <span className="flex flex-wrap items-center gap-1.5">
                          {app.status === 'ready' ? (
                            app.installations.length > 0 ? (
                              <span className={pillOk}>
                                <Trans>Connected</Trans>
                              </span>
                            ) : (
                              <span className={pillWarn}>
                                <Trans>Not installed</Trans>
                              </span>
                            )
                          ) : app.status === 'exchanging' ? (
                            <span className={pillInfo}>
                              <Spinner size={10} /> <Trans>Creating…</Trans>
                            </span>
                          ) : (
                            <span className={pillErr}>
                              <Trans>Failed</Trans>
                            </span>
                          )}
                          {app.alerts.length > 0 ? (
                            <span className={pillWarn}>
                              <Plural value={app.alerts.length} one="# alert" other="# alerts" />
                            </span>
                          ) : null}
                        </span>
                      </td>
                      <td className={td}>
                        {app.projects.length === 0 ? (
                          <span className={`${small} ${muted}`}>
                            <Plural value={app.projectCount} _0="None" one="# project" other="# projects" />
                          </span>
                        ) : (
                          <span className="flex flex-wrap gap-1.5">
                            {app.projects.map((project) => (
                              <Link
                                key={project.id}
                                to="/p/$slug"
                                params={{ slug: project.slug }}
                                className={`${pillNeutral} no-underline hover:underline`}
                              >
                                {project.repoFullName}
                              </Link>
                            ))}
                          </span>
                        )}
                      </td>
                      <td className={`${td} text-right`}>
                        <span className="inline-flex flex-wrap justify-end gap-2">
                          {app.status === 'ready' && app.installations.length === 0 ? (
                            <Button
                              size="small"
                              type="primary"
                              href={app.installUrl}
                              onClick={(event) => {
                                event.preventDefault();
                                void goToGithubInstall(app.installUrl, '/settings/github');
                              }}
                              className="no-underline hover:no-underline"
                            >
                              <Trans>Install on GitHub</Trans>
                            </Button>
                          ) : app.status === 'ready' ? (
                            <Button
                              size="small"
                              href={app.htmlUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="no-underline hover:no-underline"
                            >
                              <Trans>Manage on GitHub</Trans>
                            </Button>
                          ) : null}
                          {isOwner && !isDemo ? (
                            <Button size="small" danger onClick={() => setDisconnectTarget(app)}>
                              <Trans>Disconnect</Trans>
                            </Button>
                          ) : null}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {isOwner && !isDemo ? (
          <section className={`${settingsCard} flex flex-col gap-3.5`}>
            <SettingsBoxTitle
              title={<Trans>Connect a GitHub account</Trans>}
              description={<Trans>Create a private GitHub App for an organization or personal account.</Trans>}
            />

            <form onSubmit={submitConnect} className="flex max-w-[540px] flex-col gap-3">
              <Radio.Group
                value={ownerType}
                onChange={(event) => setOwnerType(event.target.value as GithubOwnerType)}
                options={[
                  { value: 'organization', label: t`GitHub organization` },
                  { value: 'user', label: t`Personal GitHub account` },
                ]}
              />
              <div className="flex flex-wrap gap-2">
                <Input
                  className="min-w-[240px] flex-1"
                  placeholder="owner/repository"
                  aria-label={t`Repository in this GitHub account`}
                  value={repoInput}
                  onChange={(event) => {
                    setRepoInput(event.target.value);
                    createManifest.reset();
                  }}
                />
                <Button
                  type="primary"
                  htmlType="submit"
                  disabled={parsedAccount === null || createManifest.isPending}
                  loading={createManifest.isPending}
                >
                  <Trans>Connect on GitHub</Trans>
                </Button>
              </div>
              {createManifest.isError ? (
                <span role="alert" className={errorText}>
                  {refusal(createManifest.error)}
                </span>
              ) : null}
            </form>
          </section>
        ) : null}

        {disconnectTarget === null ? null : (
          <ConfirmDialog
            title={t`Disconnect GitHub App for ${disconnectTarget.ownerLogin}?`}
            lines={[
              disconnectTarget.projects.length > 0
                ? t`Automatic sync will pause for ${disconnectTarget.projects.map((p) => p.repoFullName).join(', ')}. Existing data is kept.`
                : t`The App credentials will be removed from this instance.`,
              t`You can also uninstall or delete the App on GitHub.`,
            ]}
            action={t`Disconnect`}
            onConfirm={() => disconnect.mutateAsync(disconnectTarget.id)}
            onClose={() => setDisconnectTarget(null)}
          />
        )}

        <form
          ref={manifestFormRef}
          method="post"
          action={manifestPayload?.action ?? ''}
          className="hidden"
          aria-hidden="true"
        >
          <input type="hidden" name="manifest" value={manifestPayload?.manifest ?? ''} />
        </form>
      </main>
    </SettingsLayout>
  );
}
