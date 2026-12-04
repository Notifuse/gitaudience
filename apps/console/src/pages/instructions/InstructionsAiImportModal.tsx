import {
  AGENT_CLIENT_CATALOG,
  type AiGoal,
  aiGoals,
  type ConfigChange,
  type ConfigIssue,
  type ConfigStateView,
  factTypeChanges,
  IMPORT_PARTS,
  type ImportData,
  type ImportPart,
  importIssuesAgainst,
  importPrompt,
  type MemberLocale,
  parseImport,
  type StoredConfig,
} from '@gitaudience/shared';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { Button, Checkbox, Input, Modal } from 'antd';
import { type ChangeEvent, type DragEvent, type ReactNode, useMemo, useRef, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client.js';
import { CodeBlock } from '../../components/CodeBlock.js';
import { mutedSoft } from '../../components/ui.js';
import { type ImportPreview, importPreview } from '../../config/instructions.js';
import type { Draft } from '../../onboarding/draft.js';
import { useProject } from '../../projects/context.js';
import { Banner, h2, link, muted, OutdatedBanner, Required, small, tag, tagGreen } from '../onboarding/ui.js';
import { useChangeText } from './sections.js';

type Checked =
  | { kind: 'issues'; issues: ConfigIssue[] }
  | { kind: 'preview'; data: ImportData; preview: ImportPreview };

function issuesOf(error: unknown): ConfigIssue[] | null {
  if (!(error instanceof ApiError) || error.code !== 'validation') return null;
  const details = error.details;
  if (typeof details !== 'object' || details === null || !('issues' in details) || !Array.isArray(details.issues)) {
    return null;
  }
  return details.issues.flatMap((item: unknown) =>
    typeof item === 'object' &&
    item !== null &&
    'path' in item &&
    'message' in item &&
    typeof item.path === 'string' &&
    typeof item.message === 'string'
      ? [{ path: item.path, message: item.message }]
      : [],
  );
}

/** The parts of the preview, in the order of the format, with the changes that belong to each (#146). */
const PART_CHANGES: Record<ImportPart, readonly ConfigChange['kind'][]> = {
  project: ['project'],
  alternatives: ['alternatives'],
  facts: ['fact_added', 'fact_changed', 'fact_removed', 'facts_reordered'],
  instructions: ['instructions'],
  subagents: ['subagents'],
  profiles: ['profile_added', 'profile_changed', 'profile_reactivated'],
  compare_repos: ['compare_repo_added'],
  highlighted_reports: ['highlighted_report_added', 'highlighted_reports_reordered'],
};

/** What will be removed, listed by name (Q3 of #146), apart from the other changes of its part. */
const REMOVED: Partial<Record<ImportPart, ConfigChange['kind']>> = {
  profiles: 'profile_archived',
  compare_repos: 'compare_repo_removed',
  highlighted_reports: 'highlighted_report_removed',
};

function nameOf(change: ConfigChange): string {
  if ('name' in change) return change.name;
  if ('key' in change && 'label' in change) return change.label;
  if ('key' in change) return change.key;
  return '';
}

/**
 * « Configure with an AI » modal in Instructions (after v1, fiche 16, #146):
 * the JSON may give any part of the configuration; the preview shows, part by
 * part, what the draft bar will show after the import (added, changed, and
 * removed by name), the parts absent from the file unchanged, and the
 * sub-agents written for another client not imported. A file that changes
 * nothing is not imported.
 */
export function InstructionsAiImportModal({
  locale,
  outdated,
  state,
  published,
  edited,
  onClose,
  onImport,
  startAt = 'prompt',
}: {
  locale: MemberLocale;
  outdated: boolean;
  state: ConfigStateView;
  published: StoredConfig;
  edited: Draft;
  onClose: () => void;
  onImport: (data: unknown) => Promise<void>;
  /** `import`: opened by the « Import a config » button, straight to the file, without the prompt step. */
  startAt?: 'prompt' | 'import';
}) {
  const { slug, project } = useProject();
  const { t } = useLingui();
  const [phase, setPhase] = useState<'prompt' | 'import'>(startAt);
  const direct = startAt === 'import';
  const [goals, setGoals] = useState<AiGoal[]>(() =>
    project.aiGoals !== null && project.aiGoals.length > 0 ? [...project.aiGoals] : ['customers'],
  );
  const [text, setText] = useState('');
  const [checked, setChecked] = useState<Checked | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [importing, setImporting] = useState(false);
  const file = useRef<HTMLInputElement | null>(null);

  const prompt = useMemo(() => {
    if (goals.length === 0) return '';
    return importPrompt(locale, { repoFullName: project.repoFullName, slug, goals });
  }, [goals, locale, project.repoFullName, slug]);

  const toggleGoal = (goal: AiGoal) => {
    setGoals((current) => {
      const next = current.includes(goal) ? current.filter((item) => item !== goal) : [...current, goal];
      return aiGoals.filter((item) => next.includes(item));
    });
  };

  const refusedOutdated = outdated || (failure instanceof ApiError && failure.code === 'draft_outdated');

  const changeText = (value: string) => {
    setText(value);
    setChecked(null);
    setFailure(null);
  };
  const typeChanged = t({
    message: 'A fact that was already published keeps its type and what it is about: create another fact.',
  });
  const check = () => {
    const result = parseImport(text, locale);
    if (!result.success) {
      setChecked({ kind: 'issues', issues: result.issues });
      return;
    }
    const changed = factTypeChanges(result.data, state.publishedFacts);
    if (changed.length > 0) {
      setChecked({ kind: 'issues', issues: changed.map((key) => ({ path: key, message: typeChanged })) });
      return;
    }
    const preview = importPreview(result.data, {
      state,
      published,
      edited,
      repoFullName: project.repoFullName,
      agentClient: project.agentClient,
    });
    // Without its facts, the references of the profiles are checked against those of the draft obtained (#146).
    const focus = importIssuesAgainst(result.data, preview.result.facts, locale);
    setChecked(focus.length > 0 ? { kind: 'issues', issues: focus } : { kind: 'preview', data: result.data, preview });
  };
  const importNow = async () => {
    if (checked?.kind !== 'preview') return;
    setImporting(true);
    setFailure(null);
    try {
      await onImport(checked.data);
    } catch (error) {
      const issues = issuesOf(error);
      if (issues !== null && issues.length > 0) setChecked({ kind: 'issues', issues });
      else setFailure(error);
    } finally {
      setImporting(false);
    }
  };
  const readFile = async (chosen: File | undefined) => {
    if (chosen === undefined) return;
    changeText(await chosen.text());
  };
  const issues = checked?.kind === 'issues' ? checked.issues : [];
  const textOnly = issues.length === 1 && issues[0]?.path === '';
  const count = issues.length;
  const preview = checked?.kind === 'preview' ? checked.preview : null;
  const hasDraft = state.draft !== null;

  return (
    <Modal
      open
      width={720}
      footer={null}
      onCancel={onClose}
      title={<h2 className={h2}>{direct ? <Trans>Import a config</Trans> : <Trans>Configure with an AI</Trans>}</h2>}
    >
      <div className="flex flex-col gap-3.5">
        <span className={`${small} ${direct ? 'hidden' : 'flex'} items-center gap-2`}>
          <span className={phase === 'prompt' ? tagGreen : tag}>
            <Trans>1 · Copy the prompt</Trans>
          </span>
          <span className={muted} aria-hidden="true">
            →
          </span>
          <span className={phase === 'import' ? tagGreen : tag}>
            <Trans>2 · Import the config</Trans>
          </span>
        </span>
        {phase === 'prompt' ? (
          <>
            <div className="flex flex-wrap gap-3">
              <Checkbox checked={goals.includes('customers')} onChange={() => toggleGoal('customers')}>
                <Trans>Find customers</Trans>
              </Checkbox>
              <Checkbox checked={goals.includes('traction')} onChange={() => toggleGoal('traction')}>
                <Trans>Measure traction</Trans>
              </Checkbox>
              <Checkbox checked={goals.includes('community')} onChange={() => toggleGoal('community')}>
                <Trans>Build a community</Trans>
              </Checkbox>
            </div>
            <span className={muted}>
              <Trans>
                Paste this prompt into your AI (Claude, ChatGPT…). It describes the JSON expected for{' '}
                {project.repoFullName} and returns a downloadable file.
              </Trans>
            </span>
            <CodeBlock
              code={prompt}
              testId="ai-prompt"
              label={<Trans>Prompt to paste into your AI</Trans>}
              copyLabel={<Trans>Copy the prompt</Trans>}
              copiedLabel={<Trans>Copied.</Trans>}
              copyDisabled={goals.length === 0}
              preClassName="max-h-[340px] overflow-y-auto"
            />
            <span className="flex items-center justify-end gap-2">
              <Button onClick={onClose}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="primary" onClick={() => setPhase('import')}>
                <Trans>Import the config</Trans>
              </Button>
            </span>
          </>
        ) : (
          <>
            <div className="flex flex-col gap-1">
              <label htmlFor="ai-json" className="font-medium">
                <Trans>JSON produced by your AI</Trans>
                <Required />
              </label>
              <Input.TextArea
                id="ai-json"
                rows={10}
                aria-invalid={checked?.kind === 'issues'}
                status={checked?.kind === 'issues' ? 'error' : undefined}
                placeholder={t({ message: 'Paste the JSON here, or drop the .txt / .json file' })}
                className="!font-mono !text-caption"
                value={text}
                onChange={(event) => changeText(event.target.value)}
                onDragOver={(event: DragEvent) => event.preventDefault()}
                onDrop={(event: DragEvent<HTMLTextAreaElement>) => {
                  event.preventDefault();
                  void readFile(event.dataTransfer.files[0]);
                }}
              />
            </div>
            <span className="flex items-center gap-2">
              <Button onClick={() => file.current?.click()}>
                <Trans>Choose a .txt or .json file</Trans>
              </Button>
              <span className={`${small} ${muted}`}>
                <Trans>or drop it on the area above</Trans>
              </span>
              <input
                ref={file}
                type="file"
                accept=".txt,.json,text/plain,application/json"
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(event: ChangeEvent<HTMLInputElement>) => void readFile(event.target.files?.[0])}
              />
            </span>
            {checked?.kind === 'issues' ? (
              <Banner kind="warn">
                <span className="font-medium">
                  {textOnly ? (
                    <Trans>This text cannot be imported</Trans>
                  ) : (
                    <Plural
                      value={count}
                      one="This JSON cannot be imported (# error)"
                      other="This JSON cannot be imported (# errors)"
                    />
                  )}
                </span>
                {issues.map((issue) => (
                  <span key={`${issue.path}:${issue.message}`} className={small}>
                    {issue.path === '' ? null : (
                      <>
                        <code>{issue.path}</code>
                        {locale === 'fr' ? ' : ' : locale === 'zh-CN' ? '：' : ': '}
                      </>
                    )}
                    {issue.message}
                  </span>
                ))}
                <span className={`${small} ${mutedSoft}`}>
                  <Trans>Fix it, or copy these errors to your AI so that it fixes it.</Trans>
                </span>
              </Banner>
            ) : null}
            {preview !== null ? (
              <>
                <ImportPreviewBox preview={preview} />
                {refusedOutdated ? (
                  <OutdatedBanner />
                ) : preview.nothing ? (
                  <Banner kind="info">
                    <span className={small}>
                      <Trans>This file changes nothing.</Trans>
                    </span>
                  </Banner>
                ) : (
                  <Banner kind="warn">
                    <span className={small}>
                      {hasDraft ? (
                        <Trans>
                          It replaces the draft in progress; the parts absent from the file are kept from it. The
                          published version does not change until you publish.
                        </Trans>
                      ) : (
                        <Trans>
                          The draft is written from this JSON; the published version does not change until you publish.
                        </Trans>
                      )}
                    </span>
                  </Banner>
                )}
              </>
            ) : null}
            {failure !== null && !refusedOutdated ? (
              <Banner kind="warn">
                <span>{errorMessage(failure, locale) ?? t`Something went wrong. Try again.`}</span>
              </Banner>
            ) : null}
            <span className="flex items-center justify-between gap-2 pt-1">
              {direct ? (
                <span />
              ) : (
                <button type="button" className={`${link} ${small}`} onClick={() => setPhase('prompt')}>
                  <Trans>← Review the prompt</Trans>
                </button>
              )}
              <span className="flex gap-2">
                <Button onClick={onClose}>
                  <Trans>Cancel</Trans>
                </Button>
                {preview === null ? (
                  <Button type="primary" onClick={check}>
                    <Trans>Check</Trans>
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    disabled={refusedOutdated || preview.nothing}
                    loading={importing}
                    onClick={() => void importNow()}
                  >
                    <Trans>Import</Trans>
                  </Button>
                )}
              </span>
            </span>
          </>
        )}
      </div>
    </Modal>
  );
}

/** What the import will change, part by part (#146): the bar after the import, removals named apart. */
function ImportPreviewBox({ preview }: { preview: ImportPreview }) {
  const { t } = useLingui();
  const text = useChangeText();
  const labels: Record<ImportPart, string> = {
    project: t`Product`,
    alternatives: t`Alternatives`,
    facts: t`Facts`,
    instructions: t`Instructions`,
    subagents: t`Sub-agents`,
    profiles: t`Target profiles`,
    compare_repos: t`Compared repos`,
    highlighted_reports: t`Highlighted reports`,
  };
  const removedLabels: Partial<Record<ImportPart, string>> = {
    profiles: t`Target profiles removed`,
    compare_repos: t`Compared repos removed`,
    highlighted_reports: t`Highlighted reports removed`,
  };
  const parts = IMPORT_PARTS;
  return (
    <div data-testid="import-preview" className="flex flex-col gap-2 rounded-box bg-base-200 p-3.5">
      <span className="font-medium text-base-content">
        <Trans>What the import changes</Trans>
      </span>
      {parts.map((part) => {
        const own = preview.changes.filter((change) => PART_CHANGES[part].includes(change.kind));
        const removedKind = REMOVED[part];
        const removed =
          removedKind === undefined ? [] : preview.changes.filter((change) => change.kind === removedKind);
        const otherClient = part === 'subagents' ? preview.otherClient : null;
        const client = otherClient === null ? '' : AGENT_CLIENT_CATALOG[otherClient].label;
        return (
          <div key={part} className="flex flex-col gap-1" data-testid={`import-preview-${part}`}>
            <PreviewRow label={labels[part]}>
              {!preview.given.has(part) ? (
                <span className={muted}>
                  <Trans>not in the file: unchanged</Trans>
                </span>
              ) : otherClient !== null ? (
                <span className={tag}>
                  <Trans>not imported: written for {client}</Trans>
                </span>
              ) : own.length === 0 && removed.length === 0 ? (
                <span className={muted}>
                  <Trans>no change</Trans>
                </span>
              ) : (
                own.map(text).join(', ')
              )}
            </PreviewRow>
            {removed.length > 0 ? (
              <PreviewRow label={removedLabels[part] ?? ''}>
                <span className="font-medium text-warning-content">{removed.map(nameOf).join(', ')}</span>
              </PreviewRow>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function PreviewRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className={`${small} grid grid-cols-[180px_minmax(0,1fr)] gap-2.5`}>
      <span className={muted}>{label}</span>
      <span>{children}</span>
    </span>
  );
}
