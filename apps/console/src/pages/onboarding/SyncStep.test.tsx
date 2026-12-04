import type { AgentClient, AlertBannerView, OnboardingProgressView, ProjectView } from '@gitaudience/shared';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

function mockTranslate(input: TemplateStringsArray | { message?: string }, ...values: unknown[]): string {
  if ('raw' in input) {
    return input.reduce((acc, part, idx) => acc + part + (idx < values.length ? String(values[idx]) : ''), '');
  }
  return input.message ?? '';
}

vi.mock('../../i18n/i18n.js', () => ({
  activateLocale: () => undefined,
  i18n: {},
}));

vi.mock('@lingui/react/macro', () => ({
  Plural: ({ value, one, other }: { value: number; one?: string; other?: string }) => {
    const template = value === 1 ? (one ?? other ?? '') : (other ?? one ?? '');
    return template.replace('#', String(value));
  },
  Trans: ({ children }: { children?: ReactNode }) => children,
  useLingui: () => ({ i18n: { locale: 'en' }, t: mockTranslate }),
}));

import { alertsQuery, onboardingProgressQuery } from '../../projects/queries.js';
import { CalibrationProgressRow, SyncProgressRow } from './SyncProgressRow.js';
import { SyncStep } from './SyncStep.js';
import { WizardChrome } from './ui.js';

function makeProject(change: Partial<ProjectView> = {}): ProjectView {
  return {
    id: 1,
    slug: 'app',
    repoGithubId: 11,
    repoOwnerGithubId: 900_001,
    repoOwnerLogin: 'acme',
    repoFullName: 'acme/app',
    stargazerCountApi: 1_200,
    onboardingStep: 7,
    aiGoals: ['customers'],
    enrichmentPhase: 'calibration',
    mcpServerName: 'gitaudience-app',
    agentClient: 'claude',
    mcpServerNameChangedAt: null,
    highlightedReports: ['overlap', 'companies'],
    subagentToolsCheckedAt: null,
    subagentMode: null,
    subagentToolsMissingAt: null,
    githubAppConnected: true,
    lastRun: null,
    limit: {
      state: 'free',
      reason: null,
      used: 0,
      limit: 500,
      blockedByLimit: false,
      canTrim: false,
    },
    createdAt: '2026-11-28T10:00:00.000Z',
    ...change,
  };
}

function makeProgress(change: Partial<OnboardingProgressView> = {}): OnboardingProgressView {
  return {
    ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'running', done: 15, expected: 24 } },
    people: { unique: 2_291, suspects: 87 },
    starred: {
      status: 'running',
      lotsDone: 3,
      lotsExpected: 23,
      cost: 4_000,
      estimatedSeconds: 7_200,
      pausedUntil: '2026-11-28T20:05:00.000Z',
    },
    lists: { audience: 2_204, read: 260 },
    calibrationDrawn: false,
    calibrationCount: 0,
    calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
    ...change,
  };
}

function render(node: ReactElement, client?: QueryClient): string {
  const qc = client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={qc}>{node}</QueryClientProvider>
    </I18nProvider>,
  );
}

function renderStep(
  project: ProjectView,
  progress: OnboardingProgressView,
  alerts: AlertBannerView['alerts'] = [],
  onPrevious?: () => void,
): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(onboardingProgressQuery(project.slug).queryKey, progress);
  qc.setQueryData(alertsQuery(project.slug).queryKey, { alerts });
  return render(
    <SyncStep project={project} onPrevious={onPrevious} onFinish={() => undefined} finishing={false} />,
    qc,
  );
}

describe('SyncProgressRow and SyncStep — step 7 « Calibrage » (fiche 21)', () => {
  beforeAll(() => {
    i18n.load('en', {});
    i18n.activate('en');
  });

  it('SyncProgressRow shows spinner and animated stripes while own_repo is running', () => {
    const html = render(
      <SyncProgressRow
        row={{ kind: 'own', name: 'acme/app', percent: 63, done: 15, expected: 24, running: true, failed: false }}
      />,
    );
    expect(html).toContain('acme/app');
    expect(html).toContain('15 / 24 batches');
    expect(html).toContain('animate-spin');
    expect(html).toContain('ga-progress-active');
    expect(html).not.toContain('ga-progress-indeterminate');
  });

  it('SyncProgressRow shows indeterminate animation when own_repo is running at 0%', () => {
    const html = render(
      <SyncProgressRow
        row={{ kind: 'own', name: 'acme/app', percent: 0, done: 0, expected: null, running: true, failed: false }}
      />,
    );
    expect(html).toContain('animate-spin');
    expect(html).toContain('ga-progress-indeterminate');
    expect(html).not.toContain('ga-progress-active');
  });

  it('SyncProgressRow stops animation when complete or failed', () => {
    const completeHtml = render(
      <SyncProgressRow
        row={{ kind: 'own', name: 'acme/app', percent: 100, done: 24, expected: 24, running: false, failed: false }}
      />,
    );
    expect(completeHtml).toContain('aria-valuenow="100"');
    expect(completeHtml).not.toContain('animate-spin');
    expect(completeHtml).not.toContain('ga-progress-active');

    const failedHtml = render(
      <SyncProgressRow
        row={{ kind: 'own', name: 'acme/app', percent: 40, done: 4, expected: 10, running: false, failed: true }}
      />,
    );
    expect(failedHtml).toContain('Interrupted');
    expect(failedHtml).not.toContain('animate-spin');
    expect(failedHtml).not.toContain('ga-progress-active');
  });

  it('T21.22 step 7 shows Calibration title, a single own_repo progress bar, no starred lists bar and no LimitGaugeCard even above 500 stargazers', () => {
    const html = renderStep(makeProject(), makeProgress());
    expect(html).toContain('<h1');
    expect(html).toContain('Calibration');
    expect(html).not.toContain('First sync');

    // Only one progressbar: the project's own_repo stargazer sync.
    const bars = html.match(/role="progressbar"/g) ?? [];
    expect(bars).toHaveLength(1);
    expect(html).toContain('aria-label="acme/app"');
    expect(html).toContain('2291 stargazers found');
    expect(html).toContain('87 suspects');

    // No starred lists bar and no LimitGaugeCard in onboarding.
    expect(html).not.toContain('Starred lists of your audience');
    expect(html).not.toContain('GitHub hourly quota');
    expect(html).not.toContain('Enrichment limit');
    expect(html).not.toContain('Free tier');
    expect(html).not.toContain('Add a badge to your README');
    expect(html).not.toContain('Check now');

    // Before calibration draw: waiting message, no launch prompt, disabled Continue, Previous button to step 6 when openable.
    expect(html).toContain('Calibration will be drawn automatically once the first stargazer pass finishes.');
    expect(html).not.toContain('data-testid="mcp-launch-prompt"');
    expect(html).not.toContain('Copy prompt');
    expect(html).toContain('Open the dashboard');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:<span>)?Open the dashboard(?:<\/span>)?<\/button>/);
    expect(html).not.toContain('>Back<');

    const withPrevious = renderStep(makeProject(), makeProgress(), [], () => undefined);
    expect(withPrevious).toContain('>Previous<');
    expect(withPrevious).not.toContain('>Back<');
  });

  it('T21.22 when calibration is drawn, shows ready banner, chosen client prompt in the console prompt block (dark code block headed by « Prompt to paste into <client> » and Copy prompt, as in Settings › MCP agent), calibration progress bar, and background starred-lists note', () => {
    const cases: ReadonlyArray<{ client: AgentClient; label: string; expectedPrompt: string }> = [
      {
        client: 'claude',
        label: 'Claude Code',
        expectedPrompt: 'Enrich my GitAudience stargazers for project &quot;app&quot;.',
      },
      {
        client: 'codex',
        label: 'Codex',
        expectedPrompt: '$gitaudience-app Enrich my GitAudience stargazers for project &quot;app&quot;.',
      },
      {
        client: 'agy',
        label: 'Antigravity',
        expectedPrompt: '/gitaudience-app Enrich my GitAudience stargazers for project &quot;app&quot;.',
      },
    ];

    for (const { client, label, expectedPrompt } of cases) {
      const html = renderStep(
        makeProject({ agentClient: client }),
        makeProgress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 24, expected: 24 } },
          calibrationDrawn: true,
          calibrationCount: 50,
        }),
      );
      expect(html, client).toContain('Calibration ready (50 stargazers drawn).');
      expect(html, client).toContain(`Ask ${label}:`);
      expect(html.includes('agy --effort medium'), client).toBe(client === 'agy');
      // Same prompt block as step 5 « Start the enrichment » of Settings › MCP agent.
      const block = html.match(
        /<div data-code-block="" class="([^"]*)"><div class="[^"]*"><span class="([^"]*)">([^<]*)<\/span><button type="button" class="([^"]*)">(?:(?!<\/button>)[\s\S])*Copy prompt<\/button><\/div><pre data-testid="mcp-launch-prompt" class="([^"]*)">([^<]*)<\/pre><\/div>/,
      );
      expect(block, client).not.toBeNull();
      expect(block?.[1]?.split(' '), client).toEqual(
        expect.arrayContaining(['rounded-box', 'bg-code-bg', 'overflow-hidden']),
      );
      expect(block?.[2]?.split(' '), client).toEqual(expect.arrayContaining(['text-caption', 'text-code-muted']));
      expect(block?.[3], client).toBe(`Prompt to paste into ${label}`);
      expect(block?.[4]?.split(' '), client).toEqual(
        expect.arrayContaining(['border-code-edge', 'text-code-ink', 'bg-transparent']),
      );
      expect(block?.[5]?.split(' '), client).toEqual(
        expect.arrayContaining(['font-mono', 'text-caption', 'text-code-ink', 'whitespace-pre-wrap']),
      );
      // A prompt is pasted as is: no `$` before it (the `$` marks only terminal commands).
      expect(block?.[5], client).not.toContain('before:');
      expect(block?.[6], client).toBe(expectedPrompt);
      expect(html, client).not.toContain('aria-label="Launch prompt"');
      expect(html, client).not.toContain('readOnly=""');
      expect(html, client).toContain(
        'The agent enriches these people first; starred lists keep syncing in the background.',
      );
      expect(html, client).toContain('0 / 50 stargazers processed');
      expect(html, client).not.toContain('Starred lists of your audience');
      expect(html, client).not.toContain('Enrichment limit');
    }
  });

  it('T21.29 CalibrationProgressRow shows indeterminate animation at N = 0, striped animation while 0 < N < total, and full solid bar without animation at N = total', () => {
    const atZero = render(
      <CalibrationProgressRow
        row={{
          total: 50,
          processed: 0,
          enriched: 0,
          toReview: 0,
          skipped: 0,
          error: 0,
          percent: 0,
          running: true,
        }}
      />,
    );
    expect(atZero).toContain('aria-label="Calibration"');
    expect(atZero).toContain('aria-valuemax="50"');
    expect(atZero).toContain('aria-valuenow="0"');
    expect(atZero).toContain('0 / 50 stargazers processed');
    expect(atZero).toContain('0 enriched · 0 to review · 0 skipped · 0 in error');
    expect(atZero).toContain('animate-spin');
    expect(atZero).toContain('ga-progress-indeterminate');
    expect(atZero).not.toContain('ga-progress-active');

    const partial = render(
      <CalibrationProgressRow
        row={{
          total: 12,
          processed: 6,
          enriched: 3,
          toReview: 1,
          skipped: 1,
          error: 1,
          percent: 50,
          running: true,
        }}
      />,
    );
    expect(partial).toContain('aria-valuemax="12"');
    expect(partial).toContain('aria-valuenow="6"');
    expect(partial).toContain('6 / 12 stargazers processed');
    expect(partial).toContain('3 enriched · 1 to review · 1 skipped · 1 in error');
    expect(partial).toContain('animate-spin');
    expect(partial).toContain('ga-progress-active');
    expect(partial).not.toContain('ga-progress-indeterminate');
    expect(partial).toContain('width:50%');

    const complete = render(
      <CalibrationProgressRow
        row={{
          total: 12,
          processed: 12,
          enriched: 9,
          toReview: 1,
          skipped: 2,
          error: 0,
          percent: 100,
          running: false,
        }}
      />,
    );
    expect(complete).toContain('aria-valuemax="12"');
    expect(complete).toContain('aria-valuenow="12"');
    expect(complete).toContain('12 / 12 stargazers processed');
    expect(complete).toContain('9 enriched · 1 to review · 2 skipped · 0 in error');
    expect(complete).toContain('width:100%');
    expect(complete).not.toContain('animate-spin');
    expect(complete).not.toContain('ga-progress-active');
    expect(complete).not.toContain('ga-progress-indeterminate');
  });

  it('T21.29 SyncStep disables Open the dashboard with waiting hint at N = 0 and enables it without hint as soon as N >= 1 (or when already at step 8)', () => {
    const waiting = renderStep(
      makeProject({ onboardingStep: 7 }),
      makeProgress({
        ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 24, expected: 24 } },
        calibrationDrawn: true,
        calibrationCount: 50,
        calibrationProgress: { processed: 0, enriched: 0, toReview: 0, skipped: 0, error: 0 },
      }),
    );
    expect(waiting.match(/role="progressbar"/g) ?? []).toHaveLength(2);
    expect(waiting).toContain('0 / 50 stargazers processed');
    expect(waiting).toContain('0 enriched · 0 to review · 0 skipped · 0 in error');
    expect(waiting).toContain(
      'Launch your agent with the prompt above; you can continue as soon as it has processed a first person.',
    );
    expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*>(?:<span>)?Open the dashboard(?:<\/span>)?<\/button>/);
    expect(waiting).not.toContain('You can continue right away.');

    const unlocked = renderStep(
      makeProject({ onboardingStep: 7 }),
      makeProgress({
        ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 24, expected: 24 } },
        calibrationDrawn: true,
        calibrationCount: 50,
        calibrationProgress: { processed: 1, enriched: 0, toReview: 1, skipped: 0, error: 0 },
      }),
    );
    expect(unlocked).toContain('1 / 50 stargazers processed');
    expect(unlocked).toContain('0 enriched · 1 to review · 0 skipped · 0 in error');
    expect(unlocked).not.toContain(
      'Launch your agent with the prompt above; you can continue as soon as it has processed a first person.',
    );
    expect(unlocked).not.toMatch(/<button[^>]*disabled=""[^>]*>(?:<span>)?Open the dashboard(?:<\/span>)?<\/button>/);

    // Revisiting step 7 from step 8 keeps the dashboard button enabled.
    const revisiting = renderStep(
      makeProject({ onboardingStep: 8 }),
      makeProgress({
        ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 24, expected: 24 } },
        calibrationDrawn: true,
        calibrationCount: 50,
      }),
    );
    expect(revisiting).not.toMatch(/<button[^>]*disabled=""[^>]*>(?:<span>)?Open the dashboard(?:<\/span>)?<\/button>/);
  });

  it('T21.29 SyncStep distinguishes empty eligible pool on complete pass from pending draw (unique > suspects) and incomplete/failed passes, while keeping the dashboard button disabled', () => {
    const emptyMsg =
      'No eligible stargazer found yet. After a future sync, GitAudience can draw the calibration sample if someone is eligible. You can continue once your agent has processed the first person in the sample.';
    const waitingMsg = 'Calibration will be drawn automatically once the first stargazer pass finishes.';

    // 1. Complete pass + 0 non-suspect stargazers (0 unique or all suspects) → empty-pool message, the dashboard button disabled.
    for (const people of [
      { unique: 0, suspects: 0 },
      { unique: 4, suspects: 4 },
    ]) {
      const html = renderStep(
        makeProject({ onboardingStep: 7 }),
        makeProgress({
          ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 1, expected: 1 } },
          people,
          calibrationDrawn: false,
        }),
      );
      expect(html).toContain(emptyMsg);
      expect(html).not.toContain(waitingMsg);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?:<span>)?Open the dashboard(?:<\/span>)?<\/button>/);
    }

    // 2. Complete pass + non-suspect stargazer present (draw asynchronous) → neutral waiting message, NOT empty-pool.
    const completePendingDraw = renderStep(
      makeProject({ onboardingStep: 7 }),
      makeProgress({
        ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'complete', done: 1, expected: 1 } },
        people: { unique: 5, suspects: 2 },
        calibrationDrawn: false,
      }),
    );
    expect(completePendingDraw).toContain(waitingMsg);
    expect(completePendingDraw).not.toContain(emptyMsg);

    // 3. Incomplete pass with sync_incomplete alert and 0 people → keeps alert and neutral waiting message, NOT empty-pool.
    const incompleteHtml = renderStep(
      makeProject({ onboardingStep: 7 }),
      makeProgress({
        ownRepo: { projectId: 1, fullName: 'acme/app', run: { status: 'incomplete', done: 0, expected: 1 } },
        people: { unique: 0, suspects: 0 },
        calibrationDrawn: false,
      }),
      [
        {
          kind: 'sync_incomplete',
          key: 'acme/app',
          detail: {},
          firstAt: '2026-11-28T10:00:00.000Z',
          lastAt: '2026-11-28T10:00:00.000Z',
        },
      ],
    );
    expect(incompleteHtml).toContain('Sync incomplete');
    expect(incompleteHtml).toContain(waitingMsg);
    expect(incompleteHtml).not.toContain(emptyMsg);
  });

  it('T21.22 when the sub-agents miss their MCP tools, step 7 sends back to step 6 (Settings › MCP agent stays closed until the setup ends)', () => {
    const html = renderStep(
      makeProject({ subagentToolsMissingAt: '2026-11-28T11:00:00.000Z' }),
      makeProgress(),
      [],
      () => undefined,
    );
    expect(html).toContain(
      'Your sub-agents could not find their MCP tools. Check the server name and download the two files again at step 6.',
    );
    expect(html).toContain('>Go back to step 6<');
    expect(html).not.toContain('Settings › MCP agent');
  });

  it('T21.22 labels step 7 as Calibration in the WizardChrome step rail', () => {
    const html = render(
      <WizardChrome activeStep={7} openable={[7]} returnTarget={null}>
        <div>body</div>
      </WizardChrome>,
    );
    expect(html).toContain('Calibration');
    expect(html).not.toContain('First sync');
  });
});
