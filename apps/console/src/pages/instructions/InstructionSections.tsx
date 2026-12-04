import type { ConfigChange } from '@gitaudience/shared';
import { Trans } from '@lingui/react/macro';
import { Tabs } from 'antd';
import { type ReactNode, useEffect, useState } from 'react';
import { card, h3, muted, pillErr, pillWarn, small } from '../../components/ui.js';
import { Required } from '../onboarding/ui.js';

/** The editable tabs of Agent instructions, in tab order (#151). */
export const SECTION_KEYS = ['research', 'evaluation', 'setup'] as const;
export type SectionKey = (typeof SECTION_KEYS)[number];

/** The tab of Agent instructions where a change of the draft is made; `null` for parts edited on other Settings pages. */
export function sectionOfChange(change: ConfigChange): SectionKey | null {
  switch (change.kind) {
    case 'alternatives':
    case 'fact_added':
    case 'fact_removed':
    case 'fact_changed':
    case 'facts_reordered':
      return 'research';
    case 'project':
    case 'instructions':
      return 'evaluation';
    case 'subagents':
      return 'setup';
    case 'profile_added':
    case 'profile_changed':
    case 'profile_reactivated':
    case 'profile_archived':
    case 'compare_repo_added':
    case 'compare_repo_removed':
    case 'highlighted_report_added':
    case 'highlighted_report_removed':
    case 'highlighted_reports_reordered':
      return null;
  }
}

/** The tabs holding changes of the draft, in the order of the page. */
export function modifiedSections(changes: readonly ConfigChange[]): SectionKey[] {
  const keys = new Set(changes.map(sectionOfChange));
  return SECTION_KEYS.filter((key) => keys.has(key));
}

/** The active tab by project, kept in memory while the console is open (no URL, nothing stored). */
const remembered = new Map<string, SectionKey>();

export interface InstructionSection {
  key: SectionKey;
  /** Short label shown in the tab bar (falls back to `title`). */
  tabLabel?: ReactNode;
  /** Compact count badge shown next to the tab label (« 15 »). */
  tabCount?: ReactNode;
  /** Optional panel header title; omit when the tab renders its own titled subsections. */
  title?: ReactNode;
  /** The infotip after the title inside the active panel. */
  info?: ReactNode;
  required?: boolean;
  /** Short text at the right of the panel header (« Opus · Sonnet »). */
  summary?: ReactNode;
  /** The tab holds an unpublished change. */
  modified?: boolean;
  /** The tab holds an error that blocks the publication: the tab activates by itself. */
  error?: boolean;
  children: ReactNode;
}

/**
 * The sections of Agent instructions arranged as antd `Tabs` (#151): Research agent,
 * Evaluation agent, Models & setup. The first tab is active by default, the active
 * tab is remembered in memory per project; `#subagents` opens Models & setup directly;
 * a tab with an unpublished change shows « Modified », a tab with a blocking error
 * activates by itself and shows « To fix ».
 */
export function InstructionSections({ slug, sections }: { slug: string; sections: readonly InstructionSection[] }) {
  const errors = sections.filter((item) => item.error === true).map((item) => item.key);
  const errorList = errors.join(' ');
  const available = sections.map((item) => item.key);
  const fallback = available[0] ?? 'research';
  const [active, setActive] = useState<SectionKey>(() => {
    const firstError = errors[0];
    if (firstError !== undefined) return firstError;
    if (typeof window !== 'undefined' && window.location.hash === '#subagents' && available.includes('setup')) {
      return 'setup';
    }
    const saved = remembered.get(slug);
    return saved !== undefined && available.includes(saved) ? saved : fallback;
  });

  useEffect(() => {
    remembered.set(slug, active);
  }, [slug, active]);

  useEffect(() => {
    const failing = SECTION_KEYS.filter((key) => errorList.split(' ').includes(key));
    const first = failing[0];
    if (first === undefined) return;
    setActive((current) => (failing.includes(current) ? current : first));
  }, [errorList]);

  return (
    <section className={`${card} !p-0`}>
      <Tabs
        activeKey={active}
        onChange={(key) => {
          const match = SECTION_KEYS.find((candidate) => candidate === key);
          if (match !== undefined) setActive(match);
        }}
        tabBarStyle={{ padding: '0 24px', margin: 0 }}
        items={sections.map((item) => ({
          key: item.key,
          label: (
            <span className="inline-flex items-center gap-1.5">
              <span>{item.tabLabel ?? item.title}</span>
              {item.tabCount === undefined ? null : (
                <span className="rounded-selector bg-base-200 px-1.5 py-0.5 text-caption font-medium tabular-nums text-base-content/70">
                  {item.tabCount}
                </span>
              )}
              {item.modified === true ? (
                <span className={pillWarn} data-testid={`section-modified-${item.key}`}>
                  <Trans>Modified</Trans>
                </span>
              ) : null}
              {item.error === true ? (
                <span className={pillErr} data-testid={`section-error-${item.key}`}>
                  <Trans>To fix</Trans>
                </span>
              ) : null}
            </span>
          ),
          children: (
            <div className="flex flex-col gap-5 p-6">
              {item.title === undefined ? null : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5">
                    <h3 className={h3}>
                      {item.title}
                      {item.required === true ? <Required /> : null}
                    </h3>
                    {item.info === undefined ? null : item.info}
                  </span>
                  {item.summary === undefined ? null : <span className={`${small} ${muted}`}>{item.summary}</span>}
                </div>
              )}
              {item.children}
            </div>
          ),
        }))}
      />
    </section>
  );
}
