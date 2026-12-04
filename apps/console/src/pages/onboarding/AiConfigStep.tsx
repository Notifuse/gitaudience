import {
  type AgentClient,
  type AiGoal,
  aiGoals,
  importPrompt,
  type ProjectView,
  parseImport,
} from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation } from '@tanstack/react-query';
import { Button, Checkbox, Input } from 'antd';
import { type ChangeEvent, type DragEvent, useMemo, useRef, useState } from 'react';
import { errorMessage } from '../../api/client.js';
import { api } from '../../api/v17.js';
import { AiClientCards } from '../../components/AiClientCards.js';
import { choiceCard, choiceCardSelected, mutedSoft } from '../../components/ui.js';
import { normalizeConsoleLocale } from '../../i18n/locale.js';
import { Banner, box, errorText, h1, h2, muted, small, tag, tagGreen } from './ui.js';

/**
 * Step 2 of project onboarding (`E-Projet-IA`, fiches 16 & 21, #123, #125):
 * Mandatory AI-assisted initial configuration (zero Skip button):
 * - 1. AI tool selector (`claude`, `codex`, `agy`), persisted immediately via `PUT /api/projects/:slug/agent-client`.
 * - 2. 3 cumulative goals (`customers`, `traction`, `community`), at least 1 checked.
 * - 3. Copyable prompt naming `repoFullName` and asking for `gitaudience-<slug>.txt`
 *   with a clickable link without repeating the JSON.
 * - 4. Paste or file picker / drag-drop (`.txt`, `.json`), live `parseImport` check,
 *   preview of facts, target profiles and `compare_repos`, submits to
 *   `POST /api/projects/:slug/onboarding/ai-import`.
 */
export function AiConfigStep({
  project,
  onImported,
  onChangeAgentClient,
}: {
  project: ProjectView;
  onImported: () => Promise<void>;
  onChangeAgentClient: (client: AgentClient) => Promise<void>;
}) {
  const { t, i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const fileRef = useRef<HTMLInputElement>(null);

  const [goals, setGoals] = useState<AiGoal[]>(() =>
    project.aiGoals !== null && project.aiGoals.length > 0 ? [...project.aiGoals] : [],
  );
  const [rawJson, setRawJson] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const promptText = useMemo(() => {
    if (goals.length === 0) return '';
    return importPrompt(locale, {
      repoFullName: project.repoFullName,
      slug: project.slug,
      goals,
    });
  }, [goals, locale, project.repoFullName, project.slug]);

  const parsed = useMemo(() => {
    if (rawJson.trim() === '') return null;
    return parseImport(rawJson, locale, { initial: true });
  }, [rawJson, locale]);

  const submit = useMutation({
    mutationFn: async () => {
      if (parsed === null || !parsed.success) return;
      await api.aiImportOnboarding(project.slug, goals, parsed.data);
      await onImported();
    },
  });

  const switchClient = useMutation({
    mutationFn: (client: AgentClient) => onChangeAgentClient(client),
  });

  const toggleGoal = (goal: AiGoal) => {
    setGoals((current) => {
      const next = current.includes(goal) ? current.filter((item) => item !== goal) : [...current, goal];
      return aiGoals.filter((item) => next.includes(item));
    });
  };

  const readFile = (file: File | undefined) => {
    if (file === undefined) return;
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setRawJson(reader.result);
        submit.reset();
      }
    };
    reader.readAsText(file);
  };

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    readFile(event.target.files?.[0]);
    event.target.value = '';
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    readFile(event.dataTransfer.files[0]);
  };

  const copyPrompt = () => {
    if (promptText === '') return;
    void navigator.clipboard
      .writeText(promptText)
      .then(() => {
        setCopiedPrompt(true);
        setTimeout(() => setCopiedPrompt(false), 2_000);
      })
      .catch(() => setCopiedPrompt(false));
  };

  const goalInfo: ReadonlyArray<{ id: AiGoal; title: string; desc: string }> = [
    {
      id: 'customers',
      title: t`Find customers`,
      desc: t`Spot companies that could buy your product and the decision makers who work there.`,
    },
    {
      id: 'traction',
      title: t`Measure traction`,
      desc: t`Evaluate the share of professionals, their seniority, role, and company industry.`,
    },
    {
      id: 'community',
      title: t`Build a community`,
      desc: t`Identify active members who write, speak, animate communities, or contribute to open source.`,
    },
  ];

  const expectedFile = `gitaudience-${project.slug}.txt`;

  return (
    <div className="flex flex-col gap-5" data-testid="ai-config-step">
      <div className="flex flex-col gap-1">
        <h1 className={h1}>
          <Trans>Configure with your AI</Trans>
        </h1>
        <span className={muted}>
          <Trans>
            Pick your goals, copy the prompt into your AI (Claude, ChatGPT…), then drop or paste the generated JSON file
            below. You will review and adjust every detail in the next steps.
          </Trans>
        </span>
      </div>

      {/* 1. AI tool selector */}
      <AiClientCards
        value={project.agentClient}
        disabled={switchClient.isPending}
        error={
          switchClient.isError
            ? (errorMessage(switchClient.error, locale) ?? t`Could not save the AI tool choice.`)
            : null
        }
        onSelect={(client) => switchClient.mutate(client)}
      />

      {/* 2. Three cumulative goals */}
      <section className={`${box} gap-4`}>
        <div className="flex flex-col gap-0.5">
          <h2 className={h2}>
            <Trans>2. Choose your goals</Trans>
          </h2>
          <span className={`${small} ${muted}`}>
            <Trans>Select at least one goal (cumulative).</Trans>
          </span>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {goalInfo.map((item) => {
            const checked = goals.includes(item.id);
            const controlId = `ai-goal-${item.id}`;
            return (
              <label
                key={item.id}
                htmlFor={controlId}
                className={`flex cursor-pointer items-start gap-2.5 p-3 transition-colors ${
                  checked ? choiceCardSelected : choiceCard
                }`}
              >
                <Checkbox id={controlId} checked={checked} onChange={() => toggleGoal(item.id)} className="mt-0.5" />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className={`font-semibold ${checked ? 'text-primary-text' : 'text-base-content'}`}>
                    {item.title}
                  </span>
                  <span className={`${small} ${checked ? mutedSoft : muted}`}>{item.desc}</span>
                </span>
              </label>
            );
          })}
        </div>
      </section>

      {goals.length === 0 ? null : (
        <>
          {/* 3. Copyable prompt */}
          <section className={`${box} gap-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col">
                <h2 className={h2}>
                  <Trans>3. Copy this prompt into your AI</Trans>
                </h2>
                <span className={`${small} ${muted}`}>
                  <Trans>Your AI will generate {expectedFile} with a clickable download link.</Trans>
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button type="primary" size="small" disabled={promptText === ''} onClick={copyPrompt}>
                  {copiedPrompt ? <Trans>Copied</Trans> : <Trans>Copy prompt</Trans>}
                </Button>
              </div>
            </div>
            <Input.TextArea
              data-testid="ai-import-prompt"
              aria-label={t`Prompt to copy into your AI`}
              readOnly
              value={promptText}
              autoSize={{ minRows: 6, maxRows: 12 }}
              onFocus={(event) => event.currentTarget.select()}
              className="font-mono !text-caption !leading-[1.45]"
            />
          </section>

          {/* 4. Drop / upload / paste JSON */}
          <section className={`${box} gap-4`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col">
                <h2 className={h2}>
                  <Trans>4. Import the generated file or paste the JSON</Trans>
                </h2>
                <span className={`${small} ${muted}`}>
                  <Trans>Accepts .txt or .json files (up to 2 MB).</Trans>
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button size="small" onClick={() => fileRef.current?.click()}>
                  <Trans>Choose a file (.txt / .json)</Trans>
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".txt,.json,text/plain,application/json"
                  onChange={onFileChange}
                  className="hidden"
                />
              </div>
            </div>

            {/* biome-ignore lint/a11y/noStaticElementInteractions: drop zone wrapping file textarea */}
            <div
              onDragOver={(event) => {
                event.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              className={`rounded-box border border-dashed p-1.5 transition-colors ${
                dragging ? 'border-primary-text bg-primary-soft' : 'border-base-content/50 bg-transparent'
              }`}
            >
              <Input.TextArea
                rows={7}
                aria-label={t`Configuration JSON`}
                placeholder={t`Drop ${expectedFile} here, choose a file, or paste the JSON…`}
                value={rawJson}
                className="!font-mono !text-caption"
                onChange={(event) => {
                  setRawJson(event.target.value);
                  submit.reset();
                }}
              />
            </div>

            {parsed !== null && !parsed.success ? (
              <Banner kind="warn">
                <span className="font-medium">
                  <Trans>The JSON has errors:</Trans>
                </span>
                <ul className="m-0 flex flex-col gap-1 pl-4 text-caption">
                  {parsed.issues.map((issue) => (
                    <li key={`${issue.path}:${issue.message}`}>
                      {issue.path === '' ? null : <code className="font-mono font-medium">{issue.path}</code>}
                      {issue.path === '' ? null : ': '}
                      {issue.message}
                    </li>
                  ))}
                </ul>
              </Banner>
            ) : null}

            {parsed?.success ? (
              <div data-testid="ai-import-preview" className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={tagGreen}>
                    <Trans>Valid JSON</Trans>
                  </span>
                  {fileName === null ? null : <span className={tag}>{fileName}</span>}
                  <span className={tag}>
                    <Trans>{parsed.data.facts.length} facts</Trans>
                  </span>
                  <span className={tag}>
                    <Trans>{parsed.data.profiles.length} target profiles</Trans>
                  </span>
                  {parsed.data.compare_repos.length > 0 ? (
                    <span className={tag}>
                      <Trans>{parsed.data.compare_repos.length} compared repos</Trans>
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {submit.isError ? (
              <span role="alert" className={errorText}>
                {errorMessage(submit.error, locale) ?? t`Could not import this configuration. Try again.`}
              </span>
            ) : null}
          </section>
        </>
      )}

      {goals.length === 0 ? null : (
        <div className="flex justify-end">
          <Button
            type="primary"
            disabled={parsed === null || !parsed.success || submit.isPending}
            loading={submit.isPending}
            onClick={() => submit.mutate()}
          >
            <Trans>Import and continue</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}
