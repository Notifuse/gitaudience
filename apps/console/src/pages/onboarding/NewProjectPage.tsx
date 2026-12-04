import { type ErrorCode, errorCatalog, type GithubOwnerType, ONBOARDING_DONE } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button, Input, Radio, Skeleton } from 'antd';
import { type FormEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery, persistMemberLocale } from '../../auth/session.js';
import { appAccountOf, forgetIntendedRepo, intendedRepo, rememberIntendedRepo } from '../../github/appAccount.js';
import {
  forgetInstallPending,
  installedReturn,
  installPending,
  rememberInstallPending,
} from '../../github/installPending.js';
import { goToGithubInstall } from '../../github/installReturn.js';
import { type ConsoleLocale, normalizeConsoleLocale } from '../../i18n/locale.js';
import {
  AppsRefreshController,
  type AppsRefreshState,
  allGrantedRepos,
  appsRefreshSnapshot,
  filterGrantedRepos,
  intendedRepoNotice,
  orderGrantedRepos,
  repoEligibility,
  showsRepoFilter,
  usableInstallations,
} from '../../onboarding/grantedRepos.js';
import { githubAppsQuery, projectsQuery } from '../../projects/queries.js';
import { projectShortName } from '../../projects/tabs.js';
import {
  Banner,
  box,
  errorText,
  h1,
  h2,
  muted,
  mutedSoft,
  option,
  Spinner,
  small,
  tag,
  tagGold,
  WizardChrome,
} from './ui.js';

/**
 * Step 1 (`/projects/new`, maquette `E-Projet-Nouveau`, fiches 11, 21 & 24):
 * - Multi-App GitHub connection (organization or personal account, `return_to: '/projects/new'`).
 * - Single public repository picker across all connected GitHub Apps, flagging
 *   private repos and already-created projects (`T21.14`).
 * - Creates the project via `POST /api/projects` and redirects to `/p/:slug/onboarding` (step 2).
 */
export function NewProjectPage({ installed, error }: { installed?: unknown; error?: string }) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const me = useQuery(meQuery);
  const appsRead = useQuery(githubAppsQuery);
  const projectsRead = useQuery(projectsQuery);

  const [selectedFullName, setSelectedFullName] = useState<string>('');
  const [filterText, setFilterText] = useState('');
  const [showConnectForm, setShowConnectForm] = useState(false);
  // Step 1 folds once step 2 (install the App) is available; it can be reopened.
  const [connectExpanded, setConnectExpanded] = useState(false);
  // Install button shows a loader from the click until the installation is read back.
  const [installClicked, setInstallClicked] = useState<number | null>(null);
  // After any return from GitHub (install, add or remove repos), poll the Apps for up to 20 s:
  // the worker reads the new installation a few seconds after the callback.
  const [refreshingUntil, setRefreshingUntil] = useState<number | null>(null);
  const snapshotAtReturn = useRef<string | null>(null);
  const [refreshState, setRefreshState] = useState<AppsRefreshState>({ status: 'idle', error: null });
  const refreshControllerRef = useRef<AppsRefreshController | null>(null);
  const refetchAppsRef = useRef(appsRead.refetch);
  refetchAppsRef.current = appsRead.refetch;
  const [repoInput, setRepoInput] = useState(() => intendedRepo()?.repo ?? '');
  const [repoInvalid, setRepoInvalid] = useState(false);
  const [pendingInstall, setPendingInstall] = useState(() => installPending(new Date()));
  const [ownerType, setOwnerType] = useState<GithubOwnerType>(() =>
    intendedRepo()?.personal === true ? 'user' : 'organization',
  );
  const manifestFormRef = useRef<HTMLFormElement>(null);
  const [manifestPayload, setManifestPayload] = useState<{ action: string; manifest: string } | null>(null);

  const isInstalledReturn = installedReturn(installed);
  const apps = appsRead.data?.apps ?? [];
  const projects = projectsRead.data?.projects ?? [];
  const existingIds = useMemo(() => new Set(projects.map((project) => project.repoGithubId)), [projects]);
  const readyApps = apps.filter((app) => app.status === 'ready');
  const exchangingApps = apps.filter((app) => app.status === 'exchanging');
  const failedApps = apps.filter((app) => app.status === 'failed');
  const creating = exchangingApps.length > 0;
  // A creation still `exchanging` after 10 min: a neutral message offers to check again (no endless loader).
  const [creationStalled, setCreationStalled] = useState(false);
  useEffect(() => {
    if (!creating) {
      setCreationStalled(false);
      return;
    }
    const timer = setTimeout(() => setCreationStalled(true), 10 * 60_000);
    return () => clearTimeout(timer);
  }, [creating]);
  // Back from GitHub with the browser's back button (page restored from the cache): the buttons work again.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setManifestPayload(null);
      setInstallClicked(null);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);
  const granted = useMemo(() => allGrantedRepos(apps), [apps]);
  const hasReadyWithoutInstall = readyApps.some((app) => app.installations.length === 0);
  const installSnapshot = useMemo(() => appsRefreshSnapshot(apps, existingIds), [apps, existingIds]);

  // Manual « Refresh from GitHub » polling window (20 s, stops cleanly on unmount).
  useEffect(() => {
    const controller = new AppsRefreshController({
      requestRefresh: () => api.refreshGithubApps(),
      pollApps: async () => {
        const result = await refetchAppsRef.current();
        if (result.error !== null) throw result.error;
      },
      onChange: setRefreshState,
    });
    refreshControllerRef.current = controller;
    return () => {
      controller.dispose();
      refreshControllerRef.current = null;
    };
  }, []);

  // T21.13: handle `?installed=1` / `?installed=0`, stripping `installed` from the URL
  // while preserving `error`, and only setting `installPending` when a ready App has no installation yet.
  useEffect(() => {
    if (appsRead.data === undefined) return;
    if (isInstalledReturn && readyApps.length > 0) {
      snapshotAtReturn.current = installSnapshot;
      setRefreshingUntil(Date.now() + 20_000);
    }
    if (isInstalledReturn && hasReadyWithoutInstall) {
      rememberInstallPending(new Date());
      setPendingInstall(true);
    } else if (!hasReadyWithoutInstall) {
      forgetInstallPending();
      setPendingInstall(false);
    }
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('installed')) {
      void navigate({
        to: '/projects/new',
        search: error !== undefined && error !== '' ? { error } : {},
        replace: true,
      });
    }
  }, [appsRead.data, isInstalledReturn, readyApps.length, hasReadyWithoutInstall, installSnapshot, error, navigate]);

  // Refresh window: poll silently every 2 s (up to 20 s) after returning from GitHub until installations/usable/repos change,
  // independent of the « Reading your GitHub App installation… » loader (so « Fix the installation » still refreshes).
  useEffect(() => {
    if (refreshingUntil === null) return;
    if (snapshotAtReturn.current !== null && installSnapshot !== snapshotAtReturn.current) {
      setRefreshingUntil(null);
      return;
    }
    const timer = setInterval(() => {
      if (Date.now() > refreshingUntil) setRefreshingUntil(null);
      else void appsRead.refetch();
    }, 2_000);
    return () => clearInterval(timer);
  }, [refreshingUntil, installSnapshot, appsRead]);

  const pinnedNames = useMemo(() => {
    const wanted = intendedRepo()?.repo;
    return wanted === undefined ? new Set<string>() : new Set([wanted.toLowerCase()]);
  }, []);

  const ordered = useMemo(() => orderGrantedRepos(granted, pinnedNames), [granted, pinnedNames]);
  const visibleRepos = useMemo(() => filterGrantedRepos(ordered, filterText), [ordered, filterText]);
  const hasReadableInstallation = useMemo(
    () =>
      readyApps.some((app) =>
        app.installations.some((inst) => inst.repositorySelection === 'selected' && !inst.suspended),
      ),
    [readyApps],
  );
  const intendedNotice = useMemo(
    () => intendedRepoNotice(intendedRepo()?.repo, ordered, existingIds, hasReadableInstallation),
    [ordered, existingIds, hasReadableInstallation],
  );

  // Pre-select intended repo if available, or the only available public repo; clear selection if it becomes ineligible.
  useEffect(() => {
    const available = ordered.filter((repo) => repoEligibility(repo, existingIds) === 'available');
    if (selectedFullName !== '') {
      if (!available.some((repo) => repo.fullName === selectedFullName)) {
        setSelectedFullName('');
      }
      return;
    }
    const intended = intendedRepo()?.repo.toLowerCase();
    const matched =
      intended === undefined ? undefined : available.find((repo) => repo.fullName.toLowerCase() === intended);
    if (matched !== undefined) setSelectedFullName(matched.fullName);
    else if (available.length === 1 && available[0] !== undefined) setSelectedFullName(available[0].fullName);
  }, [ordered, existingIds, selectedFullName]);

  useEffect(() => {
    if (manifestPayload !== null) manifestFormRef.current?.submit();
  }, [manifestPayload]);

  const createManifest = useMutation({
    mutationFn: (input: { owner_login: string; owner_type: GithubOwnerType }) =>
      api.manifestForm({ ...input, return_to: '/projects/new' }),
    onSuccess: (form) => {
      setManifestPayload(form);
    },
  });

  const createProject = useMutation({
    mutationFn: (fullName: string) => api.createProject(fullName),
    onSuccess: async (project) => {
      forgetIntendedRepo();
      await queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      await navigate({ to: '/p/$slug/onboarding', params: { slug: project.slug } });
    },
  });

  const logout = useMutation({
    mutationFn: api.logout,
    onSettled: async () => {
      queryClient.clear();
      await navigate({ to: '/login' });
    },
  });

  const notOwner = me.data !== undefined && (me.data === null || me.data.role !== 'owner');
  const redirectedHome = useRef(false);
  useEffect(() => {
    if (!notOwner || redirectedHome.current) return;
    redirectedHome.current = true;
    void navigate({ to: '/', replace: true });
  }, [notOwner, navigate]);
  if (notOwner) return null;

  const finished = projects.find((project) => project.onboardingStep >= ONBOARDING_DONE) ?? null;
  const returnTarget =
    finished === null ? null : { slug: finished.slug, name: projectShortName(finished.repoFullName) };
  const parsedAccount = appAccountOf(repoInput);
  const waitingInstallation = (pendingInstall || refreshingUntil !== null) && hasReadyWithoutInstall;
  const needsInstallApps = readyApps.filter((app) => app.installations.length === 0);
  const connectFoldable = ordered.length === 0 && needsInstallApps.length > 0;
  const connectCollapsed = connectFoldable && !connectExpanded;
  const unusableInstallApps = readyApps.filter(
    (app) => app.installations.length > 0 && usableInstallations(app.installations).length === 0,
  );

  const creatingNotices = (
    <div className="flex flex-col gap-2">
      {exchangingApps.map((app) => (
        <div key={app.id} className="flex items-center gap-3 rounded-box bg-primary-soft px-4 py-3">
          <Spinner />
          <span className="flex flex-col gap-0.5">
            <span className="font-medium text-base-content">
              <Trans>Creating the GitHub App for {app.ownerLogin}…</Trans>
            </span>
            <span className={`${small} ${muted}`}>
              <Trans>GitHub confirmed the creation; GitAudience is finishing it. This takes a few seconds.</Trans>
            </span>
          </span>
        </div>
      ))}
      {creationStalled ? (
        <span className={`flex flex-wrap items-center gap-2 ${small} ${muted}`}>
          <Trans>This is taking longer than usual.</Trans>
          <Button size="small" onClick={() => void appsRead.refetch()}>
            <Trans>Check again</Trans>
          </Button>
        </span>
      ) : null}
    </div>
  );

  const submitConnect = (event: FormEvent) => {
    event.preventDefault();
    if (createManifest.isPending || manifestPayload !== null || repoInput.trim() === '') return;
    if (parsedAccount === null) {
      setRepoInvalid(true);
      return;
    }
    setRepoInvalid(false);
    rememberIntendedRepo({ repo: parsedAccount.repo, personal: ownerType === 'user' });
    createManifest.mutate({ owner_login: parsedAccount.owner, owner_type: ownerType });
  };

  // Re-reads the installations from GitHub; `label` says which action it follows.
  const refreshButton = (label: ReactNode, emphasis: 'ghost' | 'plain') => (
    <Button
      type={emphasis === 'ghost' ? 'primary' : 'default'}
      ghost={emphasis === 'ghost'}
      size={emphasis === 'ghost' ? 'middle' : 'small'}
      loading={refreshState.status === 'refreshing'}
      disabled={refreshState.status === 'refreshing'}
      onClick={() => void refreshControllerRef.current?.trigger()}
    >
      {refreshState.status === 'refreshing' ? <Trans>Refreshing…</Trans> : label}
    </Button>
  );
  // The refresh sits in the installation blocks; alone only when no block offers it.
  const refreshInBlocks = unusableInstallApps.length > 0 || needsInstallApps.length > 0;

  const refreshFeedback =
    refreshState.error !== null ? (
      <span role="alert" className={errorText}>
        {errorMessage(refreshState.error, locale) ?? t`Could not refresh the repository list. Try again.`}
      </span>
    ) : refreshState.status === 'timed_out' ? (
      <span role="status" className={`${small} ${muted}`}>
        <Trans>The request was submitted. The list may still update; try again shortly if needed.</Trans>
      </span>
    ) : null;

  const intendedNoticeBanner =
    intendedNotice === null ? null : (
      <Banner kind={intendedNotice.kind === 'private' ? 'warn' : 'info'}>
        <span className={small}>
          {intendedNotice.kind === 'private' ? (
            <Trans>{intendedNotice.repo} is private: GitAudience only supports public repositories.</Trans>
          ) : intendedNotice.kind === 'already_project' ? (
            <Trans>A project already follows {intendedNotice.repo}.</Trans>
          ) : intendedNotice.kind === 'no_stargazers' ? (
            <Trans>
              {intendedNotice.repo} has no stargazers yet. Choose a repository with at least one stargazer, or refresh
              the list if it has received one.
            </Trans>
          ) : (
            <Trans>
              {intendedNotice.repo} is not in the granted repositories yet. Add it to the GitHub App installation, or
              pick another repository below.
            </Trans>
          )}
        </span>
      </Banner>
    );

  return (
    <WizardChrome
      activeStep={1}
      openable={[1]}
      returnTarget={returnTarget}
      memberEmail={me.data?.email}
      onLogout={() => logout.mutate()}
      onLocaleChange={(loc) => persistMemberLocale(queryClient, loc)}
    >
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Choose a public GitHub repository</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            One GitAudience project analyses one public GitHub repository. Connect your GitHub account or pick a
            repository already granted to GitAudience.
          </Trans>
        </span>
      </div>

      {error === undefined || error === '' || error === 'github_app_exchange_in_progress' ? null : (
        <Banner kind="warn">
          <span>
            {returnErrorMessage(error, locale) ?? t`GitHub did not finish connecting the App. Try again below.`}
          </span>
        </Banner>
      )}

      {failedApps.map((app) => (
        <Banner key={app.id} kind="warn">
          <span className="font-medium">
            <Trans>GitHub did not create the App.</Trans>
          </span>
          <span className={small}>
            <Trans>
              You must be an owner of the organization {app.ownerLogin}, or a GitHub App manager. Fix your rights on
              GitHub, or create the App on your personal account, then start again.
            </Trans>
          </span>
        </Banner>
      ))}

      {appsRead.isPending || projectsRead.isPending ? (
        <Skeleton active />
      ) : (
        <>
          {waitingInstallation ? (
            <Banner kind="info" icon={<Spinner />}>
              <span>
                <Trans>Reading your GitHub App installation… This can take a few seconds.</Trans>
              </span>
            </Banner>
          ) : null}

          {unusableInstallApps.map((app) => {
            const hasAll = app.installations.some((inst) => inst.repositorySelection === 'all');
            const isSuspended = app.installations.some((inst) => inst.suspended);
            return (
              <Banner key={app.id} kind="warn">
                <span className="font-medium">
                  {hasAll ? (
                    <Trans>The App for {app.ownerLogin} is installed on “All repositories”.</Trans>
                  ) : isSuspended ? (
                    <Trans>The GitHub App installation for {app.ownerLogin} is suspended.</Trans>
                  ) : (
                    <Trans>No repository is granted to the GitHub App for {app.ownerLogin}.</Trans>
                  )}
                </span>
                <span className={small}>
                  <Trans>
                    GitAudience requires “Only select repositories” with at least one public repository selected.
                  </Trans>
                </span>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <Button
                    type="primary"
                    href={app.installUrl}
                    onClick={(event) => {
                      event.preventDefault();
                      void goToGithubInstall(app.installUrl, '/projects/new');
                    }}
                    className="no-underline hover:no-underline"
                  >
                    <Trans>Fix the installation on GitHub</Trans>
                  </Button>
                  {refreshButton(<Trans>I've updated it: refresh</Trans>, 'ghost')}
                </div>
              </Banner>
            );
          })}

          {ordered.length === 0 && readyApps.length > 0 ? (
            <div className="flex flex-col gap-2">
              {refreshInBlocks ? null : (
                <div className="flex flex-wrap items-center gap-2">
                  {refreshButton(<Trans>Refresh from GitHub</Trans>, 'plain')}
                </div>
              )}
              {refreshFeedback}
              {intendedNoticeBanner}
            </div>
          ) : null}

          {creating && ordered.length > 0 ? creatingNotices : null}

          {ordered.length > 0 ? (
            <section className={`${box} gap-4`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex flex-col">
                  <h2 className={h2}>
                    <Trans>Granted repositories</Trans>
                  </h2>
                  <span className={`${small} ${muted}`}>
                    <Trans>Select one public repository to create your project.</Trans>
                  </span>
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {refreshButton(<Trans>Refresh from GitHub</Trans>, 'plain')}
                  <Button size="small" onClick={() => setShowConnectForm((open) => !open)}>
                    {showConnectForm ? <Trans>Hide account form</Trans> : <Trans>Connect another account</Trans>}
                  </Button>
                </div>
              </div>

              {refreshFeedback}

              {intendedNoticeBanner}

              {showsRepoFilter(ordered.length) ? (
                <Input
                  type="search"
                  placeholder={t`Filter repositories…`}
                  aria-label={t`Filter repositories`}
                  value={filterText}
                  onChange={(event) => setFilterText(event.target.value)}
                />
              ) : null}

              <div
                data-testid="granted-repos"
                className={`flex flex-col gap-1.5 ${showsRepoFilter(ordered.length) ? 'max-h-[340px] overflow-y-auto pr-1' : ''}`}
              >
                {visibleRepos.map((repo) => {
                  const eligibility = repoEligibility(repo, existingIds);
                  const disabled = eligibility !== 'available';
                  const checked = selectedFullName === repo.fullName;
                  return (
                    <label
                      key={repo.githubId}
                      className={`${option} ${disabled ? 'cursor-not-allowed opacity-60 hover:bg-base-200' : ''} ${
                        checked ? '!bg-primary-soft' : ''
                      }`}
                    >
                      <input
                        type="radio"
                        name="project-repo"
                        disabled={disabled}
                        checked={checked}
                        onChange={() => {
                          setSelectedFullName(repo.fullName);
                          createProject.reset();
                        }}
                        className="m-0"
                      />
                      <span className="flex min-w-0 flex-col">
                        <span className={checked ? 'font-semibold text-primary-text' : 'font-medium text-base-content'}>
                          {repo.fullName}
                        </span>
                        {repo.description === null || repo.description === '' ? null : (
                          <span className={`${small} ${checked ? mutedSoft : muted} truncate`}>{repo.description}</span>
                        )}
                      </span>
                      <span className="flex items-center gap-2">
                        <span className={`${small} ${checked ? mutedSoft : muted} tabular-nums`}>
                          ★ {repo.stargazerCount.toLocaleString(locale)}
                        </span>
                        {eligibility === 'private' ? (
                          <span className={tagGold}>
                            <Trans>Private (not supported)</Trans>
                          </span>
                        ) : eligibility === 'already_project' ? (
                          <span className={tag}>
                            <Trans>Already a project</Trans>
                          </span>
                        ) : eligibility === 'no_stargazers' ? (
                          <span className={tag}>
                            <Trans>No stargazers</Trans>
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
                {visibleRepos.length === 0 ? (
                  <span className={`${small} ${muted} py-2`}>
                    <Trans>No repository matches this filter.</Trans>
                  </span>
                ) : null}
              </div>

              {createProject.isError ? (
                <span role="alert" className={errorText}>
                  {errorMessage(createProject.error, locale) ?? t`Could not create this project. Try again.`}
                </span>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-3">
                  {readyApps.map((app) => (
                    <a
                      key={app.id}
                      href={app.installUrl}
                      onClick={(event) => {
                        event.preventDefault();
                        void goToGithubInstall(app.installUrl, '/projects/new');
                      }}
                      className="text-caption font-medium text-primary-text hover:underline"
                    >
                      {readyApps.length === 1 ? (
                        <Trans>Add or remove repos on GitHub</Trans>
                      ) : (
                        <Trans>Add or remove repos for {app.ownerLogin} on GitHub</Trans>
                      )}
                    </a>
                  ))}
                </div>
                <Button
                  type="primary"
                  disabled={selectedFullName === '' || createProject.isPending}
                  loading={createProject.isPending}
                  onClick={() => createProject.mutate(selectedFullName)}
                >
                  <Trans>Create project and continue</Trans>
                </Button>
              </div>
            </section>
          ) : null}

          {ordered.length === 0 || showConnectForm ? (
            <form onSubmit={submitConnect} className={`${box} gap-4`}>
              {connectFoldable ? (
                <h2 className={h2}>
                  <button
                    type="button"
                    aria-expanded={!connectCollapsed}
                    onClick={() => setConnectExpanded((open) => !open)}
                    className="flex w-full cursor-pointer items-center justify-between gap-3 border-0 bg-transparent p-0 text-left font-[inherit] text-title font-semibold text-base-content"
                  >
                    <span>
                      1. <Trans>Connect your GitHub account</Trans>
                    </span>
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 24 24"
                      width={22}
                      height={22}
                      className={`shrink-0 text-base-content/70 transition-transform ${connectCollapsed ? '' : 'rotate-90'}`}
                    >
                      <path
                        d="M9 6l6 6-6 6"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </h2>
              ) : null}
              {creating && !showConnectForm ? (
                <div className="flex flex-col gap-3">
                  {connectFoldable ? null : (
                    <h2 className={h2}>
                      1. <Trans>Connect your GitHub account</Trans>
                    </h2>
                  )}
                  {creatingNotices}
                </div>
              ) : connectCollapsed ? null : (
                <>
                  <div className="flex flex-col gap-3">
                    {connectFoldable ? null : (
                      <h2 className={h2}>
                        {ordered.length === 0 ? (
                          <>
                            1. <Trans>Connect your GitHub account</Trans>
                          </>
                        ) : (
                          <Trans>Connect another GitHub account</Trans>
                        )}
                      </h2>
                    )}
                    <Banner kind="info">
                      <span className={small}>
                        <Trans>
                          GitAudience creates one private GitHub App per GitHub organization or user account. GitHub
                          will show that it asks for read and write access to code (Contents): GitHub requires this
                          permission to list the stargazers of a repository. GitAudience only reads and never changes
                          your repositories.
                        </Trans>
                      </span>
                    </Banner>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className={`${small} font-medium text-base-content`}>
                      <Trans>Account type</Trans>
                    </span>
                    <Radio.Group
                      value={ownerType}
                      // antd types the value of a Radio as any: it is one of the options below, GithubOwnerType values.
                      onChange={(event) => setOwnerType(event.target.value as GithubOwnerType)}
                      options={[
                        { value: 'organization', label: t`GitHub organization` },
                        { value: 'user', label: t`Personal GitHub account` },
                      ]}
                    />
                  </div>

                  <div className="flex flex-col gap-1">
                    <label htmlFor="connect-repo-input" className={`${small} font-medium text-base-content`}>
                      <Trans>Public repository (owner/name or GitHub URL)</Trans>
                    </label>
                    <Input
                      id="connect-repo-input"
                      autoFocus={ordered.length === 0}
                      aria-invalid={repoInvalid}
                      status={repoInvalid ? 'error' : undefined}
                      placeholder={t`owner/repository`}
                      value={repoInput}
                      onChange={(event) => {
                        setRepoInput(event.target.value);
                        setRepoInvalid(false);
                        setManifestPayload(null);
                        createManifest.reset();
                      }}
                    />
                    {repoInvalid ? (
                      <span role="alert" className={errorText}>
                        <Trans>Enter owner/name or the GitHub address of the repository.</Trans>
                      </span>
                    ) : parsedAccount === null ? (
                      <span className={`${small} ${muted}`}>
                        <Trans>Enter a repository like acme/orbit or https://github.com/acme/orbit.</Trans>
                      </span>
                    ) : (
                      <span className={`${small} text-primary-text`}>
                        {ownerType === 'organization' ? (
                          <Trans>The private GitHub App will be created in organization {parsedAccount.owner}.</Trans>
                        ) : (
                          <Trans>
                            The private GitHub App will be created on personal account {parsedAccount.owner}.
                          </Trans>
                        )}
                      </span>
                    )}
                  </div>

                  {createManifest.isError ? (
                    <span role="alert" className={errorText}>
                      {errorMessage(createManifest.error, locale) ?? t`Could not start GitHub App creation.`}
                    </span>
                  ) : null}

                  <div className="flex justify-start">
                    <Button
                      type="primary"
                      ghost={ordered.length === 0 && needsInstallApps.length > 0}
                      htmlType="submit"
                      disabled={repoInput.trim() === '' || createManifest.isPending || manifestPayload !== null}
                      loading={createManifest.isPending || manifestPayload !== null}
                    >
                      <Trans>Create GitHub App on GitHub</Trans>
                    </Button>
                  </div>
                </>
              )}
            </form>
          ) : null}

          {exchangingApps.map((app) => (
            <section key={app.id} className={`${box} gap-4`} aria-busy="true">
              <h2 className={h2}>
                {ordered.length === 0 ? '2. ' : null}
                <Trans>Install the GitHub App for {app.ownerLogin}</Trans>
              </h2>
              <span className={`${small} ${muted}`}>
                <Trans>Available as soon as the GitHub App is created.</Trans>
              </span>
              <Button type="primary" loading disabled className="self-start">
                <Trans>Install on GitHub</Trans>
              </Button>
            </section>
          ))}
          {needsInstallApps.map((app) => (
            <section key={app.id} className={`${box} gap-4`}>
              <div className="flex flex-col gap-0.5">
                <h2 className={h2}>
                  {ordered.length === 0 ? '2. ' : null}
                  <Trans>Install the GitHub App for {app.ownerLogin}</Trans>
                </h2>
              </div>
              <Banner kind="info">
                <span>
                  <Trans>
                    Grant access to “Only select repositories” and pick the public repository you want to analyse.
                  </Trans>
                </span>
              </Banner>
              <div className="flex flex-wrap items-center gap-2">
                {installClicked === app.id ? (
                  <Button type="primary" loading aria-busy="true">
                    <Trans>Install on GitHub</Trans>
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    href={app.installUrl}
                    icon={
                      waitingInstallation ? (
                        <span
                          aria-hidden="true"
                          className="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-solid border-primary-content/35 border-t-primary-content motion-reduce:animate-none"
                        />
                      ) : undefined
                    }
                    onClick={(event) => {
                      event.preventDefault();
                      setInstallClicked(app.id);
                      void goToGithubInstall(app.installUrl, '/projects/new');
                    }}
                    className="no-underline hover:no-underline"
                  >
                    <Trans>Install on GitHub</Trans>
                  </Button>
                )}
                {refreshButton(<Trans>I've installed it: refresh</Trans>, 'ghost')}
              </div>
            </section>
          ))}
        </>
      )}

      {/* Hidden POST form required by GitHub App Manifest flow */}
      <form
        ref={manifestFormRef}
        method="post"
        action={manifestPayload?.action ?? ''}
        className="hidden"
        aria-hidden="true"
      >
        <input type="hidden" name="manifest" value={manifestPayload?.manifest ?? ''} />
      </form>
    </WizardChrome>
  );
}

/** The message of the catalog for `?error=<code>` of a GitHub return, never the raw code. */
function returnErrorMessage(code: string, locale: ConsoleLocale): string | null {
  // `as`: `Object.hasOwn` just checked that `code` is a key of the catalog.
  return Object.hasOwn(errorCatalog, code) ? errorCatalog[code as ErrorCode].message[locale] : null;
}
