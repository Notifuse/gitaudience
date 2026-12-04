import { type AgentClient, DEFAULT_SUBAGENTS, defaultSubagentsFor } from '@gitaudience/shared';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { ParallelCounter, SubagentFields } from './SubagentFields.js';

const noop = () => undefined;

function fields(
  agentClient: AgentClient,
  values?: { crawl: { model: string; effort?: string }; decision: { model: string; effort?: string } },
  published?: { crawl: { model: string; effort?: string }; decision: { model: string; effort?: string } } | null,
): string {
  const shown = values ?? defaultSubagentsFor(agentClient);
  return renderToStaticMarkup(
    <SubagentFields
      agentClient={agentClient}
      crawl={{ model: shown.crawl.model, effort: shown.crawl.effort ?? '' }}
      decision={{ model: shown.decision.model, effort: shown.decision.effort ?? '' }}
      published={published ?? null}
      onChange={noop}
    />,
  );
}

/** The segments of one group, named by its aria-label: value, checked, recommended. */
function segments(html: string, name: string): { value: string; checked: boolean; recommended: boolean }[] {
  const start = html.indexOf(`aria-label="${name}"`);
  if (start < 0) return [];
  const group = html.slice(start, html.indexOf('</fieldset>', start));
  return [...group.matchAll(/<button [^>]*>/g)].map(([tag]) => ({
    value: /data-value="([^"]*)"/.exec(tag)?.[1] ?? '',
    checked: tag.includes('aria-pressed="true"'),
    recommended: tag.includes('data-recommended="true"'),
  }));
}

const checked = (html: string, name: string) => segments(html, name).find((item) => item.checked)?.value;
const recommended = (html: string, name: string) => segments(html, name).find((item) => item.recommended)?.value;

describe('Sub-agent form: model and effort by segments (fiche 16, fiche 22, #125, #142)', () => {
  it('T22.20 Claude Code: models and efforts of the catalog as segments, no text field, the stored values checked', () => {
    const html = fields('claude', { crawl: { model: 'opus', effort: 'high' }, decision: DEFAULT_SUBAGENTS.decision });
    expect(html).not.toContain('<input');
    expect(segments(html, 'Model of the crawl sub-agent').map((item) => item.value)).toEqual([
      'sonnet',
      'opus',
      'fable',
      'inherit',
    ]);
    expect(segments(html, 'Effort of the crawl sub-agent').map((item) => item.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(checked(html, 'Model of the crawl sub-agent')).toBe('opus');
    expect(checked(html, 'Effort of the crawl sub-agent')).toBe('high');
    expect(checked(html, 'Model of the decision sub-agent')).toBe('opus');
    expect(checked(html, 'Effort of the decision sub-agent')).toBe('medium');
    expect(html).toContain('<fieldset');
    // Effort labels are words, not the identifiers of the catalog.
    expect(html).toContain('Very high');
    expect(html).toContain('>Inherit<');
  });

  it('T22.20 T16.29 the recommended value of each role (its default) is marked by a dot, with the line « Recommended: … »', () => {
    const html = fields('claude', { crawl: { model: 'opus', effort: 'high' }, decision: DEFAULT_SUBAGENTS.decision });
    expect(recommended(html, 'Model of the crawl sub-agent')).toBe('opus');
    expect(recommended(html, 'Effort of the crawl sub-agent')).toBe('medium');
    expect(recommended(html, 'Model of the decision sub-agent')).toBe('opus');
    expect(html.match(/Recommended: Opus · medium/g)).toHaveLength(2);
    const codex = fields('codex');
    expect(segments(codex, 'Model of the crawl sub-agent').map((item) => item.value)).toEqual([
      'gpt-6.2-sol',
      'gpt-6.2-astra',
      'gpt-6.1-terra',
      'gpt-6.1-sol',
      'gpt-6-sol',
      'gpt-6-astra',
    ]);
    expect(recommended(codex, 'Model of the decision sub-agent')).toBe('gpt-6.2-astra');
    expect(recommended(codex, 'Model of the crawl sub-agent')).toBe('gpt-6.2-astra');
    expect(codex.match(/Recommended: GPT-6.2 Astra · medium/g)).toHaveLength(2);
  });

  it('T22.20 Antigravity: no effort segment (its sub-agent files take none), the agy --effort hint, Pro recommended', () => {
    const html = fields('agy');
    expect(segments(html, 'Model of the crawl sub-agent').map((item) => item.value)).toEqual(['pro', 'inherit']);
    expect(segments(html, 'Effort of the crawl sub-agent')).toEqual([]);
    expect(segments(html, 'Effort of the decision sub-agent')).toEqual([]);
    expect(html).not.toContain('Effort of the');
    expect(html).toContain('agy --effort medium');
    expect(html).toContain('Recommended: Pro');
    expect(html).not.toContain('Recommended: Pro ·');
  });

  it('T22.20 T16.29 offers no light model for any client (#142)', () => {
    expect(fields('claude')).not.toMatch(/haiku/i);
    expect(fields('codex')).not.toMatch(/luna/i);
    expect(fields('agy')).not.toMatch(/flash/i);
  });

  it.each([
    ['claude', 'sonnet'],
    ['codex', 'gpt-6.2-sol'],
  ] as const)('T16.29 keeps a saved %s crawler choice selected after the default changes', (client, model) => {
    const defaults = defaultSubagentsFor(client);
    const html = fields(client, { ...defaults, crawl: { model, effort: 'medium' } });
    expect(checked(html, 'Model of the crawl sub-agent')).toBe(model);
    expect(recommended(html, 'Model of the crawl sub-agent')).toBe(defaults.crawl.model);
  });

  it('a stored model outside the catalog stays visible, checked, as one more segment', () => {
    const html = fields('claude', {
      crawl: { model: 'claude-sonnet-9', effort: 'medium' },
      decision: DEFAULT_SUBAGENTS.decision,
    });
    expect(segments(html, 'Model of the crawl sub-agent').at(-1)).toEqual({
      value: 'claude-sonnet-9',
      checked: true,
      recommended: false,
    });
  });

  it('a setting that differs from the published version is outlined and marked « modified », the others not', () => {
    const html = fields(
      'claude',
      { crawl: { model: 'sonnet', effort: 'medium' }, decision: DEFAULT_SUBAGENTS.decision },
      DEFAULT_SUBAGENTS,
    );
    expect(html.match(/>modified</g)).toHaveLength(1);
    expect(html.match(/data-modified="true"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-label="Model of the crawl sub-agent"[^>]*data-modified="true"/);
    expect(fields('claude', DEFAULT_SUBAGENTS, DEFAULT_SUBAGENTS)).not.toContain('modified');
    // Without a published version (onboarding), nothing is marked.
    expect(
      fields('claude', { crawl: { model: 'opus', effort: 'max' }, decision: DEFAULT_SUBAGENTS.decision }),
    ).not.toContain('modified');
  });

  it('the people in parallel are a counter − n + from 1 to 10', () => {
    const html = (value: number) => renderToStaticMarkup(<ParallelCounter value={value} onChange={noop} />);
    const middle = html(5);
    expect(middle).toContain('People in parallel');
    expect(middle).toContain('1 to 10');
    expect(middle).toMatch(/<output[^>]*>5<\/output>/);
    expect(middle).not.toContain('disabled=""');
    expect(html(1)).toMatch(/aria-label="Fewer people in parallel"[^>]*disabled=""/);
    expect(html(1)).not.toMatch(/aria-label="More people in parallel"[^>]*disabled=""/);
    expect(html(10)).toMatch(/aria-label="More people in parallel"[^>]*disabled=""/);
  });
});
