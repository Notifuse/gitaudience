import type { PersonView } from '@gitaudience/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { personQuery } from '../../projects/queries.js';

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({
    i18n: { locale: 'en' },
    t: (input: TemplateStringsArray, ...values: unknown[]) =>
      input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), ''),
  }),
}));

import { PersonSummaryContent } from './person-summary.js';

function render(view: Partial<PersonView> | undefined) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (view !== undefined) client.setQueryData(personQuery('orbit', 7).queryKey, view as PersonView);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <PersonSummaryContent slug="orbit" personId={7} />
    </QueryClientProvider>,
  );
}

const enrichment = (enrichmentId: number, summary: string) =>
  ({ enrichmentId, summary }) as PersonView['enrichments'][number];

describe('PersonSummaryContent (popover of the « Person » cell)', () => {
  it('shows the summary of the current enrichment, with redaction markers localised', () => {
    const html = render({
      currentEnrichmentId: 2,
      enrichments: [enrichment(1, 'Old summary'), enrichment(2, 'CTO at Acme, reachable at [email removed].')],
    });
    expect(html).toContain('Summary');
    expect(html).toContain('CTO at Acme');
    expect(html).not.toContain('Old summary');
  });

  it('says the person is not enriched yet when there is no current enrichment', () => {
    const html = render({ currentEnrichmentId: null, enrichments: [] });
    expect(html).toContain('Not enriched yet');
  });

  it('shows a skeleton while the record loads', () => {
    expect(render(undefined)).toContain('ant-skeleton');
  });
});
