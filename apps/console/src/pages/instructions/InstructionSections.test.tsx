import type { ConfigChange } from '@gitaudience/shared';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: (input: { message?: string }) => input.message ?? '' }),
}));

import { type InstructionSection, InstructionSections, modifiedSections } from './InstructionSections.js';

function sections(overrides: Partial<Record<InstructionSection['key'], Partial<InstructionSection>>> = {}) {
  const base: InstructionSection[] = [
    {
      key: 'research',
      tabLabel: 'Research agent',
      tabCount: '15',
      children: <p>research body</p>,
    },
    {
      key: 'evaluation',
      tabLabel: 'Evaluation agent',
      children: <p>evaluation body</p>,
    },
    {
      key: 'setup',
      tabLabel: 'Models & setup',
      title: 'Models & setup · Claude Code',
      summary: 'Sonnet · Opus',
      children: <p>setup body</p>,
    },
  ];
  return base.map((item) => ({ ...item, ...overrides[item.key] }));
}

/** The `aria-selected` of each tab, in the order of the tab bar. */
function selected(html: string): string[] {
  return [...html.matchAll(/role="tab" aria-selected="(true|false)"/g)].map((match) => match[1] ?? '');
}

let slugs = 0;
const freshSlug = () => {
  slugs += 1;
  return `project-${slugs}`;
};

describe('InstructionSections (Agent instructions arranged as 3 Tabs, #151)', () => {
  it('activates the research tab by default, shows the fact count badge, and keeps inactive panels unmounted', () => {
    const html = renderToStaticMarkup(<InstructionSections slug={freshSlug()} sections={sections()} />);
    expect(selected(html)).toEqual(['true', 'false', 'false']);
    expect(html).toContain('research body');
    expect(html).not.toContain('evaluation body');
    expect(html).not.toContain('setup body');
    expect(html).toContain('>15<');
    expect(html).not.toContain('Modified');
    expect(html).not.toContain('To fix');
  });

  it('shows « Modified » in the tab label of a section that holds an unpublished change, without switching to it', () => {
    const html = renderToStaticMarkup(
      <InstructionSections slug={freshSlug()} sections={sections({ evaluation: { modified: true } })} />,
    );
    expect(html).toContain('data-testid="section-modified-evaluation"');
    expect(html.match(/>Modified</g)).toHaveLength(1);
    expect(selected(html)).toEqual(['true', 'false', 'false']);
  });

  it('activates by itself a tab that holds a blocking error and marks it « To fix »', () => {
    const html = renderToStaticMarkup(
      <InstructionSections slug={freshSlug()} sections={sections({ evaluation: { error: true } })} />,
    );
    expect(selected(html)).toEqual(['false', 'true', 'false']);
    expect(html).toContain('data-testid="section-error-evaluation"');
    expect(html).toContain('evaluation body');
    expect(html).not.toContain('research body');
  });

  it('renders panel title, required marker and infotip when provided', () => {
    const html = renderToStaticMarkup(
      <InstructionSections
        slug={freshSlug()}
        sections={sections({
          research: { title: 'Research agent', required: true, info: <span>what it is for</span> },
        })}
      />,
    );
    expect(html).toContain('Research agent<span class="text-error-content" aria-hidden="true"> *</span></h3>');
    expect(html).toContain('what it is for');
  });
});

describe('modifiedSections', () => {
  it('maps each change of the draft to its tab (research, evaluation, setup) and ignores parts edited on other Settings pages', () => {
    const changes: ConfigChange[] = [
      { kind: 'instructions' },
      { kind: 'fact_added', key: 'languages', label: 'Languages' },
      { kind: 'alternatives' },
      { kind: 'profile_changed', name: 'Founders' },
      { kind: 'subagents' },
      { kind: 'compare_repo_added', name: 'acme/app' },
      { kind: 'highlighted_reports_reordered' },
    ];
    expect(modifiedSections(changes)).toEqual(['research', 'evaluation', 'setup']);
    expect(modifiedSections([{ kind: 'facts_reordered' }, { kind: 'project' }])).toEqual(['research', 'evaluation']);
    expect(modifiedSections([{ kind: 'profile_added', name: 'CTOs' }])).toEqual([]);
    expect(modifiedSections([])).toEqual([]);
  });
});
