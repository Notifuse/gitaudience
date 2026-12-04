import { EditOutlined } from '@ant-design/icons';
import type { PersonFact, PersonProfile, PersonView } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { Button, Tooltip } from 'antd';
import type { ReactNode } from 'react';
import { bareUrl, pendingGroups } from '../../people/person.js';
import { useProject } from '../../projects/context.js';
import { useFactValue } from './dossier.js';
import {
  groupRowSmall,
  h2,
  LevelTag,
  mono,
  muted,
  mutedSoft,
  Notice,
  small,
  src,
  table,
  tableSmall,
  tag,
  tagGold,
  td,
  tdSmall,
  th,
  thSmall,
  useDates,
  useShown,
} from './ui.js';

export function useCorrectedBy(view: Pick<PersonView, 'actors'>): (by?: number, at?: string) => string {
  const { t } = useLingui();
  const { fullDay } = useDates();
  return (by, at) => {
    const email = view.actors.find((actor) => actor.id === by)?.email ?? '—';
    return t`Corrected by ${String(email)} on ${at === undefined ? '—' : fullDay(at)}`;
  };
}

interface OwnerActions {
  owner: boolean;
  busy: boolean;
  onCorrect: () => void;
  onRemove?: () => void;
}

function Actions({ owner, busy, onCorrect, onRemove }: OwnerActions) {
  const { t } = useLingui();
  if (!owner) return null;
  return (
    <span className="inline-flex items-center gap-1.5">
      {onRemove === undefined ? null : (
        <Button size="small" disabled={busy} onClick={onRemove}>
          <Trans>Remove correction</Trans>
        </Button>
      )}
      <Tooltip title={t`Correct`}>
        <Button
          size="small"
          color="primary"
          variant="filled"
          icon={<EditOutlined aria-hidden="true" />}
          aria-label={t`Correct`}
          disabled={busy}
          onClick={onCorrect}
        />
      </Tooltip>
    </span>
  );
}

function OwnerHead({ owner, cellClass = th }: { owner: boolean; cellClass?: string }) {
  return (
    <th className={`${cellClass} text-right`}>
      {owner ? (
        <span className={`${small} ${muted} font-normal`}>
          <Trans>Owner</Trans>
        </span>
      ) : null}
    </th>
  );
}

export function ProfilesTable({
  view,
  owner,
  busy,
  onCorrect,
  onRemove,
}: {
  view: PersonView;
  owner: boolean;
  busy: boolean;
  onCorrect: (profile: PersonProfile) => void;
  onRemove: (profile: PersonProfile) => void;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const shown = useShown();
  const { fullDay } = useDates();
  const correctedBy = useCorrectedBy(view);
  return (
    <section className="flex flex-col gap-2">
      <h2 className={h2}>
        <Trans>Target profiles</Trans>
      </h2>
      <div className="overflow-x-auto">
        <table className={`${table} min-w-[640px]`}>
          <thead>
            <tr>
              <th className={th}>
                <Trans>Profile</Trans>
              </th>
              <th className={th}>
                <Trans>Level</Trans>
              </th>
              <th className={th}>
                <Trans context="profile note">Reason</Trans>
              </th>
              <OwnerHead owner={owner} />
            </tr>
          </thead>
          <tbody>
            {view.profiles.map((profile) => (
              <tr key={profile.profileId}>
                <td className={`${td} w-[220px] font-medium`}>
                  <Link
                    to="/p/$slug/profiles/$profileId"
                    params={{ slug, profileId: String(profile.profileId) }}
                    className="font-medium text-primary-text no-underline hover:underline"
                  >
                    {shown(profile.name)}
                  </Link>
                </td>
                <td className={`${td} whitespace-nowrap`}>
                  <span className="flex flex-col items-start gap-1">
                    {profile.level === null ? (
                      <span className={tag}>
                        <Trans>Not scored</Trans>
                      </span>
                    ) : (
                      <LevelTag level={profile.level} />
                    )}
                    {profile.stale ? (
                      <span className={tagGold}>
                        {profile.origin === 'override' ? t`Profile changed since` : t`To recompute`}
                      </span>
                    ) : null}
                  </span>
                </td>
                <td className={td}>
                  <span className="flex flex-col gap-0.5">
                    <span>{profile.reason === null ? '—' : shown(profile.reason)}</span>
                    <span className={`${small} ${muted}`}>
                      {profile.origin === 'override'
                        ? correctedBy(profile.by, profile.at)
                        : profile.origin === 'agent'
                          ? `${t`Agent note`}${profile.scoredAt === null ? '' : ` · ${fullDay(profile.scoredAt)}`}`
                          : null}
                    </span>
                  </span>
                </td>
                <td className={`${td} whitespace-nowrap text-right`}>
                  <Actions
                    owner={owner}
                    busy={busy}
                    onCorrect={() => onCorrect(profile)}
                    {...(profile.origin === 'override' ? { onRemove: () => onRemove(profile) } : {})}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function SourceLink({ sourceId, dossier }: { sourceId: string; dossier: PersonView['dossier'] }) {
  const shown = useShown();
  const url = dossier?.sources.find((source) => source.sourceId === sourceId)?.url;
  return (
    <a href={`#src-${sourceId}`} className={src}>
      <b className={mono}>{sourceId}</b> {url === undefined ? null : shown(bareUrl(url))}
    </a>
  );
}

function FactValues({ fact, view }: { fact: PersonFact; view: PersonView }) {
  const { t } = useLingui();
  const factValue = useFactValue();
  const correctedBy = useCorrectedBy(view);
  const values = fact.values ?? [];
  const source = (sourceId?: string): ReactNode =>
    fact.origin === 'override' ? (
      correctedBy(fact.by, fact.at)
    ) : sourceId === undefined ? (
      '—'
    ) : (
      <SourceLink sourceId={sourceId} dossier={view.dossier} />
    );
  const row = (key: string, text: ReactNode, className: string, sourceNode: ReactNode, pending = false) => (
    <span key={key} className="grid grid-cols-2 items-center gap-3 py-0.5">
      <span className="flex flex-wrap items-center gap-1.5">
        <span className={className}>{text}</span>
        {pending ? (
          <span className={tagGold}>
            <Trans>To confirm</Trans>
          </span>
        ) : null}
      </span>
      <span className={small}>{sourceNode}</span>
    </span>
  );
  const shownValues = fact.state === 'known' ? values : values.filter((value) => value.pending);
  return (
    <>
      {shownValues.map((value) => {
        const text = factValue(value.value, value.display);
        return row(
          `${String(value.value)}:${value.sourceId ?? ''}`,
          value.removed ? t`${String(text)} (removed)` : text,
          value.pending ? muted : '',
          source(value.sourceId),
          value.pending,
        );
      })}
      {fact.state === 'unknown' && shownValues.length === 0
        ? row('unknown', t`Unknown`, muted, fact.origin === 'override' ? correctedBy(fact.by, fact.at) : '—')
        : null}
      {fact.state === 'not_searched' ? row('not_searched', t`Not searched`, muted, '—') : null}
    </>
  );
}

function FactRow({
  fact,
  view,
  owner,
  busy,
  indent,
  onCorrect,
  onRemove,
}: {
  fact: PersonFact;
  view: PersonView;
  owner: boolean;
  busy: boolean;
  indent: boolean;
  onCorrect: (fact: PersonFact) => void;
  onRemove: (fact: PersonFact) => void;
}) {
  return (
    <tr>
      <td className={`${tdSmall} ${muted} w-[170px] ${indent ? 'pl-5' : ''}`}>{fact.label}</td>
      <td className={tdSmall} colSpan={2}>
        <FactValues fact={fact} view={view} />
      </td>
      <td className={`${tdSmall} whitespace-nowrap text-right`}>
        <Actions
          owner={owner}
          busy={busy}
          onCorrect={() => onCorrect(fact)}
          {...(fact.origin === 'override' ? { onRemove: () => onRemove(fact) } : {})}
        />
      </td>
    </tr>
  );
}

export function FactsTable({
  view,
  owner,
  busy,
  dayOne,
  onCorrectFact,
  onRemoveFact,
  onCorrectEmployer,
  onRemoveEmployer,
  onDecide,
}: {
  view: PersonView;
  owner: boolean;
  busy: boolean;
  dayOne: boolean;
  onCorrectFact: (fact: PersonFact) => void;
  onRemoveFact: (fact: PersonFact) => void;
  onCorrectEmployer: () => void;
  onRemoveEmployer: () => void;
  onDecide: (decision: 'confirm' | 'clear', fromEmployerKey: string) => void;
}) {
  const { slug } = useProject();
  const { t } = useLingui();
  const shown = useShown();
  const correctedBy = useCorrectedBy(view);
  const personFacts = view.facts.filter((fact) => fact.scope === 'person');
  const companyFacts = view.facts.filter((fact) => fact.scope === 'company');
  const effective = view.employer;
  const groups = pendingGroups(view);
  const employerName = effective === 'unknown' ? null : shown(effective.name);
  const employerText =
    effective === 'unknown'
      ? null
      : `${shown(effective.name)}${effective.domain === null ? '' : ` (${effective.domain})`}`;
  return (
    <section className="flex flex-col gap-2">
      <h2 className={h2}>
        <Trans>Facts</Trans>
      </h2>
      <div className="overflow-x-auto">
        <table className={`${tableSmall} min-w-[640px]`}>
          <thead>
            <tr>
              <th className={thSmall}>
                <Trans>Fact</Trans>
              </th>
              <th className={thSmall}>
                <Trans>Value</Trans>
              </th>
              <th className={thSmall}>
                <Trans>Source</Trans>
              </th>
              <OwnerHead owner={owner} cellClass={thSmall} />
            </tr>
          </thead>
          <tbody>
            {personFacts.map((fact) => (
              <FactRow
                key={fact.key}
                fact={fact}
                view={view}
                owner={owner}
                busy={busy}
                indent={false}
                onCorrect={onCorrectFact}
                onRemove={onRemoveFact}
              />
            ))}
            <tr>
              <td className={groupRowSmall} colSpan={4}>
                <Trans>Company facts</Trans>
              </td>
            </tr>
            <tr>
              <td className={`${tdSmall} ${muted}`}>
                <Trans>Employer</Trans>
              </td>
              <td className={tdSmall} colSpan={2}>
                <span className="grid grid-cols-2 items-center gap-3">
                  {effective === 'unknown' ? (
                    <span className={muted}>
                      <Trans>Unknown</Trans>
                    </span>
                  ) : effective.companyKey === null ? (
                    <span className="font-medium">{employerText}</span>
                  ) : (
                    <Link
                      to="/p/$slug/companies/$companyKey"
                      params={{ slug, companyKey: effective.companyKey }}
                      className="font-medium text-primary-text"
                    >
                      {employerText}
                    </Link>
                  )}
                  <span className={small}>
                    {effective === 'unknown' ? (
                      '—'
                    ) : effective.origin === 'override' ? (
                      correctedBy(effective.by, effective.at)
                    ) : effective.sourceId === undefined ? (
                      '—'
                    ) : (
                      <SourceLink sourceId={effective.sourceId} dossier={view.dossier} />
                    )}
                  </span>
                </span>
              </td>
              <td className={`${tdSmall} whitespace-nowrap text-right`}>
                <Actions
                  owner={owner}
                  busy={busy}
                  onCorrect={onCorrectEmployer}
                  {...(effective !== 'unknown' && effective.origin === 'override'
                    ? { onRemove: onRemoveEmployer }
                    : {})}
                />
              </td>
            </tr>
            {groups.map((group) => {
              const facts = group.facts.join(', ');
              const former = group.name === null ? '—' : shown(group.name);
              const employer = employerName ?? '';
              const text =
                employerName === null
                  ? t`These company facts were found for ${former}, which is no longer the employer. The current employer is unknown: you can only remove them, or first correct the employer to confirm them.`
                  : group.name === null
                    ? t`The employer was corrected: these company facts were found for a former employer whose name is not known. Confirm them for ${employer} or remove them.`
                    : t`The employer was corrected: these company facts were found for ${String(former)}. Confirm them for ${String(employer)} or remove them.`;
              return (
                <tr key={group.key}>
                  <td
                    className="border-0 border-b border-solid border-base-content/5 px-2 py-2 align-middle text-caption text-base-content"
                    colSpan={4}
                  >
                    <Notice kind="warn" role="status">
                      <span className="font-medium">{t`To confirm · ${facts}`}</span>
                      <span className={small}>{text}</span>
                      {owner ? (
                        <span className="flex flex-wrap gap-2">
                          {employerName === null ? null : (
                            <Button disabled={busy} onClick={() => onDecide('confirm', group.key)}>
                              {t`Confirm for ${String(employerName)}`}
                            </Button>
                          )}
                          <Button disabled={busy} onClick={() => onDecide('clear', group.key)}>
                            <Trans>Remove these values</Trans>
                          </Button>
                          <span className={`${small} ${mutedSoft} self-center`}>
                            <Trans>
                              Owner only · until then, these values do not count for the company or in filters
                            </Trans>
                          </span>
                        </span>
                      ) : null}
                    </Notice>
                  </td>
                </tr>
              );
            })}
            {companyFacts.map((fact) => (
              <FactRow
                key={fact.key}
                fact={fact}
                view={view}
                owner={owner}
                busy={busy}
                indent
                onCorrect={onCorrectFact}
                onRemove={onRemoveFact}
              />
            ))}
          </tbody>
        </table>
      </div>
      <span className={`${small} ${muted}`}>
        {dayOne ? (
          <Trans>“Not searched”: no enrichment has searched this fact yet.</Trans>
        ) : (
          <>
            <Trans>“Unknown”: the agent searched without finding evidence.</Trans>{' '}
            <Trans>
              “Not searched”: the fact was not in the configuration of this enrichment; it will be at the next one.
            </Trans>
          </>
        )}{' '}
        <Trans>
          A manual correction (owner only) overrides every present and future enrichment until it is removed.
        </Trans>
      </span>
    </section>
  );
}
