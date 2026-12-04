import type { PersonView } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { Button, Popover, Tooltip } from 'antd';
import { AtSign, BookOpen, Briefcase, Building2, Cloud, Globe, Link2, MessageCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import type { PersonHeaderLink, PersonLinkKind } from '../../people/person.js';
import { personLink } from '../../person-links.js';
import { palette } from '../../theme/palette.js';
import { dot, muted, useDates, useShown } from './ui.js';

export const STARRED_REPOS_INLINE_MAX = 5;

const repoColors = [palette.primary, palette.info, palette.accent, palette.secondary, palette.warning, palette.success];

function linkIcon(kind: PersonLinkKind): ReactNode {
  const props = { className: 'h-3.5 w-3.5 shrink-0', strokeWidth: 1.5, 'aria-hidden': true as const };
  switch (kind) {
    case 'website':
      return <Globe {...props} />;
    case 'linkedin':
      return <Briefcase {...props} />;
    case 'x':
      return <AtSign {...props} />;
    case 'mastodon':
      return <MessageCircle {...props} />;
    case 'bluesky':
      return <Cloud {...props} />;
    case 'blog':
      return <BookOpen {...props} />;
    case 'company':
      return <Building2 {...props} />;
    case 'other':
      return <Link2 {...props} />;
  }
}

const linkChipBase =
  'inline-flex max-w-[280px] items-center gap-1.5 rounded-field border-[0.5px] border-solid border-btn-border bg-base-200 px-2.5 py-1 text-caption font-medium';

/** Deduplicated external URLs of a stargazer, rendered inside the top identity card. */
export function PersonLinksRow({ links, fixture }: { links: readonly PersonHeaderLink[]; fixture: boolean }) {
  const shown = useShown();
  if (links.length === 0) return null;
  return (
    <div data-testid="person-links" className="flex flex-wrap items-center gap-2">
      {links.map((link) => {
        const href = personLink(link.url, fixture);
        const label = shown(link.label);
        const full = shown(link.url);
        if (href === null) {
          return (
            <span key={link.url} title={full} className={`${linkChipBase} text-base-content`}>
              {linkIcon(link.kind)}
              <span className="truncate">{label}</span>
            </span>
          );
        }
        return (
          <a
            key={link.url}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            title={full}
            className={`${linkChipBase} text-primary-text no-underline transition-colors hover:border-primary-hover hover:bg-primary-soft hover:underline`}
          >
            {linkIcon(link.kind)}
            <span className="truncate">{label}</span>
          </a>
        );
      })}
    </div>
  );
}

/** Starred repositories on one compact line (first 5 inline, Popover with full list when more than 5). */
export function StarredReposLine({ repos }: { repos: PersonView['starredRepos'] }) {
  const { t } = useLingui();
  const { fullDay, number } = useDates();
  if (repos.length === 0) return null;
  const visible = repos.slice(0, STARRED_REPOS_INLINE_MAX);
  const extra = repos.length - visible.length;
  const totalCount = number(repos.length);
  return (
    <div
      data-testid="starred-repos-line"
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-0 border-t border-solid border-base-content/5 pt-3 text-caption"
    >
      <span className={`shrink-0 ${muted}`}>
        <Trans>Starred repositories</Trans>
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        {visible.map((repo, index) => {
          const bullet = (
            <span
              aria-hidden="true"
              className={`${dot} shrink-0`}
              style={{ background: repoColors[index % repoColors.length] }}
            />
          );
          if (repos.length === 1) {
            return (
              <span key={repo.name} className="inline-flex min-w-0 items-center gap-1.5 font-medium text-base-content">
                {bullet}
                <span className="truncate">{repo.name}</span>
                <span className={`font-normal ${muted}`}>· {fullDay(repo.starredAt)}</span>
              </span>
            );
          }
          return (
            <Tooltip key={repo.name} title={fullDay(repo.starredAt)}>
              <span className="inline-flex max-w-[220px] items-center gap-1.5 font-medium text-base-content">
                {bullet}
                <span className="truncate">{repo.name}</span>
              </span>
            </Tooltip>
          );
        })}
        {extra > 0 ? (
          <Popover
            trigger={['hover', 'focus', 'click']}
            placement="bottomLeft"
            content={
              <ul className="m-0 flex max-h-[260px] list-none flex-col gap-1.5 overflow-y-auto p-0 pr-1 text-caption text-base-content">
                {repos.map((repo, index) => (
                  <li key={repo.name} className="flex items-center justify-between gap-4 whitespace-nowrap">
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={`${dot} shrink-0`}
                        style={{ background: repoColors[index % repoColors.length] }}
                      />
                      <span className="truncate font-medium">{repo.name}</span>
                    </span>
                    <span className={`shrink-0 ${muted}`}>{fullDay(repo.starredAt)}</span>
                  </li>
                ))}
              </ul>
            }
          >
            <Button
              size="small"
              color="primary"
              variant="filled"
              aria-label={t`Show all ${totalCount} starred repositories`}
            >
              +{number(extra)}
            </Button>
          </Popover>
        ) : null}
      </div>
    </div>
  );
}
