import { parseRepoFullName } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Input, Popconfirm } from 'antd';
import { type FormEvent, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { compareReposQuery, refreshCompareRepos } from '../../projects/queries.js';
import { box, errorText, h1, h2, muted, Spinner, small, tag } from './ui.js';

/**
 * Step 3 of project onboarding (fiche 21): review/add/remove competing
 * comparison repositories (`compare_repos`). Repos imported in step 2 appear
 * here automatically while `github.repo_lookup` resolves their metadata.
 */
export function CompetitorsStep({
  slug,
  appConnected,
  repoFullName,
  onPrevious,
  onContinue,
  advancing,
}: {
  slug: string;
  appConnected: boolean;
  repoFullName: string;
  onPrevious?: () => void;
  onContinue: () => void;
  advancing: boolean;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const queryClient = useQueryClient();
  const list = useQuery(compareReposQuery(slug, appConnected));
  const [typed, setTyped] = useState('');
  const [invalidInput, setInvalidInput] = useState(false);

  const add = useMutation({
    mutationFn: (fullName: string) => api.addCompareRepo(slug, fullName),
    onSuccess: async () => {
      setTyped('');
      setInvalidInput(false);
      await refreshCompareRepos(queryClient, slug);
    },
  });

  const remove = useMutation({
    mutationFn: (id: number) => api.removeCompareRepo(slug, id),
    onSuccess: () => refreshCompareRepos(queryClient, slug),
  });

  const parsed = parseRepoFullName(typed);
  const items = list.data?.items ?? [];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (add.isPending || typed.trim() === '') return;
    if (parsed === null) {
      setInvalidInput(true);
      return;
    }
    setInvalidInput(false);
    add.mutate(parsed);
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Compared repos</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            Compare the audience of {repoFullName} with competing or complementary public GitHub repositories. You can
            add or remove them at any time in Settings.
          </Trans>
        </span>
      </div>

      <section className={`${box} gap-4`}>
        <h2 className={h2}>
          <Trans>Add a repository to compare</Trans>
        </h2>
        <form onSubmit={submit} className="flex flex-wrap gap-2">
          <Input
            className="min-w-[240px] flex-1"
            placeholder={t`owner/repository`}
            aria-label={t`Repository to compare`}
            aria-invalid={invalidInput}
            status={invalidInput ? 'error' : undefined}
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
              setInvalidInput(false);
              add.reset();
            }}
          />
          <Button
            type="primary"
            htmlType="submit"
            disabled={typed.trim() === '' || add.isPending}
            loading={add.isPending}
          >
            <Trans>Add</Trans>
          </Button>
        </form>
        {invalidInput ? (
          <span role="alert" className={errorText}>
            <Trans>Enter owner/name or the GitHub address of the repository.</Trans>
          </span>
        ) : null}
        {add.isError ? (
          <span role="alert" className={errorText}>
            {errorMessage(add.error, locale) ?? t`Could not add this repository.`}
          </span>
        ) : null}

        {items.length === 0 ? (
          <span className={`${small} ${muted}`}>
            <Trans>No compared repository added yet (optional).</Trans>
          </span>
        ) : (
          <div className="flex max-h-[360px] flex-col divide-y divide-dotted divide-base-content/5 overflow-y-auto rounded-box bg-base-200">
            {items.map((repo) => (
              <div key={repo.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="font-medium text-base-content">{repo.fullName}</span>
                  {repo.lookupPending ? (
                    <span className={`inline-flex items-center gap-1.5 ${small} ${muted}`}>
                      <Spinner size={12} />
                      <Trans>Looking up on GitHub…</Trans>
                    </span>
                  ) : repo.description === null ? null : (
                    <span className={`${small} ${muted} truncate`}>{repo.description}</span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {repo.stargazerCount === null ? null : (
                    <span className={tag}>★ {repo.stargazerCount.toLocaleString(locale)}</span>
                  )}
                  <Popconfirm
                    placement="bottomRight"
                    title={t`Remove ${repo.fullName}?`}
                    okText={t`Remove`}
                    okButtonProps={{ danger: true }}
                    cancelText={t`Cancel`}
                    onConfirm={() => remove.mutateAsync(repo.id).catch(() => undefined)}
                  >
                    <Button size="small" aria-label={t`Remove ${repo.fullName}`} disabled={remove.isPending}>
                      <Trans>Remove</Trans>
                    </Button>
                  </Popconfirm>
                </span>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="flex items-center justify-between gap-2 pt-1">
        {onPrevious === undefined ? (
          <span />
        ) : (
          <Button onClick={onPrevious}>
            <Trans>Previous</Trans>
          </Button>
        )}
        <Button type="primary" loading={advancing} onClick={onContinue}>
          {items.length === 0 ? <Trans>Skip this step</Trans> : <Trans>Continue</Trans>}
        </Button>
      </div>
    </div>
  );
}
