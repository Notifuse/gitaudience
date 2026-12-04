import { readFile } from 'node:fs/promises';
import type { EnrichmentView } from '@gitaudience/shared';
import { formatter } from '@lingui/format-po';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  return 'raw' in input
    ? input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '')
    : (input.message ?? '');
}

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, other }: { value: number; other?: string }) => (other ?? '').replace('#', String(value)),
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { CaseDossier, useReasons } from './dossier.js';

const view: EnrichmentView = {
  enrichmentId: 1,
  personId: 1,
  login: 'lena',
  createdAt: '2026-12-02T10:00:00.000Z',
  modelDeclared: null,
  configVersion: 1,
  reviewState: 'to_review',
  confidence: 'medium',
  summary: 'CTO',
  agentReasons: ['flag:employer_unconfirmed'],
  serverReasons: [],
  employer: 'unknown',
  facts: [],
  profiles: [],
  dossier: {
    pagesAttempted: ['https://lena.example/'],
    pagesVisited: ['https://lena.example/'],
    sources: [
      {
        sourceId: 's1',
        url: 'https://lena.example/',
        kind: 'page',
        notes: '- CTO',
        matchedOn: [],
        imageRejected: null,
      },
    ],
    emailsTruncated: false,
    publicAccounts: [],
    emails: [],
  },
  findings: [],
};

const dossier = view.dossier ?? (undefined as never);

function render(searches: Array<{ query: string; used: boolean }> | undefined, findings = view.findings): string {
  const withSearches: EnrichmentView = {
    ...view,
    findings,
    dossier: searches === undefined ? dossier : { ...dossier, searches },
  };
  return renderToStaticMarkup(<CaseDossier view={withSearches} fixture={false} />);
}

/** The block of the web searches of the rendered dossier, or null. */
function searchesBlock(html: string): string | null {
  const match = /<div data-searches=""[^>]*>([\s\S]*?)<\/div>/.exec(html);
  return match?.[1] ?? null;
}

async function catalog(locale: 'en' | 'fr'): Promise<Map<string, string>> {
  const path = new URL(`../../locales/${locale}/messages.po`, import.meta.url);
  const parsed = await formatter().parse(await readFile(path, 'utf8'), {
    locale,
    sourceLocale: 'en',
    filename: path.pathname,
  });
  return new Map(
    Object.values(parsed ?? {}).flatMap((entry) =>
      entry.message === undefined || (entry.context !== undefined && entry.context !== '')
        ? []
        : [[entry.message, entry.translation || (locale === 'en' ? entry.message : '')] as const],
    ),
  );
}

/** The label `useReasons` gives to a reason of the agent, rendered as text. */
function ReasonProbe({ reason }: { reason: string }) {
  return <>{useReasons().agent(reason)}</>;
}

describe('the flags and the web searches of a dossier (fiche 15, #145)', () => {
  it('T15.26 the flag employer_unconfirmed has a label of its own, distinct from the raw code, present in en and fr', async () => {
    const label = renderToStaticMarkup(<ReasonProbe reason="flag:employer_unconfirmed" />);
    expect(label).not.toBe('employer_unconfirmed');
    expect(label).not.toBe('flag:employer_unconfirmed');
    const [en, fr] = await Promise.all([catalog('en'), catalog('fr')]);
    expect(en.get(label)).toBe(label);
    expect(fr.get(label) ?? '').not.toBe('');
    expect(fr.get(label)).not.toBe(label);
  });

  it('T15.30 the flag company_account (#148) has a label of its own, distinct from the raw code, present in en and fr', async () => {
    const label = renderToStaticMarkup(<ReasonProbe reason="flag:company_account" />);
    expect(label).not.toBe('company_account');
    expect(label).not.toBe('flag:company_account');
    const [en, fr] = await Promise.all([catalog('en'), catalog('fr')]);
    expect(en.get(label)).toBe(label);
    expect(fr.get(label) ?? '').not.toBe('');
    expect(fr.get(label)).not.toBe(label);
  });

  it('T15.29 each query is plain text (never a link), with a state for a page opened distinct from no page opened', () => {
    const html = render([
      { query: '"Lumora" company', used: true },
      { query: '<script>alert(1)</script> lumora.example', used: false },
    ]);
    const block = searchesBlock(html);
    expect(block).not.toBeNull();
    expect(block).not.toContain('<a');
    expect(block).toContain('&quot;Lumora&quot; company');
    expect(block).toContain('&lt;script&gt;alert(1)&lt;/script&gt; lumora.example');
    expect(html).not.toContain('<script>');
    expect(block).toContain('page opened');
    expect(block).toContain('no page opened');
    expect((block ?? '').indexOf('no page opened')).toBeGreaterThan((block ?? '').indexOf('page opened'));
  });

  it('T15.29 an empty list shows that no search was made; a dossier stored before #145 shows no block of searches', () => {
    const none = searchesBlock(render([]));
    expect(none).toContain('no search');
    expect(none).not.toContain('page opened');
    expect(searchesBlock(render(undefined))).toBeNull();
    expect(render(undefined)).not.toContain('no search');
  });

  it('T15.29 the chip of sensitive_text sits beside the query in cause', () => {
    const html = render(
      [
        { query: '"Lumora" company', used: true },
        { query: '"Lumora" depression', used: false },
      ],
      [{ code: 'sensitive_text', sources: [], fields: ['searches.1'] }],
    );
    const block = searchesBlock(html) ?? '';
    expect(block.indexOf('sensitive term')).toBeGreaterThan(block.indexOf('&quot;Lumora&quot; depression'));
    expect(block.match(/sensitive term/g)).toHaveLength(1);
  });

  it('T15.29 the labels of the searches are present in en and fr', async () => {
    const [en, fr] = await Promise.all([catalog('en'), catalog('fr')]);
    for (const message of ['Web searches', 'page opened', 'no page opened', 'no search']) {
      expect(en.get(message), message).toBe(message);
      expect(fr.get(message) ?? '', message).not.toBe('');
    }
  });
});
