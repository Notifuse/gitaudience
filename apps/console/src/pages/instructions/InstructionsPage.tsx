import { DownloadOutlined, HistoryOutlined, UploadOutlined } from '@ant-design/icons';
import {
  AGENT_CLIENT_CATALOG,
  type ConfigPublishView,
  type ConfigStateView,
  type ConfigVersionView,
  configExportFilename,
  configPart,
  DEFAULT_AGENT_CLIENT,
  errorCatalog,
  type MemberLocale,
  type ProjectView,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, ConfigProvider, Popconfirm, Tooltip } from 'antd';
import { type ReactNode, useEffect, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { guardLeaving } from '../../auth/leaveGuard.js';
import { meQuery } from '../../auth/session.js';
import { h3, muted, pageShell } from '../../components/ui.js';
import { draftWriter } from '../../config/draftWriter.js';
import {
  contentOf,
  draftChanges,
  editableConfig,
  filesOutdated,
  instructionsScreen,
  type PublishRefusal,
  publishRefusalOf,
  revisedNames,
  summaryMissing,
  unpublishedChanges,
} from '../../config/instructions.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import type { Draft } from '../../onboarding/draft.js';
import { useProject } from '../../projects/context.js';
import { configQuery, projectQueryKey } from '../../projects/queries.js';
import { modalBoxShadow } from '../../theme/antd.js';
import { Banner, OutdatedBanner, quoted, ReloadButton, small } from '../onboarding/ui.js';
import { useDates } from '../people/ui.js';
import { CardLoading, InfoTip, LoadFailure } from '../reports/ui.js';
import { SettingsLayout, SettingsPageHeader } from '../settings/ui.js';
import { FactsCard, FactsInfo } from './FactsCard.js';
import { InstructionSections, modifiedSections } from './InstructionSections.js';
import { InstructionsAiImportModal } from './InstructionsAiImportModal.js';
import {
  AfterPublicationBanner,
  AlternativesSection,
  DraftSummary,
  InstructionsCard,
  InstructionsInfo,
  ProductDescriptionSection,
  PublishedTitle,
  SubagentsCard,
  SubagentsInfo,
  section,
} from './sections.js';
import { VersionsDrawer } from './VersionsDrawer.js';

const SAVE_DELAY_MS = 600;

function consoleLocale(locale: string): MemberLocale {
  return normalizeConsoleLocale(locale);
}

type Notice = { kind: 'published'; view: ConfigPublishView; revised: string[] } | { kind: 'imported' };

type Reopened = { kind: 'published'; view: ConfigPublishView } | { kind: 'imported' } | null;

export function InstructionsPage() {
  const { slug, project } = useProject();
  const { i18n } = useLingui();
  const locale = consoleLocale(i18n.locale);
  const queryClient = useQueryClient();
  const config = useQuery({ ...configQuery(slug), refetchOnMount: 'always' });
  const me = useQuery(meQuery);
  const [generation, setGeneration] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const failure = config.error ?? me.error;
  const [mountedAt] = useState(() => Date.now());
  const screen = instructionsScreen({
    fresh: config.data !== undefined && config.dataUpdatedAt >= mountedAt && me.data !== undefined,
    failure: failure !== null,
  });
  const retry = () => {
    void config.refetch();
    void me.refetch();
  };

  const reopen = async (next: Reopened) => {
    const fresh = await queryClient.fetchQuery({ ...configQuery(slug), staleTime: 0 });
    const draft = fresh.draft;
    setNotice(
      next?.kind === 'published'
        ? { kind: 'published', view: next.view, revised: revisedNames(next.view.revisedProfiles, fresh.profiles) }
        : next?.kind === 'imported' && draft !== null
          ? { kind: 'imported' }
          : null,
    );
    setGeneration((value) => value + 1);
    await queryClient.invalidateQueries({
      queryKey: [...projectQueryKey(slug)],
      predicate: (query) => query.queryKey[3] !== 'config',
    });
  };

  return (
    <SettingsLayout active="instructions">
      <main className={`box-border ${pageShell}`}>
        {screen === 'editor' && failure !== null ? <LoadFailure error={failure} onRetry={retry} /> : null}
        {screen === 'failure' ? (
          <LoadFailure error={failure} onRetry={retry} />
        ) : screen === 'loading' || config.data === undefined || me.data === undefined ? (
          <div className={section}>
            <CardLoading />
          </div>
        ) : config.data.published === null ? null : (
          <Editor
            key={`${slug}:${generation}`}
            slug={slug}
            project={project}
            state={config.data}
            published={config.data.published}
            canEdit={me.data !== null && me.data.role === 'owner'}
            locale={locale}
            notice={notice}
            onEdited={() => setNotice(null)}
            onReopen={reopen}
          />
        )}
      </main>
    </SettingsLayout>
  );
}

interface EditorProps {
  slug: string;
  project: ProjectView;
  state: ConfigStateView;
  published: ConfigVersionView;
  canEdit: boolean;
  locale: MemberLocale;
  notice: Notice | null;
  onEdited: () => void;
  onReopen: (next: Reopened) => Promise<void>;
}

function Editor({ slug, project, state, published, canEdit, locale, notice, onEdited, onReopen }: EditorProps) {
  const { t } = useLingui();
  const dates = useDates();
  const queryClient = useQueryClient();
  const [edited, setEdited] = useState<Draft>(() => editableConfig(state.draft ?? published.config));
  const [writeError, setWriteError] = useState<unknown>(null);
  const [conflict, setConflict] = useState(false);
  const [sync] = useState(() =>
    draftWriter({
      api: {
        saveDraft: async (draft, draftRevision) => {
          const saved = await api.saveDraft(slug, draft, draftRevision);
          // A queued save can finish after this editor unmounts and another settings page reads the config.
          await queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey, exact: true });
          return saved;
        },
        importDraft: (data, draftRevision) => api.importDraft(slug, data, draftRevision),
        saveDraftOnLeave: (body) => api.saveDraftOnLeave(slug, body),
      },
      revision: state.draftRevision,
      // Without the pending parts of an import: the screen never edits them (#146).
      confirmed: configPart(state.draft ?? published.config),
      delayMs: SAVE_DELAY_MS,
      onError: setWriteError,
      onStopped: () => setConflict(true),
    }),
  );
  const [refusal, setRefusal] = useState<PublishRefusal | null>(null);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState<false | 'prompt' | 'import'>(false);
  const [importing, setImporting] = useState(false);
  const outdated = conflict || (writeError instanceof ApiError && writeError.code === 'draft_outdated');

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!sync.dirty) return;
      event.preventDefault();
      event.returnValue = '';
    };
    const onPageHide = () => {
      if (!sync.dirty) return;
      sync.leave();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    const release = guardLeaving(() =>
      sync.flush().catch((error: unknown) => {
        if (!sync.outdated) throw error;
      }),
    );
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      release();
      sync.sendPending();
    };
  }, [sync]);

  const publish = useMutation({
    mutationFn: (content: ReturnType<typeof contentOf>) =>
      sync.exclusive(async (_revision, noteRevision) => {
        const saved = await api.saveDraft(slug, content, null);
        noteRevision(saved.draftRevision);
        return api.publishConfig(slug, saved.draftRevision);
      }),
    onMutate: () => setRefusal(null),
    onSuccess: (view) => onReopen({ kind: 'published', view }),
    onError: (error) => {
      setRefusal(publishRefusalOf(error));
      void queryClient.invalidateQueries({ queryKey: configQuery(slug).queryKey });
    },
  });
  const discard = useMutation({
    mutationFn: () => sync.discard(() => api.discardDraft(slug)),
    onMutate: () => setRefusal(null),
    onSuccess: () => onReopen(null),
  });

  const changes = unpublishedChanges(state, published.config, edited);
  const hasDraft = changes.length > 0;
  // Only pending parts of an import (profiles, compare repos, reports): no new version of the configuration (#146).
  const newVersion = draftChanges(published.config, edited).length > 0;
  const missing = summaryMissing(edited);
  const busy = publish.isPending || discard.isPending || importing || outdated;
  const editable = canEdit && !busy;
  const previous = state.versions.filter((version) => version.version !== published.version);
  const previousCount = previous.length;
  const nextVersion = published.version + 1;
  const count = changes.length;
  const day = dates.fullDay(published.publishedAt);
  const modified = new Set(modifiedSections(changes));
  const factCount = edited.facts.length;
  const client = AGENT_CLIENT_CATALOG[project.agentClient ?? DEFAULT_AGENT_CLIENT];
  const clientLabel = client.label;
  const modelLabel = (id: string) =>
    id === 'inherit'
      ? t({ message: 'Inherit', context: 'sub-agent model' })
      : (client.models.find((model) => model.id === id)?.label ?? id);
  const crawlModel = modelLabel(edited.subagents.crawl.model);
  const decisionModel = modelLabel(edited.subagents.decision.model);

  const change = (next: Draft) => {
    setEdited(next);
    setRefusal(null);
    onEdited();
    sync.edit(next);
  };

  const importNow = async (data: unknown) => {
    setImporting(true);
    try {
      await sync.importData(data);
      await onReopen({ kind: 'imported' });
    } finally {
      setImporting(false);
    }
  };

  const publishButton = (
    <Button
      type="primary"
      disabled={!hasDraft || missing || busy}
      loading={publish.isPending}
      onClick={() => publish.mutate(contentOf(edited))}
    >
      {newVersion ? <Trans>Save version {nextVersion}</Trans> : <Trans>Publish the changes</Trans>}
    </Button>
  );

  return (
    <>
      <SettingsPageHeader
        title={
          <span className="inline-flex items-center gap-1.5">
            <Trans>Agent instructions</Trans>
            <InfoTip>
              <Trans>One configuration, versioned: every enrichment keeps the number of the version it used.</Trans>
            </InfoTip>
          </span>
        }
        subtitle={<PublishedTitle version={published.version} day={day} email={published.publishedBy.email} />}
        actions={
          <>
            {canEdit ? (
              <Button
                className="ai-gradient-button"
                icon={<IconSpark />}
                disabled={busy}
                onClick={() => setAiOpen('prompt')}
              >
                <Trans>Configure with AI</Trans>
              </Button>
            ) : null}
            {canEdit ? (
              <Tooltip title={t`Import a config`}>
                <Button
                  aria-label={t`Import a config`}
                  icon={<UploadOutlined />}
                  disabled={busy}
                  onClick={() => setAiOpen('import')}
                  data-testid="config-import"
                />
              </Tooltip>
            ) : null}
            <Tooltip title={t`Download the config`}>
              <Button
                href={api.configExportUrl(slug)}
                download={configExportFilename(slug)}
                data-testid="config-download"
                aria-label={t`Download the config`}
                icon={<DownloadOutlined />}
              />
            </Tooltip>
            <Tooltip title={t`Previous versions (${previousCount})`}>
              <Button
                onClick={() => setVersionsOpen(true)}
                aria-label={t`Previous versions (${previousCount})`}
                icon={<HistoryOutlined />}
              />
            </Tooltip>
          </>
        }
      />

      {canEdit ? null : (
        <Banner kind="info">
          <span>{errorCatalog.forbidden_role.message[locale]}</span>
        </Banner>
      )}
      {notice?.kind === 'published' ? <PublishedNotice notice={notice} locale={locale} /> : null}
      {notice?.kind === 'imported' ? <ImportedNotice /> : null}
      {refusal === null ? null : <RefusalBanner slug={slug} refusal={refusal} locale={locale} />}
      {discard.isError ? (
        <Banner kind="warn">
          <span>{errorMessage(discard.error, locale) ?? t`Something went wrong. Try again.`}</span>
        </Banner>
      ) : null}
      {outdated && refusal?.kind === 'outdated' ? null : outdated ? (
        <OutdatedBanner />
      ) : writeError !== null ? (
        <Banner kind="warn">
          <span className="font-medium">
            <Trans>The draft was not saved.</Trans>
          </span>
          <span className={small}>
            <Trans>Something went wrong. Try again.</Trans>
          </span>
        </Banner>
      ) : null}
      {canEdit && hasDraft ? <AfterPublicationBanner /> : null}

      <InstructionSections
        slug={slug}
        sections={[
          {
            key: 'research',
            tabLabel: <Trans>Research agent</Trans>,
            tabCount: String(factCount),
            modified: modified.has('research'),
            error: refusal?.kind === 'profiles',
            children: (
              <Locked editable={editable}>
                <AlternativesSection edited={edited} canEdit={editable} onChange={change} />
                <div className="flex flex-col gap-4 border-0 border-t-[0.5px] border-dashed border-btn-border pt-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5">
                      <h3 className={h3}>
                        <Trans>Facts the agent notes</Trans>
                      </h3>
                      <FactsInfo />
                    </span>
                    <span className={`${small} ${muted}`}>
                      <Plural value={factCount} one="# fact" other="# facts" />
                    </span>
                  </div>
                  <FactsCard bare edited={edited} state={state} canEdit={canEdit} onChange={change} />
                </div>
              </Locked>
            ),
          },
          {
            key: 'evaluation',
            tabLabel: <Trans>Evaluation agent</Trans>,
            modified: modified.has('evaluation'),
            error: missing,
            children: (
              <Locked editable={editable}>
                <ProductDescriptionSection edited={edited} canEdit={editable} onChange={change} />
                <div className="flex flex-col gap-4 border-0 border-t-[0.5px] border-dashed border-btn-border pt-5">
                  <span className="inline-flex items-center gap-1.5">
                    <h3 className={h3}>
                      <Trans>Evaluation instructions</Trans>
                    </h3>
                    <InstructionsInfo />
                  </span>
                  <InstructionsCard bare edited={edited} canEdit={editable} onChange={change} />
                </div>
              </Locked>
            ),
          },
          {
            key: 'setup',
            tabLabel: <Trans>Models & setup</Trans>,
            title: <Trans>Models & setup · {clientLabel}</Trans>,
            info: <SubagentsInfo />,
            summary: (
              <Trans>
                {crawlModel} · {decisionModel}
              </Trans>
            ),
            modified: modified.has('setup'),
            children: (
              <SubagentsCard
                bare
                edited={edited}
                canEdit={editable}
                state={state}
                slug={slug}
                agentClient={project.agentClient}
                serverName={project.mcpServerName}
                filesOutdated={filesOutdated(published.config, edited, project.agentClient)}
                nextVersion={nextVersion}
                onPublish={() => publish.mutate(contentOf(edited))}
                publishDisabled={!hasDraft || missing || busy}
                publishing={publish.isPending}
                onChange={change}
              />
            ),
          },
        ]}
      />

      {canEdit && hasDraft ? (
        <section
          data-testid="instructions-draft-bar"
          aria-label={t`Unpublished changes`}
          className="pointer-events-none sticky bottom-6 z-20 flex justify-center"
        >
          <div
            className="pointer-events-auto flex flex-wrap items-center gap-4 rounded-box bg-base-content py-2 pr-2 pl-4 text-base-100"
            style={{ boxShadow: modalBoxShadow }}
          >
            <Tooltip title={<DraftSummary changes={changes} />}>
              <span className="inline-flex cursor-help items-center gap-2 text-body">
                <span aria-hidden="true" className="h-2 w-2 rounded-full bg-warning" />
                <Plural value={count} one="# unpublished change" other="# unpublished changes" />
              </span>
            </Tooltip>
            <span className="flex gap-2">
              <Popconfirm
                placement="top"
                title={<Plural value={count} one="Discard # change?" other="Discard # changes?" />}
                description={t`The draft is deleted; the published version does not change.`}
                okText={t`Discard`}
                okButtonProps={{ danger: true }}
                cancelText={t`Keep the draft`}
                onConfirm={() => discard.mutateAsync().catch(() => undefined)}
              >
                <Button
                  ghost
                  disabled={busy}
                  className="!border-base-100/40 !bg-transparent !text-base-100 hover:!border-base-100 hover:!text-base-100"
                >
                  <Trans>Discard</Trans>
                </Button>
              </Popconfirm>
              {missing ? (
                <Tooltip title={t`Describe your product: required to publish.`}>
                  <span>{publishButton}</span>
                </Tooltip>
              ) : (
                publishButton
              )}
            </span>
          </div>
        </section>
      ) : null}

      <VersionsDrawer open={versionsOpen} versions={previous} onClose={() => setVersionsOpen(false)} />
      {aiOpen ? (
        <InstructionsAiImportModal
          startAt={aiOpen}
          locale={locale}
          outdated={outdated}
          state={state}
          published={published.config}
          edited={edited}
          onClose={() => setAiOpen(false)}
          onImport={async (data) => {
            await importNow(data);
            setAiOpen(false);
          }}
        />
      ) : null}
    </>
  );
}

/** Read only for a member, and while a publication, a discard or an import is running. */
function Locked({ editable, children }: { editable: boolean; children: ReactNode }) {
  return (
    <ConfigProvider componentDisabled={!editable}>
      <fieldset disabled={!editable} className="m-0 contents border-0 p-0">
        {children}
      </fieldset>
    </ConfigProvider>
  );
}

function PublishedNotice({ notice, locale }: { notice: Extract<Notice, { kind: 'published' }>; locale: MemberLocale }) {
  const number = notice.view.version;
  const count = notice.view.enrichmentsBefore;
  const names = notice.revised.map((name) => quoted(locale, name)).join(', ');
  const added = notice.view.createdProfiles.map((profile) => quoted(locale, profile.name)).join(', ');
  const removed = notice.view.archivedProfiles.map((profile) => quoted(locale, profile.name)).join(', ');
  return (
    <Banner kind="ok">
      <span className="font-medium">
        {notice.view.configPublished ? (
          <Trans>Version {number} published.</Trans>
        ) : (
          <Trans>Changes published; the configuration stays at version {number}.</Trans>
        )}
      </span>
      {notice.revised.length > 0 ? (
        <span className={small}>
          <Trans>Target profiles updated: {names}.</Trans>
        </span>
      ) : null}
      {added === '' ? null : (
        <span className={small}>
          <Trans>Target profiles added: {added}.</Trans>
        </span>
      )}
      {removed === '' ? null : (
        <span className={small}>
          <Trans>Target profiles removed: {removed}.</Trans>
        </span>
      )}
      {notice.revised.length > 0 || added !== '' ? (
        <span className={small}>
          <Trans>The scores of these profiles are to recompute: requalify the people from Enrichment.</Trans>
        </span>
      ) : null}
      {count > 0 ? (
        <span className={small}>
          <Plural
            value={count}
            one="# stargazer was enriched with an earlier version: you will be able to requalify it from Enrichment."
            other="# stargazers were enriched with an earlier version: you will be able to requalify them from Enrichment."
          />
        </span>
      ) : null}
    </Banner>
  );
}

function ImportedNotice() {
  return (
    <Banner kind="info" icon={<span aria-hidden="true">✓</span>}>
      <span className={small}>
        <Trans>
          Configuration imported into the draft: the floating bar lists every change. Nothing is applied until you
          publish.
        </Trans>
      </span>
    </Banner>
  );
}

function RefusalBanner({ slug, refusal, locale }: { slug: string; refusal: PublishRefusal; locale: MemberLocale }) {
  const { t } = useLingui();
  if (refusal.kind === 'profiles') {
    return (
      <Banner kind="warn">
        <span className="font-medium">{errorCatalog.profile_without_facts.message[locale]}</span>
        {refusal.names.length > 0 ? (
          <span className={small}>{refusal.names.map((name) => quoted(locale, name)).join(', ')}</span>
        ) : null}
        <Link to="/p/$slug/settings/profiles" params={{ slug }} className={`${small} font-medium text-primary-text`}>
          <Trans>Manage target profiles</Trans> →
        </Link>
      </Banner>
    );
  }
  if (refusal.kind === 'outdated') {
    return (
      <Banner kind="warn">
        <span className="font-medium">{errorCatalog.draft_outdated.message[locale]}</span>
        <ReloadButton />
      </Banner>
    );
  }
  return (
    <Banner kind="warn">
      <span className="font-medium">{errorMessage(refusal.error, locale) ?? t`Something went wrong. Try again.`}</span>
    </Banner>
  );
}

function IconSpark() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" className="ai-spark">
      <path
        fill="currentColor"
        d="M12 2.5l1.9 5.6 5.6 1.9-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.9zM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z"
      />
    </svg>
  );
}
