import { Trans } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Popover, Skeleton } from 'antd';
import type { ReactElement } from 'react';
import { muted, small } from '../../components/ui.js';
import { useOptionalProject } from '../../projects/context.js';
import { personQuery } from '../../projects/queries.js';
import { useShown } from './ui.js';

/**
 * The summary of the current enrichment of a stargazer, read from their record (`GET /api/projects/:slug/people/:id`,
 * the same query as the record, so already masked by the api and kept in cache). Mounted only once the popover opens:
 * a list never loads the records of the people nobody hovers.
 */
export function PersonSummaryContent({ slug, personId }: { slug: string; personId: number }) {
  const shown = useShown();
  const person = useQuery(personQuery(slug, personId));
  let body: ReactElement;
  if (person.isError) {
    body = (
      <span className={muted}>
        <Trans>Summary unavailable.</Trans>
      </span>
    );
  } else if (person.data === undefined) {
    body = <Skeleton active title={false} paragraph={{ rows: 2 }} />;
  } else {
    const current = person.data.enrichments.find((e) => e.enrichmentId === person.data.currentEnrichmentId);
    body =
      current === undefined ? (
        <span className={muted}>
          <Trans>Not enriched yet</Trans>
        </span>
      ) : (
        <span className="whitespace-pre-line">{shown(current.summary)}</span>
      );
  }
  return (
    <div className="flex w-[min(380px,80vw)] flex-col gap-1">
      <span className={`${small} ${muted}`}>
        <Trans>Summary</Trans>
      </span>
      <div className="max-h-[240px] overflow-y-auto leading-relaxed">{body}</div>
    </div>
  );
}

/** Shows the enrichment summary of a stargazer when the pointer rests on `children` (the « Person » cell of a list). */
export function PersonSummaryPopover({
  personId,
  slug: explicitSlug,
  placement = 'right',
  children,
}: {
  personId: number;
  slug?: string;
  placement?: 'right' | 'left';
  children: ReactElement;
}) {
  const active = useOptionalProject();
  const slug = explicitSlug ?? active?.slug;
  if (slug === undefined) return children;
  return (
    <Popover
      trigger="hover"
      placement={placement}
      mouseEnterDelay={0.35}
      content={<PersonSummaryContent slug={slug} personId={personId} />}
    >
      {children}
    </Popover>
  );
}
