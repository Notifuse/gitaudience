import { parseRepoFullName } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Input, Tooltip } from 'antd';
import { type FormEvent, useState } from 'react';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { errorText, muted, small } from '../../components/ui.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { useProject } from '../../projects/context.js';
import {
  compareReposPollMs,
  compareReposQuery,
  configQuery,
  refreshCompareRepos,
  SETTINGS_POLL_MS,
} from '../../projects/queries.js';
import { Banner, Spinner } from '../onboarding/ui.js';
import {
  ConfirmDialog,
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
 * Settings › Competing repos (`/p/:slug/settings/competitors`, Réglages v2, fiche 12): add and remove the public
 * repositories compared with the project, with their stars and the stargazers they share with it.
 */
export function SettingsCompetitorsPage() {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const refusal = useRefusal();
  const queryClient = useQueryClient();
  const { slug, project, isDemo } = useProject();
  const me = useQuery(meQuery);
  const canEdit = me.data?.role === 'owner' && !isDemo;

  const compareRepos = useQuery({
    ...compareReposQuery(slug, project.githubAppConnected),
    refetchInterval: (query) => compareReposPollMs(query.state.data, project.githubAppConnected, SETTINGS_POLL_MS),
  });
  const [compareInput, setCompareInput] = useState('');
  const [removeTarget, setRemoveTarget] = useState<{ id: number; fullName: string } | null>(null);
  const addCompare = useMutation({
    mutationFn: (fullName: string) => api.addCompareRepo(slug, fullName),
    onSuccess: async () => {
      setCompareInput('');
      await refreshCompareRepos(queryClient, slug);
    },
  });
  const removeCompare = useMutation({
    mutationFn: (id: number) => api.removeCompareRepo(slug, id),
    onSuccess: () => refreshCompareRepos(queryClient, slug),
  });

  const parsed = parseRepoFullName(compareInput);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (parsed === null || addCompare.isPending) return;
    addCompare.mutate(parsed);
  };
  const items = compareRepos.data?.items ?? [];
  // An import of Consignes waiting for its publication replaces this list (#146).
  const config = useQuery(configQuery(slug));
  const pendingList = config.data?.draft?.pending_compare_repos !== undefined;

  return (
    <SettingsLayout active="competitors">
      <main className={settingsShell}>
        <SettingsPageHeader
          title={<Trans>Compared repos</Trans>}
          subtitle={
            <Trans>
              Public GitHub repositories compared against {project.repoFullName} in Audience overlap and Stargazers.
            </Trans>
          }
        />

        <section className={`${settingsCard} flex flex-col gap-3`}>
          {pendingList ? (
            <Banner kind="info">
              <span className={small} data-testid="pending-compare-repos">
                <Trans>
                  An imported list will replace these repositories when the{' '}
                  <Link to="/p/$slug/settings/instructions" params={{ slug }}>
                    agent instructions
                  </Link>{' '}
                  are published.
                </Trans>
              </span>
            </Banner>
          ) : null}
          {canEdit ? (
            <form onSubmit={submit} className="flex max-w-[560px] flex-wrap gap-2">
              <Input
                className="min-w-[220px] flex-1"
                placeholder="owner/repository"
                aria-label={t`Add a compared repository`}
                value={compareInput}
                onChange={(event) => {
                  setCompareInput(event.target.value);
                  addCompare.reset();
                }}
              />
              <Button
                type="primary"
                htmlType="submit"
                disabled={parsed === null || addCompare.isPending}
                loading={addCompare.isPending}
              >
                <Trans>Add</Trans>
              </Button>
            </form>
          ) : null}

          {addCompare.isError ? (
            <span role="alert" className={errorText}>
              {refusal(addCompare.error)}
            </span>
          ) : null}

          {items.length === 0 ? (
            <span className={`${small} ${muted}`}>
              <Trans>No compared repository added yet.</Trans>
            </span>
          ) : (
            <div className="overflow-x-auto">
              <table className={table}>
                <thead>
                  <tr>
                    <th className={th}>
                      <Trans>Repository</Trans>
                    </th>
                    <th className={`${th} text-right`}>
                      <Trans>Stars</Trans>
                    </th>
                    <th className={`${th} text-right`}>
                      <Tooltip
                        title={t`Your stargazers who also starred this repository, and their share among the star lists read so far.`}
                      >
                        <span className="cursor-help">
                          <Trans>Shared stargazers</Trans>
                        </span>
                      </Tooltip>
                    </th>
                    {canEdit ? <th className={th} /> : null}
                  </tr>
                </thead>
                <tbody>
                  {items.map((repo) => {
                    // Share among the starred lists already read (the base of the overlap, fiche 13).
                    const share =
                      repo.overlap === null || repo.overlap.listsRead === 0
                        ? null
                        : Math.round((100 * repo.overlap.starred) / repo.overlap.listsRead);
                    return (
                      <tr key={repo.id}>
                        <td className={td}>
                          <span className="flex min-w-0 flex-col">
                            <span className="font-medium text-base-content">{repo.fullName}</span>
                            {repo.lookupPending ? (
                              <span className={`inline-flex items-center gap-1.5 ${small} ${muted}`}>
                                <Spinner size={12} />
                                <Trans>Looking up on GitHub…</Trans>
                              </span>
                            ) : repo.description === null ? null : (
                              <span
                                className={`${small} ${muted} block max-w-[460px] truncate`}
                                title={repo.description}
                              >
                                {repo.description}
                              </span>
                            )}
                          </span>
                        </td>
                        <td className={`${td} text-right tabular-nums`}>
                          {repo.stargazerCount === null ? '—' : repo.stargazerCount.toLocaleString(locale)}
                        </td>
                        <td className={`${td} text-right tabular-nums`}>
                          {repo.overlap === null
                            ? '—'
                            : share === null
                              ? repo.overlap.starred.toLocaleString(locale)
                              : `${repo.overlap.starred.toLocaleString(locale)} · ${share}%`}
                        </td>
                        {canEdit ? (
                          <td className={`${td} w-10 text-right`}>
                            <Tooltip title={t`Remove`}>
                              <Button
                                type="text"
                                size="small"
                                aria-label={t`Remove ${repo.fullName}`}
                                icon={<IconTrash />}
                                onClick={() => setRemoveTarget({ id: repo.id, fullName: repo.fullName })}
                              />
                            </Tooltip>
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {removeTarget === null ? null : (
          <ConfirmDialog
            title={t`Remove ${removeTarget.fullName}?`}
            lines={[t`This repository will no longer appear in Audience overlap or filters for this project.`]}
            action={t`Remove`}
            onConfirm={() => removeCompare.mutateAsync(removeTarget.id)}
            onClose={() => setRemoveTarget(null)}
          />
        )}
      </main>
    </SettingsLayout>
  );
}

function IconTrash() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
