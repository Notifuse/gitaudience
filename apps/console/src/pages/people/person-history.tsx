import {
  type PersonEventDetail,
  type PersonEventKind,
  type PersonView,
  personEventDetailSchemas,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Button, Drawer, Skeleton } from 'antd';
import { z } from 'zod';
import { LinkButton } from '../../components/LinkButton.js';
import { overrideField } from '../../people/person.js';
import { useProject } from '../../projects/context.js';
import { enrichmentCaseQuery } from '../../projects/queries.js';
import { palette } from '../../theme/palette.js';
import { CaseDossier, useReasons } from './dossier.js';
import { h2, muted, Notice, small, tag, tagGold, tagRed, useDates, useShown } from './ui.js';

type HistoryItem = PersonView['history'][number];

type Typed =
  | { [K in PersonEventKind]: { kind: K; detail: PersonEventDetail<K> } }[PersonEventKind]
  | { kind: 'star'; detail: { repo: string; removedAt: string | null } };

const starDetail = z.object({ repo: z.string(), removedAt: z.string().nullable() });

function typed(item: HistoryItem): Typed | null {
  const s = personEventDetailSchemas;
  const read = <T,>(schema: z.ZodType<T>) => {
    const parsed = schema.safeParse(item.detail);
    return parsed.success ? parsed.data : null;
  };
  switch (item.kind) {
    case 'profile_changed': {
      const detail = read(s.profile_changed);
      return detail === null ? null : { kind: 'profile_changed', detail };
    }
    case 'enriched': {
      const detail = read(s.enriched);
      return detail === null ? null : { kind: 'enriched', detail };
    }
    case 'skipped': {
      const detail = read(s.skipped);
      return detail === null ? null : { kind: 'skipped', detail };
    }
    case 'failed':
      return { kind: 'failed', detail: {} };
    case 'validated': {
      const detail = read(s.validated);
      return detail === null ? null : { kind: 'validated', detail };
    }
    case 'hidden': {
      const detail = read(s.hidden);
      return detail === null ? null : { kind: 'hidden', detail };
    }
    case 'relaunched':
      return { kind: 'relaunched', detail: {} };
    case 'overridden': {
      const detail = read(s.overridden);
      return detail === null ? null : { kind: 'overridden', detail };
    }
    case 'override_removed': {
      const detail = read(s.override_removed);
      return detail === null ? null : { kind: 'override_removed', detail };
    }
    case 'suspect_marked': {
      const detail = read(s.suspect_marked);
      return detail === null ? null : { kind: 'suspect_marked', detail };
    }
    case 'email_removed':
      return { kind: 'email_removed', detail: {} };
    case 'enrichment_trimmed':
      return { kind: 'enrichment_trimmed', detail: {} };
    case 'star': {
      const detail = read(starDetail);
      return detail === null ? null : { kind: 'star', detail };
    }
    default:
      return null;
  }
}

type Enrichment = PersonView['enrichments'][number];

interface Line {
  key: string;
  title: string;
  detail: string;
  when: string;
  color: string;
  enrichmentId?: number;
}

function useHistoryLines(view: PersonView, currentConfidence: string | null): Line[] {
  const { t } = useLingui();
  const { dateTime, fullDay } = useDates();
  const actor = (id: number | null) => view.actors.find((item) => item.id === id)?.email ?? '—';
  const by = (id: number | null) => {
    const email = actor(id);
    return t`by ${email}`;
  };
  const fieldName = (key: string) => {
    const named = overrideField(key, view.facts, view.profiles);
    return named.kind === 'employer' ? t`Employer` : named.kind === 'company_facts' ? t`Company facts` : named.name;
  };
  const profileField = (name: 'company' | 'blog' | 'bio' | 'location' | 'email') => {
    switch (name) {
      case 'company':
        return t`Company`;
      case 'blog':
        return t`Website`;
      case 'bio':
        return t`Bio`;
      case 'location':
        return t`Location`;
      case 'email':
        return t`Email`;
    }
  };
  const skipReason = (reason: 'no_public_info' | 'not_a_person' | 'unreachable') =>
    reason === 'no_public_info'
      ? t`no public information`
      : reason === 'not_a_person'
        ? t`not a person`
        : t`unreachable`;
  const enrichmentDetail = (enrichment: Enrichment | undefined, trimmed: boolean) => {
    if (trimmed) return t`Removed by free-tier trim`;
    if (enrichment === undefined) return '';
    const parts: string[] = [];
    if (enrichment.modelDeclared !== null) {
      const model = enrichment.modelDeclared;
      parts.push(t`${String(model)} (declared)`);
    }
    const version = enrichment.configVersion;
    parts.push(t`configuration v${version}`);
    if (enrichment.reviewState === 'validated') parts.push(t`validated`);
    if (enrichment.reviewState === 'hidden') parts.push(t`hidden`);
    if (enrichment.enrichmentId === view.currentEnrichmentId && currentConfidence !== null)
      parts.push(currentConfidence);
    return parts.join(' · ');
  };
  const line = (raw: HistoryItem): Line | null => {
    const item = typed(raw);
    if (item === null) return null;
    const base = { key: `${raw.kind}:${raw.id}`, when: dateTime(raw.at), color: palette.info, detail: '' };
    const at = raw.at;
    const actorId = raw.actor;
    const refId = 'enrichmentId' in raw ? raw.enrichmentId : undefined;
    switch (item.kind) {
      case 'profile_changed':
        return { ...base, title: t`Profile changed`, detail: item.detail.fields.map(profileField).join(', ') };
      case 'enriched': {
        const trimmed = refId === null;
        const id = item.detail.enrichment_id;
        const enrichment = trimmed ? undefined : view.enrichments.find((e) => e.enrichmentId === id);
        const title =
          id === view.currentEnrichmentId
            ? t`Current enrichment`
            : enrichment?.reviewState === 'to_review'
              ? t`Enrichment to review`
              : t`Past enrichment`;
        return {
          ...base,
          title,
          detail: enrichmentDetail(enrichment, trimmed),
          color: trimmed || enrichment?.reviewState === 'to_review' ? palette.warning : palette.success,
          ...(enrichment === undefined ? {} : { enrichmentId: id }),
        };
      }
      case 'skipped': {
        const reason = skipReason(item.detail.skip_reason);
        return { ...base, title: t`Skipped: ${reason}` };
      }
      case 'failed':
        return { ...base, title: t`Failed`, color: palette.error };
      case 'validated':
        return {
          ...base,
          title: t`Validated`,
          detail: refId === null ? `${by(actorId)} · ${t`Removed by free-tier trim`}` : by(actorId),
        };
      case 'hidden':
        return {
          ...base,
          title: t`Hidden`,
          detail: refId === null ? `${by(actorId)} · ${t`Removed by free-tier trim`}` : by(actorId),
        };
      case 'relaunched':
        return { ...base, title: t`Enrichment relaunched`, detail: by(actorId) };
      case 'overridden': {
        const field = fieldName(item.detail.field);
        return { ...base, title: t`Manual correction: ${field}`, detail: by(actorId) };
      }
      case 'override_removed': {
        const field = fieldName(item.detail.field);
        return { ...base, title: t`Correction removed: ${field}`, detail: by(actorId) };
      }
      case 'suspect_marked': {
        const email = actor(actorId);
        const value = item.detail.suspect_override;
        return {
          ...base,
          title: t`Suspect status changed`,
          detail:
            value === true
              ? t`Marked as suspect by ${email}`
              : value === false
                ? t`Marked as not suspect by ${email}`
                : t`Automatic rule restored by ${email}`,
        };
      }
      case 'email_removed':
        return { ...base, title: t`Email address removed`, detail: by(actorId) };
      case 'enrichment_trimmed':
        return {
          ...base,
          title: t`Enrichment trimmed (free tier limit)`,
          detail: actorId === null ? '' : by(actorId),
          color: palette.warning,
        };
      case 'star': {
        const repo = item.detail.repo;
        return {
          ...base,
          when: fullDay(at),
          title: item.detail.removedAt === null ? t`Starred ${repo}` : t`Star removed from ${repo}`,
        };
      }
    }
  };
  return view.history.map(line).filter((item): item is Line => item !== null);
}

export function HistoryTab({
  view,
  currentConfidence,
  onView,
}: {
  view: PersonView;
  currentConfidence: string | null;
  onView: (enrichmentId: number) => void;
}) {
  const lines = useHistoryLines(view, currentConfidence);
  return (
    <div className="flex flex-col px-6 py-5">
      <span className={`${small} ${muted} pb-3.5`}>
        <Trans>Successive enrichments, corrections and GitHub profile changes observed by sync.</Trans>
      </span>
      {lines.map((line) => (
        <div key={line.key} className="grid grid-cols-[16px_minmax(0,1fr)_auto] gap-3 pb-[18px]">
          <span
            className="mt-[5px] box-border h-2.5 w-2.5 rounded-full border-2 border-solid"
            style={{ borderColor: line.color }}
          />
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-base-content">{line.title}</span>
            {line.detail === '' ? null : <span className={muted}>{line.detail}</span>}
            <span className={`${small} ${muted}`}>{line.when}</span>
          </div>
          {line.enrichmentId === undefined ? null : (
            <Button size="small" onClick={() => onView(line.enrichmentId ?? 0)}>
              <Trans context="enrichment action">View</Trans>
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

/**
 * The shell stays mounted (`open` + `destroyOnHidden`) so antd gives the keyboard focus back to the « View » button
 * that opened it (identite-graphique §4.10, #132); `enrichmentId` null closes it, and nothing is loaded or shown then.
 */
export function EnrichmentDrawer({
  enrichmentId,
  fixture,
  onClose,
}: {
  enrichmentId: number | null;
  fixture: boolean;
  onClose: () => void;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const shown = useShown();
  const reasons = useReasons();
  const { dateTime } = useDates();
  const open = enrichmentId !== null;
  const enrichment = useQuery({ ...enrichmentCaseQuery(slug, enrichmentId ?? 0), enabled: open });
  const view = open ? enrichment.data : undefined;
  const toReview = view?.reviewState === 'to_review';
  const confidence =
    view === undefined
      ? ''
      : view.confidence === 'high'
        ? t`high confidence`
        : view.confidence === 'medium'
          ? t`medium confidence`
          : t`low confidence`;
  const agentReasons = view?.agentReasons.map(reasons.agent).join(', ') ?? '';
  const serverChecks = view?.serverReasons.map(reasons.server).join(', ') ?? '';
  return (
    <Drawer
      open={open}
      destroyOnHidden
      size={640}
      onClose={onClose}
      title={
        open ? (
          <span className="flex flex-col gap-1">
            <span className={h2}>{toReview ? <Trans>Enrichment to review</Trans> : <Trans>Enrichment</Trans>}</span>
            {view === undefined ? null : (
              <>
                <span className={`${small} ${muted} font-normal`}>
                  {[
                    dateTime(view.createdAt),
                    t`Configuration v${String(view.configVersion)}`,
                    confidence,
                    ...(view.modelDeclared === null ? [] : [t`${String(view.modelDeclared)} (declared)`]),
                  ].join(' · ')}
                </span>
                <span className="flex flex-wrap gap-1.5 font-normal">
                  <span className={agentReasons === '' ? tag : tagGold}>
                    {agentReasons === '' ? <Trans>Agent: no reason</Trans> : <Trans>Agent: {agentReasons}</Trans>}
                  </span>
                  <span className={serverChecks === '' ? tag : tagRed}>
                    {serverChecks === '' ? <Trans>Server: nothing found</Trans> : <Trans>Server: {serverChecks}</Trans>}
                  </span>
                </span>
              </>
            )}
          </span>
        ) : null
      }
      footer={
        toReview && view !== undefined ? (
          <span className="flex items-center justify-between gap-2">
            <span className={`${small} ${muted}`}>
              <Trans>Left out of reports until validated; the current enrichment is still shown.</Trans>
            </span>
            <LinkButton
              color="primary"
              variant="solid"
              to="/p/$slug/review"
              params={{ slug }}
              search={{ case: view.enrichmentId }}
            >
              <Trans>See in To review</Trans>
            </LinkButton>
          </span>
        ) : null
      }
    >
      {!open ? null : view === undefined && enrichment.isError ? (
        <Notice kind="err">
          <span className={small}>
            <Trans>Check your connection, then try again.</Trans>
          </span>
          <Button className="self-start" onClick={() => void enrichment.refetch()}>
            <Trans>Try again</Trans>
          </Button>
        </Notice>
      ) : view === undefined ? (
        <Skeleton active />
      ) : (
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-1 rounded-box bg-base-200 px-3.5 py-3">
            <span className={`${small} ${muted}`}>
              <Trans>Summary</Trans>
            </span>
            <span>{shown(view.summary)}</span>
          </div>
          <CaseDossier view={view} fixture={fixture} />
        </div>
      )}
    </Drawer>
  );
}
