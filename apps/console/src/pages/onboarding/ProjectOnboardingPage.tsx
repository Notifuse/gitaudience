import {
  type AgentClient,
  ONBOARDING_DONE,
  ONBOARDING_PUBLISHED_STEP,
  type ProjectView,
  type Subagents,
} from '@gitaudience/shared';
import { useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Popconfirm, Skeleton } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { beforeLeaving, guardLeaving } from '../../auth/leaveGuard.js';
import { meQuery, persistMemberLocale } from '../../auth/session.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { type Draft, draftOf, publishable, step6SubagentsConfig } from '../../onboarding/draft.js';
import { DraftSync } from '../../onboarding/draftSync.js';
import { openableSteps, openingStep, previousOpenableStep, reconcileStepOnPublish } from '../../onboarding/opening.js';
import {
  aboutQuery,
  compareReposQueryKey,
  configQuery,
  projectQuery,
  projectsQuery,
  refreshProject,
} from '../../projects/queries.js';
import { isDemoMode, projectShortName } from '../../projects/tabs.js';
import { AiConfigStep } from './AiConfigStep.js';
import { CompetitorsStep } from './CompetitorsStep.js';
import { EvaluationStep } from './EvaluationStep.js';
import { HighlightedReportsStep } from './HighlightedReportsStep.js';
import { McpStep } from './McpStep.js';
import { ResearchStep } from './ResearchStep.js';
import { SyncStep } from './SyncStep.js';
import { Banner, small, WizardChrome } from './ui.js';

/**
 * Steps 2 to 8 of project onboarding (`/p/:slug/onboarding`, fiche 21, #123):
 * Owner-only full-screen wizard inside `WizardChrome`, resuming cleanly at the
 * server's `projects.onboarding_step` with `DraftSync` protection.
 */
export function ProjectOnboardingPage({ slug }: { slug: string }) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  // Bottom of the step column: the repository of a project cannot change, so the way back is to delete it.
  const deleteProject = useMutation({
    mutationFn: () => api.deleteProject(slug, slug),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      await navigate({ to: '/' });
    },
  });

  const me = useQuery(meQuery);
  const about = useQuery(aboutQuery);
  const projectsRead = useQuery(projectsQuery);
  const projectRead = useQuery(projectQuery(slug));
  const configRead = useQuery(configQuery(slug));

  const [step, setStep] = useState<number | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [outdated, setOutdated] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [focusSummary, setFocusSummary] = useState(false);
  const syncRef = useRef<DraftSync | null>(null);

  const project = projectRead.data;
  const config = configRead.data;

  // Hydrate initial step and draft once project + config arrive.
  useEffect(() => {
    if (project === undefined || config === undefined) return;
    const loadedDraft = draftOf(config.draft);
    const publishedNow = config.published !== null || project.onboardingStep >= ONBOARDING_PUBLISHED_STEP;
    if (publishedNow) {
      syncRef.current?.dispose();
      syncRef.current = null;
      if (draft !== null) setDraft(null);
      if (outdated) setOutdated(false);
      if (saveError !== null) setSaveError(null);
      const reconciled = reconcileStepOnPublish(step, project.onboardingStep);
      if (reconciled !== step) setStep(reconciled);
    } else if (draft === null && loadedDraft !== null) {
      setDraft(loadedDraft);
      syncRef.current = new DraftSync({
        api: {
          saveDraft: (next, rev) => api.saveDraft(slug, next, rev),
          importDraft: (data, rev) => api.importDraft(slug, data, rev),
        },
        revision: config.draftRevision,
        delayMs: 600,
        onError: setSaveError,
        onStopped: () => setOutdated(true),
      });
    }
    if (step === null) {
      setStep(
        openingStep({
          reached: project.onboardingStep,
          published: publishedNow,
          hasDraft: loadedDraft !== null,
          draftPublishable: loadedDraft !== null && publishable(loadedDraft),
        }),
      );
    }
  }, [project, config, draft, outdated, saveError, step, slug]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (syncRef.current?.dirty !== true) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onPageHide = () => {
      if (syncRef.current?.dirty !== true) return;
      syncRef.current.leave();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    const release = guardLeaving(
      () =>
        syncRef.current?.flush().catch((error: unknown) => {
          if (syncRef.current?.outdated !== true) throw error;
        }) ?? Promise.resolve(),
    );
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      release();
      syncRef.current?.sendPending();
    };
  }, []);

  const setServerStep = useMutation({
    mutationFn: (nextStep: number) => api.changeOnboardingStep(slug, nextStep),
    onSuccess: (updated) => {
      queryClient.setQueryData(projectQuery(slug).queryKey, updated);
      void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
    },
  });

  const publish = useMutation({
    mutationFn: async () => {
      const sync = syncRef.current;
      if (sync === null) throw new Error('missing draft sync');
      return sync.exclusive((revision) => api.publishOnboarding(slug, revision));
    },
    onSuccess: async () => {
      syncRef.current?.dispose();
      syncRef.current = null;
      setDraft(null);
      setOutdated(false);
      setSaveError(null);
      await Promise.all([
        refreshProject(queryClient, slug),
        queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey }),
      ]);
      setStep(7);
    },
  });

  const leave = async () => {
    queryClient.clear();
    await navigate({ to: '/login' });
  };
  const logout = useMutation({
    mutationFn: async () => {
      await beforeLeaving();
      await api.logout();
    },
    onSuccess: leave,
    onError: async (error) => {
      if (error instanceof ApiError && error.status === 401) await leave();
    },
  });

  const notOwner = me.data !== undefined && (me.data === null || me.data.role !== 'owner');
  const alreadyDone = project !== undefined && project.onboardingStep >= ONBOARDING_DONE;
  const redirected = useRef<string | null>(null);
  useEffect(() => {
    if (notOwner && redirected.current !== 'home') {
      redirected.current = 'home';
      void navigate({ to: '/', replace: true });
    } else if (alreadyDone && project !== undefined && redirected.current !== project.slug) {
      redirected.current = project.slug;
      void navigate({ to: '/p/$slug', params: { slug: project.slug }, replace: true });
    }
  }, [notOwner, alreadyDone, project, navigate]);

  if (notOwner || alreadyDone) return null;

  const projects = projectsRead.data?.projects ?? [];
  const otherFinished = projects.find((item) => item.slug !== slug && item.onboardingStep >= ONBOARDING_DONE) ?? null;
  const returnTarget =
    otherFinished === null ? null : { slug: otherFinished.slug, name: projectShortName(otherFinished.repoFullName) };

  const activeStep = step ?? project?.onboardingStep ?? 2;
  const isPublished =
    (config !== undefined && config.published !== null) ||
    (project !== undefined && project.onboardingStep >= ONBOARDING_PUBLISHED_STEP);
  const openable =
    project === undefined || config === undefined
      ? [activeStep]
      : openableSteps(project.onboardingStep, activeStep, {
          published: isPublished,
          hasDraft: draft !== null || config.draft !== null,
        });
  const previousStep = previousOpenableStep(activeStep, openable);
  const onPrevious = previousStep === null ? undefined : () => void goTo(previousStep, false);

  const editDraft = (next: Draft) => {
    setDraft(next);
    syncRef.current?.edit(next);
  };

  const goTo = async (nextStep: number, writeServer: boolean, focusProductSummary = false) => {
    try {
      if (!isPublished && syncRef.current !== null && activeStep >= 4 && activeStep <= 6) {
        await syncRef.current.flush();
      }
      if (writeServer && project !== undefined && nextStep > project.onboardingStep) {
        await setServerStep.mutateAsync(nextStep);
      }
      publish.reset();
      setFocusSummary(focusProductSummary);
      setStep(nextStep);
    } catch {
      // Refusal shown in banner.
    }
  };

  const handleAiImported = async () => {
    await Promise.all([
      refreshProject(queryClient, slug),
      queryClient.invalidateQueries({ queryKey: compareReposQueryKey(slug) }),
    ]);
    const freshConfig = await queryClient.fetchQuery(configQuery(slug));
    const freshDraft = draftOf(freshConfig.draft);
    setDraft(freshDraft);
    setOutdated(false);
    setSaveError(null);
    syncRef.current?.dispose();
    syncRef.current = new DraftSync({
      api: {
        saveDraft: (next, rev) => api.saveDraft(slug, next, rev),
        importDraft: (data, rev) => api.importDraft(slug, data, rev),
      },
      revision: freshConfig.draftRevision,
      delayMs: 600,
      onError: setSaveError,
      onStopped: () => setOutdated(true),
    });
    setStep(3);
  };

  const handleSaveSubagents = async (subagents: Subagents) => {
    if (draft === null || syncRef.current === null) return;
    const next: Draft = { ...draft, subagents };
    setDraft(next);
    await syncRef.current.write(next);
  };

  const handleChangeAgentClient = async (nextClient: AgentClient) => {
    if (!isPublished && syncRef.current !== null) {
      await syncRef.current.flush();
    }
    const updated = await api.changeAgentClient(slug, nextClient);
    queryClient.setQueryData(projectQuery(slug).queryKey, updated);
    void queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
    const freshConfig = await queryClient.fetchQuery({ ...configQuery(slug), staleTime: 0 });
    const freshDraft = draftOf(freshConfig.draft);
    const publishedNow = freshConfig.published !== null || updated.onboardingStep >= ONBOARDING_PUBLISHED_STEP;
    setOutdated(false);
    setSaveError(null);
    syncRef.current?.dispose();
    if (publishedNow || freshDraft === null) {
      setDraft(null);
      syncRef.current = null;
      return;
    }
    setDraft(freshDraft);
    syncRef.current = new DraftSync({
      api: {
        saveDraft: (next, rev) => api.saveDraft(slug, next, rev),
        importDraft: (data, rev) => api.importDraft(slug, data, rev),
      },
      revision: freshConfig.draftRevision,
      delayMs: 600,
      onError: setSaveError,
      onStopped: () => setOutdated(true),
    });
  };

  const handleFinish = async () => {
    await setServerStep.mutateAsync(ONBOARDING_DONE);
    await refreshProject(queryClient, slug);
    await navigate({ to: '/p/$slug', params: { slug } });
  };

  const isDemo = isDemoMode(project, about.data);

  return (
    <WizardChrome
      activeStep={activeStep}
      openable={openable}
      onSelectStep={(target) => void goTo(target, false)}
      projectLabel={project?.repoFullName}
      returnTarget={returnTarget}
      memberEmail={me.data?.email}
      onLogout={() => logout.mutate()}
      onLocaleChange={(loc) => persistMemberLocale(queryClient, loc)}
      sidebarFooter={
        project === undefined || isDemo ? undefined : (
          <Popconfirm
            title={t`Delete this project?`}
            description={t`Its repository, configuration and stargazers are deleted. You can then add another repository.`}
            okText={t`Delete`}
            cancelText={t`Cancel`}
            okButtonProps={{ danger: true, loading: deleteProject.isPending }}
            onConfirm={() => deleteProject.mutateAsync()}
          >
            <button
              type="button"
              className="cursor-pointer border-0 bg-transparent p-0 text-left font-[inherit] text-caption text-error-content hover:underline"
            >
              {t`Delete this project`}
            </button>
          </Popconfirm>
        )
      }
    >
      {project === undefined || config === undefined ? (
        <Skeleton active />
      ) : (
        <>
          {saveError !== null && saveError !== undefined && !outdated ? (
            <Banner kind="warn">
              <span className={small}>
                {errorMessage(saveError, locale) ?? t`Could not save the draft. Try again.`}
              </span>
            </Banner>
          ) : null}

          {activeStep === 2 ? (
            <AiConfigStep
              project={project}
              onImported={handleAiImported}
              onChangeAgentClient={handleChangeAgentClient}
            />
          ) : activeStep === 3 ? (
            <CompetitorsStep
              slug={project.slug}
              appConnected={project.githubAppConnected}
              repoFullName={project.repoFullName}
              onPrevious={onPrevious}
              onContinue={() => void goTo(4, true)}
              advancing={setServerStep.isPending}
            />
          ) : activeStep === 4 && draft !== null ? (
            <ResearchStep
              draft={draft}
              outdated={outdated}
              onChange={editDraft}
              onPrevious={onPrevious}
              onContinue={() => void goTo(5, true)}
              advancing={setServerStep.isPending}
            />
          ) : activeStep === 5 && draft !== null ? (
            <EvaluationStep
              draft={draft}
              outdated={outdated}
              focusSummary={focusSummary}
              onChange={editDraft}
              onPrevious={onPrevious}
              onOpenFacts={() => void goTo(4, false)}
              onContinue={() => void goTo(6, true)}
              advancing={setServerStep.isPending}
            />
          ) : activeStep === 6 && (draft !== null || isPublished) ? (
            <McpStep
              project={project}
              draft={draft}
              subagentsConfig={step6SubagentsConfig(isPublished, draft, config)}
              published={isPublished}
              outdated={!isPublished && outdated}
              onSaveSubagents={handleSaveSubagents}
              onChangeAgentClient={handleChangeAgentClient}
              onPrevious={onPrevious}
              onBackToSummary={() => void goTo(5, false, true)}
              onPublish={() => publish.mutate()}
              onContinue={() => void goTo(7, false)}
              publishing={publish.isPending}
              publishError={publish.error}
            />
          ) : activeStep === 7 ? (
            <SyncStep
              project={project}
              onPrevious={onPrevious}
              onContinue={() => void goTo(8, true)}
              advancing={setServerStep.isPending}
            />
          ) : activeStep === 8 ? (
            <HighlightedReportsStep
              project={project}
              config={config}
              onProjectUpdated={(next: ProjectView) => queryClient.setQueryData(projectQuery(slug).queryKey, next)}
              onPrevious={onPrevious}
              onFinish={handleFinish}
              finishing={setServerStep.isPending}
            />
          ) : (
            <AiConfigStep
              project={project}
              onImported={handleAiImported}
              onChangeAgentClient={handleChangeAgentClient}
            />
          )}
        </>
      )}
    </WizardChrome>
  );
}
