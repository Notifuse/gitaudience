import { RightOutlined } from '@ant-design/icons';
import type { EnrichmentView, ServerReviewCheck } from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Button } from 'antd';
import { type ReactNode, useEffect, useState } from 'react';
import { card } from '../../components/ui.js';
import { bareUrl } from '../../people/person.js';
import { caseFacts, caseSources, fieldFindings } from '../../people/review.js';
import { personLink } from '../../person-links.js';
import { InfoTip } from '../reports/ui.js';
import { h3, LevelTag, muted, small, src, tag, tagRed, useShown } from './ui.js';

type Source = NonNullable<EnrichmentView['dossier']>['sources'][number];
type Account = NonNullable<EnrichmentView['dossier']>['publicAccounts'][number];

/** Safe person external link (http(s) only, never rendered as link on fictitious data). */
export function Address({
  url,
  fixture,
  className,
  children,
}: {
  url: string;
  fixture: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const shown = useShown();
  const href = personLink(url, fixture);
  const text = children ?? shown(bareUrl(url));
  return href === null ? (
    <span className={className}>{text}</span>
  ) : (
    <a href={href} target="_blank" rel="noopener noreferrer" className={`text-primary-text ${className ?? ''}`}>
      {text}
    </a>
  );
}

export function useReasons() {
  const { t } = useLingui();
  const agent = (reason: string): string => {
    switch (reason) {
      case 'low_confidence':
        return t`low confidence`;
      case 'flag:identity_uncertain':
        return t`identity uncertain`;
      case 'flag:employer_unconfirmed':
        return t`employer unconfirmed`;
      case 'flag:company_account':
        return t`company account`;
      case 'flag:sensitive_content':
        return t`sensitive content`;
      case 'flag:non_factual':
        return t`not factual`;
      default:
        return reason.startsWith('flag:') ? reason.slice('flag:'.length) : reason;
    }
  };
  const server = (code: ServerReviewCheck): string => {
    switch (code) {
      case 'evidence_not_admissible':
        return t`source cited without notes`;
      case 'company_fact_without_employer':
        return t`company fact without employer`;
      case 'sensitive_text':
        return t`sensitive term`;
      case 'search_snippet_evidence':
        return t`search result cited`;
      case 'insufficient_research':
        return t`insufficient research: no page read although the profile has a website, a company or repositories`;
      case 'sampled':
        return t`random sample (2%)`;
    }
  };
  return { agent, server };
}

export function SourceKind({ kind }: { kind: Source['kind'] }) {
  switch (kind) {
    case 'page':
      return (
        <span className={tag}>
          <Trans context="source kind">Page</Trans>
        </span>
      );
    case 'github_profile':
      return (
        <span className={tag}>
          <Trans>GitHub profile</Trans>
        </span>
      );
    case 'search_snippet':
      return (
        <span className={tag}>
          <Trans>Search result</Trans>
        </span>
      );
  }
}

export function useAccountType(): (type: Account['type']) => string {
  const { t } = useLingui();
  return (type) => {
    switch (type) {
      case 'x':
        return t`X`;
      case 'mastodon':
        return t`Mastodon`;
      case 'bluesky':
        return t`Bluesky`;
      case 'linkedin':
        return t`LinkedIn`;
      case 'blog':
        return t`Blog`;
      case 'other':
        return t({ message: 'Other', context: 'account type' });
    }
  };
}

export function SourceImage({ source, fixture }: { source: Source; fixture: boolean }) {
  const { t } = useLingui();
  const shown = useShown();
  if (source.imageUrl === undefined || source.imageRejected !== null || fixture) return null;
  const href = personLink(source.imageUrl, false);
  return (
    <span className={`flex flex-wrap items-center gap-2 ${small}`}>
      <span className={muted}>{t`Image: ${shown(source.imageUrl)}`}</span>
      {href === null ? null : (
        <Button
          size="small"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="no-underline hover:no-underline"
        >
          <Trans>Open image</Trans>
        </Button>
      )}
    </span>
  );
}

export function SearchSnippet({ source }: { source: Source }) {
  const { t } = useLingui();
  if (source.kind !== 'search_snippet') return null;
  const hint = (value: Source['matchedOn'][number]) => {
    switch (value) {
      case 'name':
        return t({ message: 'name', context: 'matched_on' });
      case 'employer':
        return t({ message: 'employer', context: 'matched_on' });
      case 'location':
        return t({ message: 'location', context: 'matched_on' });
      case 'github_link':
        return t({ message: 'GitHub link', context: 'matched_on' });
      case 'email_domain':
        return t({ message: 'email domain', context: 'matched_on' });
    }
  };
  return (
    <>
      {source.matchedOn.length === 0 ? null : (
        <span className={small}>{t`Matched on: ${source.matchedOn.map(hint).join(', ')}`}</span>
      )}
      <span className={`${small} ${muted}`}>
        <Trans>A search result supports only what it shows.</Trans>
      </span>
    </>
  );
}

export function useFactValue(): (value: boolean | string, display: string) => string {
  const { t } = useLingui();
  const shown = useShown();
  return (value, display) => (value === true ? t`Yes` : value === false ? t`No` : shown(display));
}

/**
 * The research dossier of an enrichment read by fact (redesign of 2026-11-30): the points the server asks to check,
 * the target profiles, one table of facts with the sources they cite (the facts not found greyed at the end), the
 * sources as a list that opens on their notes, then the addresses and accounts seen and, folded, the pages read.
 */
export function CaseDossier({
  view,
  fixture,
  showEmails = true,
}: {
  view: EnrichmentView;
  fixture: boolean;
  /** False on the record of a stargazer: its addresses are shown only by its list of emails (a removed one never shows). */
  showEmails?: boolean;
}) {
  const { t } = useLingui();
  const shown = useShown();
  const reasons = useReasons();
  const factValue = useFactValue();
  const accountType = useAccountType();
  const dossier = view.dossier;
  const blocks = caseSources(view);
  const rows = caseFacts(view);
  const firstFlagged = blocks.find((block) => block.findings.length > 0)?.source.sourceId ?? null;
  // A fact is shown as to check when the server points at it, or at a source it cites.
  const flaggedSources = new Set(
    blocks.filter((block) => block.findings.length > 0).map((block) => block.source.sourceId),
  );
  const [openSource, setOpenSource] = useState<string | null>(firstFlagged);
  // A link to `#src-<id>` (the source chips of the facts of a stargazer's record) opens that source.
  useEffect(() => {
    const openFromHash = () => {
      const match = /^#src-(s[0-9]+)$/.exec(window.location.hash);
      const sourceId = match?.[1];
      if (sourceId === undefined) return;
      setOpenSource(sourceId);
      document.getElementById(`src-${sourceId}`)?.scrollIntoView({ block: 'nearest' });
    };
    openFromHash();
    window.addEventListener('hashchange', openFromHash);
    return () => window.removeEventListener('hashchange', openFromHash);
  }, []);
  const visited = dossier?.pagesVisited ?? [];
  const attempted = (dossier?.pagesAttempted ?? []).filter((page) => !visited.includes(page));
  const emails = showEmails ? (dossier?.emails ?? []) : [];
  const accounts = dossier?.publicAccounts ?? [];
  // #145: the web searches of the crawler; absent from a dossier stored before #145.
  const searches = dossier?.searches;
  const found = rows.filter((row) => row.state === 'known').length;
  const notFound = rows.length - found;
  const findingTags = (codes: readonly ServerReviewCheck[]) =>
    codes.map((code) => (
      <span key={code} className={tagRed}>
        {reasons.server(code)}
      </span>
    ));
  const sourceChip = (sourceId: string) => (
    <button
      key={sourceId}
      type="button"
      onClick={() => setOpenSource(sourceId)}
      className={`${src} cursor-pointer border-0 font-semibold ${openSource === sourceId ? 'ring-1 ring-primary' : ''}`}
    >
      {sourceId}
    </button>
  );

  return (
    <div className="flex flex-col gap-3">
      {view.findings.length === 0 ? null : (
        <div className="flex flex-col gap-1.5 rounded-box border-[0.5px] border-solid border-error-soft-border bg-error-soft px-3.5 py-2.5">
          <span className="font-semibold text-base-content">
            <Plural value={view.findings.length} one="# point to check" other="# points to check" />
          </span>
          {view.findings.map((finding) => (
            <span
              key={`${finding.code}:${finding.sources.join(',')}:${finding.fields.join(',')}`}
              className="flex flex-wrap items-center gap-1.5"
            >
              <span className={tagRed}>{reasons.server(finding.code)}</span>
              {finding.sources.map(sourceChip)}
            </span>
          ))}
        </div>
      )}

      {view.profiles.length === 0 ? null : (
        <section className={dossierCard}>
          <h4 className={h3}>
            <Trans>Target profiles</Trans>
          </h4>
          {view.profiles.map((profile) => (
            <div
              key={profile.profileId}
              className="grid grid-cols-[minmax(0,240px)_auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1"
            >
              <span className="font-medium text-base-content">{profile.name}</span>
              <LevelTag level={profile.level} />
              <span className={`flex flex-wrap items-baseline gap-1.5 ${muted}`}>
                {profile.reason === null ? '—' : shown(profile.reason)}
                {findingTags(fieldFindings(view, `profiles.${profile.profileId}.reason`))}
              </span>
            </div>
          ))}
        </section>
      )}

      <section className={dossierCard}>
        <div className="flex items-baseline justify-between gap-2">
          <h4 className={h3}>
            <Trans>Facts</Trans>
          </h4>
          <span className={`${small} ${muted}`}>{t`${String(found)} found · ${String(notFound)} not found`}</span>
        </div>
        <table className="w-full border-collapse">
          <tbody>
            {rows.map((row) => {
              const sources = [...new Set(row.values.map((value) => value.sourceId))];
              const known = row.state === 'known';
              return (
                <tr
                  key={row.key}
                  className={
                    row.findings.length > 0 || sources.some((id) => flaggedSources.has(id))
                      ? 'bg-error-soft'
                      : undefined
                  }
                >
                  <td className={`${cell} w-[36%] ${muted}`}>{row.label ?? t`Employer`}</td>
                  <td className={cell}>
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className={known ? 'font-medium text-base-content' : muted}>
                        {known
                          ? row.key === 'employer' && view.employer !== 'unknown' && view.employer.domain !== null
                            ? `${shown(view.employer.name)} (${view.employer.domain})`
                            : row.values.map((value) => factValue(value.value, value.display)).join(', ')
                          : t`Not found`}
                      </span>
                      {findingTags(row.findings)}
                    </span>
                  </td>
                  <td className={`${cell} w-px whitespace-nowrap text-right`}>
                    <span className="inline-flex gap-1">{sources.map(sourceChip)}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section className={dossierCard}>
        <div className="flex items-center gap-1.5">
          <h4 className={h3}>
            <Trans>Sources</Trans>
          </h4>
          <InfoTip>
            <Trans>Each fact cites a source of this dossier; the pages themselves are not retained.</Trans>
          </InfoTip>
        </div>
        <div className="flex flex-col">
          {blocks.map(({ source, facts, findings }) => {
            const open = openSource === source.sourceId;
            const count = facts.length;
            return (
              <div
                key={source.sourceId}
                id={`src-${source.sourceId}`}
                className="border-0 border-t-[0.5px] border-solid border-btn-border"
              >
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => setOpenSource(open ? null : source.sourceId)}
                  className="grid w-full cursor-pointer grid-cols-[28px_minmax(0,1fr)_auto_auto_12px] items-center gap-2.5 border-0 bg-transparent px-1 py-2 text-left font-[inherit] text-base-content"
                >
                  <span className={`${src} justify-center font-semibold`}>{source.sourceId}</span>
                  <span className="truncate font-medium">{shown(bareUrl(source.url))}</span>
                  <span className={`${small} ${muted}`}>
                    {count === 0 ? (
                      <Trans>Not cited by any fact</Trans>
                    ) : (
                      <Plural value={count} one="# fact" other="# facts" />
                    )}
                  </span>
                  <span className="flex flex-wrap gap-1">{findingTags(findings)}</span>
                  <RightOutlined
                    aria-hidden="true"
                    className={`text-caption text-base-content/50 transition-transform ${open ? 'rotate-90' : ''}`}
                  />
                </button>
                {open ? (
                  <div className="mb-2.5 ml-[42px] flex flex-col gap-1.5 rounded-box bg-base-200 px-3 py-2">
                    <span className="flex flex-wrap items-center gap-2">
                      <Address url={source.url} fixture={fixture} className={small} />
                      <SourceKind kind={source.kind} />
                    </span>
                    {source.notes === '' ? (
                      <span className={muted}>
                        <Trans>(no notes)</Trans>
                      </span>
                    ) : (
                      <span className="whitespace-pre-line leading-relaxed">{shown(source.notes)}</span>
                    )}
                    <SearchSnippet source={source} />
                    <SourceImage source={source} fixture={fixture} />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </section>

      {emails.length === 0 && accounts.length === 0 ? null : (
        <section className={dossierCard}>
          {emails.length === 0 ? null : (
            <div className="flex flex-col gap-1">
              <h4 className={h3}>
                <Trans>Emails</Trans>
              </h4>
              {emails.map((email) => (
                <span key={email.email} className={`flex flex-wrap gap-x-2 ${small}`}>
                  <span className="font-medium tabular-nums">{email.email}</span>
                  <span className={muted}>{t`Seen on ${shown(bareUrl(email.sourceUrl))}`}</span>
                </span>
              ))}
              {dossier?.emailsTruncated === true ? (
                <span className={`${small} ${muted}`}>
                  <Trans>More than 10 addresses were seen; 10 are kept.</Trans>
                </span>
              ) : null}
            </div>
          )}
          {accounts.length === 0 ? null : (
            <div className="flex flex-col gap-1">
              <h4 className={h3}>
                <Trans>Public accounts</Trans>
              </h4>
              {accounts.map((account) => (
                <span key={`${account.type}:${account.url}`} className={`flex flex-wrap gap-x-2 ${small}`}>
                  <Address url={account.url} fixture={fixture}>
                    {shown(bareUrl(account.url))} ({accountType(account.type)})
                  </Address>
                  <span className={muted}>
                    {t({
                      message: `Seen on ${shown(bareUrl(account.sourceUrl))}`,
                      context: 'public account',
                    })}
                  </span>
                </span>
              ))}
            </div>
          )}
        </section>
      )}

      <details className={`${small} ${muted}`}>
        <summary className="cursor-pointer select-none">
          {[
            t`${String(visited.length)} of 5 pages read`,
            attempted.length === 0 ? t`no page without content` : t`${String(attempted.length)} without content`,
            showEmails && emails.length === 0 ? t`no email seen` : null,
            accounts.length === 0 ? t`no public account` : null,
          ]
            .filter((part) => part !== null)
            .join(' · ')}
        </summary>
        <div className="mt-1.5 grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-base-content/80">
              <Trans>Pages read</Trans>
            </span>
            {visited.map((page) => (
              <Address key={page} url={page} fixture={fixture} />
            ))}
          </div>
          {attempted.length === 0 ? null : (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-base-content/80">
                <Trans>Pages attempted without content</Trans>
              </span>
              {attempted.map((page) => (
                <span key={page}>{shown(bareUrl(page))}</span>
              ))}
            </div>
          )}
          {searches === undefined ? null : (
            // The queries as plain text, never a link (#145): written by the crawler, possibly under a page's influence.
            <div data-searches="" className="flex flex-col gap-0.5">
              <span className="font-medium text-base-content/80">
                <Trans>Web searches</Trans>
              </span>
              {searches.length === 0 ? (
                <span>
                  <Trans>no search</Trans>
                </span>
              ) : (
                searches.map((search, index) => (
                  <span key={search.query} className="flex flex-wrap items-center gap-1.5">
                    <span className="break-all text-base-content/80">{shown(search.query)}</span>
                    <span>{search.used ? t`page opened` : t`no page opened`}</span>
                    {findingTags(fieldFindings(view, `searches.${index}`))}
                  </span>
                ))
              )}
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

const dossierCard = `${card} flex flex-col gap-2.5`;
const cell = 'border-0 border-t-[0.5px] border-solid border-btn-border px-2 py-1.5 align-middle';
