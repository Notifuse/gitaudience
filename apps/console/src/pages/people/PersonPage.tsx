import { CheckCircleOutlined, DeleteOutlined, FlagOutlined, ReloadOutlined, UndoOutlined } from '@ant-design/icons';
import {
  FREE_TIER_LIMIT,
  type PersonFact,
  type PersonProfile,
  type PersonView,
  REMOVED_EMAIL_MASK,
  roleAllows,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useCanGoBack, useNavigate, useRouter } from '@tanstack/react-router';
import { Button, ConfigProvider, Drawer, Input, Modal, Skeleton, Tabs, Tooltip } from 'antd';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { meQuery } from '../../auth/session.js';
import { LinkButton } from '../../components/LinkButton.js';
import { PersonAvatar } from '../../components/PersonAvatar.js';
import { pageShell } from '../../components/ui.js';
import type { CorrectionBody } from '../../people/correction.js';
import { NoteDraft } from '../../people/note.js';
import { bareUrl, personLinks, relaunchNeedsConfirmation } from '../../people/person.js';
import { forgetRemovedAddress } from '../../people/removedAddress.js';
import { personLink } from '../../person-links.js';
import { useProject } from '../../projects/context.js';
import {
  configQuery,
  enrichmentCaseQuery,
  personQuery,
  projectQueryKey,
  refreshProfilesReports,
} from '../../projects/queries.js';
import { palette } from '../../theme/palette.js';
import { quoted } from '../onboarding/ui.js';
import { CorrectionModal, type CorrectionTarget, correctionField } from './correction.js';
import { Address, CaseDossier } from './dossier.js';
import { PersonLinksRow, StarredReposLine } from './person-header.js';
import { EnrichmentDrawer, HistoryTab } from './person-history.js';
import { FactsTable, ProfilesTable } from './person-sections.js';
import {
  box,
  card,
  cross,
  h1,
  h2,
  muted,
  Notice,
  Popover,
  StateTag,
  small,
  tag,
  tagBlue,
  tagGold,
  tagGreen,
  tagRed,
  useDates,
  useShown,
} from './ui.js';

const NO_MOTION = { motionAppear: false, motionEnter: false, motionLeave: false } as const;
const NO_MOTION_THEME = { token: { motion: false } } as const;

/**
 * `onClose`: given when the record opens over another page (dashboard); otherwise closing goes back. `open`: false
 * when that page has closed the record; the drawer shell stays mounted so antd gives the keyboard focus back to the
 * link that opened it (`identite-graphique.md` §4.10, #132).
 */
export function PersonPage({
  personId,
  open = true,
  onClose,
}: {
  personId: number;
  open?: boolean;
  onClose?: () => void;
}) {
  const { slug, project, isDemo } = useProject();
  const blocked = project.limit.blockedByLimit;
  useEffect(() => {
    if (open && blocked && onClose !== undefined) onClose();
  }, [open, blocked, onClose]);
  const { t } = useLingui();
  const { locale, fullDay, month, number } = useDates();
  const shown = useShown();
  const client = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const closeDrawer = () => {
    if (onClose !== undefined) {
      onClose();
    } else if (canGoBack) {
      router.history.back();
    } else {
      void navigate({ to: '/p/$slug/stargazers', params: { slug } });
    }
  };
  const renderInDrawer = (title: ReactNode, content: ReactNode) => (
    <ConfigProvider theme={NO_MOTION_THEME}>
      <Drawer
        open={open && !blocked}
        onClose={closeDrawer}
        size="min(960px, 92vw)"
        push={false}
        destroyOnHidden
        closable={{ 'aria-label': t`Close` }}
        motion={NO_MOTION}
        maskMotion={NO_MOTION}
        title={title}
        styles={{ body: { background: palette.base200, padding: 0 } }}
      >
        {content}
      </Drawer>
    </ConfigProvider>
  );
  const person = useQuery(personQuery(slug, personId));
  const me = useQuery(meQuery);
  const configuration = useQuery(configQuery(slug));
  const owner = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'review');
  const curator = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'curate');
  const remover = me.data !== undefined && me.data !== null && roleAllows(me.data.role, 'exclude');
  const current = person.data?.currentEnrichmentId ?? null;
  const currentCase = useQuery({ ...enrichmentCaseQuery(slug, current ?? 0), enabled: current !== null });

  const [tab, setTab] = useState('enrichment');
  const [correcting, setCorrecting] = useState<CorrectionTarget | null>(null);
  const [relaunchAsk, setRelaunchAsk] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [drawer, setDrawer] = useState<number | null>(null);
  const [emailAsk, setEmailAsk] = useState<string | null>(null);
  const [emailRemoved, setEmailRemoved] = useState(false);
  const [copied, setCopied] = useState<{ email: string; ok: boolean } | null>(null);
  const [labelOpen, setLabelOpen] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');
  const noteDraft = useRef(new NoteDraft());
  const [note, setNote] = useState('');
  const [noteSaved, setNoteSaved] = useState(false);
  const savedNote = person.data?.notes[0]?.body;
  const removedMark = t`[email removed]`;
  const shownNote = (body: string) => body.split(REMOVED_EMAIL_MASK).join(removedMark);
  useEffect(() => {
    if (person.data === undefined) return;
    if (noteDraft.current.read((savedNote ?? '').split(REMOVED_EMAIL_MASK).join(removedMark)))
      setNote(noteDraft.current.value);
  }, [savedNote, person.data, removedMark]);
  const store = (view: PersonView) => {
    client.setQueryData(personQuery(slug, personId).queryKey, view);
    void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people', 'list'] });
    void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people', 'labels'] });
    void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people', 'saved-filters'] });
    void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'review'] });
    void refreshProfilesReports(client, slug);
  };
  const write = useMutation({
    scope: { id: `person-${slug}-${personId}` },
    mutationFn: (work: () => Promise<PersonView>) => work(),
    onSuccess: store,
  });
  const removeAddress = useMutation({
    scope: { id: `person-${slug}-${personId}` },
    mutationFn: (address: string) => api.removeEmail(slug, personId, address),
    onSuccess: async (view) => {
      await client.cancelQueries({ queryKey: personQuery(slug, personId).queryKey });
      store(view);
      setEmailRemoved(true);
      await forgetRemovedAddress(client, slug);
    },
  });
  const correction = useMutation({
    scope: { id: `person-${slug}-${personId}` },
    mutationFn: ({ field, body }: { field: string; body: CorrectionBody }) =>
      api.correctPerson(slug, personId, field, body),
    onSuccess: (view) => {
      store(view);
      setCorrecting(null);
    },
  });
  const noteWrite = useMutation({
    scope: { id: `person-${slug}-${personId}` },
    mutationFn: ({ body }: { body: string; revision: number }) => api.saveNote(slug, personId, body),
    onError: (_error, { revision }) => noteDraft.current.failed(revision),
    onSuccess: (view, { revision }) => {
      store(view);
      if (noteDraft.current.saved(revision, shownNote(view.notes[0]?.body ?? ''))) {
        setNote(noteDraft.current.value);
        setNoteSaved(true);
      }
    },
  });
  const remove = useMutation({
    scope: { id: `person-${slug}-${personId}` },
    mutationFn: () => api.deletePerson(slug, personId, confirmation.trim()),
    onSuccess: () => {
      const login = person.data?.login ?? '';
      client.removeQueries({ queryKey: personQuery(slug, personId).queryKey });
      void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'people'] });
      void client.invalidateQueries({ queryKey: [...projectQueryKey(slug), 'review'] });
      void refreshProfilesReports(client, slug);
      void navigate({ to: '/p/$slug/stargazers', params: { slug }, search: { deleted: login } });
    },
  });

  const baseBreadcrumb = (
    <span className={`inline-flex items-center gap-1.5 text-body font-normal ${muted}`}>
      <Link to="/p/$slug/stargazers" params={{ slug }} className="text-primary-text">
        <Trans>Stargazers</Trans>
      </Link>
    </span>
  );

  if (person.isPending) {
    return renderInDrawer(baseBreadcrumb, <Skeleton active className="px-8 pt-6" />);
  }
  if (person.data === undefined) {
    return renderInDrawer(
      baseBreadcrumb,
      <main className={pageShell}>
        <section className={`${card} flex flex-col items-center gap-2.5 px-4 py-12 text-center`}>
          <span className="text-page text-error-content" aria-hidden="true">
            ⚠
          </span>
          <span role="alert" className="font-medium text-base-content">
            <Trans>Could not load this person.</Trans>
          </span>
          <LinkButton to="/p/$slug/stargazers" params={{ slug }}>
            <Trans>Stargazers</Trans>
          </LinkButton>
        </section>
      </main>,
    );
  }

  const p = person.data;
  const config = configuration.data?.published?.config ?? null;
  const publishedVersion = configuration.data?.published?.version ?? null;
  const currentEnrichment = p.enrichments.find((e) => e.enrichmentId === p.currentEnrichmentId) ?? null;
  const date = currentEnrichment === null ? '' : fullDay(currentEnrichment.createdAt);
  const model = currentEnrichment?.modelDeclared ?? '';
  const version = currentEnrichment === null ? '' : String(currentEnrichment.configVersion);
  const toReview = relaunchNeedsConfirmation(p);
  const reviewCase = p.enrichments.find((e) => e.reviewState === 'to_review')?.enrichmentId;
  const pending = p.enrichState === 'pending';
  const freeLimitBlocksRelaunch =
    !p.processed && project.limit.state !== 'unlimited' && project.limit.used >= FREE_TIER_LIMIT;
  const busy = write.isPending || correction.isPending || remove.isPending;
  const dayOne = currentEnrichment === null;
  const login = p.login;
  const confidence =
    currentCase.data === undefined
      ? null
      : currentCase.data.confidence === 'high'
        ? t`high confidence`
        : currentCase.data.confidence === 'medium'
          ? t`medium confidence`
          : t`low confidence`;
  const employerName = p.employer === 'unknown' ? null : shown(p.employer.name);
  const employerCompanyKey = p.employer === 'unknown' ? null : p.employer.companyKey;
  const headerLinks = personLinks(p);

  const year = p.githubCreatedAt === null ? null : String(new Date(p.githubCreatedAt).getFullYear());
  const count = number(p.publicRepos);
  const ruleReasons = year === null ? t`${count} repos` : t`account created in ${year}, ${count} repos`;
  const automaticSuspect = p.suspectReasons.length > 0;
  const suspectTags: ReactNode =
    p.suspectOverride === null ? (
      <span className={automaticSuspect ? tagRed : tag}>
        {automaticSuspect ? t`Suspect: ${ruleReasons}` : t`Not suspect: ${ruleReasons}`}
      </span>
    ) : (
      <>
        <span className={p.suspectOverride ? tagRed : tag}>{p.suspectOverride ? t`Suspect` : t`Not suspect`}</span>
        <span className={tag}>
          <Trans>Set manually</Trans>
        </span>
      </>
    );
  const state = automaticSuspect
    ? t({ message: 'suspect', context: 'automatic rule' })
    : t({ message: 'not suspect', context: 'automatic rule' });
  const reasons = ruleReasons;
  const effectiveSuspect = p.suspectOverride === null ? p.suspect : p.suspectOverride;
  const suspectActionLabel = effectiveSuspect ? t`Mark as not suspect` : t`Mark as suspect`;
  const ownerOnlyLabel = t`Owner only`;
  const relaunchTooltip = freeLimitBlocksRelaunch
    ? t`Free tier limit reached (500): add the README badge or become a sponsor to enrich new stargazers.`
    : pending
      ? t`Relaunch: already waiting for enrichment.`
      : t`Relaunch enrichment`;
  const automaticRuleTooltip = t`Use the automatic rule: the sync decides again (today: ${state}, ${reasons}).`;
  const deleteTooltip = t`Delete and never process again: the profile is deleted and the sync will not recreate it.`;

  const relaunch = () => {
    setRelaunchAsk(false);
    write.mutate(() => api.relaunchPerson(slug, personId));
  };
  const copy = (email: string) => {
    void navigator.clipboard
      .writeText(email)
      .then(() => setCopied({ email, ok: true }))
      .catch(() => setCopied({ email, ok: false }));
  };
  const saveNote = () => {
    const next = noteDraft.current.submit();
    if (next === null) return;
    noteWrite.mutate({ body: next.body.split(removedMark).join(REMOVED_EMAIL_MASK), revision: next.revision });
  };
  const addLabel = () => {
    const label = labelDraft.trim();
    if (label === '') return;
    write.mutate(() => api.addLabel(slug, personId, label), {
      onSuccess: () => {
        setLabelOpen(false);
        setLabelDraft('');
      },
    });
  };
  const correctFact = (fact: PersonFact) => {
    const definition = config?.facts.find((item) => item.key === fact.key);
    if (definition === undefined) return;
    correction.reset();
    setCorrecting({ kind: 'fact', fact: definition, current: fact });
  };
  const correctProfile = (profile: PersonProfile) => {
    correction.reset();
    setCorrecting({ kind: 'profile', profile });
  };
  const removeCorrection = (field: string) => write.mutate(() => api.removeCorrection(slug, personId, field));
  const deleteError =
    remove.error instanceof ApiError && remove.error.code === 'validation'
      ? t`This login does not match this person: type ${login}.`
      : remove.error === null
        ? null
        : (errorMessage(remove.error, locale) ?? t`The action failed.`);
  const failure = write.error ?? noteWrite.error ?? removeAddress.error;

  const enrichmentTab = (
    <div className="flex flex-col gap-5 px-6 py-5">
      {currentEnrichment === null ? (
        <div className="flex flex-col gap-1 rounded-box bg-base-200 px-4 py-3.5">
          <span className="font-medium text-base-content">
            <Trans>No current enrichment.</Trans>
          </span>
          {publishedVersion === null ? null : (
            <span className={`${small} ${muted}`}>
              {t`The agent will search the facts below and score each target profile (published configuration: v${publishedVersion}).`}
            </span>
          )}
        </div>
      ) : (
        <>
          <div className={`flex flex-wrap items-center gap-2 ${small} ${muted}`}>
            <span className={tagBlue}>{t`Configuration v${String(currentEnrichment.configVersion)}`}</span>
            {[
              t`Enriched by the agent on ${date}`,
              ...(currentEnrichment.modelDeclared === null ? [] : [t`declared model: ${model}`]),
              ...(confidence === null ? [] : [confidence]),
              ...(publishedVersion === null ? [] : [t`published configuration: v${publishedVersion}`]),
            ].join(' · ')}
          </div>
          <div className="flex flex-col gap-1 rounded-box bg-base-200 px-4 py-3.5">
            <span className={`${small} ${muted}`}>
              <Trans>Summary</Trans>
            </span>
            <span>{shown(currentEnrichment.summary)}</span>
          </div>
        </>
      )}

      <ProfilesTable
        view={p}
        owner={owner}
        busy={busy}
        onCorrect={correctProfile}
        onRemove={(profile) => removeCorrection(`profiles.${profile.profileId}`)}
      />
      <FactsTable
        view={p}
        owner={owner}
        busy={busy}
        dayOne={dayOne}
        onCorrectFact={correctFact}
        onRemoveFact={(fact) => removeCorrection(`facts.${fact.key}`)}
        onCorrectEmployer={() => {
          correction.reset();
          setCorrecting({ kind: 'employer', current: p.employer });
        }}
        onRemoveEmployer={() => removeCorrection('employer')}
        onDecide={(decision, fromEmployerKey) =>
          write.mutate(() =>
            api.correctPerson(slug, personId, 'company_facts', { decision, from_employer_key: fromEmployerKey }),
          )
        }
      />

      <div className="grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-3">
        <div className={`${box} relative`}>
          <span className={`${small} ${muted}`}>
            <Trans>Emails</Trans>
          </span>
          {p.emails.map((email) => {
            const provenance = [
              ...(email.fromGithub ? [t`GitHub profile`] : []),
              ...(email.sourceUrl === null ? [] : [t`Seen on ${shown(bareUrl(email.sourceUrl))}`]),
            ].join(' · ');
            const address = email.email;
            return (
              <div key={email.email} className="relative flex flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-medium tabular-nums">{email.email}</span>
                  <Button size="small" onClick={() => copy(email.email)}>
                    <Trans>Copy</Trans>
                  </Button>
                  {copied?.email === email.email ? (
                    <span
                      role="status"
                      className={`${small} ${copied.ok ? 'text-primary-text' : 'text-error-content'}`}
                    >
                      {copied.ok ? t`Copied.` : t`Could not copy.`}
                    </span>
                  ) : null}
                  {owner ? (
                    <span className="relative inline-flex">
                      <Button
                        size="small"
                        danger
                        title={t`Owner only`}
                        onClick={() => setEmailAsk(emailAsk === email.email ? null : email.email)}
                      >
                        <Trans context="email action">Remove</Trans>
                      </Button>
                      <Popover
                        label={t`Remove address`}
                        open={emailAsk === email.email}
                        onClose={() => setEmailAsk(null)}
                      >
                        <span className="font-medium">{t`Remove ${String(address)}? Later enrichments will not add it back.`}</span>
                        <span className="flex justify-end gap-2">
                          <Button size="small" onClick={() => setEmailAsk(null)}>
                            <Trans>Cancel</Trans>
                          </Button>
                          <Button
                            size="small"
                            type="primary"
                            danger
                            onClick={() => {
                              setEmailAsk(null);
                              removeAddress.mutate(address);
                            }}
                          >
                            <Trans>Remove address</Trans>
                          </Button>
                        </span>
                      </Popover>
                    </span>
                  ) : null}
                </span>
                {provenance === '' ? null : <span className={`${small} ${muted}`}>{provenance}</span>}
              </div>
            );
          })}
          {p.emails.length === 0 ? <span className={`${small} ${muted}`}>—</span> : null}
          {emailRemoved ? (
            <span role="status" className={`${small} text-primary-text`}>
              <Trans>Address removed.</Trans>
            </span>
          ) : null}
          {p.dossier?.emailsTruncated === true ? (
            <span className={`${small} ${muted}`}>
              <Trans>More than 10 addresses were seen; 10 are kept.</Trans>
            </span>
          ) : null}
        </div>
      </div>

      {currentCase.data === undefined || currentCase.data.dossier === null ? null : (
        <section className="flex flex-col gap-2.5">
          <h2 className={h2}>
            <Trans>Research dossier</Trans>
          </h2>
          <CaseDossier view={currentCase.data} fixture={p.fixture} showEmails={false} />
        </section>
      )}

      <div className="grid grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-3">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="person-notes" className={`${small} ${muted}`}>
            <Trans>Notes (free text, visible to the team)</Trans>
          </label>
          <Input.TextArea
            id="person-notes"
            rows={3}
            maxLength={10_000}
            value={note}
            placeholder={t`What you know about this person`}
            onChange={(event) => {
              noteDraft.current.edit(event.target.value);
              setNoteSaved(false);
              setNote(event.target.value);
            }}
            onBlur={saveNote}
          />
          {noteSaved ? (
            <span role="status" className={`${small} text-primary-text`}>
              <Trans>Note saved.</Trans>
            </span>
          ) : null}
        </div>
        <div className="flex flex-col gap-1.5">
          <span className={`${small} ${muted}`}>
            <Trans>Labels (set by your team)</Trans>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {p.labels.map((label) => {
              const value = shown(label.label);
              return (
                <span key={label.value} className={tagBlue}>
                  {value}
                  <button
                    type="button"
                    className={cross}
                    aria-label={t`Remove label ${value}`}
                    title={t`Remove label ${value}`}
                    onClick={() => write.mutate(() => api.removeLabel(slug, personId, label.value))}
                  >
                    ×
                  </button>
                </span>
              );
            })}
            {labelOpen ? null : (
              <Button size="small" onClick={() => setLabelOpen(true)}>
                <Trans>+ label</Trans>
              </Button>
            )}
          </div>
          {labelOpen ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                size="small"
                className="w-[200px]"
                maxLength={40}
                autoFocus
                value={labelDraft}
                placeholder={t`Add a label`}
                aria-label={t`Add a label`}
                onChange={(event) => setLabelDraft(event.target.value)}
                onPressEnter={addLabel}
              />
              <Button size="small" type="primary" disabled={labelDraft.trim() === '' || busy} onClick={addLabel}>
                <Trans>Add</Trans>
              </Button>
              <Button
                size="small"
                onClick={() => {
                  setLabelOpen(false);
                  setLabelDraft('');
                }}
              >
                <Trans>Cancel</Trans>
              </Button>
              <span className={`${small} ${muted}`}>
                <Trans>40 characters at most, one line</Trans>
              </span>
            </div>
          ) : null}
        </div>
      </div>
      {curator ? (
        <span className={`${small} ${muted}`}>
          <Trans>
            After a configuration change, “Relaunch enrichment” puts this person back in the queue; the current
            enrichment stays in the history.
          </Trans>
        </span>
      ) : null}
    </div>
  );

  const historyCount = p.history.length;
  const personDisplayName = p.name === null || p.name === '' ? (isDemo ? t`No name` : `@${p.login}`) : shown(p.name);
  const drawerTitle = (
    <span className={`inline-flex min-w-0 items-center gap-1.5 text-body font-normal ${muted}`}>
      <Link to="/p/$slug/stargazers" params={{ slug }} className="shrink-0 text-primary-text">
        <Trans>Stargazers</Trans>
      </Link>
      <span aria-hidden="true">/</span>
      <span className="truncate font-semibold text-base-content">{isDemo ? personDisplayName : `@${p.login}`}</span>
    </span>
  );
  return renderInDrawer(
    drawerTitle,
    <main className={pageShell}>
      {failure === null ? null : (
        <Notice
          kind="err"
          onClose={() => {
            write.reset();
            noteWrite.reset();
            removeAddress.reset();
          }}
        >
          <span className={small}>{errorMessage(failure, locale) ?? t`The action failed.`}</span>
        </Notice>
      )}

      <section aria-label={t`GitHub profile`} data-testid="person-profile" className={`${card} flex flex-col gap-3.5`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-4">
            <PersonAvatar
              name={p.name}
              login={isDemo ? '—' : p.login}
              email={p.emails[0]?.email ?? null}
              githubId={p.githubId}
              remote={!isDemo && !p.fixture}
              size="page"
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <h1 className={h1}>{personDisplayName}</h1>
                {isDemo || p.name === null || p.name === '' ? null : <span className={muted}>@{p.login}</span>}
                {p.fixture ? (
                  <span className={tag}>
                    <Trans>Fictitious person</Trans>
                  </span>
                ) : null}
              </div>
              {p.location !== null && p.location !== '' ? (
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-body text-base-content">
                  <span>{p.location}</span>
                  {employerName === null || employerName === '' ? null : (
                    <>
                      <span aria-hidden="true" className={muted}>
                        ·
                      </span>
                      {employerCompanyKey === null ? (
                        <span>{employerName}</span>
                      ) : (
                        <Link
                          to="/p/$slug/companies/$companyKey"
                          params={{ slug, companyKey: employerCompanyKey }}
                          className="font-medium text-primary-text no-underline hover:underline"
                        >
                          {employerName}
                        </Link>
                      )}
                    </>
                  )}
                </span>
              ) : employerName !== null && employerName !== '' ? (
                <span className="text-body text-base-content">
                  {employerCompanyKey === null ? (
                    employerName
                  ) : (
                    <Link
                      to="/p/$slug/companies/$companyKey"
                      params={{ slug, companyKey: employerCompanyKey }}
                      className="font-medium text-primary-text no-underline hover:underline"
                    >
                      {employerName}
                    </Link>
                  )}
                </span>
              ) : null}
              <div className="flex flex-wrap items-center gap-1.5">
                {currentEnrichment !== null && p.enrichState === 'done' ? (
                  <span className={tagGreen}>{t`Enriched ${date} · configuration v${version}`}</span>
                ) : (
                  <StateTag state={p.enrichState} />
                )}
                {toReview ? (
                  <Link
                    to="/p/$slug/review"
                    params={{ slug }}
                    search={reviewCase === undefined ? {} : { case: reviewCase }}
                    className={tagGold}
                  >
                    <Trans>New enrichment to review</Trans>
                  </Link>
                ) : null}
                {suspectTags}
              </div>
            </div>
          </div>
          <div className="relative flex shrink-0 flex-col items-end gap-1.5">
            <div className="flex flex-wrap justify-end gap-2">
              {p.fixture ? null : (
                <Button
                  type="primary"
                  href={personLink(`https://github.com/${encodeURIComponent(p.login)}`, false) ?? undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="no-underline hover:no-underline"
                >
                  <Trans>Open on GitHub</Trans>
                </Button>
              )}
              {curator ? (
                <>
                  <Tooltip
                    title={
                      <span className="flex flex-col gap-0.5">
                        <span>{suspectActionLabel}</span>
                        <span>{ownerOnlyLabel}</span>
                      </span>
                    }
                  >
                    <Button
                      icon={
                        effectiveSuspect ? (
                          <CheckCircleOutlined aria-hidden="true" />
                        ) : (
                          <FlagOutlined aria-hidden="true" />
                        )
                      }
                      aria-label={suspectActionLabel}
                      disabled={busy}
                      onClick={() => write.mutate(() => api.suspectPerson(slug, personId, !effectiveSuspect))}
                    />
                  </Tooltip>
                  {p.suspectOverride === null ? null : (
                    <Tooltip
                      title={
                        <span className="flex flex-col gap-0.5">
                          <span>{automaticRuleTooltip}</span>
                          <span>{ownerOnlyLabel}</span>
                        </span>
                      }
                    >
                      <Button
                        icon={<UndoOutlined aria-hidden="true" />}
                        aria-label={t`Use the automatic rule`}
                        disabled={busy}
                        onClick={() => write.mutate(() => api.suspectPerson(slug, personId, null))}
                      />
                    </Tooltip>
                  )}
                  <span className="relative inline-flex">
                    <Tooltip
                      title={
                        <span className="flex flex-col gap-0.5">
                          <span>{relaunchTooltip}</span>
                          <span>{ownerOnlyLabel}</span>
                        </span>
                      }
                    >
                      <span
                        className="inline-flex rounded-field"
                        tabIndex={busy || pending || freeLimitBlocksRelaunch ? 0 : undefined}
                      >
                        <Button
                          icon={<ReloadOutlined aria-hidden="true" />}
                          aria-label={t`Relaunch enrichment`}
                          disabled={busy || pending || freeLimitBlocksRelaunch}
                          onClick={() => (toReview ? setRelaunchAsk(!relaunchAsk) : relaunch())}
                        />
                      </span>
                    </Tooltip>
                    <Popover
                      label={t`Relaunch the enrichment?`}
                      open={relaunchAsk}
                      onClose={() => setRelaunchAsk(false)}
                      align="right"
                    >
                      <span className="font-medium text-base-content">
                        <Trans>Relaunch the enrichment?</Trans>
                      </span>
                      <span className={`${small} ${muted}`}>
                        <Trans>
                          The enrichment to review will be hidden. The person goes back in the queue; the current
                          enrichment stays in the history.
                        </Trans>
                      </span>
                      <span className="flex justify-end gap-2">
                        <Button size="small" onClick={() => setRelaunchAsk(false)}>
                          <Trans>Cancel</Trans>
                        </Button>
                        <Button size="small" type="primary" onClick={relaunch}>
                          <Trans>Relaunch</Trans>
                        </Button>
                      </span>
                    </Popover>
                  </span>
                </>
              ) : null}
              {remover ? (
                <Tooltip
                  title={
                    <span className="flex flex-col gap-0.5">
                      <span>{deleteTooltip}</span>
                      <span>{ownerOnlyLabel}</span>
                    </span>
                  }
                >
                  <Button
                    danger
                    icon={<DeleteOutlined aria-hidden="true" />}
                    aria-label={t`Delete and never process again`}
                    onClick={() => {
                      remove.reset();
                      setConfirmation('');
                      setDeleting(true);
                    }}
                  />
                </Tooltip>
              ) : null}
            </div>
          </div>
        </div>

        {p.bio === null || p.bio === '' ? null : (
          <p className="m-0 text-body text-base-content/80">{quoted(locale, shown(p.bio))}</p>
        )}

        <PersonLinksRow links={headerLinks} fixture={p.fixture} />

        <dl className="m-0 flex flex-wrap items-baseline gap-x-5 gap-y-2 border-0 border-t border-solid border-base-content/5 pt-3 text-caption [&_dd]:m-0 [&_dd]:[overflow-wrap:anywhere] [&_dt]:m-0 [&_dt]:text-base-content/70">
          {p.company === null || p.company === '' ? null : (
            <div className="inline-flex items-baseline gap-1.5">
              <dt>
                <Trans>Company</Trans>
              </dt>
              <dd className="font-medium text-base-content">{shown(p.company)}</dd>
            </div>
          )}
          <div className="inline-flex items-baseline gap-1.5">
            <dt>
              <Trans>Location</Trans>
            </dt>
            <dd className="font-medium text-base-content">{p.location ?? '—'}</dd>
          </div>
          <div className="inline-flex items-baseline gap-1.5">
            <dt>
              <Trans>Followers</Trans>
            </dt>
            <dd className="font-medium tabular-nums text-base-content">{number(p.followers)}</dd>
          </div>
          <div className="inline-flex items-baseline gap-1.5">
            <dt>
              <Trans>Public repos</Trans>
            </dt>
            <dd className="font-medium tabular-nums text-base-content">{number(p.publicRepos)}</dd>
          </div>
          <div className="inline-flex items-baseline gap-1.5">
            <dt>
              <Trans>Account created</Trans>
            </dt>
            <dd className="font-medium text-base-content">
              {p.githubCreatedAt === null ? '—' : month(p.githubCreatedAt)}
            </dd>
          </div>
          {p.languages.length === 0 ? null : (
            <div className="inline-flex items-baseline gap-1.5">
              <dt>
                <Trans>Dominant languages</Trans>
              </dt>
              <dd className="font-medium text-base-content">{p.languages.join(', ')}</dd>
            </div>
          )}
          {p.orgs.length === 0 ? null : (
            <div className="inline-flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
              <dt>
                <Trans>Public orgs</Trans>
              </dt>
              <dd className="font-medium text-base-content">
                {p.orgs.map((org, index) => (
                  <span key={org}>
                    {index > 0 ? ', ' : ''}
                    <Address url={`https://github.com/${encodeURIComponent(org)}`} fixture={p.fixture}>
                      {org}
                    </Address>
                  </span>
                ))}
              </dd>
            </div>
          )}
        </dl>

        <StarredReposLine repos={p.starredRepos} />
      </section>

      <section className={`${card} !p-0`}>
        <Tabs
          activeKey={tab}
          onChange={setTab}
          tabBarStyle={{ padding: '0 24px', margin: 0 }}
          items={[
            { key: 'enrichment', label: t`Enrichment`, children: enrichmentTab },
            {
              key: 'history',
              label: t`History (${String(historyCount)})`,
              children: <HistoryTab view={p} currentConfidence={confidence} onView={setDrawer} />,
            },
          ]}
        />
      </section>

      {correcting === null ? null : (
        <CorrectionModal
          key={correctionField(correcting)}
          target={correcting}
          employerName={employerName}
          saving={correction.isPending}
          error={correction.error}
          onCancel={() => setCorrecting(null)}
          onApply={(body) => correction.mutate({ field: correctionField(correcting), body })}
        />
      )}

      <Modal
        title={t`Delete and never process again`}
        open={deleting}
        onCancel={() => setDeleting(false)}
        onOk={() => remove.mutate()}
        okText={t`Delete`}
        cancelText={t`Cancel`}
        okButtonProps={{
          danger: true,
          type: 'primary',
          disabled: confirmation.trim() === '',
          loading: remove.isPending,
        }}
      >
        <div className="flex flex-col gap-3.5">
          <span>
            <Trans>The person will be deleted and sync will never recreate them. Type their login to confirm.</Trans>
          </span>
          <div className="flex flex-col gap-1">
            <label htmlFor="delete-confirmation" className="font-medium">
              <Trans context="person identifier">Login</Trans>
            </label>
            <Input
              id="delete-confirmation"
              value={confirmation}
              placeholder={isDemo ? '' : p.login}
              status={deleteError === null ? undefined : 'error'}
              aria-invalid={deleteError !== null}
              onChange={(event) => setConfirmation(event.target.value)}
              onPressEnter={() => confirmation.trim() !== '' && remove.mutate()}
            />
            {deleteError === null ? null : (
              <span role="alert" className={`${small} text-error-content`}>
                {deleteError}
              </span>
            )}
          </div>
        </div>
      </Modal>

      <EnrichmentDrawer enrichmentId={drawer} fixture={p.fixture} onClose={() => setDrawer(null)} />
    </main>,
  );
}
