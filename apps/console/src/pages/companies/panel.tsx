import type { CompaniesSummaryView, CompanyDetailView, CompanyFactCard, CompanyPerson } from '@gitaudience/shared';
import { plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { ConfigProvider, Drawer, Tooltip } from 'antd';
import { useEffect, useRef } from 'react';
import { ApiError } from '../../api/client.js';
import { type CoverageLevel, cardBars, companyInitials, coverageLevel, panelState } from '../../companies/search.js';
import { useProject } from '../../projects/context.js';
import { companyQuery } from '../../projects/queries.js';
import { PersonLink } from '../people/person-opener.js';
import { PersonSummaryPopover } from '../people/person-summary.js';
import { invalidateProjectLimit } from '../people/StargazersTable.js';
import { LevelTag, muted, Notice, small, tag, useDates } from '../people/ui.js';
import {
  Bars,
  CardLoading,
  Empty,
  LoadFailure,
  ReportCard,
  useCountryName,
  useDataKind,
  useFactConfig,
  usePersonLabel,
} from '../reports/ui.js';
import { useCompanyTexts, useCompareRepos } from './texts.js';

const NO_MOTION = { motionAppear: false, motionEnter: false, motionLeave: false } as const;
const NO_MOTION_THEME = { token: { motion: false } } as const;

export function CompanyDrawer(props: {
  companyKey: string | null;
  repo: number | undefined;
  summary?: CompaniesSummaryView | undefined;
  onClose: () => void;
}) {
  const { project } = useProject();
  const { t } = useLingui();
  const open = props.companyKey !== null && !project.limit.blockedByLimit;

  useEffect(() => {
    if (props.companyKey !== null && project.limit.blockedByLimit) props.onClose();
  }, [props.companyKey, project.limit.blockedByLimit, props.onClose]);

  return (
    <ConfigProvider theme={NO_MOTION_THEME}>
      <Drawer
        open={open}
        onClose={props.onClose}
        destroyOnHidden
        size="min(640px, 92vw)"
        closable={{ 'aria-label': t`Close` }}
        motion={NO_MOTION}
        maskMotion={NO_MOTION}
        title={t({ message: 'Company details' })}
      >
        {open && props.companyKey !== null ? (
          <CompanyDrawerBody
            companyKey={props.companyKey}
            repo={props.repo}
            summary={props.summary}
            onNavigateProfile={props.onClose}
          />
        ) : null}
      </Drawer>
    </ConfigProvider>
  );
}

function CompanyDrawerBody(props: {
  companyKey: string;
  repo: number | undefined;
  summary?: CompaniesSummaryView | undefined;
  onNavigateProfile: () => void;
}) {
  const { slug } = useProject();
  const queryClient = useQueryClient();
  const detail = useQuery(companyQuery(slug, props.companyKey, props.repo));
  const limitExceeded =
    detail.isError && detail.error instanceof ApiError && detail.error.code === 'project_limit_exceeded';
  const invalidatedError = useRef<unknown>(null);
  useEffect(() => {
    if (!limitExceeded || invalidatedError.current === detail.error) return;
    invalidatedError.current = detail.error;
    void invalidateProjectLimit(queryClient, slug);
  }, [limitExceeded, detail.error, queryClient, slug]);
  const state = panelState(detail);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {state === 'gone' ? (
        <Notice kind="err">
          <span>
            <Trans>This company no longer exists.</Trans>
          </span>
        </Notice>
      ) : state === 'error' ? (
        <LoadFailure error={detail.error} onRetry={() => void detail.refetch()} />
      ) : detail.data !== undefined ? (
        <PanelContent company={detail.data} summary={props.summary} onNavigateProfile={props.onNavigateProfile} />
      ) : (
        <CardLoading />
      )}
    </div>
  );
}

const COVERAGE_DOT: Record<CoverageLevel, string> = {
  all: 'bg-success',
  most: 'bg-warning',
  few: 'bg-warning-content',
  none: 'bg-base-300',
};

/** Share of the enriched stargazers for whom the fact is known, as a coloured dot; the exact count is in the tooltip. */
function CoverageDot({ known, voters }: { known: number; voters: number }) {
  const { t } = useLingui();
  const { number } = useDates();
  const knownText = number(known);
  const votersText = number(voters);
  const label = t`Known for ${knownText} of ${votersText} enriched stargazers`;
  return (
    <Tooltip title={label}>
      <span role="img" aria-label={label} className="inline-flex flex-none items-center p-1">
        <span aria-hidden="true" className={`h-2 w-2 rounded-full ${COVERAGE_DOT[coverageLevel(known, voters)]}`} />
      </span>
    </Tooltip>
  );
}

function PanelContent({
  company,
  summary,
  onNavigateProfile,
}: {
  company: CompanyDetailView;
  summary?: CompaniesSummaryView | undefined;
  onNavigateProfile: () => void;
}) {
  const { slug } = useProject();
  const texts = useCompanyTexts();
  const factConfig = useFactConfig();
  const countryName = useCountryName();
  const { fixture } = useDataKind();
  const { fullDay, number } = useDates();
  const enriched = company.enrichedCount;
  const others = company.stargazers - company.people.length;
  const date = fullDay(company.computedAt);
  const name = texts.shown(company.name);
  return (
    <>
      <div className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className="inline-flex h-11 w-11 flex-none items-center justify-center rounded-selector bg-primary-soft font-semibold text-primary-text"
        >
          {companyInitials(name)}
        </span>
        <div className="flex min-w-0 flex-col">
          <span className="text-title font-semibold text-base-content [overflow-wrap:anywhere]">{name}</span>
          {company.domain === null && company.countries.length === 0 ? null : (
            <span className={`${small} ${muted} flex flex-wrap items-center gap-x-1.5 gap-y-0.5`}>
              {company.domain === null ? null : fixture ? (
                <span>{company.domain}</span>
              ) : (
                <a
                  href={`https://${company.domain}`}
                  target="_blank"
                  rel="noopener noreferrer nofollow"
                  className="text-primary-text"
                >
                  {company.domain}
                </a>
              )}
              {company.domain !== null && company.countries.length > 0 ? <span aria-hidden="true">·</span> : null}
              {company.countries.length === 0 ? null : <span>{company.countries.map(countryName).join(', ')}</span>}
            </span>
          )}
        </div>
      </div>

      {enriched === 0 ? (
        <div className="flex flex-col gap-0.5 rounded-box bg-base-200 px-3.5 py-3">
          <span>
            <Trans>No enriched stargazer in this company.</Trans>
          </span>
          <span className={`${small} ${muted}`}>
            <Trans>Its facts and scores will come with the enrichments of its stargazers.</Trans>
          </span>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          {company.facts.map((entry) => {
            const filter = summary?.filters.find((candidate) => candidate.key === entry.key);
            const publishedFact = factConfig.facts.find((candidate) => candidate.key === entry.key);
            const factType = filter?.type ?? publishedFact?.type;
            const factLabel =
              filter?.label ?? (publishedFact === undefined ? entry.key : texts.shown(publishedFact.label));
            const wide = factType === 'text' || factType === 'list' || factType === 'multi';
            return (
              <div key={entry.key} className={`flex min-w-0 flex-col gap-px ${wide ? 'col-span-2' : ''}`}>
                <span className={`${small} ${muted} flex items-center gap-2`}>
                  <span className="min-w-0 [overflow-wrap:anywhere]">{factLabel}</span>
                  <CoverageDot known={entry.value?.known ?? 0} voters={entry.value?.voters ?? enriched} />
                </span>
                <span className={`[overflow-wrap:anywhere] ${entry.value === null ? muted : 'text-base-content'}`}>
                  {texts.fact(entry.value, true)}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {enriched === 0 || company.profileScores.length === 0 ? null : (
        <div className="flex flex-col gap-2">
          <span className="font-medium text-base-content">
            <Trans>Target profiles</Trans>
          </span>
          {company.profileScores.map((score) => {
            const high = number(score.highCount);
            const medium = number(score.mediumCount);
            return (
              <div key={score.profileId} className="flex flex-col gap-[3px] rounded-box bg-base-200 px-2.5 py-2">
                <span className="font-medium text-base-content [overflow-wrap:anywhere]">
                  <Link
                    to="/p/$slug/profiles/$profileId"
                    params={{ slug, profileId: String(score.profileId) }}
                    onClick={onNavigateProfile}
                    className="font-medium text-primary-text no-underline hover:underline"
                  >
                    {texts.shown(score.name)}
                  </Link>{' '}
                  :{' '}
                  <span className="whitespace-nowrap">
                    <Trans>
                      High {high} · Medium {medium}
                    </Trans>
                  </span>
                </span>
                <span className={`${small} ${muted} inline-flex flex-wrap items-center gap-1.5`}>
                  <Trans>Best level:</Trans>
                  <LevelTag level={score.bestLevel} />
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <span className="font-medium text-base-content">
          <Trans>Stargazers of this company</Trans>
        </span>
        {company.people.map((person) => (
          <PanelPerson key={person.personId} person={person} />
        ))}
        {others > 0 ? (
          <span className={`${small} ${muted} px-2.5`}>
            <Plural value={others} one="and # other" other="and # others" />
          </span>
        ) : null}
      </div>

      {enriched === 0 ? null : (
        <span className={`${small} ${muted}`}>
          <Plural
            value={enriched}
            one={`Company facts: most frequent value among # enriched stargazer, on ${date}.`}
            other={`Company facts: most frequent value among # enriched stargazers, on ${date}.`}
          />
        </span>
      )}
    </>
  );
}

function PanelPerson({ person }: { person: CompanyPerson }) {
  const label = usePersonLabel();
  const texts = useCompanyTexts();
  const repos = useCompareRepos();
  return (
    <PersonSummaryPopover personId={person.personId} placement="left">
      <div>
        <PersonLink
          personId={person.personId}
          className="flex flex-col gap-[3px] rounded-box bg-base-200 px-2.5 py-2 text-base-content no-underline hover:bg-base-content/10 hover:no-underline"
        >
          <span className="flex items-baseline justify-between gap-2">
            <span className="font-medium text-primary-text [overflow-wrap:anywhere]">{label(person)}</span>
            <span className={`${small} ${muted} text-right`}>{person.repos.map(repos.name).join(', ')}</span>
          </span>
          {!person.done ? (
            <span>
              <span className={tag}>
                <Trans>Not enriched yet</Trans>
              </span>
            </span>
          ) : person.profile === null ? null : (
            <span className={`${small} leading-relaxed`}>
              <span className={muted}>{texts.shown(person.profile.name)} : </span>
              <LevelTag level={person.profile.level} />
            </span>
          )}
        </PersonLink>
      </div>
    </PersonSummaryPopover>
  );
}

export function CompanyCards({ summary }: { summary: CompaniesSummaryView }) {
  if (summary.cards.length === 0) return null;
  return (
    <div className="grid grid-cols-[repeat(auto-fit,minmax(min(340px,100%),1fr))] gap-6">
      {summary.cards.map((factCard) => (
        <FactCard key={factCard.key} card={factCard} total={summary.companies} />
      ))}
    </div>
  );
}

function FactCard({ card: factCard, total }: { card: CompanyFactCard; total: number }) {
  const { t } = useLingui();
  const texts = useCompanyTexts();
  const { number } = useDates();
  const label = texts.shown(factCard.label);
  const known = number(factCard.known);
  const all = number(total);
  const { shown, others } = cardBars(factCard);
  const tip = (name: string, companies: number) =>
    t({
      message: plural(companies, { one: `${name}: # company`, other: `${name}: # companies` }),
    });
  const otherValues = others === null ? null : others.values;
  const rows = [
    ...shown.map((bar) => {
      const name = texts.option(bar.value);
      return { id: bar.value.key, label: name, count: bar.count, grey: bar.value.removed, title: tip(name, bar.count) };
    }),
    ...(others === null || otherValues === null
      ? []
      : [
          {
            id: '…others',
            label: t({
              message: plural(otherValues, { one: '# other', other: '# others' }),
            }),
            count: others.count,
            grey: true,
            title: tip('…', others.count),
          },
        ]),
  ];
  return (
    <ReportCard
      title={<Trans>Distribution of companies: {label}</Trans>}
      subtitle={
        total === 0 ? (
          <Trans>Unit: distinct companies · most frequent value among the enriched stargazers of each company</Trans>
        ) : (
          <Trans>
            Unit: distinct companies · most frequent value among the enriched stargazers of each company · known for{' '}
            {known} of {all}
          </Trans>
        )
      }
    >
      {rows.length === 0 ? (
        <Empty>
          <span>
            <Trans>No company has a value for this fact yet.</Trans>
          </span>
        </Empty>
      ) : (
        <Bars base={null} list={false} columns={[170, 44]} rows={rows} />
      )}
    </ReportCard>
  );
}
